//! An independent cursor over a known disk version. Whole-file jobs hold
//! the document mutex only while capturing this handle, never during a scan.

use super::file::{file_digest_while, head_sig, sample_tail};
use super::DocFile;
use crate::encoding::EncodingLabel;
use crate::error::CoreError;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// An alert's exact byte boundary, retained without a file handle or line
/// index. Serialize signature bytes losslessly through the JS bridge.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RecordPrefix {
    pub(super) origin: u64,
    pub revision: u64,
    pub size: u64,
    pub records: u64,
    pub(super) head: [u8; 8],
    pub(super) tail: Option<[u8; 8]>,
    pub(super) digest: Option<[u8; 32]>,
}

impl RecordPrefix {
    pub fn matches(&self, doc: &DocFile) -> bool {
        self.origin == doc.origin
            && doc.index_done()
            && self.revision <= doc.revision()
            && self.size <= doc.size()
            && self.size >= doc.bom_len() as u64
            && self.records <= doc.record_count() as u64
            && (self.size > super::MAX_TEXT_BYTES || self.digest.is_some())
    }
}

#[derive(Debug)]
pub struct ReadSnapshot {
    pub(crate) file: File,
    path: PathBuf,
    meta: (u64, SystemTime),
    signature: (u64, Option<u64>),
    indexed_digest: Option<[u8; 32]>,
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
        self.capture_source(false)
    }

    /// Alerts are scoped to an indexed prefix. A writer is free to have
    /// extended the same file by the time a background scan acquires it.
    pub(crate) fn capture_source(&self, growing: bool) -> Result<ReadSnapshot, CoreError> {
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
        if !matches_meta(&meta, self.disk_meta(), growing)
            || !self.matches_source(&identity, signature.0, signature.1)?
        {
            return Err(changed());
        }
        Ok(ReadSnapshot {
            file,
            path: self.path().to_owned(),
            meta: self.disk_meta(),
            signature,
            indexed_digest: self.indexed_digest(),
            label: self.encoding(),
            bom_len: self.bom_len(),
        })
    }
}

fn matches_meta(meta: &std::fs::Metadata, expected: (u64, SystemTime), growing: bool) -> bool {
    if growing {
        meta.len() >= expected.0
    } else {
        meta.len() == expected.0 && meta.modified().unwrap_or(SystemTime::UNIX_EPOCH) == expected.1
    }
}

impl ReadSnapshot {
    pub(super) fn restrict(&mut self, prefix: &RecordPrefix) -> Result<(), CoreError> {
        self.meta.0 = prefix.size;
        self.signature = (
            u64::from_le_bytes(prefix.head),
            prefix.tail.map(u64::from_le_bytes),
        );
        self.indexed_digest = prefix.digest;
        self.verify_source(true)
    }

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
            indexed_digest: self.indexed_digest,
            label: self.label,
            bom_len: self.bom_len,
        };
        other.verify()?;
        other.file.seek(SeekFrom::Start(0))?;
        let value = read(&mut other.file)?;
        other.verify()?;
        Ok(value)
    }

    /// Freeze a fresh editor-sized disk version for review without building
    /// a second line index. Never replace a digest from an existing index.
    /// Large log ranges keep the bounded metadata and signature checks.
    pub fn track_contents_while(&mut self, running: impl FnMut() -> bool) -> Result<(), CoreError> {
        if self.indexed_digest.is_none() && self.size() <= super::MAX_TEXT_BYTES {
            let digest = file_digest_while(&self.file, self.size(), running)?;
            self.verify()?;
            self.indexed_digest = Some(digest);
        }
        Ok(())
    }

    /// For external-change notifications, also check every byte of a
    /// completely indexed editor-sized file. Page reads and streams continue
    /// to use the inexpensive verification below.
    pub fn verify_indexed_contents(&mut self) -> Result<(), CoreError> {
        self.verify_contents_while(|| true)
    }

    pub fn verify_contents_while(
        &mut self,
        running: impl FnMut() -> bool,
    ) -> Result<(), CoreError> {
        self.verify_selection(false, running)
    }

    pub(super) fn verify_selection(
        &mut self,
        growing: bool,
        running: impl FnMut() -> bool,
    ) -> Result<(), CoreError> {
        if let Some(expected) = self.indexed_digest {
            if file_digest_while(&self.file, self.size(), running)? != expected {
                return Err(changed());
            }
        }
        self.verify_source(growing)
    }

    pub fn verify(&mut self) -> Result<(), CoreError> {
        self.verify_source(false)
    }

    pub(crate) fn verify_source(&mut self, growing: bool) -> Result<(), CoreError> {
        let meta = self.file.metadata()?;
        let mut head = [0; 512];
        let head = &mut head[..self.meta.0.min(512) as usize];
        self.file.seek(SeekFrom::Start(0))?;
        self.file.read_exact(head)?;
        if !matches_meta(&meta, self.meta, growing)
            || (head_sig(head), sample_tail(&mut self.file, self.meta.0)?) != self.signature
            || same_file::Handle::from_file(self.file.try_clone()?)?
                != same_file::Handle::from_path(&self.path)?
        {
            return Err(changed());
        }
        Ok(())
    }
}
