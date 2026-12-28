//! Compare decoded physical records. The desktop and CLI use the same
//! normalized text, alignment, original line numbers and unified output.
mod align;
mod unified;

use crate::doc::DecodedLine;
use crate::error::CoreError;
use std::io;

pub const MAX_LINES: usize = 1_000_000;
pub const MAX_BYTES: usize = 64 * 1024 * 1024;

/// Inclusive original line numbers. A missing boundary extends to that
/// edge of the file. A single number selects exactly one line.
#[derive(Debug, Clone, Copy)]
pub struct Span {
    pub first: u64,
    pub last: u64,
}

impl Span {
    pub fn parse(value: Option<&str>) -> Result<Self, &'static str> {
        const INVALID: &str = "行范围应为正整数或起始行:结束行，起始行不能大于结束行";
        let Some(value) = value else {
            return Ok(Self {
                first: 1,
                last: u64::MAX,
            });
        };
        let (a, b) = value.trim().split_once(':').unwrap_or((value, value));
        let line = |s: &str, default| {
            let s = s.trim();
            if s.is_empty() {
                return Ok(default);
            }
            s.parse::<u64>()
                .ok()
                .filter(|&n| n > 0 && n <= u32::MAX as u64)
                .ok_or(INVALID)
        };
        let first = line(a, 1)?;
        let last = line(b, u64::MAX)?;
        if first > last || (a.trim().is_empty() && b.trim().is_empty()) {
            return Err(INVALID);
        }
        Ok(Self { first, last })
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct Options {
    pub ignore_case: bool,
    /// Ignore indentation, trailing whitespace and changes to the length
    /// of whitespace runs. Do not silently turn two fields into one.
    pub ignore_space: bool,
}

/// One contiguous allocation for the UTF-8 text and four bytes per index.
/// Preserve the distinction between an empty input and a single blank line.
#[derive(Debug)]
pub struct Lines {
    first: u64,
    offsets: Vec<u32>,
    text: String,
}

impl Lines {
    pub fn new(first: u64) -> Self {
        Self {
            first,
            offsets: vec![0],
            text: String::new(),
        }
    }

    pub fn push(&mut self, line: &DecodedLine<'_>) -> Result<(), CoreError> {
        if self.first == 0 || self.first.checked_add(self.len() as u64) != Some(line.number) {
            return Err(CoreError::LineOutOfRange);
        }
        if line.invalid {
            return Err(CoreError::Encoding(format!(
                "第 {} 行包含无效编码，请先检查打开编码",
                line.number
            )));
        }
        let text = &*line.text;
        let crlf = text.strip_suffix("\r\n");
        let bytes = text.len() - usize::from(crlf.is_some());
        if self.len() >= MAX_LINES || bytes > MAX_BYTES - self.text.len() {
            return Err(CoreError::Encoding(
                "文件对比每侧限 100 万行、64 MiB 解码文本，请缩小行范围".into(),
            ));
        }
        self.text.push_str(crlf.unwrap_or(text));
        if crlf.is_some() {
            self.text.push('\n');
        }
        self.offsets.push(self.text.len() as u32);
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.offsets.len() - 1
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn first(&self) -> u64 {
        self.first
    }

    /// Zero-based relative index. Includes a trailing LF when present.
    pub fn line(&self, index: usize) -> &str {
        self.slice(index, 1)
    }

    pub fn slice(&self, start: usize, count: usize) -> &str {
        &self.text[self.offsets[start] as usize..self.offsets[start + count] as usize]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Change {
    /// Relative zero-based insertion points, including at EOF.
    pub left: usize,
    pub right: usize,
    pub old: usize,
    pub new: usize,
    /// Position in the side-by-side view, where the shorter side is padded.
    pub row: usize,
}

impl Change {
    pub fn rows(&self) -> usize {
        self.old.max(self.new)
    }
}

#[derive(Debug, Default)]
pub struct Stats {
    pub inserted: usize,
    pub deleted: usize,
    pub modified: usize,
    pub unchanged: usize,
    /// Included in unchanged. Raw text differed but the enabled rules matched.
    pub ignored: usize,
    pub rows: usize,
    pub coarse: bool,
}

#[derive(Debug)]
pub struct Comparison {
    left: Lines,
    right: Lines,
    changes: Vec<Change>,
    stats: Stats,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Row {
    pub left: Option<usize>,
    pub right: Option<usize>,
    pub change: Option<usize>,
}

fn check(running: &impl Fn() -> bool) -> Result<(), CoreError> {
    if running() {
        Ok(())
    } else {
        Err(io::Error::new(io::ErrorKind::Interrupted, "文件对比已停止").into())
    }
}

impl Comparison {
    pub fn build(
        left: Lines,
        right: Lines,
        options: Options,
        running: impl Fn() -> bool,
    ) -> Result<Self, CoreError> {
        check(&running)?;
        for (data, side) in [(&left, "左"), (&right, "右")] {
            if data.first() == 0 || data.first().checked_add(data.len() as u64).is_none() {
                return Err(CoreError::LineOutOfRange);
            }
            if data.first() > 1 && data.is_empty() {
                return Err(CoreError::Encoding(format!("{side}侧起始行超出文件范围")));
            }
        }
        let (mut changes, coarse) = align::changes(&left, &right, options, &running)?;
        let mut stats = Stats {
            coarse,
            ..Stats::default()
        };
        let mut old = 0;
        let mut new = 0;
        let count_equal =
            |x: usize, y: usize, count: usize, totals: &mut Stats| -> Result<(), CoreError> {
                totals.unchanged += count;
                totals.rows += count;
                if options.ignore_case || options.ignore_space {
                    for i in 0..count {
                        if i % 4096 == 0 {
                            check(&running)?;
                        }
                        totals.ignored += usize::from(left.line(x + i) != right.line(y + i));
                    }
                }
                Ok(())
            };
        for change in &mut changes {
            debug_assert_eq!(change.left - old, change.right - new);
            count_equal(old, new, change.left - old, &mut stats)?;
            change.row = stats.rows;
            stats.rows += change.rows();
            stats.modified += change.old.min(change.new);
            stats.inserted += change.new.saturating_sub(change.old);
            stats.deleted += change.old.saturating_sub(change.new);
            old = change.left + change.old;
            new = change.right + change.new;
        }
        debug_assert_eq!(left.len() - old, right.len() - new);
        count_equal(old, new, left.len() - old, &mut stats)?;
        check(&running)?;
        Ok(Self {
            left,
            right,
            changes,
            stats,
        })
    }

    pub fn left(&self) -> &Lines {
        &self.left
    }
    pub fn right(&self) -> &Lines {
        &self.right
    }
    pub fn stats(&self) -> &Stats {
        &self.stats
    }
    pub fn changes(&self) -> &[Change] {
        &self.changes
    }

    /// Random access without materializing a row for every identical line.
    pub fn row(&self, row: usize) -> Option<Row> {
        if row >= self.stats.rows {
            return None;
        }
        let end = self.changes.partition_point(|c| c.row <= row);
        if let Some(i) = end.checked_sub(1) {
            let change = self.changes[i];
            let offset = row - change.row;
            if offset < change.rows() {
                return Some(Row {
                    left: (offset < change.old).then_some(change.left + offset),
                    right: (offset < change.new).then_some(change.right + offset),
                    change: Some(i),
                });
            }
            let after = offset - change.rows();
            return Some(Row {
                left: Some(change.left + change.old + after),
                right: Some(change.right + change.new + after),
                change: None,
            });
        }
        Some(Row {
            left: Some(row),
            right: Some(row),
            change: None,
        })
    }
}

#[cfg(test)]
mod tests;
