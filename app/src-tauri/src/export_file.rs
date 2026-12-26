//! All desktop exports stage bytes next to the destination. A source file must
//! stay readable for the entire scan, including when selected via a hard link.
//! Incomplete results may create a file, but can never replace an existing one.
use crate::dto::IpcError;
use lumelog_core::doc::OutputTarget;
#[cfg(test)]
use std::fs;
use std::io::{self, BufWriter};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

pub(crate) fn same_path(a: &Path, b: &Path) -> bool {
    a == b
        || same_file::is_same_file(a, b).unwrap_or_else(
            |_| matches!((a.canonicalize(), b.canonicalize()), (Ok(x), Ok(y)) if x == y),
        )
}

/// Refuse replacing other open documents, including a different name for
/// the same file. ExportFile::create separately checks the source itself.
pub(crate) fn reject_open_target(
    docs: &crate::state::AppDocs,
    source_id: u64,
    path: &Path,
) -> Result<(), IpcError> {
    for id in docs.ids() {
        if id == source_id {
            continue;
        }
        if let Some(doc) = docs.get(id) {
            let other = doc
                .lock()
                .map_err(|_| IpcError::new("io", "无法检查目标文件是否已打开"))?;
            if !other.is_draft() && same_path(other.path(), path) {
                return Err(IpcError::new(
                    "invalid_argument",
                    "目标文件已在其他标签打开，请另选路径",
                ));
            }
        }
    }
    Ok(())
}

fn io_error(e: io::Error) -> IpcError {
    IpcError::new("io", format!("保存导出文件失败：{e}"))
}

#[derive(Debug)]
pub(crate) struct ExportFile {
    pub writer: BufWriter<NamedTempFile>,
    target: OutputTarget,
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
        let target = OutputTarget::prepare(target).map_err(io_error)?;
        let file = target.stage().map_err(io_error)?;
        Ok(Self {
            writer: BufWriter::new(file),
            target,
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
        let Self { writer, target } = self;
        let file = writer.into_inner().map_err(|e| io_error(e.into_error()))?;
        if partial && target.disk_meta().is_some() {
            file.as_file().sync_all().map_err(io_error)?;
            let path = save_partial(file, target.path())?;
            return Ok(Some(format!(
                "保留原文件，部分结果另存为 {}",
                path.display()
            )));
        }
        target.publish(file).map_err(|err| {
            if err.kind() == io::ErrorKind::AlreadyExists {
                IpcError::new("conflict", "导出期间目标文件已变动，未覆盖，请重新选择路径")
            } else {
                io_error(err)
            }
        })?;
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
