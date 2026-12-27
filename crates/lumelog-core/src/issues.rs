//! Offline error and warning summaries. Group by complete decoded messages,
//! never by a shortened UI example. Bound both the key bytes and the index,
//! while continuing to count every matching record even after saturation.

mod classify;
use crate::csv::Output;
use crate::doc::{ReadSnapshot, MAX_TEXT_BYTES};
use crate::error::CoreError;
use crate::filter::LineFilter;
pub use classify::{classify, Candidate};
use std::cmp::Reverse;
use std::collections::HashMap;
use std::io::Write;

pub const MAX_GROUPS: usize = 20_000;
const KEY_BUDGET: usize = 16 * 1024 * 1024;
const MAX_KEY_BYTES: usize = 16 * 1024;
const EXCERPT: usize = 768;
const EXAMPLES: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Warn,
    Error,
    Fatal,
}
impl Level {
    pub fn label(self) -> &'static str {
        match self {
            Self::Warn => "warn",
            Self::Error => "error",
            Self::Fatal => "fatal",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grouping {
    /// The decoded record body, excluding its line ending.
    Exact,
    /// Ignore a leading timestamp and surrounding whitespace only.
    Message,
    /// Also fold changing sequence, request, process and timing fields.
    Fold,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct Counts {
    pub scanned: u64,
    pub considered: u64,
    pub warnings: u64,
    pub errors: u64,
    pub fatal: u64,
    pub invalid_lines: u64,
    /// Matches without a key because of memory/length limits.
    pub ungrouped: u64,
    pub first_ungrouped: Option<u64>,
}
impl Counts {
    pub fn matched(self) -> u64 {
        self.warnings + self.errors + self.fatal
    }
}

#[derive(Debug)]
pub struct Group {
    pub level: Level,
    pub count: u64,
    pub first: u64,
    pub last: u64,
    pub first_time: String,
    pub last_time: String,
    /// A small set of original line numbers, including the last occurrence.
    pub examples: Vec<u64>,
    /// First matched line, with context around the keyword on long lines.
    pub sample: String,
    pub clipped: bool,
    pub column: u64,
    pub length: u64,
}

impl Group {
    fn new(level: Level, line: u64, time: &str, text: &str, hit: Candidate) -> Self {
        let (sample, clipped) = excerpt(text, hit.start);
        Self {
            level,
            count: 1,
            first: line,
            last: line,
            first_time: time.into(),
            last_time: time.into(),
            examples: vec![line],
            sample,
            clipped,
            column: text[..hit.start].encode_utf16().count() as u64 + 1,
            length: text[hit.start..hit.end].encode_utf16().count() as u64,
        }
    }

    fn add(&mut self, line: u64, time: &str) {
        self.count += 1;
        self.last = line;
        self.last_time.clear();
        self.last_time.push_str(time);
        if self.examples.len() < EXAMPLES {
            self.examples.push(line);
        } else {
            self.examples[EXAMPLES - 1] = line;
        }
    }
}

/// Truncation is for display only. Do not split a Unicode scalar.
pub fn excerpt(text: &str, at: usize) -> (String, bool) {
    if text.len() <= EXCERPT {
        return (text.to_owned(), false);
    }
    let mut start = at.saturating_sub(180).min(text.len() - EXCERPT);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    let mut end = (start + EXCERPT).min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let left = if start > 0 { "…" } else { "" };
    let right = if end < text.len() { "…" } else { "" };
    (format!("{left}{}{right}", &text[start..end]), true)
}

pub struct Analyzer {
    minimum: Level,
    grouping: Grouping,
    counts: Counts,
    keys: [HashMap<String, usize>; 3],
    groups: Vec<Group>,
    key_bytes: usize,
    limit: usize,
    budget: usize,
}

impl Analyzer {
    pub fn new(minimum: Level, grouping: Grouping, count_only: bool) -> Self {
        Self {
            minimum,
            grouping,
            counts: Counts::default(),
            keys: Default::default(),
            groups: Vec::new(),
            key_bytes: 0,
            limit: if count_only { 0 } else { MAX_GROUPS },
            budget: KEY_BUDGET,
        }
    }

    pub fn counts(&self) -> Counts {
        self.counts
    }

    /// Input numbers are one-based. Filtering is applied to original lines
    /// before timestamp removal and folding. Return the hit for local sampling.
    pub fn observe(
        &mut self,
        number: u64,
        text: &str,
        invalid: bool,
        filter: Option<&LineFilter>,
    ) -> Option<Candidate> {
        self.counts.scanned += 1;
        self.counts.invalid_lines += u64::from(invalid);
        if filter.is_some_and(|f| !f.matches(number.saturating_sub(1), text)) {
            return None;
        }
        self.counts.considered += 1;
        let hit = classify(text).filter(|c| c.level >= self.minimum)?;
        match hit.level {
            Level::Warn => self.counts.warnings += 1,
            Level::Error => self.counts.errors += 1,
            Level::Fatal => self.counts.fatal += 1,
        }
        if self.limit != 0 && !self.group(number, text, hit) {
            self.counts.ungrouped += 1;
            self.counts.first_ungrouped.get_or_insert(number);
        }
        Some(hit)
    }

    fn group(&mut self, line: u64, text: &str, hit: Candidate) -> bool {
        if text.len() > MAX_KEY_BYTES {
            return false;
        }
        let (stamp, key) = classify::parts(text, self.grouping);
        let map = &mut self.keys[hit.level as usize];
        if let Some(&slot) = map.get(key.as_ref()) {
            self.groups[slot].add(line, stamp);
            return true;
        }
        if self.groups.len() >= self.limit || self.key_bytes + key.len() > self.budget {
            return false;
        }
        self.key_bytes += key.len();
        map.insert(key.into_owned(), self.groups.len());
        self.groups
            .push(Group::new(hit.level, line, stamp, text, hit));
        true
    }

    pub fn finish(mut self, top: usize) -> Report {
        let tracked = self.groups.len();
        self.groups
            .sort_unstable_by_key(|g| (Reverse(g.count), Reverse(g.level), g.first));
        self.groups.truncate(top);
        Report {
            counts: self.counts,
            tracked,
            groups: self.groups,
        }
    }

    pub fn scan_file(
        &mut self,
        src: &mut ReadSnapshot,
        filter: Option<&LineFilter>,
        to_line: u64,
    ) -> Result<(), CoreError> {
        let mut reader = src.records(MAX_TEXT_BYTES as usize)?;
        while let Some(row) = reader.next_line()? {
            self.observe(row.number, row.body(), row.invalid, filter);
            if row.number >= to_line {
                break;
            }
        }
        src.verify()
    }
}

#[derive(Debug)]
pub struct Report {
    pub counts: Counts,
    pub tracked: usize,
    pub groups: Vec<Group>,
}

impl Report {
    /// A CSV report is intended for spreadsheets. Disarm formula-like sample
    /// values there. JSONL and the original source stay byte-for-byte literal.
    pub fn write_csv(&self, out: &mut impl Write) -> Result<(), CoreError> {
        out.write_all(
            b"\xef\xbb\xbflevel,count,first_line,last_line,first_time,last_time,sample,clipped\r\n",
        )?;
        let csv = Output::default();
        for group in &self.groups {
            let mut sample = group.sample.clone();
            if sample.trim_start().starts_with(['=', '+', '-', '@'])
                || sample.starts_with(['\t', '\r', '\n'])
            {
                sample.insert(0, '\'');
            }
            csv.record(
                out,
                &[
                    group.level.label().into(),
                    group.count.to_string(),
                    group.first.to_string(),
                    group.last.to_string(),
                    group.first_time.clone(),
                    group.last_time.clone(),
                    sample,
                    group.clipped.to_string(),
                ],
                None,
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
