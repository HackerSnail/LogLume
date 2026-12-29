//! Open-file handle: raw file + line index + encoding + a bounded LRU of
//! decoded chunks (spec §4.2). Pure Rust, no async — the Tauri command layer
//! calls these from a blocking task.

use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use crate::doc::chunk::{build_chunk, chunk_size, CharMap, Chunk};
use crate::doc::line_index::LineIndex;
use crate::doc::save::{detect_eol, EolStyle};
use crate::encoding::{self, EncodingLabel};
use crate::error::{CoreError, OpenReject};

/// Raw sizes travel through numeric IPC fields to a JavaScript client.
pub const MAX_DOCUMENT_BYTES: u64 = (1 << 53) - 1;

/// Upper bound on the decoded-chunk cache, per spec §4.2.
const CACHE_LIMIT_BYTES: usize = 64 * 1024 * 1024;
/// Streaming read granularity for index building and chunk reads.
const READ_CHUNK: u64 = 8 * 1024 * 1024;

// Distinguish a buffer the UI actually loaded from a file reopened by a
// watcher while its new text is still crossing the IPC boundary.
static NEXT_REVISION: AtomicU64 = AtomicU64::new(1);

/// A document opened from disk.
pub struct DocFile {
    revision: u64,
    /// Stable across pure appends, renewed on reopen and reinterpretation.
    pub(super) origin: u64,
    file: File,
    path: PathBuf,
    index: LineIndex,
    label: EncodingLabel,
    explicit_encoding: bool,
    bom_len: usize,
    eol_style: EolStyle,
    mtime: SystemTime,
    size: u64,
    /// Compare the previous first and last windows before treating a change
    /// as an append. This also catches truncate + rewrite on the same handle.
    head_sig: u64,
    head_len: usize,
    tail_sig: Option<u64>,
    /// Raw bytes already consumed by the indexer. Bounded to editor-sized
    /// documents, so large read-only logs keep their streaming fast path.
    indexed_content: Option<Box<Sha256>>,
    /// Decoded-chunk LRU: front = least-recently-used (evicted), back = most.
    cache: VecDeque<(u64, Chunk)>,
    cache_bytes: usize,
    /// Background-indexing state (Plan 37): bytes scanned so far, whether the
    /// whole file is indexed, and a UTF-16 odd-byte carry between chunks.
    indexed_bytes: u64,
    index_done: bool,
    u16_carry: Option<u8>,
}

/// Metadata-only check for a live log. Capture the old handle under the
/// document lock, then open the path and compare outside the lock. Neither
/// cursor is read, including when an editor-sized log has an indexed digest.
pub struct TailProbe {
    path: PathBuf,
    original: File,
    loaded: (u64, SystemTime),
}

impl TailProbe {
    pub fn changed(self) -> std::io::Result<bool> {
        // Avoid opening a pipe if an old log has been replaced by a non-file.
        if !self.path.metadata()?.is_file() {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        // A directory entry's size can lag an open writer on Windows.
        let file = File::open(self.path)?;
        let meta = file.metadata()?;
        let current = (meta.len(), meta.modified().unwrap_or(SystemTime::UNIX_EPOCH));
        Ok(current != self.loaded
            || same_file::Handle::from_file(self.original)? != same_file::Handle::from_file(file)?)
    }
}

/// One `index_step` result for the background indexing loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexStep {
    pub indexed_bytes: u64,
    pub indexed_lines: u64,
    pub done: bool,
}

/// Result of a tail poll (`try_append`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppendOutcome {
    /// File unchanged since the last snapshot.
    NoChange,
    /// Bytes were appended and the line index was extended in place.
    Appended { lines_added: u64, total_lines: u64 },
    /// The path no longer holds the file we indexed (truncated or replaced):
    /// the caller must reopen it.
    Rotated,
}

impl DocFile {
    /// Open `path`, detect its encoding, build the line index, refusing files
    /// larger than `size_limit` (spec §4.1: oversized files are rejected).
    pub fn open(path: &Path, size_limit: u64) -> Result<DocFile, CoreError> {
        let mut doc = Self::open_deferred(path, size_limit)?;
        while !doc.index_step(READ_CHUNK)?.done {}
        Ok(doc)
    }

    /// Open `path` WITHOUT building the line index (Plan 37): metadata is
    /// complete, the index starts empty and fills via `index_step` — either in
    /// a background thread (GUI readonly path) or a tight loop (this `open`).
    pub fn open_deferred(path: &Path, size_limit: u64) -> Result<DocFile, CoreError> {
        Self::from_file(path, File::open(path)?, size_limit)
    }

    /// An unnamed editor surface backed by an anonymous handle. It can feed
    /// the same chunk and parser APIs, but has no path to overwrite or watch.
    pub fn draft(text: &str, size_limit: u64) -> Result<DocFile, CoreError> {
        use std::io::Write;
        if text.len() as u64 > size_limit {
            return Err(CoreError::TooLarge);
        }
        let mut file = tempfile::tempfile()?;
        file.write_all(text.as_bytes())?;
        let mut doc = Self::from_file(Path::new(""), file, size_limit)?;
        doc.set_encoding(EncodingLabel::Utf8)?;
        while !doc.index_step(READ_CHUNK)?.done {}
        Ok(doc)
    }

    pub fn is_draft(&self) -> bool {
        self.path.as_os_str().is_empty()
    }

    fn from_file(path: &Path, mut file: File, size_limit: u64) -> Result<DocFile, CoreError> {
        let meta = file.metadata()?;
        let size = meta.len();
        if size > size_limit || size > MAX_DOCUMENT_BYTES {
            return Err(CoreError::TooLarge);
        }
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);

        // Detect from the leading window (spec §5.2: first up-to-64KB).
        let head = read_at(&mut file, 0, size.min(64 * 1024) as usize)?;
        let label = encoding::detect(&head);
        // Record the dominant line-ending style from the decoded leading window
        // (spec §4.4: on open we detect CRLF/LF and store it as document metadata).
        let eol_style = detect_eol(&encoding::decode_all(label, &head).text);
        let sig_len = (size.min(512) as usize).min(head.len());
        let sig = head_sig(&head[..sig_len]);
        let tail_sig = sample_tail(&mut file, size)?;

        let revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
        Ok(DocFile {
            revision,
            origin: revision,
            file,
            path: path.to_path_buf(),
            index: LineIndex::empty(),
            label,
            explicit_encoding: false,
            bom_len: encoding::leading_bom_len(label, &head),
            eol_style,
            mtime,
            size,
            head_sig: sig,
            head_len: sig_len,
            tail_sig,
            indexed_content: (size <= super::MAX_TEXT_BYTES && !path.as_os_str().is_empty())
                .then(Box::default),
            cache: VecDeque::new(),
            cache_bytes: 0,
            indexed_bytes: 0,
            index_done: size == 0, // an empty file needs no indexing
            u16_carry: None,
        })
    }

    /// Index the next READ_CHUNK-sized span; call repeatedly until `done`.
    /// Holds no locks of its own — the shell locks the doc per step so GUI
    /// chunk requests interleave with background indexing (Plan 37).
    pub fn index_step(&mut self, chunk_size: u64) -> Result<IndexStep, CoreError> {
        if !self.index_done {
            let off = self.indexed_bytes;
            let end = self.size.min(off + chunk_size.clamp(1, READ_CHUNK));
            let previous = self.line_count();
            extend_from_file(
                &mut self.file, self.label, &mut self.index, &mut self.u16_carry,
                off..end, READ_CHUNK, &mut |_, bytes| {
                    if let Some(hash) = &mut self.indexed_content {
                        hash.update(bytes);
                    }
                },
            )?;
            self.indexed_bytes = end;
            self.index_done = end == self.size;
            self.invalidate_tail(previous);
        }
        Ok(IndexStep {
            indexed_bytes: self.indexed_bytes,
            indexed_lines: self.index.line_count() as u64,
            done: self.index_done,
        })
    }

    /// Bytes scanned so far / whether the index covers the whole file.
    pub fn indexed_bytes(&self) -> u64 {
        self.indexed_bytes
    }
    pub fn index_done(&self) -> bool {
        self.index_done
    }

    /// Process-local identity of this disk snapshot, renewed on reopen or append.
    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn encoding(&self) -> EncodingLabel {
        self.label
    }
    /// Actual file prefix length. UTF-16 logs can be supplied without a BOM.
    pub fn bom_len(&self) -> usize {
        self.bom_len
    }
    /// Partial indexing is never proof that the unread suffix is unchanged.
    pub(super) fn indexed_digest(&self) -> Option<[u8; 32]> {
        if !self.index_done {
            return None;
        }
        let state = self.indexed_content.as_deref()?;
        Some(state.clone().finalize().into())
    }

    pub fn record_prefix(&self) -> super::RecordPrefix {
        super::RecordPrefix {
            origin: self.origin,
            revision: self.revision,
            size: self.size,
            records: self.record_count() as u64,
            head: self.head_sig.to_le_bytes(),
            tail: self.tail_sig.map(u64::to_le_bytes),
            digest: self.indexed_digest(),
        }
    }

    pub(crate) fn matches_source(
        &self,
        handle: &same_file::Handle,
        head: u64,
        tail: Option<u64>,
    ) -> std::io::Result<bool> {
        Ok(self.head_sig == head && self.tail_sig == tail
            && &same_file::Handle::from_file(self.file.try_clone()?)? == handle)
    }
    /// Dominant line-ending style detected on open (spec §4.4).
    pub fn eol_style(&self) -> EolStyle {
        self.eol_style
    }
    pub fn line_count(&self) -> usize {
        self.index.line_count()
    }
    /// Indexed records, excluding the editor's empty last line at EOF.
    pub fn record_count(&self) -> usize {
        let empty_last = self.index.file_size() == self.bom_len as u64
            || self.index.offsets().next_back() == Some(self.index.file_size());
        self.line_count() - usize::from(empty_last)
    }
    pub fn size(&self) -> u64 {
        self.size
    }
    pub fn mtime(&self) -> SystemTime {
        self.mtime
    }
    /// `(size, mtime)` snapshot for external-modification / conflict checks.
    pub fn disk_meta(&self) -> (u64, SystemTime) {
        (self.size, self.mtime)
    }

    pub fn tail_probe(&self) -> std::io::Result<TailProbe> {
        Ok(TailProbe {
            path: self.path.clone(),
            original: self.file.try_clone()?,
            loaded: self.disk_meta(),
        })
    }

    /// Tail poll: cheaply detect "unchanged / appended / replaced". On append the
    /// line index is extended in place (only the new bytes are scanned) and the
    /// `(size, mtime)` snapshot is refreshed so the external watcher does not
    /// re-report the same growth.
    pub fn try_append(&mut self) -> Result<AppendOutcome, CoreError> {
        // A half-built index must not be extended by tail growth (Plan 37):
        // the background loop finishes first; polls before that are no-ops.
        if !self.index_done {
            return Ok(AppendOutcome::NoChange);
        }
        // Probe through the PATH, not our old handle: after `mv new log` the old
        // handle still points at the discarded inode. Rebinding on append keeps
        // the index and the handle on the same file.
        let mut probe = File::open(&self.path)?;
        let meta = probe.metadata()?;
        let new_size = meta.len();
        if new_size < self.size {
            return Ok(AppendOutcome::Rotated);
        }
        if new_size > MAX_DOCUMENT_BYTES {
            return Err(CoreError::TooLarge);
        }
        let changed = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if same_file::Handle::from_file(self.file.try_clone()?)?
            != same_file::Handle::from_file(probe.try_clone()?)?
        {
            return Ok(AppendOutcome::Rotated);
        }
        // Compare only the *old* prefix, then enlarge it for the next poll.
        // The first write may contain only part of a BOM or one byte
        // of a multi-byte character. Revisit the original guess only while
        // there is no completed row, no BOM, and no explicit user choice.
        let detect = new_size > self.size && self.size < 512 && self.line_count() == 1
            && !self.explicit_encoding && self.bom_len == 0
            && !matches!(self.label, EncodingLabel::Utf16Le | EncodingLabel::Utf16Be);
        let sample = read_at(&mut probe, 0, new_size.min(if detect { 64 * 1024 } else { 512 }) as usize)?;
        let head = &sample[..sample.len().min(512)];
        if head.len() < self.head_len || head_sig(&head[..self.head_len]) != self.head_sig
            || sample_tail(&mut probe, self.size)? != self.tail_sig
        {
            return Ok(AppendOutcome::Rotated);
        }
        if new_size == self.size {
            // Closing a long-running writer may finalize a timestamp after we
            // already followed its last write. Retain the view iff we can
            // verify the full contents; a timestamp alone is not sufficient.
            if let Some(digest) = self.indexed_digest() {
                if file_digest(&probe, self.size)? != digest {
                    return Ok(AppendOutcome::Rotated);
                }
                self.mtime = changed;
            } else if changed != self.mtime {
                return Ok(AppendOutcome::Rotated);
            }
            return Ok(AppendOutcome::NoChange);
        }
        let tail_sig = sample_tail(&mut probe, new_size)?;
        let before = self.line_count();
        let label = if detect { encoding::detect_growing(&sample) } else { self.label };
        let rebuild = self.needs_reindex(label);
        let mut replacement = rebuild.then(LineIndex::empty);
        let offset = if rebuild { 0 } else { self.size };
        let mut carry = if rebuild { None } else { self.u16_carry };
        // Keep both the index and its digest at the old version on short reads.
        let mut content = if new_size <= super::MAX_TEXT_BYTES {
            if rebuild { Some(Box::default()) } else { self.indexed_content.clone() }
        } else {
            None
        };
        if let Err(e) = extend_from_file(
            &mut probe, label, replacement.as_mut().unwrap_or(&mut self.index), &mut carry,
            offset..new_size, READ_CHUNK, &mut |_, bytes| {
                if let Some(hash) = &mut content {
                    hash.update(bytes);
                }
            },
        ) {
            if !rebuild {
                self.index.rollback_append(before, self.size);
            }
            if matches!(&e, CoreError::Io(err) if err.kind() == std::io::ErrorKind::UnexpectedEof) {
                return Ok(AppendOutcome::Rotated);
            }
            return Err(e);
        }
        if let Some(index) = replacement {
            self.index = index;
        }
        let revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
        if label != self.label || self.bom_len != encoding::leading_bom_len(label, head) {
            self.origin = revision;
        }
        self.label = label;
        self.invalidate_tail(before);
        self.file = probe;
        self.revision = revision;
        self.size = new_size;
        self.indexed_bytes = new_size;
        self.indexed_content = content;
        self.u16_carry = carry;
        self.mtime = changed;
        if self.head_len < 512 {
            self.eol_style = detect_eol(&encoding::decode_all(self.label, &sample).text);
        }
        self.bom_len = encoding::leading_bom_len(self.label, head);
        self.head_len = head.len();
        self.head_sig = head_sig(head);
        self.tail_sig = tail_sig;
        Ok(AppendOutcome::Appended {
            lines_added: (self.index.line_count() - before) as u64,
            total_lines: self.index.line_count() as u64,
        })
    }

    // --- crate-internal surface for the search scanner (crate::search) ---

    /// Read up to `len` raw bytes at absolute offset `pos` (short read at EOF).
    /// Search and export both use this without building display chunks.
    pub(crate) fn read_window(&mut self, pos: u64, len: usize) -> Result<Vec<u8>, CoreError> {
        read_at(&mut self.file, pos, len)
    }
    /// Raw byte range `[start, end)` of line `n`, including its terminator.
    pub(crate) fn line_byte_range(&self, n: usize) -> Option<(u64, u64)> {
        self.index.line_range(n)
    }

    /// A cached window ending on the previous last line may contain a partial
    /// multi-byte character or a trailing empty line. Earlier windows are valid.
    fn invalidate_tail(&mut self, previous_lines: usize) {
        self.cache.retain(|(key, chunk)| {
            let first = key >> 32;
            let count = key & u32::MAX as u64;
            if first + count >= previous_lines as u64 {
                self.cache_bytes = self.cache_bytes.saturating_sub(chunk_size(chunk));
                false
            } else {
                true
            }
        });
    }

    /// Changing between two ASCII-compatible codecs never moves LF bytes.
    pub fn needs_reindex(&self, label: EncodingLabel) -> bool {
        let wide = |enc| matches!(enc, EncodingLabel::Utf16Le | EncodingLabel::Utf16Be);
        self.label != label && (wide(self.label) || wide(label))
    }

    /// Rebuild the indexed prefix when the representation of LF changes.
    /// Keep the old label and offsets if a read fails halfway through.
    pub fn set_encoding(&mut self, label: EncodingLabel) -> Result<(), CoreError> {
        if self.label == label {
            self.explicit_encoding = true;
            return Ok(());
        }
        let mut head = vec![0; self.size.min(64 * 1024) as usize];
        read_exact_at(&mut self.file, 0, &mut head)?;
        if self.needs_reindex(label) {
            let mut index = LineIndex::empty();
            let mut carry = None;
            extend_from_file(
                &mut self.file, label, &mut index, &mut carry, 0..self.indexed_bytes,
                READ_CHUNK, &mut |_, _| {},
            )?;
            self.index = index;
            self.u16_carry = carry;
        }
        self.eol_style = detect_eol(&encoding::decode_all(label, &head).text);
        self.bom_len = encoding::leading_bom_len(label, &head);
        self.origin = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
        self.label = label;
        self.explicit_encoding = true;
        self.cache.clear();
        self.cache_bytes = 0;
        Ok(())
    }

    /// Explicit codecs are applied before the first index step, avoiding a
    /// second full scan for logs that lack a BOM.
    pub fn open_with_encoding(
        path: &Path, size_limit: u64, encoding: EncodingLabel,
    ) -> Result<DocFile, CoreError> {
        let mut doc = Self::open_deferred(path, size_limit)?;
        doc.set_encoding(encoding)?;
        while !doc.index_step(READ_CHUNK)?.done {}
        Ok(doc)
    }

    /// A save replaces the file handle. Refresh the entire index state,
    /// including the tail fingerprint, carry and progress counters.
    pub(crate) fn reload_after_save(&mut self, encoding: EncodingLabel) -> Result<(), CoreError> {
        *self = Self::open_with_encoding(&self.path, MAX_DOCUMENT_BYTES, encoding)?;
        Ok(())
    }

    /// Decode lines `[line_start, line_start + line_count)` into a [`Chunk`],
    /// serving from the LRU when possible.
    pub fn chunk_at(&mut self, line_start: usize, line_count: usize) -> Result<Chunk, CoreError> {
        if line_start >= self.index.line_count() {
            return Err(CoreError::LineOutOfRange);
        }
        let count = line_count.min(self.index.line_count() - line_start);
        // A zero-line window is legal (empty viewport): hand back an empty
        // chunk instead of underflowing `line_start + count - 1` below.
        if count == 0 {
            return Ok(Chunk {
                start_line: line_start,
                text: String::new(),
                invalid_count: 0,
                char_map: CharMap::from_lines(line_start as u32, self.label, Vec::new()),
            });
        }
        let key = ((line_start as u64) << 32) | (count as u64);

        if let Some(pos) = self.cache.iter().position(|(k, _)| *k == key) {
            // MRU move-to-back, then hand back a copy.
            let entry = self.cache.remove(pos).expect("position from iter");
            let chunk = entry.1.clone();
            self.cache.push_back((key, chunk.clone()));
            return Ok(chunk);
        }

        let (ls, _) = self
            .index
            .line_range(line_start)
            .ok_or(CoreError::LineOutOfRange)?;
        let (_, le) = self
            .index
            .line_range(line_start + count - 1)
            .ok_or(CoreError::LineOutOfRange)?;
        // This API materializes a complete decoded chunk and character map.
        // Very long log records use the bounded display/streaming APIs.
        if le - ls > super::MAX_TEXT_BYTES {
            return Err(CoreError::TooLarge);
        }
        let want = (le - ls) as usize;
        let bytes = read_at(&mut self.file, ls, want)?;
        if bytes.len() != want {
            // The file shrank (rotation / external truncation) since indexing:
            // surface it as an error rather than slicing out of range.
            return Err(CoreError::Io(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "file shrank during read",
            )));
        }
        let chunk = build_chunk(&bytes, ls, &self.index, self.label, line_start, count);

        self.cache_bytes += chunk_size(&chunk);
        self.cache.push_back((key, chunk.clone()));
        while self.cache_bytes > CACHE_LIMIT_BYTES {
            if let Some((_, evicted)) = self.cache.pop_front() {
                self.cache_bytes = self.cache_bytes.saturating_sub(chunk_size(&evicted));
            } else {
                break;
            }
        }
        Ok(chunk)
    }
}

/// Build the index in bounded windows for every codec. The progress callback
/// receives the total number of raw bytes consumed, including a pending byte.
pub fn build_index_with_progress(
    file: &mut File,
    size: u64,
    label: EncodingLabel,
    chunk_size: u64,
    on_progress: &mut dyn FnMut(u64),
) -> Result<LineIndex, CoreError> {
    let mut index = LineIndex::empty();
    extend_from_file(
        file, label, &mut index, &mut None, 0..size, chunk_size,
        &mut |offset, _| on_progress(offset),
    )?;
    Ok(index)
}

fn extend_from_file(
    file: &mut File,
    label: EncodingLabel,
    index: &mut LineIndex,
    carry: &mut Option<u8>,
    range: std::ops::Range<u64>,
    chunk_size: u64,
    on_chunk: &mut dyn FnMut(u64, &[u8]),
) -> Result<(), CoreError> {
    if range.end > MAX_DOCUMENT_BYTES {
        return Err(CoreError::TooLarge);
    }
    let mut off = range.start;
    let step = chunk_size.clamp(1, READ_CHUNK).min(range.end - off);
    let mut buf = vec![0u8; step as usize];
    while off < range.end {
        let want = (range.end - off).min(step) as usize;
        let bytes = &mut buf[..want];
        read_exact_at(file, off, bytes)?;
        match label {
            EncodingLabel::Utf16Le | EncodingLabel::Utf16Be => {
                let base = off - u64::from(carry.is_some());
                index.extend_u16(bytes, base, 10, label == EncodingLabel::Utf16Le, carry)?;
            }
            _ => index.extend(bytes, off)?,
        }
        off += want as u64;
        on_chunk(off, bytes);
    }
    index.set_file_size(off);
    Ok(())
}

fn read_exact_at(file: &mut File, off: u64, buf: &mut [u8]) -> Result<(), CoreError> {
    file.seek(SeekFrom::Start(off))?;
    file.read_exact(buf)?;
    Ok(())
}

/// Stream a new cursor in the same raw byte domain as the editor index.
/// Never use a clone of the live editor handle here, as it shares its offset.
pub(super) fn file_digest(file: &File, len: u64) -> std::io::Result<[u8; 32]> {
    file_digest_while(file, len, || true)
}

pub(super) fn file_digest_while(
    mut file: &File,
    len: u64,
    mut running: impl FnMut() -> bool,
) -> std::io::Result<[u8; 32]> {
    let mut hash = Sha256::new();
    file.rewind()?;
    let mut buffer = vec![0; len.min(128 * 1024) as usize];
    let mut left = len;
    while left > 0 {
        if !running() {
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        let count = left.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..count])?;
        hash.update(&buffer[..count]);
        left -= count as u64;
    }
    Ok(hash.finalize().into())
}

pub(super) fn sample_tail(file: &mut File, size: u64) -> Result<Option<u64>, CoreError> {
    if size <= 512 {
        return Ok(None);
    }
    let mut buf = [0u8; 512];
    read_exact_at(file, size - 512, &mut buf)?;
    Ok(Some(head_sig(&buf)))
}

/// Pre-open validation for the IPC `doc_open` (spec §9): existence, directory,
/// permission and size limit, each returning its own `OpenReject` reason so the
/// app can surface a precise error code rather than a generic io failure. Pure
/// — it only stats the path and opens no handle. `size_limit` is the caller's
/// cap; genuine read failures still surface later through `DocFile::open`.
pub fn validate_open_path(path: &Path, size_limit: u64) -> Result<(), OpenReject> {
    let meta = path.metadata().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => OpenReject::NotFound,
        std::io::ErrorKind::PermissionDenied => OpenReject::PermissionDenied,
        _ => OpenReject::NotFound,
    })?;
    if meta.is_dir() {
        return Err(OpenReject::IsDirectory);
    }
    if meta.len() > size_limit {
        return Err(OpenReject::TooLarge(meta.len(), size_limit));
    }
    Ok(())
}

/// FNV-1a64 over the first up-to-512 bytes (rotation fingerprint).
pub(super) fn head_sig(head: &[u8]) -> u64 {
    let n = head.len().min(512);
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in &head[..n] {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// Read exactly `len` bytes (or to EOF) starting at `pos` without disturbing
/// the caller's cursor more than needed. `seek` + `read` loop; serialization is
/// the caller's responsibility (`DocFile` holds a single handle).
fn read_at(file: &mut File, pos: u64, len: usize) -> Result<Vec<u8>, CoreError> {
    let mut out = vec![0u8; len];
    let n = read_into(file, pos, &mut out)?;
    out.truncate(n);
    Ok(out)
}

fn read_into(file: &mut File, pos: u64, buf: &mut [u8]) -> Result<usize, CoreError> {
    file.seek(SeekFrom::Start(pos))?;
    let mut filled = 0usize;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(filled)
}

#[cfg(test)]
mod ipc_logic_tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static SEQ: AtomicUsize = AtomicUsize::new(0);

    fn tmpdir(tag: &str) -> PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!(
            "lumelog-open-{}-{}-{}",
            tag,
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn validate_open_path_ok_under_limit() {
        let dir = tmpdir("ok");
        let f = dir.join("a.log");
        fs::write(&f, b"line1\nline2\n").unwrap();
        assert_eq!(validate_open_path(&f, 1024), Ok(()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn validate_open_path_not_found() {
        let dir = tmpdir("nf");
        let missing = dir.join("nope.log");
        assert_eq!(validate_open_path(&missing, 1024), Err(OpenReject::NotFound));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn validate_open_path_is_directory() {
        let dir = tmpdir("dir");
        assert_eq!(validate_open_path(&dir, 1024), Err(OpenReject::IsDirectory));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn validate_open_path_too_large_reports_sizes() {
        let dir = tmpdir("big");
        let f = dir.join("a.log");
        fs::write(&f, b"0123456789").unwrap(); // 10 bytes
        assert_eq!(validate_open_path(&f, 4), Err(OpenReject::TooLarge(10, 4)));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn build_index_with_progress_matches_whole_and_reports_monotonically() {
        let dir = tmpdir("prog");
        let f = dir.join("log");
        let mut text = String::new();
        for i in 0..1000 {
            text.push_str(&format!("line {i} payload-{:0>4}\n", i % 7));
        }
        fs::write(&f, text.as_bytes()).unwrap();
        let size = text.len() as u64;
        let mut file = fs::File::open(&f).unwrap();

        let mut progress: Vec<u64> = Vec::new();
        let idx = build_index_with_progress(
            &mut file,
            size,
            EncodingLabel::Utf8,
            128, // tiny chunk => many progress steps
            &mut |b| progress.push(b),
        )
        .unwrap();

        // Parity with the whole-buffer builder (same offsets / line count).
        let whole = crate::doc::line_index::build(text.as_bytes()).unwrap();
        assert!(idx.offsets().eq(whole.offsets()));
        assert_eq!(idx.line_count(), whole.line_count());

        // Strictly increasing, terminates exactly at EOF size, more than one step.
        assert!(
            progress.windows(2).all(|w| w[0] < w[1]),
            "progress not monotonic: {progress:?}"
        );
        assert_eq!(*progress.last().unwrap(), size);
        assert!(progress.len() > 1, "expected multiple steps: {progress:?}");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn build_index_with_progress_single_report_for_tiny_file() {
        let dir = tmpdir("one");
        let f = dir.join("log");
        fs::write(&f, b"only one line\n").unwrap();
        let size = fs::metadata(&f).unwrap().len();
        let mut file = fs::File::open(&f).unwrap();
        let mut progress: Vec<u64> = Vec::new();
        build_index_with_progress(
            &mut file,
            size,
            EncodingLabel::Utf8,
            READ_CHUNK,
            &mut |b| progress.push(b),
        )
        .unwrap();
        assert_eq!(progress, vec![size]); // one chunk => exactly one report at EOF
        fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod append_tests {
    use super::*;
    use std::fs;
    use std::io::Write as _;

    fn setup(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lumelog-append-{name}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("log.txt");
        fs::write(&p, bytes).unwrap();
        p
    }

    fn append(p: &std::path::Path, bytes: &[u8]) {
        let mut f = fs::OpenOptions::new().append(true).open(p).unwrap();
        f.write_all(bytes).unwrap();
        f.flush().unwrap();
    }

    #[test]
    fn tail_refreshes_cached_partial_line_without_an_extra_newline() {
        let p = setup("tail-cache", b"one\npar");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        assert_eq!(doc.chunk_at(1, 1).unwrap().text, "par");
        assert_eq!(doc.chunk_at(0, 2).unwrap().text, "one\npar");
        append(&p, b"tial");
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::Appended { lines_added: 0, total_lines: 2 });
        assert_eq!(doc.chunk_at(1, 1).unwrap().text, "partial");
        assert_eq!(doc.chunk_at(0, 2).unwrap().text, "one\npartial");
        assert_eq!(doc.indexed_bytes(), doc.size());
        append(&p, b"\r\nnew");
        doc.try_append().unwrap();
        assert_eq!(doc.chunk_at(1, 1).unwrap().text, "partial\r\n");
        assert_eq!(doc.chunk_at(2, 1).unwrap().text, "new");
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn split_boms_are_redetected_without_losing_the_prefix_or_its_digest() {
        for label in [EncodingLabel::Utf16Le, EncodingLabel::Utf16Be, EncodingLabel::Utf8Bom] {
            let bytes = encoding::encode_all(label, "🚗 ERROR\r\n下一行\n").bytes;
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("split.log");
            for start in 0..encoding::bom_len(label) {
                fs::write(&path, &bytes[..start]).unwrap();
                let mut doc = DocFile::open(&path, 1024).unwrap();
                for byte in &bytes[start..] {
                    append(&path, &[*byte]);
                    assert!(matches!(doc.try_append().unwrap(), AppendOutcome::Appended { .. }));
                    let _ = doc.chunk_at(0, doc.line_count()).unwrap();
                }
                let fresh = DocFile::open(&path, 1024).unwrap();
                assert_eq!(doc.encoding(), label);
                assert_eq!(doc.index, fresh.index);
                assert_eq!(doc.bom_len(), encoding::bom_len(label));
                assert_eq!(doc.indexed_digest(), fresh.indexed_digest());
                assert_eq!(doc.try_append().unwrap(), AppendOutcome::NoChange);
                assert_eq!(doc.chunk_at(0, 3).unwrap().text, "🚗 ERROR\r\n下一行\n");
            }
        }
    }

    #[test]
    fn partial_unmarked_utf16_rebuilds_before_an_odd_byte_looks_like_a_newline() {
        for label in [EncodingLabel::Utf16Le, EncodingLabel::Utf16Be] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("without-bom.log");
            let bytes = &encoding::encode_all(label, "ERROR\n下一行\r\n").bytes[2..];
            fs::write(&path, &bytes[..1]).unwrap();
            let mut doc = DocFile::open(&path, 1024).unwrap();
            append(&path, &bytes[1..11]);
            doc.try_append().unwrap();
            assert_eq!(doc.encoding(), label);
            assert_eq!(doc.line_count(), 1);
            append(&path, &bytes[11..]);
            doc.try_append().unwrap();
            assert_eq!(doc.line_count(), 3);
            assert_eq!(doc.chunk_at(0, 3).unwrap().text, "ERROR\n下一行\r\n");
        }
    }

    #[test]
    fn manual_codec_even_when_unchanged_and_completed_rows_prevent_automatic_reinterpretation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("manual.log");
        for label in [EncodingLabel::Utf8, EncodingLabel::Gbk] {
            fs::write(&path, []).unwrap();
            let mut doc = DocFile::open_with_encoding(&path, 1024, label).unwrap();
            append(&path, b"\xff");
            doc.try_append().unwrap();
            append(&path, b"\xfeA\0\n\0");
            doc.try_append().unwrap();
            assert_eq!(doc.encoding(), label);
            assert_eq!(doc.bom_len(), 0);
        }
        fs::write(&path, b"ok\n").unwrap();
        let mut doc = DocFile::open(&path, 1024).unwrap();
        append(&path, b"\xff\xfeE\0R\0R\0O\0R\0\n\0");
        doc.try_append().unwrap();
        assert_eq!(doc.encoding(), EncodingLabel::Utf8);
    }

    #[test]
    fn append_utf16_one_byte_at_a_time_matches_reopening_both_orders() {
        for label in [EncodingLabel::Utf16Le, EncodingLabel::Utf16Be] {
            let bytes = encoding::encode_all(label, "上车\r\nA🚌\n末行").bytes;
            let p = setup("utf16-byte", &bytes[..3]);
            let mut doc = DocFile::open(&p, 1 << 20).unwrap();
            for (i, byte) in bytes[3..].iter().enumerate() {
                let _ = doc.chunk_at(0, doc.line_count()).unwrap();
                append(&p, &[*byte]);
                doc.try_append().unwrap();
                let mut fresh = DocFile::open(&p, 1 << 20).unwrap();
                assert_eq!(doc.index, fresh.index, "label={label:?} byte={i}");
                assert_eq!(doc.chunk_at(0, doc.line_count()).unwrap().text,
                           fresh.chunk_at(0, fresh.line_count()).unwrap().text);
                assert_eq!(doc.indexed_bytes(), doc.size());
            }
            assert_eq!(doc.chunk_at(0, 3).unwrap().text, "上车\r\nA🚌\n末行");
            fs::remove_dir_all(p.parent().unwrap()).ok();
        }
    }

    #[test]
    fn initially_empty_log_remembers_its_first_bytes_and_detects_overwrite() {
        let p = setup("empty-growth", b"");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        append(&p, b"first\n");
        doc.try_append().unwrap();
        fs::write(&p, b"other\nmore\n").unwrap();
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::Rotated);
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn rotation_with_identical_header_and_larger_body_is_not_an_append() {
        let header = vec![b'#'; 600];
        let p = setup("rotate-headers", &header);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let other = p.with_file_name("replacement.txt");
        fs::write(&other, &header).unwrap();
        append(&other, b"\nnext\n");
        fs::remove_file(&p).unwrap();
        fs::rename(&other, &p).unwrap();
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::Rotated);
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn try_append_grows_and_chunks() {
        let p = setup("grow", b"a\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        append(&p, b"b\nc");
        let out = doc.try_append().unwrap();
        assert_eq!(
            out,
            AppendOutcome::Appended {
                lines_added: 1,
                total_lines: 3
            }
        );
        assert_eq!(doc.chunk_at(2, 1).unwrap().text, "c");
        assert_eq!(doc.disk_meta().0, fs::metadata(&p).unwrap().len());
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn try_append_checks_middle_rewrites_even_when_times_and_edges_match() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("monitor.log");
        let mut bytes = vec![b'x'; 4096];
        std::fs::write(&path, &bytes).unwrap();
        let mut doc = DocFile::open(&path, 10_000).unwrap();
        let old_time = doc.mtime();
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::NoChange);
        bytes[2048] = b'\n';
        std::fs::write(&path, &bytes).unwrap();
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(old_time).unwrap();
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::Rotated);
        assert_eq!(doc.line_count(), 1);
        assert_eq!(DocFile::open(&path, 10_000).unwrap().line_count(), 2);
    }

    #[test]
    fn tail_probe_sees_an_open_writer_and_replacement_with_identical_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("monitor.log");
        fs::write(&path, b"a\n").unwrap();
        let mut doc = DocFile::open(&path, 10_000).unwrap();
        let snapshot = doc.tail_probe().unwrap();
        assert!(!doc.tail_probe().unwrap().changed().unwrap());
        let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writer.write_all(b"b\n").unwrap();
        writer.flush().unwrap();
        assert!(snapshot.changed().unwrap());
        assert_eq!(doc.size(), 2);
        assert!(matches!(doc.try_append().unwrap(), AppendOutcome::Appended { .. }));
        assert!(!doc.tail_probe().unwrap().changed().unwrap());
        drop(writer);
        fs::rename(&path, dir.path().join("old.log")).unwrap();
        assert_eq!(doc.tail_probe().unwrap().changed().unwrap_err().kind(), std::io::ErrorKind::NotFound);
        fs::write(&path, b"x\ny\n").unwrap();
        File::options().write(true).open(&path).unwrap().set_modified(doc.mtime()).unwrap();
        assert_eq!(path.metadata().unwrap().modified().unwrap(), doc.mtime());
        assert!(doc.tail_probe().unwrap().changed().unwrap());
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::Rotated);
    }

    #[test]
    fn try_append_keeps_the_revision_when_only_the_timestamp_is_finalized() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("touch.log");
        fs::write(&path, b"one\ntwo\n").unwrap();
        let mut doc = DocFile::open(&path, 100).unwrap();
        let revision = doc.revision();
        let later = doc.mtime() + std::time::Duration::from_secs(10);
        File::options().write(true).open(&path).unwrap().set_modified(later).unwrap();
        assert!(doc.tail_probe().unwrap().changed().unwrap());
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::NoChange);
        assert_eq!(doc.revision(), revision);
        assert_eq!(doc.mtime(), path.metadata().unwrap().modified().unwrap());
        assert!(!doc.tail_probe().unwrap().changed().unwrap());
    }

    #[test]
    fn try_append_no_change() {
        let p = setup("same", b"a\nb\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::NoChange);
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn try_append_truncated_is_rotated() {
        let p = setup("trunc", b"aaa\nbbb\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        fs::write(&p, b"x\n").unwrap();
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::Rotated);
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn try_append_head_change_is_rotated() {
        let p = setup("head", b"aaaa\nbbbb\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        fs::write(&p, b"XXXX\nbbbb\n").unwrap(); // same size, different head
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::Rotated);
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn try_append_rename_growth_is_rotated() {
        let p = setup("rename", b"a\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let other = p.with_file_name("replacement.txt");
        fs::write(&other, b"x\ny\nz\n").unwrap();
        fs::remove_file(&p).unwrap(); // rotation by replace (works on Windows)
        fs::rename(&other, &p).unwrap();
        // The old handle still points at "a\n"; the probe must notice.
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::Rotated);
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }

    #[test]
    fn try_append_after_trailing_lf_extends_lines() {
        let p = setup("trail", b"a\nb\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap(); // 3 lines
        append(&p, b"c\n");
        let out = doc.try_append().unwrap();
        assert_eq!(
            out,
            AppendOutcome::Appended {
                lines_added: 1,
                total_lines: 4
            }
        );
        assert!(doc.chunk_at(2, 1).unwrap().text.starts_with('c'));
        fs::remove_dir_all(p.parent().unwrap()).ok();
    }
}

#[cfg(test)]
mod deferred_index_tests {
    use super::*;
    use std::fs;

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lumelog-deferred-{tag}-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn deferred_steps_match_synchronous_open() {
        let dir = tmpdir("parity");
        let f = dir.join("log");
        let mut text = String::new();
        for i in 0..2000 {
            text.push_str(&format!("line {i} payload-{:0>4}\n", i % 7));
        }
        fs::write(&f, text.as_bytes()).unwrap();

        let mut doc = DocFile::open_deferred(&f, 1 << 30).unwrap();
        assert!(!doc.index_done());
        let mut last = doc.index_step(128).unwrap();
        let mut prev_bytes = last.indexed_bytes;
        while !last.done {
            last = doc.index_step(128).unwrap();
            assert!(last.indexed_bytes > prev_bytes, "monotonic");
            prev_bytes = last.indexed_bytes;
        }
        assert_eq!(last.indexed_bytes as usize, text.len());
        assert!(doc.index_done());

        // Same view as a synchronous open.
        let mut whole = DocFile::open(&f, 1 << 30).unwrap();
        assert_eq!(doc.line_count(), whole.line_count());
        for line in [0, 1, 17, 1999] {
            assert_eq!(
                doc.chunk_at(line, 1).unwrap().text,
                whole.chunk_at(line, 1).unwrap().text,
                "line {line}"
            );
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn partial_index_rejects_unindexed_lines_and_tail_poll() {
        let dir = tmpdir("partial");
        let f = dir.join("log");
        let text: String = (0..5000).map(|i| format!("row {i}\n")).collect();
        fs::write(&f, text.as_bytes()).unwrap();

        let mut doc = DocFile::open_deferred(&f, 1 << 30).unwrap();
        doc.index_step(64).unwrap(); // a small prefix only
        assert!(!doc.index_done());
        assert!(doc.indexed_bytes() < text.len() as u64);

        // Lines inside the indexed prefix serve; beyond it refuse (the GUI
        // renders placeholders and never asks for them).
        let early = doc.chunk_at(0, 1).unwrap();
        assert_eq!(early.text, "row 0\n");
        assert!(matches!(
            doc.chunk_at(4000, 1),
            Err(CoreError::LineOutOfRange)
        ));
        // Tail poll on a half-built index is a no-op, not a corruption vector.
        assert_eq!(doc.try_append().unwrap(), AppendOutcome::NoChange);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn odd_steps_match_whole_utf16_offsets_progress_and_text() {
        let dir = tmpdir("both-orders");
        let p = dir.join("input");
        let text = "上海\r\n电机\n🚌\nZ\n";
        for label in [EncodingLabel::Utf16Le, EncodingLabel::Utf16Be] {
            let data = encoding::encode_all(label, text).bytes;
            fs::write(&p, &data).unwrap();
            let expected = crate::doc::line_index::build_aligned(&data, 10, label == EncodingLabel::Utf16Le).unwrap();
            for step in 1..=11 {
                let mut doc = DocFile::open_deferred(&p, 1 << 20).unwrap();
                while !doc.index_step(step).unwrap().done {
                    let _ = doc.chunk_at(0, doc.line_count()).unwrap();
                }
                assert_eq!(doc.index, expected, "label={label:?} step={step}");
                assert_eq!(doc.chunk_at(0, doc.line_count()).unwrap().text, text);
                assert_eq!(doc.chunk_at(1, 1).unwrap().text, "电机\n");
                let mut progress = Vec::new();
                let via_reader = build_index_with_progress(
                    &mut File::open(&p).unwrap(), data.len() as u64, label,
                    step, &mut |n| progress.push(n),
                ).unwrap();
                assert_eq!(via_reader, expected);
                assert_eq!(progress.len(), (data.len() as u64).div_ceil(step) as usize);
                assert_eq!(progress.last(), Some(&(data.len() as u64)));
            }
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn switching_encoding_rebuilds_only_the_indexed_prefix_then_resumes() {
        let dir = tmpdir("set-encoding");
        let p = dir.join("input");
        let label = EncodingLabel::Utf16Le;
        let text = "上上上上\r\n上海🚌\r\n末行";
        let data = encoding::encode_all(label, text).bytes;
        fs::write(&p, &data).unwrap();
        let mut doc = DocFile::open_deferred(&p, 1024).unwrap();
        doc.set_encoding(EncodingLabel::Utf8).unwrap();
        doc.index_step(13).unwrap();
        assert!(doc.line_count() > 2); // 0x0a in U+4E0A is not a UTF-16 line break
        let _ = doc.chunk_at(0, 1).unwrap();
        doc.set_encoding(label).unwrap();
        assert_eq!(doc.indexed_bytes(), 13);
        assert_eq!(doc.eol_style(), EolStyle::Crlf);
        assert_eq!(doc.line_count(), 1);
        while !doc.index_step(3).unwrap().done {}
        assert_eq!(doc.line_count(), 3);
        assert_eq!(doc.chunk_at(0, 3).unwrap().text, text);
        doc.set_encoding(EncodingLabel::Utf16Be).unwrap();
        assert_eq!(doc.line_count(), 1);
        doc.set_encoding(label).unwrap();
        assert_eq!(doc.chunk_at(1, 1).unwrap().text, "上海🚌\r\n");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn truncated_utf16_tail_is_visible_until_completed() {
        let dir = tmpdir("invalid-eof");
        let p = dir.join("input");
        fs::write(&p, [0xff, 0xfe, b'A', 0, b'B']).unwrap();
        let mut doc = DocFile::open(&p, 1024).unwrap();
        let first = doc.chunk_at(0, 1).unwrap();
        assert_eq!(first.invalid_count, 1);
        assert_eq!(first.text, "A\u{fffd}");
        use std::io::Write;
        fs::OpenOptions::new().append(true).open(&p).unwrap().write_all(&[0]).unwrap();
        doc.try_append().unwrap();
        assert_eq!(doc.chunk_at(0, 1).unwrap().text, "AB");
        assert_eq!(doc.chunk_at(0, 1).unwrap().invalid_count, 0);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn deferred_short_read_is_not_a_successful_index() {
        let dir = tmpdir("short-read");
        let p = dir.join("input");
        fs::write(&p, b"one\ntwo\n").unwrap();
        let mut doc = DocFile::open_deferred(&p, 100).unwrap();
        doc.index_step(2).unwrap();
        fs::write(&p, b"one").unwrap();
        assert!(doc.index_step(10).is_err());
        assert!(!doc.index_done());
        assert_eq!(doc.indexed_bytes(), 2);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn deferred_utf16_matches_synchronous_open() {
        let dir = tmpdir("u16");
        let f = dir.join("log");
        // UTF-16LE with an odd total byte length forces a final carry.
        let mut bytes: Vec<u8> = Vec::new();
        for i in 0..300u32 {
            for u in format!("行{i}\n").encode_utf16() {
                bytes.extend_from_slice(&u.to_le_bytes());
            }
        }
        bytes.push(0x41); // odd tail byte: 1-byte carry at EOF
        fs::write(&f, &bytes).unwrap();

        let mut doc = DocFile::open_deferred(&f, 1 << 30).unwrap();
        let mut last = doc.index_step(37).unwrap();
        while !last.done {
            last = doc.index_step(37).unwrap();
        }
        assert_eq!(last.indexed_bytes as usize, bytes.len());

        let mut whole = DocFile::open(&f, 1 << 30).unwrap();
        assert_eq!(doc.line_count(), whole.line_count());
        assert_eq!(
            doc.chunk_at(5, 2).unwrap().text,
            whole.chunk_at(5, 2).unwrap().text
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn deferred_empty_file_is_done_immediately() {
        let dir = tmpdir("empty");
        let f = dir.join("log");
        fs::write(&f, b"").unwrap();
        let mut doc = DocFile::open_deferred(&f, 1 << 30).unwrap();
        let step = doc.index_step(8 << 20).unwrap();
        assert!(step.done);
        assert_eq!(doc.line_count(), 1);
        fs::remove_dir_all(&dir).ok();
    }
}
