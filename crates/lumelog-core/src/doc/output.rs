//! A checked destination for staged document saves and desktop exports.
//! Capture before encoding or scanning, recheck just before publishing.
use super::file::{head_sig, DocFile};
use same_file::Handle;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::hash::{BuildHasher, Hash, Hasher, RandomState};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::SystemTime;
use tempfile::NamedTempFile;

#[derive(Debug, PartialEq)]
struct Existing {
    handle: Handle,
    len: u64,
    modified: SystemTime,
    permissions: fs::Permissions,
    head: u64,
    tail: Option<u64>,
}

impl Existing {
    /// Bind interactive prompts to file identity and metadata as well as
    /// bytes. A newly created file with the same content is still a change.
    fn version(&self, content: &[u8; 32]) -> u64 {
        static STATE: LazyLock<RandomState> = LazyLock::new(RandomState::new);
        let mut hash = STATE.build_hasher();
        self.handle.hash(&mut hash);
        self.len.hash(&mut hash);
        self.modified.hash(&mut hash);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            self.permissions.mode().hash(&mut hash);
        }
        content.hash(&mut hash);
        hash.finish()
    }

    /// Use the inspected handle throughout. Another open of the same path
    /// could already refer to a replacement file.
    fn digest(&self) -> io::Result<[u8; 32]> {
        let mut hash = Sha256::new();
        let mut file = self.handle.as_file();
        file.rewind()?;
        let mut buffer = vec![0; self.len.min(128 * 1024) as usize];
        let mut left = self.len;
        while left > 0 {
            let count = left.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..count])?;
            hash.update(&buffer[..count]);
            left -= count as u64;
        }
        Ok(hash.finalize().into())
    }

    fn inspect(path: &Path) -> io::Result<Option<Self>> {
        match path.symlink_metadata() {
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
            Ok(meta) if !meta.is_file() => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "目标须为普通文件",
                ));
            }
            Ok(meta) if meta.permissions().readonly() => {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "目标文件为只读",
                ));
            }
            _ => {}
        }
        // Rename alone only requires a writable directory on Unix. Confirm
        // access to the actual file without truncating any of its bytes.
        let mut file = File::options().read(true).write(true).open(path)?;
        let meta = file.metadata()?;
        let len = meta.len();
        let mut buffer = [0u8; 512];
        let prefix = &mut buffer[..len.min(512) as usize];
        file.read_exact(prefix)?;
        let head = head_sig(prefix);
        let tail = if len > 512 {
            file.seek(SeekFrom::Start(len - 512))?;
            file.read_exact(&mut buffer)?;
            Some(head_sig(&buffer))
        } else {
            None
        };
        Ok(Some(Self {
            handle: Handle::from_file(file)?,
            len,
            modified: meta.modified()?,
            permissions: meta.permissions(),
            head,
            tail,
        }))
    }
}

/// An absent output must stay absent, an existing one must retain its identity,
/// metadata and sampled bytes. Symlinks are refused, so callers intending to
/// write through a link resolve the real destination before calling prepare.
#[derive(Debug)]
pub struct OutputTarget {
    path: PathBuf,
    existing: Option<Existing>,
    content: Option<[u8; 32]>,
}

impl OutputTarget {
    pub fn prepare(path: &Path) -> io::Result<Self> {
        if path.file_name().is_none() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "请选择文件名"));
        }
        Ok(Self {
            path: path.to_owned(),
            existing: Existing::inspect(path)?,
            content: None,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn disk_meta(&self) -> Option<(u64, SystemTime)> {
        self.existing.as_ref().map(|file| (file.len, file.modified))
    }

    /// Capture existing editor-sized targets before encoding, including
    /// Save As. An interactive prompt can opt in for larger destinations.
    pub(super) fn prepare_save(path: &Path) -> io::Result<Self> {
        let mut target = Self::prepare(path)?;
        if let Some(old) = &target.existing {
            if old.len <= super::MAX_TEXT_BYTES {
                target.content = Some(old.digest()?);
            }
        }
        Ok(target)
    }

    pub(super) fn track_contents(&mut self) -> io::Result<Option<u64>> {
        let Some(old) = &self.existing else {
            return Ok(None);
        };
        let digest = match self.content {
            Some(content) => content,
            None => old.digest()?,
        };
        self.content = Some(digest);
        Ok(Some(old.version(&digest)))
    }

    pub(super) fn matches_source(&self, doc: &DocFile) -> io::Result<bool> {
        let Some(old) = &self.existing else {
            return Ok(false);
        };
        if doc.size() <= super::MAX_TEXT_BYTES
            && (self.content.is_none() || self.content != doc.indexed_digest())
        {
            return Ok(false);
        }
        doc.matches_source(&old.handle, old.head, old.tail)
    }

    fn directory(&self) -> &Path {
        self.path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."))
    }

    /// A random, exclusively created sibling. Dropping the file on error
    /// cleans up only the temporary entry created by this operation.
    pub fn stage(&self) -> io::Result<NamedTempFile> {
        tempfile::Builder::new()
            .prefix(".loglume-")
            .suffix(".lumelogtmp")
            .tempfile_in(self.directory())
    }

    /// ErrorKind::AlreadyExists signals a destination changed while staging.
    pub fn publish(mut self, file: NamedTempFile) -> io::Result<()> {
        #[cfg(unix)]
        if let Some(old) = &self.existing {
            use std::os::unix::fs::PermissionsExt;
            // Carry access and execute bits, never setuid or setgid.
            file.as_file()
                .set_permissions(fs::Permissions::from_mode(old.permissions.mode() & 0o777))?;
        }
        file.as_file().sync_all()?;
        if let Some(old) = &self.existing {
            let changed = match self.content {
                Some(content) => old.digest()? != content,
                None => false,
            };
            if changed || Existing::inspect(&self.path)? != self.existing {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "写入期间目标文件已变动",
                ));
            }
            // Windows can deny replacing a file while our own write-capable
            // probe is open. Release it once both snapshots have been compared.
            drop(self.existing.take());
            #[cfg(windows)]
            {
                // MoveFileExW cannot replace the editor's open read handle on
                // some systems. std::fs::rename also tries FileRenameInfoEx.
                // keep() removes the temporary attribute before the rename.
                let staged = file.into_temp_path().keep().map_err(|e| e.error)?;
                if let Err(err) = fs::rename(&staged, &self.path) {
                    let _ = fs::remove_file(staged);
                    return Err(err);
                }
            }
            #[cfg(not(windows))]
            file.persist(&self.path).map_err(|e| e.error)?;
        } else {
            file.persist_noclobber(&self.path).map_err(|e| e.error)?;
        }
        #[cfg(unix)]
        if let Ok(dir) = File::open(self.directory()) {
            let _ = dir.sync_all();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn publishing_never_replaces_a_concurrently_created_or_updated_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("result.log");
        for content in ["already here", "edited later"] {
            let target = OutputTarget::prepare(&path).unwrap();
            let mut file = target.stage().unwrap();
            file.write_all(b"my data").unwrap();
            fs::write(&path, content).unwrap();
            if let Some((_, mtime)) = target.disk_meta() {
                File::options()
                    .write(true)
                    .open(&path)
                    .unwrap()
                    .set_modified(mtime)
                    .unwrap();
            }
            assert_eq!(
                target.publish(file).unwrap_err().kind(),
                io::ErrorKind::AlreadyExists
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), content);
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    #[test]
    fn ordinary_save_target_rechecks_middle_bytes_before_publishing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("result.log");
        let mut data = vec![b'a'; 4096];
        fs::write(&path, &data).unwrap();
        let target = OutputTarget::prepare_save(&path).unwrap();
        let (_, mtime) = target.disk_meta().unwrap();
        assert!(target.content.is_some());
        let stage = target.stage().unwrap();
        data[2048] = b'b';
        fs::write(&path, &data).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        assert_eq!(
            target.publish(stage).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(&path).unwrap(), data);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn readonly_size_and_unrelated_exports_do_not_eagerly_read_whole_destinations() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("output.bin");
        fs::write(&path, [0; 8192]).unwrap();
        assert!(OutputTarget::prepare(&path).unwrap().content.is_none());
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(crate::doc::MAX_TEXT_BYTES + 1)
            .unwrap();
        assert!(OutputTarget::prepare_save(&path).unwrap().content.is_none());
    }

    #[test]
    fn parallel_stages_and_aborts_leave_unrelated_temps_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.txt");
        let unrelated = dir.path().join(".note.1.0.lumelogtmp");
        fs::write(&unrelated, b"recoverable").unwrap();
        let target = OutputTarget::prepare(&path).unwrap();
        let a = target.stage().unwrap();
        let b = target.stage().unwrap();
        assert_ne!(a.path(), b.path());
        drop((a, b));
        assert_eq!(fs::read(unrelated).unwrap(), b"recoverable");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
