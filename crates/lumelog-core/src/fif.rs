//! Recursive, line-oriented search. Paths for display are relative to the
//! selected root. Every result also carries the actual path to open.
mod matcher;
mod scope;
pub use matcher::FifMatcher;
pub use scope::Masks;

use crate::doc::{DocFile, ReadSnapshot, RecordReader, MAX_TEXT_BYTES};
use crate::encoding::{self, EncodingLabel};
use crate::error::CoreError;
pub(crate) use matcher::{LineSearch, Outcome};
use std::fs::{self, File};
use std::io::{self, Cursor, Read, Seek};
use std::path::{Path, PathBuf};

const DETECT_HEAD: usize = 64 * 1024;
const BATCH: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FifHit {
    /// Relative to the scan root, '/'-separated on every platform.
    pub path: String,
    pub absolute: String,
    pub line: u64,
    pub column: u64,
    pub length: u64,
    pub text: String,
    pub mark: [usize; 2],
    pub encoding: EncodingLabel,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FifStats {
    pub files: u64,
    pub matched_files: u64,
    pub bytes: u64,
    pub skipped: u64,
    pub hits: u64,
    pub truncated: bool,
    pub cancelled: bool,
    pub binary: u64,
    pub oversized: u64,
    pub errors: u64,
    pub invalid_files: u64,
    pub long_lines: u64,
}

#[derive(Debug, Clone)]
pub struct Options {
    pub masks: Masks,
    pub recursive: bool,
    pub hidden_dirs: bool,
    pub max_file_bytes: u64,
    /// Zero counts all matching lines without building previews.
    pub max_hits: usize,
    pub encoding: Option<EncodingLabel>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            masks: Masks::default(),
            recursive: true,
            hidden_dirs: false,
            max_file_bytes: u64::MAX,
            max_hits: 10_000,
            encoding: None,
        }
    }
}

pub enum Event<'a> {
    Hit(FifHit),
    Progress { path: &'a str, stats: FifStats },
    Issue { path: &'a str, reason: String },
}

fn looks_binary(head: &[u8], label: EncodingLabel) -> bool {
    (!matches!(label, EncodingLabel::Utf16Le | EncodingLabel::Utf16Be) && head.contains(&0))
        || head.starts_with(b"%PDF-")
        || head.starts_with(b"\x89PNG\r\n\x1a\n")
        || head.starts_with(b"PK\x03\x04")
        || head.starts_with(b"\x7fELF")
        || head.starts_with(b"\x1f\x8b\x08")
        || head.starts_with(b"\xff\xd8\xff")
}

#[cfg(windows)]
fn linked(entry: &fs::DirEntry, kind: fs::FileType) -> io::Result<bool> {
    use std::os::windows::fs::MetadataExt;
    // Windows junctions can create cycles without the symlink bit.
    Ok(kind.is_symlink() || entry.metadata()?.file_attributes() & 0x400 != 0)
}

#[cfg(not(windows))]
fn linked(_: &fs::DirEntry, kind: fs::FileType) -> io::Result<bool> {
    Ok(kind.is_symlink())
}

struct Search<'a, F, C> {
    root: PathBuf,
    matcher: &'a FifMatcher,
    options: &'a Options,
    probe_only: bool,
    stats: FifStats,
    send: F,
    cancel: C,
}

pub fn scan(
    root: &Path,
    matcher: &FifMatcher,
    options: &Options,
    send: impl FnMut(Event<'_>) -> Result<(), CoreError>,
    cancel: impl Fn() -> bool,
) -> Result<FifStats, CoreError> {
    if root.as_os_str().is_empty() || !root.is_dir() {
        return Err(CoreError::InvalidPattern(format!(
            "请选择可读取的目录：{}",
            root.display()
        )));
    }
    let root = std::path::absolute(root)?;
    let mut search = Search {
        root: root.clone(),
        probe_only: false,
        matcher,
        options,
        stats: FifStats::default(),
        send,
        cancel,
    };
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        if search.stopped() {
            break;
        }
        search.directory(&dir, &mut stack)?;
    }
    Ok(search.stats)
}

impl<F, C> Search<'_, F, C>
where
    F: FnMut(Event<'_>) -> Result<(), CoreError>,
    C: Fn() -> bool,
{
    fn stopped(&mut self) -> bool {
        self.stats.cancelled |= (self.cancel)();
        self.stats.cancelled || self.stats.truncated
    }

    fn problem(&mut self, path: &str, reason: impl ToString) -> Result<(), CoreError> {
        self.stats.skipped += 1;
        self.stats.errors += 1;
        (self.send)(Event::Issue {
            path,
            reason: reason.to_string(),
        })
    }

    fn directory(&mut self, dir: &Path, stack: &mut Vec<PathBuf>) -> Result<(), CoreError> {
        let read = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if dir == self.root => return Err(e.into()),
            Err(e) => return self.problem(&dir.to_string_lossy(), e),
        };
        let mut entries = Vec::new();
        for entry in read {
            if self.stopped() {
                return Ok(());
            }
            match entry {
                Ok(e) => entries.push(e),
                Err(e) => self.problem(&dir.to_string_lossy(), e)?,
            }
        }
        entries.sort_by_cached_key(fs::DirEntry::file_name);
        let old = stack.len();
        for entry in entries {
            if self.stopped() {
                break;
            }
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                self.problem(&path.to_string_lossy(), "文件名无法表示为 Unicode")?;
                continue;
            };
            let kind = match entry.file_type().and_then(|k| Ok((k, linked(&entry, k)?))) {
                Ok((_, true)) => continue,
                Ok((k, false)) => k,
                Err(e) => {
                    self.problem(&path.to_string_lossy(), e)?;
                    continue;
                }
            };
            let rel = path.strip_prefix(&self.root).unwrap_or(&path);
            let Some(relative) = rel.to_str() else {
                self.problem(&path.to_string_lossy(), "路径无法表示为 Unicode")?;
                continue;
            };
            #[cfg(windows)]
            let relative_path = relative.replace('\\', "/");
            #[cfg(windows)]
            let relative = &relative_path;
            let opts = self.options;
            if opts.masks.excluded(name, relative, kind.is_dir()) {
                continue;
            }
            if kind.is_dir() {
                if opts.recursive
                    && !matches!(name, ".git" | "target" | "node_modules")
                    && (opts.hidden_dirs || !name.starts_with('.'))
                {
                    stack.push(path);
                }
                continue;
            }
            if !kind.is_file() || !opts.masks.included(name, relative) {
                continue;
            }
            (self.send)(Event::Progress {
                path: relative,
                stats: self.stats,
            })?;
            self.file(&path, relative)?;
        }
        // A depth-first, stable order makes capped and repeated runs predictable.
        stack[old..].reverse();
        Ok(())
    }

    fn file(&mut self, path: &Path, relative: &str) -> Result<(), CoreError> {
        let opts = self.options;
        let open = || -> io::Result<_> {
            let mut file = File::open(path)?;
            let size = file.metadata()?.len();
            if size > opts.max_file_bytes {
                return Ok(None);
            }
            let mut head = vec![0; size.min(DETECT_HEAD as u64) as usize];
            file.read_exact(&mut head)?;
            Ok(Some((file, size, head)))
        };
        let (file, size, head) = match open() {
            Ok(Some(v)) => v,
            Ok(None) => {
                self.stats.skipped += 1;
                self.stats.oversized += 1;
                return Ok(());
            }
            Err(e) => return self.problem(relative, e),
        };
        let label = opts.encoding.unwrap_or_else(|| encoding::detect(&head));
        if looks_binary(&head, label) {
            self.stats.skipped += 1;
            self.stats.binary += 1;
            return Ok(());
        }
        let bom = encoding::leading_bom_len(label, &head);
        let reader = match RecordReader::new(file, size, label, bom, MAX_TEXT_BYTES as usize) {
            Ok(r) => r,
            Err(e) => return self.problem(relative, e),
        };
        self.records(reader, relative, &path.to_string_lossy(), label, bom)
    }

    fn records<R: Read + Seek>(
        &mut self,
        mut reader: RecordReader<R>,
        relative: &str,
        absolute: &str,
        label: EncodingLabel,
        bom: usize,
    ) -> Result<(), CoreError> {
        let opts = self.options;
        self.stats.files += 1;
        let previous = self.stats.bytes;
        self.stats.bytes += bom as u64;
        let mut next = 1024 * 1024;
        let mut matched = false;
        let mut search =
            LineSearch::new(self.matcher, label, self.probe_only || opts.max_hits == 0);
        while !self.stopped() {
            let part = match reader.next_fragment() {
                Ok(Some(p)) => p,
                Ok(None) => break,
                Err(e) => {
                    self.problem(relative, e)?;
                    break;
                }
            };
            self.stats.bytes = previous + part.end;
            if part.end >= next {
                (self.send)(Event::Progress {
                    path: relative,
                    stats: self.stats,
                })?;
                next = part.end.saturating_add(1024 * 1024);
            }
            match search.push(part.bytes, part.complete)? {
                Outcome::Pending | Outcome::Miss => {}
                Outcome::TooLong => {
                    self.stats.long_lines += 1;
                    (self.send)(Event::Issue {
                        path: relative,
                        reason: format!(
                            "第 {} 行超过 200 MiB，已跳过该行。可改用字面量查找",
                            part.number
                        ),
                    })?;
                }
                Outcome::Hit(hit) => {
                    if self.probe_only
                        || (opts.max_hits != 0 && self.stats.hits >= opts.max_hits as u64)
                    {
                        self.stats.truncated = true;
                        break;
                    }
                    self.stats.hits += 1;
                    if !matched {
                        self.stats.matched_files += 1;
                        matched = true;
                    }
                    if opts.max_hits != 0 {
                        (self.send)(Event::Hit(FifHit {
                            path: relative.to_owned(),
                            absolute: absolute.to_owned(),
                            line: part.number,
                            column: hit.column,
                            length: hit.length,
                            text: hit.text,
                            mark: hit.mark,
                            encoding: label,
                        }))?;
                    }
                }
            }
        }
        if search.invalid {
            self.stats.invalid_files += 1;
        }
        Ok(())
    }
}

/// A single open document. The caller drops the document lock as soon as
/// the cursor has been captured. The editor snapshot is already decoded.
pub enum OpenDocument {
    Editor(String),
    File(Box<ReadSnapshot>),
}

impl OpenDocument {
    pub fn capture(doc: &DocFile) -> Result<Self, CoreError> {
        Ok(Self::File(Box::new(doc.capture_source(true)?)))
    }

    /// The name is for display and file masks only. Never reopen it as a path.
    /// Consumers publish rows after the scan verifies the original prefix.
    /// If earlier tabs filled the cap, probe_only stops at the first extra
    /// match and marks the search truncated without collecting a preview.
    pub fn scan(
        self,
        name: &str,
        matcher: &FifMatcher,
        options: &Options,
        probe_only: bool,
        send: impl FnMut(Event<'_>) -> Result<(), CoreError>,
        cancel: impl Fn() -> bool,
    ) -> Result<FifStats, CoreError> {
        let mut search = Search {
            root: PathBuf::new(),
            probe_only,
            matcher,
            options,
            stats: FifStats::default(),
            send,
            cancel,
        };
        if search.stopped()
            || !options.masks.included(name, name)
            || options.masks.excluded(name, name, false)
        {
            return Ok(search.stats);
        }
        let size = match &self {
            Self::Editor(text) => text.len() as u64,
            Self::File(snapshot) => snapshot.size(),
        };
        if size > options.max_file_bytes {
            search.stats.skipped += 1;
            search.stats.oversized += 1;
            return Ok(search.stats);
        }
        let limit = MAX_TEXT_BYTES as usize;
        match self {
            Self::Editor(text) => {
                let label = EncodingLabel::Utf8;
                let reader = RecordReader::new(Cursor::new(text), size, label, 0, limit)?;
                search.records(reader, name, name, label, 0)?;
            }
            Self::File(mut source) => {
                let reader = source.records(limit)?;
                search.records(reader, name, name, source.encoding(), source.bom_len())?;
                if !search.stats.cancelled {
                    source.verify_source(true)?;
                }
            }
        }
        Ok(search.stats)
    }
}

/// Compatibility adapter for existing callers with an explicit file-size cap.
pub fn scan_dir(
    root: &Path,
    matcher: &FifMatcher,
    max_hits: usize,
    max_file_bytes: u64,
    on_batch: &mut dyn FnMut(Vec<FifHit>),
    cancelled: &dyn Fn() -> bool,
) -> FifStats {
    let options = Options {
        max_hits,
        max_file_bytes,
        ..Options::default()
    };
    let mut batch = Vec::new();
    let result = scan(
        root,
        matcher,
        &options,
        |event| {
            if let Event::Hit(hit) = event {
                batch.push(hit);
                if batch.len() >= BATCH {
                    on_batch(std::mem::take(&mut batch));
                }
            }
            Ok(())
        },
        cancelled,
    );
    if !batch.is_empty() {
        on_batch(batch);
    }
    result.unwrap_or_else(|_| FifStats {
        errors: 1,
        skipped: 1,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests;
