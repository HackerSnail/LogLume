//! An independent cursor over a known disk version. Whole-file jobs hold
//! the document mutex only while capturing this handle, never during a scan.

use super::file::{head_sig, sample_tail};
use super::DocFile;
use crate::encoding::EncodingLabel;
use crate::error::CoreError;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Debug)]
pub struct ReadSnapshot {
    pub(crate) file: File,
    path: PathBuf,
    meta: (u64, SystemTime),
    signature: (u64, Option<u64>),
    pub(crate) label: EncodingLabel,
    pub(crate) bom_len: usize,
}

pub(super) fn changed() -> CoreError {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "source changed while reading records",
    )
    .into()
}

impl DocFile {
    pub fn read_snapshot(&self) -> Result<ReadSnapshot, CoreError> {
        if self.is_draft() {
            return Err(CoreError::LineOutOfRange);
        }
        // File::try_clone would still share the seek position with scrolling.
        let mut file = File::open(self.path())?;
        let meta = file.metadata()?;
        let mut head = [0; 512];
        let head = &mut head[..self.size().min(512) as usize];
        file.read_exact(head)?;
        let identity = same_file::Handle::from_file(file.try_clone()?)?;
        let signature = (head_sig(head), sample_tail(&mut file, self.size())?);
        if meta.len() != self.size()
            || meta.modified().unwrap_or(SystemTime::UNIX_EPOCH) != self.mtime()
            || !self.matches_source(&identity, signature.0, signature.1)?
        {
            return Err(changed());
        }
        Ok(ReadSnapshot {
            file,
            path: self.path().to_owned(),
            meta: self.disk_meta(),
            signature,
            label: self.encoding(),
            bom_len: self.bom_len(),
        })
    }
}

impl ReadSnapshot {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn size(&self) -> u64 {
        self.meta.0
    }
    pub fn encoding(&self) -> EncodingLabel {
        self.label
    }
    pub fn bom_len(&self) -> usize {
        self.bom_len
    }

    /// A second read cursor for copying original byte ranges. Check identity
    /// against the open file, including after a same-name rotation.
    /// Binary consumers must call verify after the scan and before publication.
    pub fn copy_reader(&self) -> Result<File, CoreError> {
        let file = File::open(&self.path)?;
        if same_file::Handle::from_file(file.try_clone()?)?
            != same_file::Handle::from_file(self.file.try_clone()?)?
        {
            return Err(changed());
        }
        Ok(file)
    }

    /// Start a sequential scan without waiting for the display index. Call
    /// verify on the snapshot before publishing the result of the scan.
    pub fn records(&self, limit: usize) -> Result<super::RecordReader<File>, CoreError> {
        super::RecordReader::new(
            self.copy_reader()?,
            self.size(),
            self.label,
            self.bom_len,
            limit,
        )
    }

    /// Give an independent job its own cursor and check that it referred to
    /// the same source both before and after the read. Page fetches need not
    /// wait behind a long export, even if they read the same table.
    pub fn with_reader<T>(
        &self,
        read: impl FnOnce(&mut File) -> Result<T, CoreError>,
    ) -> Result<T, CoreError> {
        let mut other = Self {
            file: self.copy_reader()?,
            path: self.path.clone(),
            meta: self.meta,
            signature: self.signature,
            label: self.label,
            bom_len: self.bom_len,
        };
        other.verify()?;
        other.file.seek(SeekFrom::Start(0))?;
        let value = read(&mut other.file)?;
        other.verify()?;
        Ok(value)
    }

    pub fn verify(&mut self) -> Result<(), CoreError> {
        let meta = self.file.metadata()?;
        let mut head = [0; 512];
        let head = &mut head[..self.meta.0.min(512) as usize];
        self.file.seek(SeekFrom::Start(0))?;
        self.file.read_exact(head)?;
        if meta.len() != self.meta.0
            || (head_sig(head), sample_tail(&mut self.file, self.meta.0)?) != self.signature
            || meta.modified().unwrap_or(SystemTime::UNIX_EPOCH) != self.meta.1
            || same_file::Handle::from_file(self.file.try_clone()?)?
                != same_file::Handle::from_path(&self.path)?
        {
            return Err(changed());
        }
        Ok(())
    }
}
