//! All desktop exports stage bytes next to the destination. A source file must
//! stay readable for the entire scan, including when selected via a hard link.
//! Incomplete results may create a file, but can never replace an existing one.
use crate::dto::IpcError;
use same_file::Handle;
use std::fs;
use std::io::{self, BufWriter};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use tempfile::NamedTempFile;

pub(crate) fn same_path(a: &Path, b: &Path) -> bool {
    a == b
        || same_file::is_same_file(a, b).unwrap_or_else(
            |_| matches!((a.canonicalize(), b.canonicalize()), (Ok(x), Ok(y)) if x == y),
        )
}

fn io_error(e: io::Error) -> IpcError {
    IpcError::new("io", format!("保存导出文件失败：{e}"))
}

#[derive(Debug, PartialEq)]
struct Existing {
    handle: Handle,
    len: u64,
    modified: SystemTime,
}

impl Existing {
    fn inspect(path: &Path) -> Result<Option<Self>, IpcError> {
        match path.symlink_metadata() {
            Ok(meta) if !meta.is_file() => {
                return Err(IpcError::new("io", "导出目标须为普通文件，请选择其他路径"));
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error(e)),
            _ => {}
        }
        // Check writability without truncating, and keep the identity of the
        // original destination until we are ready to replace it.
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .map_err(io_error)?;
        let meta = file.metadata().map_err(io_error)?;
        if meta.permissions().readonly() {
            return Err(IpcError::new("io", "导出目标为只读文件"));
        }
        Ok(Some(Self {
            handle: Handle::from_file(file).map_err(io_error)?,
            len: meta.len(),
            modified: meta.modified().map_err(io_error)?,
        }))
    }
}

#[derive(Debug)]
pub(crate) struct ExportFile {
    pub writer: BufWriter<NamedTempFile>,
    target: PathBuf,
    existing: Option<Existing>,
}

impl ExportFile {
    pub fn create(source: &Path, target: &Path) -> Result<Self, IpcError> {
        if target.file_name().is_none() {
            return Err(IpcError::new("io", "请选择导出文件名"));
        }
        if same_path(source, target) {
            return Err(IpcError::new(
                "invalid_argument",
                "导出文件不能是源文件，请选择其他路径",
            ));
        }
        let existing = Existing::inspect(target)?;
        let dir = target
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let file = tempfile::Builder::new()
            .prefix(".loglume-")
            .tempfile_in(dir)
            .map_err(io_error)?;
        Ok(Self {
            writer: BufWriter::new(file),
            target: target.to_owned(),
            existing,
        })
    }

    /// A failed scan can end partway through a row. Only a clean cancellation
    /// is eligible for a partial file. Report deferred write/rename errors too.
    pub fn complete(self, cancelled: bool, errored: &mut bool) -> Option<String> {
        if *errored {
            return Some("读写中断，未保存导出文件".into());
        }
        match self.finish(cancelled) {
            Ok(message) => message,
            Err(e) => {
                *errored = true;
                Some(e.message)
            }
        }
    }

    /// Flush before publishing. Nothing is committed by Drop, even on panic.
    pub fn finish(self, partial: bool) -> Result<Option<String>, IpcError> {
        let Self {
            writer,
            target,
            existing,
        } = self;
        let file = writer.into_inner().map_err(|e| io_error(e.into_error()))?;
        file.as_file().sync_all().map_err(io_error)?;
        if partial && existing.is_some() {
            let path = save_partial(file, &target)?;
            return Ok(Some(format!(
                "保留原文件，部分结果另存为 {}",
                path.display()
            )));
        }
        if let Some(previous) = existing {
            if Existing::inspect(&target)?.as_ref() != Some(&previous) {
                return Err(IpcError::new(
                    "conflict",
                    "导出期间目标文件已变动，未覆盖，请重新选择路径",
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = previous
                    .handle
                    .as_file()
                    .metadata()
                    .map_err(io_error)?
                    .permissions()
                    .mode();
                file.as_file()
                    .set_permissions(fs::Permissions::from_mode(mode & 0o777))
                    .map_err(io_error)?;
            }
            drop(previous);
            file.persist(&target).map_err(|e| io_error(e.error))?;
        } else {
            // Do not overwrite a file another export created while we scanned.
            file.persist_noclobber(&target)
                .map_err(|e| io_error(e.error))?;
        }
        Ok(None)
    }
}

fn save_partial(mut file: NamedTempFile, target: &Path) -> Result<PathBuf, IpcError> {
    for n in 1..=1000 {
        let mut name = target.file_stem().unwrap_or_default().to_os_string();
        name.push(".partial");
        if n > 1 {
            name.push(format!("-{n}"));
        }
        if let Some(ext) = target.extension() {
            name.push(".");
            name.push(ext);
        }
        let path = target.with_file_name(name);
        match file.persist_noclobber(&path) {
            Ok(_) => return Ok(path),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => file = e.file,
            Err(e) => return Err(io_error(e.error)),
        }
    }
    Err(IpcError::new("io", "部分结果文件重名过多，未保存"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn staged(path: &Path) -> ExportFile {
        let source = path.with_file_name("source.log");
        let mut file = ExportFile::create(&source, path).unwrap();
        file.writer.write_all(b"new bytes").unwrap();
        file
    }

    #[test]
    fn success_replaces_only_after_finish_and_abort_cleans_up() {
        let dir = tempfile::tempdir().unwrap();
        let dst = dir.path().join("report.csv");
        fs::write(&dst, "old").unwrap();
        let f = staged(&dst);
        assert_eq!(fs::read(&dst).unwrap(), b"old");
        drop(f);
        let mut failed = true;
        assert!(staged(&dst).complete(false, &mut failed).is_some());
        assert_eq!(fs::read(&dst).unwrap(), b"old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        staged(&dst).finish(false).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"new bytes");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn partial_never_overwrites_an_old_target_or_another_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let dst = dir.path().join("测量.csv");
        fs::write(&dst, "old").unwrap();
        let first = dir.path().join("测量.partial.csv");
        fs::write(&first, "prefix 1").unwrap();
        let msg = staged(&dst).finish(true).unwrap().unwrap();
        assert!(msg.contains("测量.partial-2.csv"));
        assert_eq!(fs::read(&dst).unwrap(), b"old");
        assert_eq!(fs::read(first).unwrap(), b"prefix 1");
        assert_eq!(
            fs::read(dir.path().join("测量.partial-2.csv")).unwrap(),
            b"new bytes"
        );
        let fresh = dir.path().join("fresh");
        staged(&fresh).finish(true).unwrap();
        assert_eq!(fs::read(fresh).unwrap(), b"new bytes");
    }

    #[test]
    fn concurrent_destination_creation_or_edit_fails_at_commit() {
        let dir = tempfile::tempdir().unwrap();
        let dst = dir.path().join("report.jsonl");
        let f = staged(&dst);
        fs::write(&dst, "created concurrently").unwrap();
        let mut errored = false;
        assert!(f.complete(false, &mut errored).is_some());
        assert!(errored);
        assert_eq!(fs::read(&dst).unwrap(), b"created concurrently");
        let f = staged(&dst);
        fs::write(&dst, "edited").unwrap();
        assert_eq!(f.finish(false).unwrap_err().code, "conflict");
        assert_eq!(fs::read(&dst).unwrap(), b"edited");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn refuses_the_source_even_under_another_name_and_rejects_directories() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("input");
        fs::write(&source, "do not truncate").unwrap();
        let alias = dir.path().join("alias");
        fs::hard_link(&source, &alias).unwrap();
        assert_eq!(
            ExportFile::create(&source, &alias).unwrap_err().code,
            "invalid_argument"
        );
        assert_eq!(
            ExportFile::create(&source, dir.path()).unwrap_err().code,
            "io"
        );
        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&source, &link).unwrap();
            assert_eq!(
                ExportFile::create(&source, &link).unwrap_err().code,
                "invalid_argument"
            );
        }
        assert_eq!(fs::read(source).unwrap(), b"do not truncate");
    }
}
