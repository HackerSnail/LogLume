//! One pass over the original bytes. Context keeps offsets, never a ring of
//! decoded lines. No dependency on the live document's index or file cursor.
use super::{Cu16Range, Decision, LineFilter};
use crate::doc::{ReadSnapshot, MAX_TEXT_BYTES};
use crate::encoding::{EncodingLabel, IncrementalDecoder};
use crate::error::CoreError;
use memchr::memchr_iter;
use std::collections::VecDeque;
use std::io::{Read, Seek, SeekFrom};

const BLOCK: usize = 1024 * 1024;
const PER_LINE_HIGHLIGHTS: usize = 256;
pub const MAX_CONTEXT: usize = 10_000;

#[derive(Debug, Default, Clone, Copy)]
pub struct ScanOptions {
    pub before: usize,
    pub after: usize,
    /// Zero for exports and count-only scans.
    pub highlight_limit: usize,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ScanStats {
    pub scanned: u64,
    pub matched: u64,
    pub selected: u64,
    pub bytes: u64,
    pub truncated: bool,
    pub cancelled: bool,
}

#[derive(Debug)]
pub struct SelectedLine {
    pub line: u64,
    /// Original byte span including the record terminator, excluding any BOM.
    pub start: u64,
    pub end: u64,
    pub matched: bool,
    pub ranges: Vec<Cu16Range>,
}

impl LineFilter {
    pub fn scan(
        &self,
        source: &mut ReadSnapshot,
        options: ScanOptions,
        emit: impl FnMut(SelectedLine) -> Result<(), CoreError>,
        progress: impl FnMut(ScanStats),
        cancelled: impl Fn() -> bool,
    ) -> Result<ScanStats, CoreError> {
        let offset = source.bom_len() as u64;
        source.file.seek(SeekFrom::Start(offset))?;
        let mut scan = Scan::new(self, options, emit, source.label, offset)?;
        let size = source.size();
        scan.read(&mut source.file, size, BLOCK, progress, cancelled)?;
        source.verify()?;
        Ok(scan.stats)
    }

    /// The editor may have unsaved changes or no disk file at all. Take a
    /// UTF-8 snapshot and apply exactly the same predicate as to a disk log.
    pub fn scan_text(
        &self,
        text: &str,
        options: ScanOptions,
        emit: impl FnMut(SelectedLine) -> Result<(), CoreError>,
        progress: impl FnMut(ScanStats),
        cancelled: impl Fn() -> bool,
    ) -> Result<ScanStats, CoreError> {
        let mut scan = Scan::new(self, options, emit, EncodingLabel::Utf8, 0)?;
        scan.read(
            &mut text.as_bytes(),
            text.len() as u64,
            BLOCK,
            progress,
            cancelled,
        )?;
        Ok(scan.stats)
    }
}

struct Scan<'a, F> {
    matcher: &'a LineFilter,
    options: ScanOptions,
    label: EncodingLabel,
    stats: ScanStats,
    emit: F,
    before: VecDeque<SelectedLine>,
    after_end: u64,
    start: u64,
    remaining: usize,
    pending: Vec<u8>,
    large: Option<LargeLiteral>,
}

impl<'a, F: FnMut(SelectedLine) -> Result<(), CoreError>> Scan<'a, F> {
    fn new(
        matcher: &'a LineFilter,
        options: ScanOptions,
        emit: F,
        label: EncodingLabel,
        start: u64,
    ) -> Result<Self, CoreError> {
        if options.before.max(options.after) > MAX_CONTEXT {
            return Err(CoreError::InvalidPattern(format!(
                "context exceeds {MAX_CONTEXT} lines"
            )));
        }
        Ok(Self {
            matcher,
            options,
            label,
            stats: ScanStats {
                bytes: start,
                ..Default::default()
            },
            emit,
            before: VecDeque::new(),
            after_end: 0,
            start,
            remaining: options.highlight_limit,
            pending: Vec::new(),
            large: None,
        })
    }

    fn read(
        &mut self,
        reader: &mut impl Read,
        size: u64,
        block: usize,
        mut progress: impl FnMut(ScanStats),
        cancelled: impl Fn() -> bool,
    ) -> Result<(), CoreError> {
        debug_assert!(block.is_multiple_of(2) && block > 0);
        let mut buffer = vec![0; size.min(block as u64) as usize];
        while self.stats.bytes < size {
            if cancelled() {
                self.stats.cancelled = true;
                break;
            }
            let base = self.stats.bytes;
            let n = (size - base).min(block as u64) as usize;
            let data = &mut buffer[..n];
            reader.read_exact(data)?;
            let mut pos = 0;
            for i in memchr_iter(b'\n', data) {
                let end = match self.label {
                    EncodingLabel::Utf16Le if i % 2 == 0 && data.get(i + 1) == Some(&0) => i + 2,
                    EncodingLabel::Utf16Be if i % 2 == 1 && data[i - 1] == 0 => i + 1,
                    EncodingLabel::Utf16Le | EncodingLabel::Utf16Be => continue,
                    _ => i + 1,
                };
                if cancelled() {
                    self.stats.cancelled = true;
                    return Ok(());
                }
                self.fragment(&data[pos..end], Some(base + end as u64))?;
                if self
                    .matcher
                    .line_range
                    .is_some_and(|(_, last)| self.stats.scanned >= last)
                {
                    progress(self.stats);
                    return Ok(());
                }
                pos = end;
            }
            if pos < n {
                let at_end = base + n as u64 == size;
                self.fragment(&data[pos..], at_end.then_some(size))?;
            }
            self.stats.bytes = base + n as u64;
            progress(self.stats);
        }
        Ok(())
    }

    fn fragment(&mut self, part: &[u8], end: Option<u64>) -> Result<(), CoreError> {
        let line = self.stats.scanned;
        let in_range = self.matcher.in_range(line);
        // A line-only query need not decode (or accumulate) any text.
        let need_text = in_range && self.matcher.literal_width != Some(0);
        if need_text {
            let len = self.pending.len().saturating_add(part.len());
            if self.large.is_none() && len > BLOCK {
                if let Some(width) = self.matcher.literal_width {
                    let mut large = LargeLiteral::new(self.label, self.matcher, width)?;
                    large.push(self.matcher, &self.pending, false);
                    self.large = Some(large);
                    self.pending.clear();
                } else if len > MAX_TEXT_BYTES as usize {
                    return Err(CoreError::Encoding(format!(
                        "第 {} 行超过 200 MiB，正则及时间筛选需要完整行，请改用字面条件或行号范围",
                        line + 1
                    )));
                }
            }
            if let Some(large) = &mut self.large {
                large.push(self.matcher, part, end.is_some());
            } else if end.is_none() || !self.pending.is_empty() {
                self.pending.extend_from_slice(part);
            }
        }
        let Some(end) = end else {
            return Ok(());
        };
        let mut ranges = Vec::new();
        let decision = if !in_range {
            Decision::Exclude
        } else if !need_text {
            Decision::Hit
        } else if let Some(large) = self.large.take() {
            let decision = large.decision(self.matcher);
            if self.options.highlight_limit != 0
                && decision == Decision::Hit
                && !self.matcher.includes.is_empty()
            {
                self.stats.truncated = true;
            }
            decision
        } else {
            let raw = if self.pending.is_empty() {
                part
            } else {
                &self.pending
            };
            let (text, _) = self.label.encoding().decode_without_bom_handling(raw);
            let text = text.strip_suffix('\n').map_or(text.as_ref(), |body| {
                body.strip_suffix('\r').unwrap_or(body)
            });
            let decision = self.matcher.classify(line, text);
            if self.options.highlight_limit != 0 && decision == Decision::Hit {
                let (spans, truncated) = self
                    .matcher
                    .highlights(text, self.remaining.min(PER_LINE_HIGHLIGHTS));
                self.stats.truncated |= truncated;
                self.remaining -= spans.len();
                ranges = spans;
            }
            decision
        };
        self.pending.clear();
        let start = self.start;
        self.start = end;
        self.stats.scanned += 1;
        self.stats.bytes = end;
        if decision == Decision::Exclude {
            return Ok(());
        }
        let matched = decision == Decision::Hit;
        let record = SelectedLine {
            line,
            start,
            end,
            matched,
            ranges,
        };
        let earliest = line.saturating_sub(self.options.before as u64);
        while self.before.front().is_some_and(|r| r.line < earliest) {
            self.before.pop_front();
        }
        if matched {
            self.stats.matched += 1;
            self.after_end = line + 1 + self.options.after as u64;
            for r in self.before.drain(..) {
                (self.emit)(r)?;
                self.stats.selected += 1;
            }
        }
        if line < self.after_end {
            (self.emit)(record)?;
            self.stats.selected += 1;
        } else if self.options.before > 0 {
            self.before.push_back(record);
        }
        Ok(())
    }
}

/// A long literal-only line can be matched in bounded windows. Regex uses
/// Unicode simple case folding, so overlapping by the longest pattern in
/// characters also covers case-insensitive matches of different byte lengths.
struct LargeLiteral {
    decoder: Option<IncrementalDecoder>,
    width: usize,
    tail: String,
    includes: Vec<bool>,
    veto: bool,
}

impl LargeLiteral {
    fn new(label: EncodingLabel, matcher: &LineFilter, width: usize) -> Result<Self, CoreError> {
        Ok(Self {
            // The scanner skipped only the actual file BOM already.
            decoder: Some(IncrementalDecoder::at_offset(label, 1)?),
            width,
            tail: String::new(),
            includes: vec![false; matcher.includes.len()],
            veto: false,
        })
    }

    fn push(&mut self, matcher: &LineFilter, data: &[u8], last: bool) {
        if self.veto {
            return;
        }
        let mut decoded = self.decoder.as_mut().unwrap().feed(data).text;
        if last {
            decoded.push_str(&self.decoder.take().unwrap().finish().text);
        }
        self.tail.push_str(&decoded);
        let text = if last {
            self.tail
                .strip_suffix('\n')
                .map_or(self.tail.as_str(), |body| {
                    body.strip_suffix('\r').unwrap_or(body)
                })
        } else {
            // A CR immediately before the next block's LF is still undecided.
            self.tail.strip_suffix('\r').unwrap_or(&self.tail)
        };
        self.veto = matcher.excludes.iter().any(|re| re.is_match(text));
        for (re, seen) in matcher.includes.iter().zip(&mut self.includes) {
            if !*seen {
                *seen = re.is_match(text);
            }
        }
        if !last {
            let cut = self
                .tail
                .char_indices()
                .rev()
                .nth(self.width.saturating_sub(1))
                .map_or(0, |(i, _)| i);
            self.tail.drain(..cut);
        }
    }

    fn decision(&self, matcher: &LineFilter) -> Decision {
        if self.veto {
            return Decision::Exclude;
        }
        if self.includes.is_empty()
            || if matcher.any {
                self.includes.iter().any(|m| *m)
            } else {
                self.includes.iter().all(|m| *m)
            }
        {
            Decision::Hit
        } else {
            Decision::Context
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc::DocFile;
    use crate::encoding::{encode_all, leading_bom_len, EncodingLabel::*};
    use crate::filter::{CondKind, CondMode, CondSpec, TimeFormat, TimeSpec};
    use std::io::Write;

    fn condition(text: &str, mode: CondMode) -> CondSpec {
        CondSpec {
            mode,
            kind: CondKind::Literal,
            text: text.into(),
        }
    }

    fn any() -> LineFilter {
        LineFilter::build(
            vec![
                condition("ERROR", CondMode::Include),
                condition("WARN", CondMode::Include),
                condition("secret", CondMode::Exclude),
            ],
            false,
            None,
            None,
        )
        .unwrap()
        .with_any(true)
    }

    #[test]
    fn merged_context_skips_vetoed_records_and_respects_physical_distances() {
        let opts = ScanOptions {
            before: 2,
            after: 2,
            highlight_limit: 12,
        };
        let text = "too far\nbefore\nsecret\nError 1\ncontext\nWARN 2\nSECRET ERROR\nafter\nfar\n";
        let mut got = Vec::new();
        let stats = any()
            .scan_text(
                text,
                opts,
                |h| {
                    got.push((h.line, h.matched, &text[h.start as usize..h.end as usize]));
                    Ok(())
                },
                |_| {},
                || false,
            )
            .unwrap();
        assert_eq!(
            got,
            [
                (1, false, "before\n"),
                (3, true, "Error 1\n"),
                (4, false, "context\n"),
                (5, true, "WARN 2\n"),
                (7, false, "after\n"),
            ]
        );
        assert_eq!((stats.scanned, stats.matched, stats.selected), (9, 2, 5));
        assert!(!stats.truncated);
        assert_eq!(stats.bytes, text.len() as u64);
    }

    #[test]
    fn line_and_timestamp_bounds_are_hard_limits_even_for_context() {
        let spec = TimeSpec {
            extract: r"(?<ts>\d+)".into(),
            from: Some("2".into()),
            to: Some("6".into()),
            format: TimeFormat::EpochSec,
            keep_when_no_ts: false,
        };
        let f = LineFilter::build(
            vec![condition("ERR", CondMode::Include)],
            false,
            Some(spec),
            Some((3, 6)),
        )
        .unwrap();
        let text = "0\n2\n1\n4 ERR\nnone\n5\n6";
        let mut got = Vec::new();
        let stats = f
            .scan_text(
                text,
                ScanOptions {
                    before: 5,
                    after: 5,
                    highlight_limit: 0,
                },
                |h| {
                    got.push(h.line);
                    Ok(())
                },
                |_| {},
                || false,
            )
            .unwrap();
        assert_eq!(got, [3, 5]);
        assert_eq!((stats.matched, stats.selected), (1, 2));
    }

    #[test]
    fn block_edges_match_whole_decoding_including_crlf_blank_and_utf16_alignment() {
        let lf = LineFilter::build(
            vec![CondSpec {
                mode: CondMode::Include,
                kind: CondKind::Regex,
                text: r"^$|上|車|🚗|\r$|WARN".into(),
            }],
            true,
            None,
            None,
        )
        .unwrap();
        for label in [Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030, ShiftJis, Big5] {
            let text = if matches!(label, Utf8Bom | Utf16Le | Utf16Be | Gb18030) {
                "one\r\n上行\n\nx🚗\r\n\r\r\n\u{feff}WARN\nlast\r"
            } else {
                "one\r\n上\n\n車\n\r\r\nWARN\nlast\r"
            };
            let bytes = encode_all(label, text).bytes;
            let offset = leading_bom_len(label, &bytes);
            let want: Vec<_> = text
                .lines()
                .enumerate()
                .filter_map(|(n, t)| lf.keep(n as u64, t).map(|r| (n as u64, r)))
                .collect();
            for block in (2..=42).step_by(2) {
                let mut got = Vec::new();
                let mut scan = Scan::new(
                    &lf,
                    ScanOptions {
                        highlight_limit: 200,
                        ..Default::default()
                    },
                    |h| {
                        got.push((h.line, h.ranges));
                        Ok(())
                    },
                    label,
                    offset as u64,
                )
                .unwrap();
                scan.read(
                    &mut &bytes[offset..],
                    bytes.len() as u64,
                    block,
                    |_| {},
                    || false,
                )
                .unwrap();
                assert_eq!(scan.stats.scanned, text.lines().count() as u64);
                assert_eq!(got, want, "{label:?}, {block}");
            }
        }
    }

    #[test]
    fn literal_search_spans_huge_records_carrying_multibyte_boundaries_and_excludes() {
        for label in [Utf8Bom, Utf16Le, Utf16Be, Gb18030] {
            let width = if matches!(label, Utf16Le | Utf16Be) {
                2
            } else {
                1
            };
            let stem = "x".repeat(BLOCK / width - 3);
            let line = format!("{stem}AB🚗cd{}\r\n", "y".repeat(BLOCK + 6));
            let text = format!("{line}{}SECRET\nok", line.trim_end());
            let bytes = encode_all(label, &text).bytes;
            let mut file = tempfile::NamedTempFile::new().unwrap();
            file.write_all(&bytes).unwrap();
            let doc = DocFile::open_with_encoding(file.path(), u64::MAX, label).unwrap();
            let lf = LineFilter::build(
                vec![
                    condition("ab🚗CD", CondMode::Include),
                    condition("secret", CondMode::Exclude),
                ],
                false,
                None,
                None,
            )
            .unwrap();
            let mut source = doc.read_snapshot().unwrap();
            let mut out = Vec::new();
            let result = crate::export::filtered(
                &mut source,
                &lf,
                ScanOptions::default(),
                &mut out,
                |_| {},
                || false,
            )
            .unwrap();
            assert_eq!((result.scanned, result.selected), (3, 1), "{label:?}");
            assert!(out == encode_all(label, &line).bytes);
        }
    }

    #[test]
    fn giant_crlf_split_does_not_make_cr_a_match_or_drop_bare_cr() {
        let lf =
            LineFilter::build(vec![condition("\r", CondMode::Include)], true, None, None).unwrap();
        let long = "x".repeat(BLOCK * 2 - 1);
        let text = format!("{long}\r\n{long}\r");
        let mut rows = Vec::new();
        lf.scan_text(
            &text,
            ScanOptions::default(),
            |h| {
                rows.push(h.line);
                Ok(())
            },
            |_| {},
            || false,
        )
        .unwrap();
        assert_eq!(rows, [1]);
    }

    #[test]
    fn inclusive_upper_line_limit_does_not_scan_the_rest_of_the_file() {
        let f = LineFilter::build(vec![], true, None, Some((2, 2))).unwrap();
        let text = format!("one\n\ntail{}", "x".repeat(BLOCK));
        let result = f
            .scan_text(
                &text,
                ScanOptions::default(),
                |h| {
                    assert_eq!(h.line, 1);
                    Ok(())
                },
                |_| {},
                || false,
            )
            .unwrap();
        assert_eq!((result.selected, result.scanned, result.bytes), (1, 2, 5));
    }

    #[test]
    fn validate_context_caps_and_report_zero_match_progress_and_cancellation() {
        let lf = any();
        let text = "z".repeat(3 * BLOCK + 20);
        let mut progress = vec![];
        let cancel = std::cell::Cell::new(false);
        let stats = lf
            .scan_text(
                &text,
                ScanOptions::default(),
                |_| unreachable!(),
                |s| {
                    progress.push(s.bytes);
                    cancel.set(true);
                },
                || cancel.get(),
            )
            .unwrap();
        assert_eq!(progress, [BLOCK as u64]);
        assert!(stats.cancelled);
        assert_eq!(stats.selected, 0);
        let invalid = ScanOptions {
            before: MAX_CONTEXT + 1,
            ..Default::default()
        };
        assert!(lf
            .scan_text("", invalid, |_| Ok(()), |_| {}, || false)
            .is_err());
    }

    #[test]
    fn capping_highlights_does_not_cap_hits_and_incomplete_index_is_not_required() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        let text = format!("{}ERROR\n", "WARN ".repeat(2000)).repeat(100);
        file.write_all(text.as_bytes()).unwrap();
        let doc = DocFile::open_deferred(file.path(), u64::MAX).unwrap();
        assert!(!doc.index_done());
        let mut sizes = Vec::new();
        let mut source = doc.read_snapshot().unwrap();
        let stats = any()
            .scan(
                &mut source,
                ScanOptions {
                    highlight_limit: 300,
                    ..Default::default()
                },
                |r| {
                    sizes.push(r.ranges.len());
                    Ok(())
                },
                |_| {},
                || false,
            )
            .unwrap();
        assert_eq!(stats.matched, 100);
        assert_eq!(sizes[..3], [256, 44, 0]);
        assert!(stats.truncated);
        assert_eq!(sizes.iter().sum::<usize>(), 300);
    }
}
