//! Bounded Unicode search over the bytes of a document. Scans do not need a
//! pre-built line index. Coordinates always refer to the original file.
//!
//! Retain left context for word boundaries, anchors and snippets. The right
//! overlap covers literals and at least 64 KiB of decoded UTF-8 for regexes.
//! A greedy match reaching an artificial EOF is retried in a larger window.

mod navigation;
mod offsets;
pub use navigation::{FindIndex, FindPattern, FindProgress, Position, Positions, PreparedFind};
use offsets::Offsets;
use regex::{Regex, RegexBuilder};
use std::borrow::Cow;
use std::io::{Error, ErrorKind};

use crate::doc::DocFile;
use crate::encoding::{self, EncodingLabel};
use crate::error::CoreError;

const WINDOW: usize = 8 * 1024 * 1024;
const OVERLAP: usize = 64 * 1024;
const MAX_WINDOW: usize = 64 * 1024 * 1024;
const SNIPPET_CU: usize = 40;

/// How to interpret a search pattern.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Literal,
    Regex,
}

#[derive(Debug, Clone)]
pub struct SearchQuery {
    pub pattern_text: String,
    pub mode: Mode,
    /// Decode the source with this codec before matching.
    pub encoding: EncodingLabel,
    pub case_sensitive: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Match {
    /// Zero-based line containing the start of the hit.
    pub line: u32,
    /// Offset relative to the raw start of the line, including any file BOM.
    pub byte_in_line: u64,
    /// Length in original bytes.
    pub len: usize,
    /// Text from the first line of the hit with up to 40 UTF-16 units per side.
    pub snippet: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchStats {
    pub matches: u64,
    pub scanned_bytes: u64,
    pub cancelled: bool,
}

/// Emit matches in source order. Return false from `progress` to cancel.
pub fn search_stream(
    doc: &mut DocFile,
    q: &SearchQuery,
    on_match: impl FnMut(Match),
    progress: impl FnMut(u64) -> bool,
) -> Result<SearchStats, CoreError> {
    search_stream_capped(doc, q, None, on_match, progress)
}

/// Stop emitting after the cap but keep counting. In particular `Some(0)`
/// needs neither snippets nor per-hit conversion to raw coordinates.
pub fn search_stream_capped(
    doc: &mut DocFile,
    q: &SearchQuery,
    max_matches: Option<u64>,
    mut on_match: impl FnMut(Match),
    mut progress: impl FnMut(u64) -> bool,
) -> Result<SearchStats, CoreError> {
    search_with_window(
        doc,
        q,
        &mut on_match,
        &mut progress,
        WINDOW,
        OVERLAP,
        max_matches,
    )
}

fn compile(q: &SearchQuery) -> Result<Regex, CoreError> {
    if q.pattern_text.is_empty() {
        return Err(CoreError::InvalidPattern("empty search pattern".into()));
    }
    let pattern = match q.mode {
        Mode::Literal => {
            if encoding::encode_all(q.encoding, &q.pattern_text).replace_count > 0 {
                return Err(CoreError::InvalidPattern(
                    "pattern is not representable in the file encoding".into(),
                ));
            }
            Cow::Owned(regex::escape(&q.pattern_text))
        }
        Mode::Regex => Cow::Borrowed(q.pattern_text.as_str()),
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!q.case_sensitive)
        .build()
        .map_err(|e| CoreError::InvalidPattern(e.to_string()))
}

#[derive(Default)]
struct Lines {
    number: u32,
    start: u64,
}

impl Lines {
    fn advance(
        &mut self,
        text: &str,
        range: std::ops::Range<usize>,
        base: u64,
        offsets: &mut Offsets<'_>,
    ) -> Result<(), CoreError> {
        let bytes = &text.as_bytes()[range.clone()];
        if let Some(i) = memchr::memrchr(b'\n', bytes) {
            let count = memchr::memchr_iter(b'\n', &bytes[..i]).count() + 1;
            self.number = self
                .number
                .checked_add(count as u32)
                .ok_or(CoreError::TooLarge)?;
            self.start = base + offsets.at(range.start + i + 1).raw as u64;
        }
        Ok(())
    }
}

/// Include whole code points. At a window boundary at least one preceding
/// character must remain visible to the regex engine even after a newline.
fn context_start(text: &str, at: usize) -> usize {
    let mut units = 0;
    for (i, ch) in text[..at].char_indices().rev() {
        units += ch.len_utf16();
        if units > SNIPPET_CU {
            return i + ch.len_utf8();
        }
    }
    0
}

fn snippet(text: &str, start: usize, end: usize) -> String {
    let left = context_start(text, start);
    let mut right = end;
    let mut units = 0;
    for ch in text[end..].chars() {
        units += ch.len_utf16();
        if units > SNIPPET_CU || ch == '\n' || ch == '\r' {
            break;
        }
        right += ch.len_utf8();
    }
    let begin = text[left..start]
        .rfind(['\n', '\r'])
        .map_or(left, |i| left + i + 1);
    let finish = text[start..right]
        .find(['\n', '\r'])
        .map_or(right, |i| start + i);
    text[begin..finish].to_owned()
}

// Each scan begins at a real character boundary, reads through a trailing
// overlap, and commits matches by start position. Preserve the end of the last
// nonempty match so a seam cannot introduce overlapping or empty duplicates.
fn search_with_window(
    doc: &mut DocFile,
    q: &SearchQuery,
    on_match: &mut impl FnMut(Match),
    progress: &mut impl FnMut(u64) -> bool,
    window: usize,
    overlap: usize,
    max_matches: Option<u64>,
) -> Result<SearchStats, CoreError> {
    let re = compile(q)?;
    let cap = max_matches.unwrap_or(u64::MAX);
    let wide = matches!(q.encoding, EncodingLabel::Utf16Le | EncodingLabel::Utf16Be);
    let lookahead = match q.mode {
        Mode::Literal => overlap.max(q.pattern_text.len() * if q.case_sensitive { 1 } else { 4 }),
        Mode::Regex => overlap,
    };
    let span = (window - overlap) + lookahead * if wide { 2 } else { 1 };
    let mut take = span;
    let mut stats = SearchStats {
        matches: 0,
        scanned_bytes: 0,
        cancelled: false,
    };
    let mut lines = Lines::default();
    let mut base = if doc.encoding() == q.encoding {
        doc.bom_len() as u64
    } else {
        encoding::leading_bom_len(q.encoding, &doc.read_window(0, 3)?) as u64
    };
    let mut prefix_raw = 0;
    let mut from = 0;
    let mut adjacent = false;

    loop {
        let want = (doc.size() - base).min((take + prefix_raw) as u64) as usize;
        let bytes = doc.read_window(base, want)?;
        if bytes.len() != want {
            return Err(Error::new(ErrorKind::UnexpectedEof, "file shrank during search").into());
        }
        let final_window = base + want as u64 == doc.size();
        let (decoded, _) = q.encoding.encoding().decode_without_bom_handling(&bytes);
        let text = decoded.as_ref();
        let mut offsets = Offsets::new(
            q.encoding,
            &bytes,
            text,
            matches!(decoded, Cow::Borrowed(_)),
        );
        if from > text.len() || !text.is_char_boundary(from) {
            return Err(Error::new(ErrorKind::InvalidData, "file changed during search").into());
        }
        let mut stop = text.len();
        if !final_window {
            stop = text.len().saturating_sub(lookahead);
            while !text.is_char_boundary(stop) {
                stop -= 1;
            }
            // Prefer a record boundary near the seam. This also gives ordinary
            // line-oriented expressions the whole line to work with.
            let lo = stop.saturating_sub(lookahead).max(from);
            if lo < stop {
                if let Some(i) = memchr::memrchr(b'\n', &text.as_bytes()[lo..stop]) {
                    stop = lo + i + 1;
                }
            }
            if stop <= from {
                take = grow(take)?;
                continue;
            }
        }

        let mut at = from;
        let mut counted = from;
        let mut last_end = adjacent.then_some(from);
        let mut resume = stop;
        let mut retry = false;
        while at <= text.len() {
            let Some(hit) = re.find_at(text, at) else {
                break;
            };
            let (start, end) = (hit.start(), hit.end());
            if !final_window && start >= stop {
                break;
            }
            if !final_window && q.mode == Mode::Regex && end >= text.len().saturating_sub(3) {
                // Potentially greedy, end-anchored, or ending in a character
                // split by this read. Do not report an artificial end-of-file.
                resume = start;
                retry = true;
                break;
            }
            if hit.is_empty() {
                at = end + text[end..].chars().next().map_or(1, char::len_utf8);
                if last_end == Some(end) {
                    continue;
                }
            } else {
                at = end;
            }
            last_end = Some(end);
            resume = resume.max(end);
            if stats.matches < cap {
                lines.advance(text, counted..start, base, &mut offsets)?;
                let raw_start = offsets.at(start).raw;
                let line = lines.number;
                let byte_in_line = base + raw_start as u64 - lines.start;
                lines.advance(text, start..end, base, &mut offsets)?;
                counted = end;
                let raw_end = if start == end {
                    raw_start
                } else {
                    offsets.at(end).end
                };
                on_match(Match {
                    line,
                    byte_in_line,
                    len: raw_end - raw_start,
                    snippet: snippet(text, start, end),
                });
            }
            stats.matches += 1;
            if stats.matches.is_multiple_of(16_384) && !progress(stats.scanned_bytes) {
                stats.cancelled = true;
                return Ok(stats);
            }
        }
        if final_window {
            stats.scanned_bytes = doc.size();
            let _ = progress(stats.scanned_bytes);
            return Ok(stats);
        }
        if stats.matches < cap {
            lines.advance(text, counted..resume, base, &mut offsets)?;
        }
        adjacent = last_end == Some(resume);
        let left = offsets.at(context_start(text, resume));
        let next = offsets.at(resume);
        from = resume - left.utf8;
        prefix_raw = next.raw - left.raw;
        base += left.raw as u64;
        take = if retry { grow(take)? } else { span };
        stats.scanned_bytes = base + prefix_raw as u64;
        if !progress(stats.scanned_bytes) {
            stats.cancelled = true;
            return Ok(stats);
        }
    }
}

fn grow(take: usize) -> Result<usize, CoreError> {
    if take >= MAX_WINDOW {
        return Err(CoreError::InvalidPattern(
            "match exceeds the 64 MiB streaming search window".into(),
        ));
    }
    Ok((take * 2).min(MAX_WINDOW))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::encode_all;
    use std::fs;
    use std::io::Write;
    use std::path::PathBuf;

    fn temp_log(name: &str, bytes: &[u8]) -> PathBuf {
        let mut dir = std::env::temp_dir();
        static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let id = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        dir.push(format!(
            "lumelog_search_{}_{name}_{id}.log",
            std::process::id()
        ));
        let mut f = std::fs::File::create(&dir).unwrap();
        f.write_all(bytes).unwrap();
        dir
    }

    fn q(pattern_text: &str, mode: Mode, encoding: EncodingLabel, case: bool) -> SearchQuery {
        SearchQuery {
            pattern_text: pattern_text.to_string(),
            mode,
            encoding,
            case_sensitive: case,
        }
    }

    // Collect hits without snippets-heavy checks.
    fn collect(doc: &mut DocFile, query: &SearchQuery) -> (Vec<Match>, SearchStats) {
        let mut hits = Vec::new();
        let stats = search_stream(doc, query, |m| hits.push(m), |_| true).unwrap();
        (hits, stats)
    }

    #[test]
    fn literal_hits_gbk_chinese() {
        // "错误" appears twice in a GBK log; the query is the same word encoded
        // to GBK, so a byte-space scan must find exactly those two spots.
        let text = "动力系统 错误 记录\n正常 心跳\n再次的 错误 结束\n";
        let bytes = encode_all(EncodingLabel::Gbk, text).bytes;
        let p = temp_log("gbk", &bytes);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let (hits, stats) = collect(
            &mut doc,
            &q("错误", Mode::Literal, EncodingLabel::Gbk, true),
        );
        assert_eq!(hits.len(), 2, "two GBK 错误 hits");
        assert_eq!(stats.matches, 2);
        assert_eq!(stats.scanned_bytes, bytes.len() as u64);
        assert_eq!(hits[0].line, 0);
        assert_eq!(hits[1].line, 2);
        // snippet decodes back to the Chinese context, not mojibake.
        assert!(hits[0].snippet.contains("错误"), "{:?}", hits[0].snippet);
        fs::remove_file(&p).ok();
    }

    #[test]
    fn regex_overlap_match_not_missed_not_doubled() {
        // Tiny window/overlap forces a seam. A literal "ABCD" straddles the
        // boundary between one window's committed region and the next window's
        // overlap; it must be found exactly once.
        // window 8, overlap 4 -> step 4: committed regions [0,4),[4,8),...
        // Place "ABCD" at byte 2 so it spans [2,6): partly committed, partly tail.
        let data = b"xxABCDyyzzABCDww";
        let p = temp_log("seam", data);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let mut hits = Vec::new();
        let stats = search_with_window(
            &mut doc,
            &q("ABCD", Mode::Literal, EncodingLabel::Utf8, true),
            &mut |m| hits.push(m),
            &mut |_| true,
            8,
            4,
            None,
        )
        .unwrap();
        let starts: Vec<u64> = hits.iter().map(|h| h.byte_in_line).collect();
        assert_eq!(stats.matches, 2, "both ABCD occurrences found once each");
        assert_eq!(starts, vec![2, 10], "no doubling, no miss: {starts:?}");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn cancel_stops_early() {
        // Two windows (window 8, step 4 over a 16-byte file => 4 windows).
        // Cancel after the 2nd progress call; matches must be fewer than a full
        // scan reports, and cancelled is set.
        let data = b"AAxxAAxxAAxxAAxx";
        let p = temp_log("cancel", data);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();

        let mut calls = 0u32;
        let mut hits = Vec::new();
        let stats = search_with_window(
            &mut doc,
            &q("AA", Mode::Literal, EncodingLabel::Utf8, true),
            &mut |m| hits.push(m),
            &mut |_| {
                calls += 1;
                calls < 2 // false on the 2nd call cancels
            },
            8,
            4,
            None,
        )
        .unwrap();
        assert!(stats.cancelled, "cancel must be reported");
        // A full scan finds 6 "AA"?? (overlapping not counted; find_iter is
        // non-overlapping: positions 0,8 -> within 16 bytes with step windows).
        // Regardless of the exact full count, cancelling mid-way finds fewer.
        let full = {
            let mut d2 = DocFile::open(&p, 1 << 20).unwrap();
            let (h, _) = collect(&mut d2, &q("AA", Mode::Literal, EncodingLabel::Utf8, true));
            h.len()
        };
        assert!(
            stats.matches < full as u64,
            "cancelled {} should be < full {full}",
            stats.matches
        );
        fs::remove_file(&p).ok();
    }

    #[test]
    fn cap_limits_emitted_hits_but_keeps_full_count() {
        // `--max` must cap the returned hits and, once reached, stop paying the
        // per-hit snippet cost — while the summary still reports every match and
        // the full scanned size (B05: 131k hits, only 20 printed, ~49s before).
        let data = b"AAxxAAxxAAxxAAxx";
        let p = temp_log("cap", data);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let mut hits = Vec::new();
        let stats = search_stream_capped(
            &mut doc,
            &q("AA", Mode::Literal, EncodingLabel::Utf8, true),
            Some(2),
            |m| hits.push(m),
            |_| true,
        )
        .unwrap();
        assert_eq!(hits.len(), 2, "output stops at the cap");
        assert_eq!(stats.matches, 4, "summary still counts every match");
        assert_eq!(
            stats.scanned_bytes,
            data.len() as u64,
            "full scan completed"
        );

        // A zero cap is the same as `--max 0`: no snippets, full stats.
        let mut none = Vec::new();
        let stats = search_stream_capped(
            &mut doc,
            &q("AA", Mode::Literal, EncodingLabel::Utf8, true),
            Some(0),
            |m| none.push(m),
            |_| true,
        )
        .unwrap();
        assert!(none.is_empty());
        assert_eq!(stats.matches, 4);
        fs::remove_file(&p).ok();
    }

    #[test]
    fn line_number_correct() {
        // "needle" is on the 3rd line (index 2); hit line must report 2 and the
        // byte_in_line must be its offset within that line.
        let data = b"one\ntwo\nxxx needle yyy\nfour\n";
        let p = temp_log("lines", data);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let (hits, _) = collect(
            &mut doc,
            &q("needle", Mode::Literal, EncodingLabel::Utf8, true),
        );
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].line, 2, "0-based line index");
        // line 2 starts at byte 8 ("one\ntwo\n"); "xxx " is 4 bytes -> offset 4
        assert_eq!(hits[0].byte_in_line, 4);
        fs::remove_file(&p).ok();
    }

    #[test]
    fn stats_counts_all_matches_gb18030_file() {
        // Every "ERROR" in an ASCII-in-GB18030 file is counted; multi-hit line.
        let text = "ERROR a\nb ERROR c ERROR\nd\n";
        let bytes = encode_all(EncodingLabel::Gb18030, text).bytes;
        let p = temp_log("gb18030", &bytes);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let (hits, stats) = collect(
            &mut doc,
            &q("ERROR", Mode::Literal, EncodingLabel::Gb18030, true),
        );
        assert_eq!(stats.matches, 3);
        assert_eq!(hits.len(), 3);
        assert_eq!(hits[1].line, 1);
        assert_eq!(hits[2].line, 1, "two ERRORs share line 1");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn utf16_both_orders_bom_or_not_with_surrogates_and_crlf() {
        for label in [EncodingLabel::Utf16Le, EncodingLabel::Utf16Be] {
            for bom in [true, false] {
                let raw = encode_all(label, "🚗温度错误 1\r\n上车🚗错误 25\n末尾").bytes;
                let bytes = &raw[if bom { 0 } else { 2 }..];
                let p = temp_log("wide", bytes);
                let mut doc = DocFile::open_deferred(&p, 1 << 20).unwrap();
                doc.set_encoding(label).unwrap();
                for (mode, pattern, lengths) in [
                    (Mode::Literal, "错误", [4, 4]),
                    (Mode::Regex, r"错误 \d+", [8, 10]),
                ] {
                    let query = q(pattern, mode, label, true);
                    let (hits, stats) = collect(&mut doc, &query);
                    assert_eq!(stats.matches, 2);
                    assert_eq!(stats.scanned_bytes, bytes.len() as u64);
                    assert_eq!(hits[0].byte_in_line, if bom { 10 } else { 8 });
                    assert_eq!(hits[1].byte_in_line, 8);
                    assert_eq!([hits[0].len, hits[1].len], lengths);
                    assert_eq!(hits[1].line, 1);
                    assert_eq!(hits[0].snippet, "🚗温度错误 1");
                    assert_eq!(hits[1].snippet, "上车🚗错误 25");
                }
                assert!(!doc.index_done(), "search should not build a line index");
                fs::remove_file(p).ok();
            }
        }
    }

    #[test]
    fn bom_is_only_stripped_once_and_eof_anchor_is_real() {
        let bytes = encode_all(EncodingLabel::Utf8Bom, "错误\n第二错误\n\u{feff}错误").bytes;
        let p = temp_log("bom", &bytes);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let (hits, _) = collect(
            &mut doc,
            &q("错误", Mode::Literal, EncodingLabel::Utf8Bom, true),
        );
        assert_eq!(
            hits.iter().map(|h| h.byte_in_line).collect::<Vec<_>>(),
            [3, 6, 3]
        );
        assert!(hits[2].snippet.starts_with('\u{feff}'));
        let (hits, _) = collect(
            &mut doc,
            &q(r"\A错误|\z", Mode::Regex, EncodingLabel::Utf8Bom, true),
        );
        assert_eq!(hits.len(), 2);
        assert_eq!((hits[1].line, hits[1].byte_in_line, hits[1].len), (2, 9, 0));
        fs::remove_file(p).ok();
    }

    #[test]
    fn legacy_regex_and_literal_respect_character_boundaries() {
        let p = temp_log("trails", b"\x81A A\n\x81a Aa");
        let mut doc = DocFile::open_with_encoding(&p, 1 << 20, EncodingLabel::Gbk).unwrap();
        let (hits, _) = collect(&mut doc, &q("A", Mode::Literal, EncodingLabel::Gbk, false));
        assert_eq!(
            hits.iter().map(|h| h.byte_in_line).collect::<Vec<_>>(),
            [3, 3, 4]
        );
        fs::remove_file(p).ok();
        for label in [
            EncodingLabel::Gbk,
            EncodingLabel::Gb18030,
            EncodingLabel::Big5,
        ] {
            let prefix = if label == EncodingLabel::Gb18030 {
                "台架🚗"
            } else {
                "台架"
            };
            let bytes = encode_all(label, &format!("{prefix}溫度 1\n第二溫度 12")).bytes;
            let p = temp_log("legacy", &bytes);
            let mut doc = DocFile::open_with_encoding(&p, 1 << 20, label).unwrap();
            let (hits, _) = collect(&mut doc, &q(r"溫度\s+\d+", Mode::Regex, label, true));
            assert_eq!(hits.len(), 2, "{label:?}");
            assert_eq!(
                hits[0].byte_in_line,
                encode_all(label, prefix).bytes.len() as u64
            );
            assert_eq!((hits[1].line, hits[1].byte_in_line, hits[1].len), (1, 4, 7));
            fs::remove_file(p).ok();
        }
    }

    #[test]
    fn windowed_results_agree_with_whole_input_at_unicode_seams() {
        let content = format!(
            "{}END\n{}END\n",
            "A🚗B 错误 ".repeat(30),
            "Á🚗a 错误 ".repeat(25)
        );
        for label in [
            EncodingLabel::Utf8Bom,
            EncodingLabel::Utf16Le,
            EncodingLabel::Utf16Be,
            EncodingLabel::Gb18030,
        ] {
            let bytes = encode_all(label, &content).bytes;
            let p = temp_log("unicode-seams", &bytes);
            let mut doc = DocFile::open_with_encoding(&p, 1 << 20, label).unwrap();
            for pattern in [
                r"错误",
                r"(?m)^A|\bEND\b|\z",
                r"🚗[AB] 错误",
                r"END\nÁ🚗",
                r"\b",
                r"🚗?",
                r"[^ ]+",
                r".+",
            ] {
                let query = q(pattern, Mode::Regex, label, false);
                let (expected, _) = collect(&mut doc, &query);
                let re = compile(&query).unwrap();
                assert_eq!(
                    expected.len(),
                    re.find_iter(&content).count(),
                    "{label:?}: {pattern}"
                );
                for window in [57, 79, 113] {
                    let mut hits = vec![];
                    let stats = search_with_window(
                        &mut doc,
                        &query,
                        &mut |m| hits.push(m),
                        &mut |_| true,
                        window,
                        24,
                        None,
                    )
                    .unwrap();
                    assert_eq!(stats.scanned_bytes, bytes.len() as u64);
                    assert_eq!(hits.len(), expected.len(), "{label:?} {pattern} w={window}");
                    for (i, (got, want)) in hits.iter().zip(&expected).enumerate() {
                        assert_eq!(
                            (got.line, got.byte_in_line, got.len),
                            (want.line, want.byte_in_line, want.len),
                            "{label:?} {pattern} w={window} #{i}"
                        );
                    }
                }
            }
            fs::remove_file(p).ok();
        }
    }

    #[test]
    fn invalid_sequences_preserve_raw_offsets_on_both_sides() {
        for (label, bytes) in [
            (EncodingLabel::Utf8, &b"ab\xfe\xfeCD\xE2\x82"[..]),
            (EncodingLabel::Gbk, &b"ab\xff\xffCD\x81"[..]),
            (EncodingLabel::Utf16Le, &b"a\0b\0\0\xD8\0\xD8C\0D\0x"[..]),
        ] {
            let p = temp_log("invalid", bytes);
            let mut doc = DocFile::open_with_encoding(&p, 1 << 20, label).unwrap();
            let (hits, _) = collect(&mut doc, &q("CD", Mode::Literal, label, true));
            assert_eq!(
                hits[0].byte_in_line,
                if label == EncodingLabel::Utf16Le {
                    8
                } else {
                    4
                }
            );
            let (hits, _) = collect(&mut doc, &q(r".", Mode::Regex, label, true));
            assert_eq!(hits.iter().map(|h| h.len).sum::<usize>(), bytes.len());
            fs::remove_file(p).ok();
        }
    }

    #[test]
    fn dense_count_can_cancel_before_the_first_window_finishes() {
        let p = temp_log("cancel-dense", &vec![b'x'; 100_000]);
        let mut doc = DocFile::open_deferred(&p, 1 << 20).unwrap();
        let stats = search_stream_capped(
            &mut doc,
            &q("x", Mode::Literal, EncodingLabel::Utf8, true),
            Some(0),
            |_| panic!("no output"),
            |_| false,
        )
        .unwrap();
        assert!(stats.cancelled);
        assert!(stats.matches > 0 && stats.matches < 100_000);
        fs::remove_file(p).ok();
    }

    #[test]
    fn truncated_snapshot_fails_instead_of_returning_a_partial_total() {
        let p = temp_log("short", b"hit\nhit\n");
        let mut doc = DocFile::open_deferred(&p, 1 << 20).unwrap();
        fs::write(&p, b"hit\n").unwrap();
        let result = search_stream(
            &mut doc,
            &q("hit", Mode::Literal, EncodingLabel::Utf8, true),
            |_| {},
            |_| true,
        );
        assert!(matches!(result, Err(CoreError::Io(e)) if e.kind() == ErrorKind::UnexpectedEof));
        fs::remove_file(p).ok();
    }

    #[test]
    fn case_insensitive_finds_both_cases() {
        let data = b"Error error ERROR\n";
        let p = temp_log("ci", data);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let (hits, _) = collect(
            &mut doc,
            &q("error", Mode::Literal, EncodingLabel::Utf8, false),
        );
        assert_eq!(hits.len(), 3, "case-insensitive literal matches all forms");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn regex_mode_alternation_over_utf8() {
        let data = b"log error warn error fatal\n";
        let p = temp_log("regex", data);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let (hits, _) = collect(
            &mut doc,
            &q("err(or|no)", Mode::Regex, EncodingLabel::Utf8, true),
        );
        assert_eq!(hits.len(), 2);
        fs::remove_file(&p).ok();
    }

    /// Hit start offsets for a single-line haystack (no newline -> `line 0`, so
    /// `byte_in_line == absolute offset`). Used to compare a windowed scan
    /// against a whole-file reference.
    fn starts(data: &[u8], query: &SearchQuery, window: usize, overlap: usize) -> Vec<u64> {
        let p = temp_log("starts", data);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let mut v = Vec::new();
        search_with_window(
            &mut doc,
            query,
            &mut |m| v.push(m.byte_in_line),
            &mut |_| true,
            window,
            overlap,
            None,
        )
        .unwrap();
        fs::remove_file(&p).ok();
        v
    }

    #[test]
    fn dense_matches_across_seam_equal_whole_file() {
        // C1 guard: a windowed scan must equal a single-window (whole-file)
        // reference even for dense adjacent hits that straddle seams. A naive
        // `cursor = win_start + step` advance drops/replaces hits here.
        let data = b"AAAAAAAAAB"; // literal "AA": whole-file find_iter {0,2,4,6}
        let whole = starts(
            data,
            &q("AA", Mode::Literal, EncodingLabel::Utf8, true),
            data.len() + 16,
            3,
        );
        assert_eq!(whole, vec![0, 2, 4, 6], "reference");
        for (window, overlap) in [(8usize, 3usize), (6, 3), (5, 3), (10, 4), (4, 2)] {
            let got = starts(
                data,
                &q("AA", Mode::Literal, EncodingLabel::Utf8, true),
                window,
                overlap,
            );
            assert_eq!(got, whole, "literal dense w={window} o={overlap}: {got:?}");
        }

        let data = b"123456789"; // regex [0-9]{3}: whole-file find_iter {0,3,6}
        let whole = starts(
            data,
            &q("[0-9]{3}", Mode::Regex, EncodingLabel::Utf8, true),
            data.len() + 16,
            3,
        );
        assert_eq!(whole, vec![0, 3, 6], "reference");
        for (window, overlap) in [(8usize, 3usize), (6, 4), (5, 3)] {
            let got = starts(
                data,
                &q("[0-9]{3}", Mode::Regex, EncodingLabel::Utf8, true),
                window,
                overlap,
            );
            assert_eq!(got, whole, "regex dense w={window} o={overlap}: {got:?}");
        }
    }

    #[test]
    fn empty_pattern_rejected_both_modes() {
        let p = temp_log("empty", b"abc");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        for mode in [Mode::Literal, Mode::Regex] {
            let err = search_stream(
                &mut doc,
                &q("", mode, EncodingLabel::Utf8, true),
                |_| {},
                |_| true,
            )
            .unwrap_err();
            assert!(
                matches!(err, CoreError::InvalidPattern(_)),
                "{mode:?} got {err:?}"
            );
        }
        fs::remove_file(&p).ok();
    }

    #[test]
    fn unmappable_literal_pattern_rejected() {
        // A GBK query the codec cannot represent degrades to `?` in encode_all;
        // searching that would silently match every literal `?`. Refuse instead.
        let p = temp_log("unmap", b"what? where? now?");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let err = search_stream(
            &mut doc,
            &q("\u{1F600}", Mode::Literal, EncodingLabel::Gbk, true),
            |_| {},
            |_| true,
        )
        .unwrap_err();
        assert!(matches!(err, CoreError::InvalidPattern(_)), "got {err:?}");
        fs::remove_file(&p).ok();
    }

    #[test]
    fn invalid_regex_pattern_rejected() {
        let p = temp_log("badre", b"abc");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let err = search_stream(
            &mut doc,
            &q("(", Mode::Regex, EncodingLabel::Utf8, true),
            |_| {},
            |_| true,
        )
        .unwrap_err();
        assert!(matches!(err, CoreError::InvalidPattern(_)), "got {err:?}");
        fs::remove_file(&p).ok();
    }
}
