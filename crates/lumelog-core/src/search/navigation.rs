//! Seekable, line-oriented Find over a disk snapshot. Keep one checkpoint
//! per matching block. A page request replays one bounded block, without
//! allocating a position or a snippet for every occurrence in the file.

mod capture;
mod nearby;
pub use capture::PreparedFind;
use capture::Span;
use nearby::FindWindow;

use super::offsets::Offsets;
use crate::doc::{ReadSnapshot, MAX_TEXT_BYTES};
use crate::encoding::EncodingLabel;
use crate::error::CoreError;
use regex::{Regex, RegexBuilder};
use std::borrow::Cow;
use std::io::{Read, Seek, SeekFrom};

const BLOCK: usize = 512 * 1024;
const PAGE: u64 = 128;
const MAX_PATTERN: usize = 8192;
const MAX_CHECKPOINTS: usize = 1_048_576;

/// The UI and editor both count one-based UTF-16 columns.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Position {
    pub line: u64,
    pub column: u64,
    pub length: u64,
}

#[derive(Debug)]
pub struct Positions {
    /// Zero-based ordinal of the first returned position.
    pub first: u64,
    pub items: Vec<Position>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FindProgress {
    pub bytes: u64,
    pub total: u64,
    pub matches: u64,
    /// The first match at or below the starting line, if already seen.
    pub first: Option<Position>,
}

/// Rows, if supplied, are sorted, inclusive, zero-based source ranges.
pub struct FindPattern {
    regex: Regex,
    literal: Option<usize>,
    rows: Option<Vec<[u32; 2]>>,
}

impl FindPattern {
    pub fn new(
        pattern: &str,
        regex: bool,
        case_sensitive: bool,
        word: bool,
        rows: Option<Vec<[u32; 2]>>,
    ) -> Result<Self, CoreError> {
        if pattern.is_empty() || pattern.len() > MAX_PATTERN || pattern.contains(['\n', '\r']) {
            return Err(CoreError::InvalidPattern(
                "请输入单行查找内容，最多 8192 个 UTF-8 字节".into(),
            ));
        }
        if let Some(rows) = &rows {
            if rows.len() > 100_000
                || rows.iter().any(|r| r[0] > r[1])
                || rows.windows(2).any(|w| w[1][0] <= w[0][1])
            {
                return Err(CoreError::InvalidPattern("无效的查找行范围".into()));
            }
        }
        let mut source = if regex {
            pattern.to_owned()
        } else {
            regex::escape(pattern)
        };
        if word {
            source = format!(r"\b(?:{source})\b");
        }
        let compiled = RegexBuilder::new(&source)
            .case_insensitive(!case_sensitive)
            .build()
            .map_err(|e| CoreError::InvalidPattern(format!("正则无效：{e}")))?;
        Ok(Self {
            regex: compiled,
            // Unicode simple case folding can change byte width. Leave a
            // further scalar at the right seam for whole-word checks.
            literal: (!regex).then(|| pattern.chars().count() * 4 + 8),
            rows,
        })
    }

    fn includes(&self, line: u64) -> bool {
        let Some(rows) = self.rows.as_ref() else {
            return true;
        };
        let n = line - 1;
        let i = rows.partition_point(|r| (r[1] as u64) < n);
        rows.get(i).is_some_and(|r| r[0] as u64 <= n)
    }
}

#[derive(Debug, Clone, Copy)]
struct Cursor {
    offset: u64,
    line: u64,
    column: u64,
    /// Leading UTF-8 bytes used only to test a word boundary in a split line.
    skip: usize,
}

#[derive(Debug, Clone, Copy)]
struct Checkpoint {
    cursor: Cursor,
    first: u64,
    bytes: usize,
    /// Exclusive start-position limit in the decoded fragment. None denotes
    /// complete rows; only a very long literal-search row can be split.
    stop: Option<usize>,
}

pub struct FindIndex {
    source: ReadSnapshot,
    pattern: FindPattern,
    blocks: Vec<Checkpoint>,
    matches: u64,
    before: u64,
}

fn units(text: &str) -> u64 {
    if text.is_ascii() {
        text.len() as u64
    } else {
        text.encode_utf16().count() as u64
    }
}

fn line_ends(bytes: &[u8], label: EncodingLabel) -> impl DoubleEndedIterator<Item = usize> + '_ {
    memchr::memchr_iter(b'\n', bytes).filter_map(move |i| match label {
        EncodingLabel::Utf16Le => (i % 2 == 0 && bytes.get(i + 1) == Some(&0)).then_some(i + 2),
        EncodingLabel::Utf16Be => (i % 2 == 1 && bytes[i - 1] == 0).then_some(i + 1),
        _ => Some(i + 1),
    })
}

impl Checkpoint {
    /// Run the same matcher at indexing and paging time. The resume position
    /// always follows the last committed non-overlapping match.
    fn visit(
        &self,
        pattern: &FindPattern,
        text: &str,
        eof: bool,
        mut emit: impl FnMut(Position) -> bool,
    ) -> Result<Option<(u64, usize)>, CoreError> {
        let mut line = self.cursor.line;
        let mut column = self.cursor.column;
        let mut from = self.cursor.skip;
        let mut resume = self.stop.unwrap_or(0);
        if !text.is_char_boundary(from) || !text.is_char_boundary(resume) {
            return Err(CoreError::LineOutOfRange);
        }
        let mut rest = text;
        loop {
            let next = memchr::memchr(b'\n', rest.as_bytes());
            let row = &rest[..next.unwrap_or(rest.len())];
            let row = if self.stop.is_none() {
                row.strip_suffix('\r').unwrap_or(row)
            } else {
                row
            };
            if pattern.includes(line) {
                let mut counted = 0;
                let mut found = |hit: regex::Match<'_>| {
                    column += units(&row[counted..hit.start()]);
                    counted = hit.start();
                    emit(Position {
                        line,
                        column,
                        length: units(hit.as_str()),
                    })
                };
                if self.stop.is_some() || from > 0 {
                    // Only nonempty literals use a partial line. find_at keeps
                    // the preceding scalar visible to Unicode word assertions.
                    while let Some(hit) = pattern.regex.find_at(row, from) {
                        if self.stop.is_some_and(|stop| hit.start() >= stop) {
                            break;
                        }
                        from = hit.end();
                        if !found(hit) {
                            return Ok(None);
                        }
                        resume = resume.max(from);
                    }
                } else {
                    for hit in pattern.regex.find_iter(row) {
                        if !found(hit) {
                            return Ok(None);
                        }
                    }
                }
            }
            let Some(lf) = next else {
                break;
            };
            rest = &rest[lf + 1..];
            line += 1;
            column = 1;
            from = 0;
            // A final LF creates a real empty editor row only at actual EOF.
            if rest.is_empty() && !eof {
                break;
            }
        }
        Ok(Some((line, resume)))
    }
}

impl FindIndex {
    pub fn build(
        source: ReadSnapshot,
        pattern: FindPattern,
        start_line: u64,
        progress: impl FnMut(FindProgress) -> bool,
    ) -> Result<Option<Self>, CoreError> {
        Self::scan(
            source,
            pattern,
            start_line,
            progress,
            BLOCK,
            MAX_TEXT_BYTES as usize,
            None,
        )
    }

    pub fn len(&self) -> u64 {
        self.matches
    }
    pub fn is_empty(&self) -> bool {
        self.matches == 0
    }

    /// Forward starts at the first match on or below the starting line.
    /// Backward starts just above that line. Both directions wrap.
    pub fn initial(&self, backwards: bool) -> Option<u64> {
        let n = self.matches;
        if n == 0 {
            return None;
        }
        Some(if backwards {
            (self.before + n - 1) % n
        } else {
            self.before % n
        })
    }

    fn scan(
        mut source: ReadSnapshot,
        pattern: FindPattern,
        start_line: u64,
        mut progress: impl FnMut(FindProgress) -> bool,
        step: usize,
        max_row: usize,
        spans: Option<Vec<Span>>,
    ) -> Result<Option<Self>, CoreError> {
        let spans = spans.unwrap_or_else(|| {
            vec![Span {
                start: 0,
                end: source.size(),
                line: 1,
            }]
        });
        let total = spans.iter().map(|r| r.end - r.start).sum();
        let mut state = FindProgress {
            total,
            ..FindProgress::default()
        };
        let mut completed = 0;
        let mut before = 0;
        let mut blocks = Vec::new();
        let mut raw = Vec::with_capacity(step);
        let label = source.label;
        let codec = label.encoding();
        let utf16 = matches!(label, EncodingLabel::Utf16Le | EncodingLabel::Utf16Be);
        // Maintain UTF-16 alignment even with small test blocks.
        let step = if utf16 {
            step.next_multiple_of(2)
        } else {
            step
        };
        if !progress(state) {
            return Ok(None);
        }
        for span in spans {
            let mut cursor = Cursor {
                offset: span.start.max(source.bom_len as u64),
                line: span.line,
                column: 1,
                skip: 0,
            };
            loop {
                source.file.seek(SeekFrom::Start(cursor.offset))?;
                raw.clear();
                let remaining = span.end - cursor.offset;
                let mut stop = None;
                // No newline in a full block? A literal can be split safely. An
                // arbitrary regex needs a complete row for anchors and greediness.
                // An excluded row needs neither matching nor an unbounded read.
                let overlap = if pattern.includes(cursor.line) {
                    pattern.literal
                } else {
                    Some(8)
                };
                let text = loop {
                    let start = raw.len();
                    let end = (start + step).min(remaining.min(usize::MAX as u64) as usize);
                    raw.resize(end, 0);
                    source.file.read_exact(&mut raw[start..])?;
                    let lf = if start == 0 {
                        line_ends(&raw, label).next_back()
                    } else {
                        line_ends(&raw[start..], label).next()
                    };
                    if let Some(lf) = lf {
                        if start > 0 || end as u64 != remaining {
                            raw.truncate(start + lf);
                        }
                    } else if (end as u64) < remaining {
                        if let Some(overlap) = overlap {
                            let (text, _) = codec.decode_without_bom_handling(&raw);
                            let mut cut = text.len().saturating_sub(overlap);
                            while !text.is_char_boundary(cut) {
                                cut -= 1;
                            }
                            // Keep a whole previous scalar (including a possible
                            // Big5 decomposition), and always make forward progress.
                            if cut > cursor.skip + 8 {
                                stop = Some(cut);
                                break text;
                            }
                        }
                        if overlap.is_none() && end > max_row {
                            return Err(row_limit());
                        }
                        state.bytes = state
                            .bytes
                            .max(completed + (cursor.offset - span.start) + end as u64);
                        if !progress(state) {
                            return Ok(None);
                        }
                        continue;
                    }
                    if overlap.is_none() && raw.len() > max_row {
                        return Err(row_limit());
                    }
                    break codec.decode_without_bom_handling(&raw).0;
                };
                let marker = Checkpoint {
                    cursor,
                    bytes: raw.len(),
                    stop,
                    first: state.matches,
                };
                let done = raw.len() as u64 == remaining;
                let eof = done && span.end == source.size();
                let visited = marker.visit(&pattern, &text, eof, |hit| {
                    state.matches += 1;
                    if hit.line < start_line {
                        before += 1;
                    } else if state.first.is_none() {
                        state.first = Some(hit);
                    }
                    !state.matches.is_multiple_of(8192) || progress(state)
                })?;
                let Some((line, resume)) = visited else {
                    return Ok(None);
                };
                if marker.first < state.matches {
                    if blocks.len() >= MAX_CHECKPOINTS {
                        return Err(CoreError::TooLarge);
                    }
                    blocks.push(marker);
                }
                if done {
                    completed += span.end - span.start;
                    state.bytes = completed;
                    if !progress(state) {
                        return Ok(None);
                    }
                    break;
                }
                if stop.is_some() {
                    let left = text[..resume]
                        .char_indices()
                        .next_back()
                        .ok_or(CoreError::LineOutOfRange)?
                        .0;
                    let identity = matches!(text, Cow::Borrowed(_));
                    let edge = Offsets::new(label, &raw, &text, identity).at(left);
                    if edge.raw == 0 {
                        return Err(CoreError::LineOutOfRange);
                    }
                    cursor.offset += edge.raw as u64;
                    cursor.column += units(&text[..edge.utf8]);
                    cursor.skip = resume - edge.utf8;
                } else {
                    cursor = Cursor {
                        offset: cursor.offset + raw.len() as u64,
                        line,
                        column: 1,
                        skip: 0,
                    };
                }
                // A very small fragment may have needed a second read for lookahead.
                state.bytes = state.bytes.max(completed + (cursor.offset - span.start));
                if !progress(state) {
                    return Ok(None);
                }
                if raw.capacity() > step * 4 {
                    raw = Vec::with_capacity(step);
                }
            }
        }
        source.verify()?;
        Ok(Some(Self {
            source,
            pattern,
            blocks,
            matches: state.matches,
            before,
        }))
    }

    /// Return up to 128 consecutive matches from the block containing the
    /// requested zero-based ordinal, after validating the source on disk.
    pub fn page(&self, ordinal: u64) -> Result<Positions, CoreError> {
        if ordinal >= self.matches {
            return Err(CoreError::LineOutOfRange);
        }
        let next = self.blocks.partition_point(|b| b.first <= ordinal);
        let block = self.blocks[next - 1];
        let end = self.blocks.get(next).map_or(self.matches, |b| b.first);
        let first = block.first + (ordinal - block.first) / PAGE * PAGE;
        let count = (end - first).min(PAGE) as usize;
        self.source.with_reader(|file| {
            file.seek(SeekFrom::Start(block.cursor.offset))?;
            let mut raw = vec![0; block.bytes];
            file.read_exact(&mut raw)?;
            let text = self
                .source
                .label
                .encoding()
                .decode_without_bom_handling(&raw)
                .0;
            let eof = block.cursor.offset + raw.len() as u64 == self.source.size();
            let mut items = Vec::with_capacity(count);
            let mut at = block.first;
            block.visit(&self.pattern, &text, eof, |hit| {
                if at >= first {
                    items.push(hit);
                }
                at += 1;
                items.len() < count
            })?;
            if items.len() != count {
                return Err(CoreError::LineOutOfRange);
            }
            Ok(Positions { first, items })
        })
    }
}

fn row_limit() -> CoreError {
    CoreError::InvalidPattern("正则查找的单行上限为 200 MiB，请改用普通查找".into())
}

#[cfg(test)]
mod tests;
