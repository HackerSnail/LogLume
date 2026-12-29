//! Incremental, line-based alerts over the indexed prefix of a growing log.
//! The next scan starts on the previous final row so a writer can complete a
//! word, a CRLF, or a split character without losing or duplicating a match.

use crate::doc::{DocFile, ReadSnapshot, RecordReader};
use crate::error::CoreError;
use crate::fif::{FifMatcher, LineSearch, Outcome};
use crate::issues::Level;

/// A regular expression or severity classifier may depend on the whole line.
/// Limit the buffer per live monitor. Literal matches use streaming overlap.
pub const MAX_ALERT_RECORD: usize = 8 * 1024 * 1024;
const MAX_PATTERN: usize = 8192;

#[derive(Debug)]
pub enum AlertRule {
    Pattern(FifMatcher),
    Severity(Level),
}

impl AlertRule {
    pub fn new(
        mode: &str,
        pattern: &str,
        case_sensitive: bool,
        words: bool,
    ) -> Result<Self, CoreError> {
        match mode {
            "warn" => Ok(Self::Severity(Level::Warn)),
            "error" => Ok(Self::Severity(Level::Error)),
            "fatal" => Ok(Self::Severity(Level::Fatal)),
            "literal" | "regex" => {
                if pattern.is_empty()
                    || pattern.len() > MAX_PATTERN
                    || pattern.contains(['\n', '\r'])
                {
                    return Err(CoreError::InvalidPattern(
                        "请输入单行关键词或正则，最多 8192 个 UTF-8 字节".into(),
                    ));
                }
                FifMatcher::with_words(pattern, mode, case_sensitive, words)
                    .map(Self::Pattern)
                    .map_err(CoreError::InvalidPattern)
            }
            _ => Err(CoreError::InvalidPattern("请选择有效的提醒类型".into())),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Alert {
    pub line: u64,
    pub column: u64,
    pub length: u64,
    pub level: Option<Level>,
    pub text: String,
    pub mark: [usize; 2],
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct AlertStats {
    /// One-based final row including the empty placeholder after a final LF.
    pub last_line: u64,
    pub scanned: u64,
    pub matched: u64,
    pub skipped: u64,
    pub skipped_tail: bool,
    /// Decoding errors on completed rows persist. The last row may be repaired.
    pub invalid: bool,
    pub invalid_tail: bool,
}

/// A bounded prefix with its own cursor, independent of the document lock.
pub struct AlertScan {
    source: ReadSnapshot,
    start: u64,
    first: u64,
    last: u64,
}

impl AlertScan {
    pub fn capture(doc: &DocFile, first: u64) -> Result<Self, CoreError> {
        if !doc.index_done() || first == 0 || first > doc.line_count() as u64 {
            return Err(CoreError::LineOutOfRange);
        }
        let (offset, _) = doc
            .line_byte_range((first - 1) as usize)
            .ok_or(CoreError::LineOutOfRange)?;
        Ok(Self {
            source: doc.capture_source(true)?,
            start: offset.max(doc.bom_len() as u64),
            first,
            last: doc.line_count() as u64,
        })
    }

    /// Emit one preview per matching source row, in order. Keep previews
    /// provisional until the final identity and prefix checks succeed.
    pub fn run(
        mut self,
        rule: &AlertRule,
        mut hit: impl FnMut(Alert),
        mut progress: impl FnMut(u64, u64, AlertStats) -> bool,
    ) -> Result<Option<AlertStats>, CoreError> {
        let label = self.source.encoding();
        let size = self.source.size();
        let total = size - self.start;
        let mut stats = AlertStats {
            last_line: self.last,
            ..AlertStats::default()
        };
        if !progress(0, total, stats) {
            return Ok(None);
        }
        let mut reader = RecordReader::at_offset(
            &mut self.source.file,
            size,
            label,
            self.start,
            MAX_ALERT_RECORD,
        )?;
        let mut search = match rule {
            AlertRule::Pattern(pattern) => LineSearch::new(pattern, label, false),
            AlertRule::Severity(level) => LineSearch::severity(*level, label),
        };
        search.limit_record(MAX_ALERT_RECORD);
        let mut next = 256 * 1024;
        while let Some(part) = reader.next_fragment()? {
            let line = self.first + part.number - 1;
            let outcome = search.push(part.bytes, part.complete)?;
            if part.complete {
                stats.scanned += 1;
                if line == self.last {
                    stats.invalid_tail = search.invalid;
                } else {
                    stats.invalid |= search.invalid;
                }
                search.invalid = false;
            }
            match outcome {
                Outcome::Pending | Outcome::Miss => {}
                Outcome::TooLong => {
                    stats.skipped += 1;
                    stats.skipped_tail = line == self.last;
                }
                Outcome::Hit(m) => {
                    stats.matched += 1;
                    hit(Alert {
                        line,
                        column: m.column,
                        length: m.length,
                        level: m.level,
                        text: m.text,
                        mark: m.mark,
                    });
                }
            }
            let bytes = part.end - self.start;
            if bytes >= next {
                next = bytes + 256 * 1024;
                if !progress(bytes, total, stats) {
                    return Ok(None);
                }
            }
        }
        if !progress(total, total, stats) {
            return Ok(None);
        }
        self.source.verify_source(true)?;
        Ok(Some(stats))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::{encode_all, EncodingLabel};
    use std::fs;
    use std::io::Write;

    fn scan(doc: &DocFile, first: u64, rule: &AlertRule) -> (AlertStats, Vec<Alert>) {
        let mut items = vec![];
        let stats = AlertScan::capture(doc, first)
            .unwrap()
            .run(rule, |hit| items.push(hit), |_, _, _| true)
            .unwrap()
            .unwrap();
        (stats, items)
    }

    #[test]
    fn suffix_scans_keep_source_lines_columns_and_bom_across_codecs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.log");
        for label in [
            EncodingLabel::Utf8Bom,
            EncodingLabel::Utf16Le,
            EncodingLabel::Utf16Be,
            EncodingLabel::Gb18030,
            EncodingLabel::Gbk,
        ] {
            let emoji = if label == EncodingLabel::Gbk {
                "中"
            } else {
                "🚗"
            };
            let text = format!("WARN old\r\n\r\n{emoji} [ERROR] 中\r\n无错误\n超时\nFATAL crash");
            fs::write(&path, encode_all(label, &text).bytes).unwrap();
            let doc = DocFile::open_with_encoding(&path, 4096, label).unwrap();
            let (stats, hits) = scan(&doc, 2, &AlertRule::Severity(Level::Warn));
            assert_eq!(stats.matched, 3, "{label:?}");
            assert_eq!((stats.last_line, stats.scanned), (6, 5));
            assert_eq!(hits.iter().map(|m| m.line).collect::<Vec<_>>(), [3, 5, 6]);
            let col = emoji.encode_utf16().count() + 2;
            assert_eq!(hits[0].column, col as u64 + 1);
            assert_eq!(hits[0].mark, [col, col + 5]);
            assert_eq!(hits[2].level, Some(Level::Fatal));
            let (_, fatal) = scan(&doc, 1, &AlertRule::Severity(Level::Fatal));
            assert_eq!(fatal, hits[2..]);
            let rule = AlertRule::new("regex", r"^\S \[error\]", false, false).unwrap();
            let (_, regex) = scan(&doc, 1, &rule);
            assert_eq!(regex.len(), 1);
            assert_eq!(regex[0].level, None);
            assert_eq!(regex[0].line, 3);
            assert_eq!(
                scan(
                    &doc,
                    1,
                    &AlertRule::new("literal", "error", true, true).unwrap()
                )
                .0
                .matched,
                0
            );
        }
    }

    #[test]
    fn accepts_append_during_capture_and_scan_without_weakening_normal_snapshots() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.log");
        fs::write(&path, b"old\npartial FAU").unwrap();
        let mut doc = DocFile::open(&path, 4096).unwrap();
        let mut strict = doc.read_snapshot().unwrap();
        let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writer.write_all(b"LT\r\n").unwrap();
        assert!(doc.read_snapshot().is_err());
        assert!(strict.verify().is_err());
        let job = AlertScan::capture(&doc, 2).unwrap();
        writer.write_all(b"next FAULT\n").unwrap();
        let rule = AlertRule::new("literal", "fault", false, true).unwrap();
        let stats = job
            .run(&rule, |_| panic!("outside prefix"), |_, _, _| true)
            .unwrap()
            .unwrap();
        assert_eq!(stats.scanned, 1);
        doc.try_append().unwrap();
        let (fresh, hits) = scan(&doc, 2, &rule);
        assert_eq!(fresh.last_line, 4);
        assert_eq!(fresh.scanned, 2);
        assert_eq!(hits.iter().map(|m| m.line).collect::<Vec<_>>(), [2, 3]);
        assert_eq!(scan(&doc, 4, &rule).0.scanned, 0);
    }

    #[test]
    fn refuses_stale_prefixes_and_malformed_rules() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.log");
        fs::write(&path, b"abc\n").unwrap();
        let doc = DocFile::open(&path, 4096).unwrap();
        for from in [0, 3, u64::MAX] {
            assert!(AlertScan::capture(&doc, from).is_err());
        }
        assert!(AlertScan::capture(&DocFile::open_deferred(&path, 4096).unwrap(), 1).is_err());
        let job = AlertScan::capture(&doc, 1).unwrap();
        fs::rename(&path, dir.path().join("gone.log")).unwrap();
        fs::write(&path, b"abc\n").unwrap();
        let rule = AlertRule::new("error", "", false, false).unwrap();
        assert!(job.run(&rule, |_| {}, |_, _, _| true).is_err());
        assert!(AlertScan::capture(&doc, 1).is_err());
        for (mode, pattern) in [
            ("literal", ""),
            ("regex", "["),
            ("unknown", "any"),
            ("regex", "a\nb"),
            ("literal", "a\rb"),
        ] {
            assert!(AlertRule::new(mode, pattern, true, false).is_err());
        }
        assert!(AlertRule::new("literal", &"中".repeat(2731), true, false).is_err());
    }

    #[test]
    fn literal_crosses_blocks_and_large_records_do_not_hide_the_next_alert() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("long.log");
        let text = format!(
            "{}🚗 ERROR first\nERROR next\n{}",
            "a".repeat(MAX_ALERT_RECORD - 2),
            "b".repeat(MAX_ALERT_RECORD + 1)
        );
        fs::write(&path, text).unwrap();
        let doc = DocFile::open(&path, 100_000_000).unwrap();
        let rule = AlertRule::new("literal", "🚗 ERROR", false, false).unwrap();
        let (stats, hits) = scan(&doc, 1, &rule);
        assert_eq!((stats.matched, stats.skipped), (1, 0));
        assert_eq!(
            (hits[0].column, hits[0].length),
            ((MAX_ALERT_RECORD - 1) as u64, 8)
        );
        assert!(hits[0].text.contains("🚗 ERROR"));
        assert!(hits[0].text.len() <= 500);
        for rule in [
            AlertRule::Severity(Level::Error),
            AlertRule::new("regex", "ERROR .*", true, false).unwrap(),
        ] {
            let (stats, hits) = scan(&doc, 1, &rule);
            assert_eq!(
                (stats.matched, stats.skipped, stats.skipped_tail),
                (1, 2, true)
            );
            assert_eq!(hits[0].line, 2);
        }
        let cancelled = AlertScan::capture(&doc, 1)
            .unwrap()
            .run(&rule, |_| panic!(), |n, _, _| n == 0)
            .unwrap();
        assert!(cancelled.is_none());
    }

    #[test]
    fn a_split_utf8_character_only_marks_the_provisional_row_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("utf8.log");
        fs::write(&path, b"past\nx\xe4").unwrap();
        let mut doc = DocFile::open_with_encoding(&path, 4096, EncodingLabel::Utf8).unwrap();
        let rule = AlertRule::new("literal", "中", false, false).unwrap();
        let prior = scan(&doc, 1, &rule).0;
        assert!(!prior.invalid && prior.invalid_tail);
        let mut w = fs::OpenOptions::new().append(true).open(&path).unwrap();
        w.write_all(b"\xb8\xad\n").unwrap();
        doc.try_append().unwrap();
        let now = scan(&doc, prior.last_line, &rule).0;
        assert!(!now.invalid && !now.invalid_tail);
        assert_eq!(now.matched, 1);
    }

    #[test]
    fn empty_rows_are_physical_and_an_unterminated_row_is_rechecked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("partial.log");
        fs::write(&path, b"").unwrap();
        let mut doc = DocFile::open(&path, 4096).unwrap();
        let rule = AlertRule::new("regex", r"^$|^error$", false, false).unwrap();
        assert_eq!(scan(&doc, 1, &rule).0.scanned, 0);
        let mut w = fs::OpenOptions::new().append(true).open(&path).unwrap();
        w.write_all(b"\nERROR").unwrap();
        doc.try_append().unwrap();
        let (stats, hits) = scan(&doc, 1, &rule);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].length, 0);
        w.write_all(b"S\n").unwrap();
        doc.try_append().unwrap();
        assert_eq!(scan(&doc, stats.last_line, &rule).0.matched, 0);
    }
}
