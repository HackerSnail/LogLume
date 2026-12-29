//! Read the selected records with an independent file cursor. The UI supplies
//! sorted inclusive line intervals, never a list of every line in a large drag.

use super::source::{changed, ReadSnapshot, RecordPrefix};
use super::DocFile;
use crate::encoding::{self, EncodingLabel};
use crate::error::CoreError;
use encoding_rs::DecoderResult;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

mod locate;
mod text;
pub use locate::{RecordBucket, RecordTarget};

const PAGE_BYTES: u64 = 64 * 1024;
const COPY_BYTES: usize = 256 * 1024;

#[derive(Debug)]
struct Interval {
    first: u32,
    last: u32,
    start: u64,
    end: u64,
}

/// A snapshot of the source ranges, without retaining the entire line index.
#[derive(Debug)]
pub struct RecordSelection {
    source: ReadSnapshot,
    ranges: Vec<Interval>,
    growing: bool,
}

#[derive(Debug)]
pub struct LinePage {
    pub text: String,
    pub page: u64,
    pub pages: u64,
    /// Body-relative byte range, excluding the file BOM and line ending.
    pub start: u64,
    pub end: u64,
    pub length: u64,
    pub file_offset: u64,
    pub invalid_count: usize,
}

impl DocFile {
    pub fn select_records(&self, ranges: &[[u32; 2]]) -> Result<RecordSelection, CoreError> {
        self.select_in(ranges, None)
    }

    /// Select from a previously scanned log. Completed record offsets
    /// remain valid across appends. Clamp the old unterminated row as well.
    pub fn select_record_prefix(
        &self,
        ranges: &[[u32; 2]],
        prefix: &RecordPrefix,
    ) -> Result<RecordSelection, CoreError> {
        if !prefix.matches(self) {
            return Err(changed());
        }
        self.select_in(ranges, Some(prefix))
    }

    fn select_in(
        &self,
        ranges: &[[u32; 2]],
        prefix: Option<&RecordPrefix>,
    ) -> Result<RecordSelection, CoreError> {
        if ranges.is_empty() || self.is_draft() {
            return Err(CoreError::LineOutOfRange);
        }
        let mut intervals: Vec<Interval> = Vec::with_capacity(ranges.len());
        for &[first, last] in ranges {
            if first > last
                || prefix.is_some_and(|p| u64::from(last) >= p.records)
                || (!self.index_done() && last as usize >= self.line_count() - 1)
                || intervals.last().is_some_and(|prev| first <= prev.last)
            {
                return Err(CoreError::LineOutOfRange);
            }
            let (start, _) = self
                .line_byte_range(first as usize)
                .ok_or(CoreError::LineOutOfRange)?;
            let (_, end) = self
                .line_byte_range(last as usize)
                .ok_or(CoreError::LineOutOfRange)?;
            let end = end.min(prefix.map_or(self.size(), |p| p.size));
            if end < start || (prefix.is_some() && end == start) {
                return Err(changed());
            }
            if let Some(prev) = intervals.last_mut().filter(|prev| first == prev.last + 1) {
                prev.last = last;
                prev.end = end;
            } else {
                intervals.push(Interval {
                    first,
                    last,
                    start,
                    end,
                });
            }
        }

        let mut source = self.capture_source(prefix.is_some())?;
        if let Some(prefix) = prefix {
            source.restrict(prefix)?;
        }
        Ok(RecordSelection {
            source,
            ranges: intervals,
            growing: prefix.is_some(),
        })
    }
}

impl RecordSelection {
    pub fn path(&self) -> &Path {
        self.source.path()
    }

    fn prefix(&self) -> u64 {
        if self.ranges[0].start > 0 {
            self.source.bom_len as u64
        } else {
            0
        }
    }

    pub fn bytes(&self) -> u64 {
        self.prefix() + self.ranges.iter().map(|r| r.end - r.start).sum::<u64>()
    }

    /// Stream original bytes including original terminators. If the selection
    /// starts later in a BOM-marked file, preserve the original BOM once.
    /// False means the caller cancelled and must discard its staged file.
    pub fn write_to(
        &mut self,
        output: &mut impl Write,
        mut keep_going: impl FnMut(u64) -> bool,
    ) -> Result<bool, CoreError> {
        let mut buf = vec![0; COPY_BYTES];
        let mut written = 0;
        let spans =
            std::iter::once((0, self.prefix())).chain(self.ranges.iter().map(|r| (r.start, r.end)));
        for (start, end) in spans {
            if start == end {
                continue;
            }
            self.source.file.seek(SeekFrom::Start(start))?;
            let mut left = end - start;
            while left != 0 {
                if !keep_going(written) {
                    return Ok(false);
                }
                let n = left.min(buf.len() as u64) as usize;
                self.source.file.read_exact(&mut buf[..n])?;
                output.write_all(&buf[..n])?;
                written += n as u64;
                left -= n as u64;
            }
        }
        if !keep_going(written) {
            return Ok(false);
        }
        self.verify_while(|| keep_going(written))
    }

    /// Revalidate an earlier contribution just before publishing a report
    /// assembled from multiple files. A false result means cancellation.
    pub fn verify_while(&mut self, running: impl FnMut() -> bool) -> Result<bool, CoreError> {
        if !self.growing {
            self.source.verify()?;
            return Ok(true);
        }
        match self.source.verify_selection(true, running) {
            Err(CoreError::Io(err)) if err.kind() == io::ErrorKind::Interrupted => Ok(false),
            result => result.map(|_| true),
        }
    }

    /// Complete records for the clipboard or a new buffer. Never return a
    /// truncated line. Count the line-number prefixes towards the same budget.
    pub fn text(&mut self, numbered: bool, limit: usize) -> Result<String, CoreError> {
        use std::fmt::Write as _;
        let mut result = String::new();
        let mut first_line = true;
        for r in &self.ranges {
            if r.end - r.start > (limit as u64).saturating_mul(2) {
                return Err(CoreError::TooLarge);
            }
            let data = read(&mut self.source.file, r.start, (r.end - r.start) as usize)?;
            let body = if r.start == 0 {
                &data[self.source.bom_len..]
            } else {
                &data
            };
            let (text, _) = self
                .source
                .label
                .encoding()
                .decode_without_bom_handling(body);
            let mut tail = text.as_ref();
            for line in r.first..=r.last {
                let record = if let Some((raw, rest)) = tail.split_once('\n') {
                    tail = rest;
                    raw.strip_suffix('\r').unwrap_or(raw)
                } else {
                    if line != r.last {
                        return Err(changed());
                    }
                    std::mem::take(&mut tail)
                };
                if !first_line {
                    result.push('\n');
                }
                first_line = false;
                if numbered {
                    let _ = write!(result, "{}\t", u64::from(line) + 1);
                }
                if record.len() > limit.saturating_sub(result.len()) || result.len() > limit {
                    return Err(CoreError::TooLarge);
                }
                result.push_str(record);
            }
            if !tail.is_empty() {
                return Err(changed());
            }
        }
        self.verify_while(|| true)?;
        Ok(result)
    }

    fn body_range(&mut self) -> Result<(u64, u64), CoreError> {
        if self.ranges.len() != 1 || self.ranges[0].first != self.ranges[0].last {
            return Err(CoreError::LineOutOfRange);
        }
        let row = &self.ranges[0];
        let origin = row.start.max(self.source.bom_len as u64);
        let mut length = row.end - origin;
        let wide = matches!(
            self.source.label,
            EncodingLabel::Utf16Le | EncodingLabel::Utf16Be
        );
        let tail_len = length.min(4);
        let tail = read(&mut self.source.file, row.end - tail_len, tail_len as usize)?;
        let (cr, lf): (&[u8], &[u8]) = match self.source.label {
            EncodingLabel::Utf16Le => (b"\r\0", b"\n\0"),
            EncodingLabel::Utf16Be => (b"\0\r", b"\0\n"),
            _ => (b"\r", b"\n"),
        };
        if !wide || length.is_multiple_of(2) {
            if let Some(tail) = tail.strip_suffix(lf) {
                length -= lf.len() as u64;
                if tail.ends_with(cr) {
                    length -= cr.len() as u64;
                }
            }
        }
        Ok((origin, length))
    }

    pub fn page(&mut self, requested: u64) -> Result<LinePage, CoreError> {
        let (origin, length) = self.body_range()?;
        let pages = length.div_ceil(PAGE_BYTES).max(1);
        let page = requested.min(pages - 1);
        let start = self.cut(origin, page * PAGE_BYTES)?;
        let end = if page + 1 == pages {
            length
        } else {
            self.cut(origin, (page + 1) * PAGE_BYTES)?
        };
        let file_offset = origin + start;
        let raw = read(&mut self.source.file, file_offset, (end - start) as usize)?;
        let decoded = encoding::decode_region(self.source.label, &raw);
        self.verify_while(|| true)?;
        Ok(LinePage {
            text: decoded.text,
            page,
            pages,
            start,
            end,
            length,
            file_offset,
            invalid_count: decoded.invalid_count,
        })
    }

    /// Back a page boundary up over any pending character. UTF-8 and aligned
    /// UTF-16 need only the last four bytes. For ambiguous legacy lead/trail
    /// bytes, restart after an ASCII separator or at the true record start.
    fn cut(&mut self, origin: u64, offset: u64) -> Result<u64, CoreError> {
        if offset == 0 {
            return Ok(0);
        }
        let mut at = match self.source.label {
            EncodingLabel::Utf8
            | EncodingLabel::Utf8Bom
            | EncodingLabel::Utf16Le
            | EncodingLabel::Utf16Be => offset.saturating_sub(4),
            EncodingLabel::Iso88591 | EncodingLabel::Koi8R | EncodingLabel::Koi8U => {
                return Ok(offset)
            }
            _ => {
                let near = offset.saturating_sub(4096);
                let tail = read(
                    &mut self.source.file,
                    origin + near,
                    (offset - near) as usize,
                )?;
                tail.iter()
                    .rposition(|&b| b < 0x30)
                    .map_or(0, |i| near + i as u64 + 1)
            }
        };
        let mut decoder = self
            .source
            .label
            .encoding()
            .new_decoder_without_bom_handling();
        let mut output = [0; 8192];
        self.source.file.seek(SeekFrom::Start(origin + at))?;
        let mut bytes = vec![0; (offset - at).min(PAGE_BYTES) as usize];
        while at < offset {
            let n = (offset - at).min(PAGE_BYTES) as usize;
            self.source.file.read_exact(&mut bytes[..n])?;
            let mut source = &bytes[..n];
            while !source.is_empty() {
                let (_, read, _, _) = decoder.decode_to_utf8(source, &mut output, false);
                source = &source[read..];
            }
            at += n as u64;
        }
        let (status, _, _) = decoder.decode_to_utf8_without_replacement(&[], &mut output, true);
        Ok(match status {
            DecoderResult::Malformed(bad, extra) => offset - u64::from(bad) - u64::from(extra),
            _ => offset,
        })
    }
}

fn read(file: &mut File, start: u64, len: usize) -> io::Result<Vec<u8>> {
    let mut data = vec![0; len];
    file.seek(SeekFrom::Start(start))?;
    file.read_exact(&mut data)?;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::{encode_all, EncodingLabel::*};
    use std::fs;

    fn source(label: EncodingLabel, text: &str) -> (tempfile::NamedTempFile, DocFile) {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(&encode_all(label, text).bytes).unwrap();
        let doc = DocFile::open_with_encoding(f.path(), u64::MAX, label).unwrap();
        (f, doc)
    }

    #[test]
    fn frozen_log_ranges_include_only_the_previous_partial_record_across_appends() {
        for label in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030] {
            let (mut file, mut doc) = source(label, "skip\n电流\r\nignore\nERROR 过载");
            let prefix = doc.record_prefix();
            assert_eq!(prefix.records, 4);
            let json = serde_json::to_string(&prefix).unwrap();
            let saved = serde_json::from_str::<RecordPrefix>(&json).unwrap();
            assert_eq!(saved, prefix);
            let extra = encode_all(label, "解除\r\n下一行\r\n").bytes;
            file.write_all(&extra[doc.bom_len()..]).unwrap();
            file.flush().unwrap();
            doc.try_append().unwrap();
            let mut frozen = doc.select_record_prefix(&[[1, 1], [3, 3]], &saved).unwrap();
            let mut ordinary = doc.select_records(&[[3, 3]]).unwrap();
            assert!(doc.select_record_prefix(&[[4, 4]], &saved).is_err());
            file.write_all(&extra[doc.bom_len()..]).unwrap();
            file.flush().unwrap();
            assert!(ordinary.text(false, 1024).is_err());
            assert_eq!(frozen.text(true, 1024).unwrap(), "2\t电流\n4\tERROR 过载");
            let mut out = vec![];
            assert!(frozen.write_to(&mut out, |_| true).unwrap());
            assert_eq!(out, encode_all(label, "电流\r\nERROR 过载").bytes);
            let mut row = doc.select_record_prefix(&[[3, 3]], &saved).unwrap();
            assert_eq!(row.page(0).unwrap().text, "ERROR 过载");
            assert!(row
                .locate(RecordTarget::Literal("解除"), |_, _| true)
                .unwrap()
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn frozen_ranges_detect_a_middle_overwrite_and_reject_another_open_or_encoding() {
        let long = format!("start\n{}\nERROR\n{}\n", "a".repeat(620), "b".repeat(710));
        let (mut file, mut doc) = source(Utf8, &long);
        let prefix = doc.record_prefix();
        assert_eq!(prefix.records, 4);
        assert!(doc.select_record_prefix(&[[4, 4]], &prefix).is_err());
        let mut selected = doc.select_record_prefix(&[[2, 2]], &prefix).unwrap();
        file.seek(SeekFrom::Start(627)).unwrap();
        file.write_all(b"FAULT").unwrap();
        file.flush().unwrap();
        assert!(selected.text(false, 100).is_err());
        assert!(selected.write_to(&mut Vec::new(), |_| true).is_err());
        let new = DocFile::open_with_encoding(file.path(), u64::MAX, Utf8).unwrap();
        assert!(!prefix.matches(&new));
        doc.set_encoding(Gbk).unwrap();
        doc.set_encoding(Utf8).unwrap();
        assert!(!prefix.matches(&doc));
    }

    #[test]
    fn empty_files_and_bom_only_logs_have_no_extractable_records() {
        for label in [Utf8, Utf8Bom, Utf16Le, Utf16Be] {
            let (_file, doc) = source(label, "");
            assert_eq!(doc.line_count(), 1);
            assert_eq!(doc.record_count(), 0);
            assert_eq!(doc.record_prefix().records, 0);
        }
    }

    #[test]
    fn frozen_verification_is_cancellable_and_an_invalid_boundary_cannot_panic() {
        let (_file, doc) = source(Utf8Bom, "hello\nworld\n");
        let mut prefix = doc.record_prefix();
        let mut selected = doc.select_record_prefix(&[[0, 1]], &prefix).unwrap();
        let mut checks = 0;
        assert!(!selected
            .write_to(&mut vec![], |_| {
                checks += 1;
                checks <= 2
            })
            .unwrap());
        prefix.size = 1;
        assert!(doc.select_record_prefix(&[[0, 0]], &prefix).is_err());
        prefix.size = doc.size();
        prefix.digest = None;
        assert!(doc.select_record_prefix(&[[0, 0]], &prefix).is_err());
    }

    #[test]
    fn sparse_selection_excludes_hidden_lines_and_preserves_original_bom_once() {
        for label in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030] {
            let (_file, doc) = source(label, "omit\n电压\r\n\nhidden\n电流\r");
            let mut sel = doc.select_records(&[[1, 1], [2, 2], [4, 4]]).unwrap();
            assert_eq!(sel.ranges.len(), 2);
            assert_eq!(sel.text(false, 100).unwrap(), "电压\n\n电流\r");
            assert_eq!(sel.text(true, 100).unwrap(), "2\t电压\n3\t\n5\t电流\r");
            let mut result = vec![];
            assert!(sel.write_to(&mut result, |_| true).unwrap());
            assert_eq!(result, encode_all(label, "电压\r\n\n电流\r").bytes);
            assert_eq!(sel.bytes(), result.len() as u64);
            let mut all = doc.select_records(&[[0, 4]]).unwrap();
            result.clear();
            assert!(all.write_to(&mut result, |_| true).unwrap());
            assert_eq!(result, fs::read(_file.path()).unwrap());
        }
    }

    #[test]
    fn page_cuts_never_split_characters_or_emit_a_false_replacement() {
        for (label, filler, token) in [
            (Utf8Bom, 65535, "🚗"),
            (Utf16Le, 32767, "🚗"),
            (Utf16Be, 32767, "🚗"),
            (Gb18030, 65533, "🚗"),
            (Gb18030, 65534, "🚗"),
            (Gb18030, 65535, "🚗"),
            (Gbk, 65535, "电"),
            (Big5, 65535, "台"),
            (ShiftJis, 65535, "車"),
            (EucKr, 65535, "차"),
            (EucJp, 65535, "車"),
        ] {
            let body = format!("{}{}END", "1".repeat(filler), token.repeat(70_000));
            let (_file, doc) = source(label, &format!("{body}\r\nsecond\n"));
            let mut sel = doc.select_records(&[[0, 0]]).unwrap();
            let first = sel.page(0).unwrap();
            assert_eq!(first.text, "1".repeat(filler), "{label:?}");
            let mut joined = String::new();
            let mut last = 0;
            for i in 0..first.pages {
                let part = sel.page(i).unwrap();
                assert_eq!(part.invalid_count, 0, "{label:?} page {i}");
                assert_eq!(last, part.start);
                assert!(part.end - part.start <= PAGE_BYTES + 3);
                joined.push_str(&part.text);
                last = part.end;
            }
            assert_eq!(last, first.length);
            assert!(joined == body, "{label:?} filler {filler}");
            let last = sel.page(u64::MAX).unwrap();
            assert!(last.text.ends_with("END"));
            assert_eq!(last.end, last.length);
        }
    }

    #[test]
    fn selection_keeps_blank_lines_and_interior_bom_but_not_crlf() {
        let (_file, doc) = source(Utf16Le, "first\n\u{feff}x\r\n\n");
        let mut sel = doc.select_records(&[[1, 3]]).unwrap();
        assert_eq!(sel.text(false, 100).unwrap(), "\u{feff}x\n\n");
        assert!(sel.page(0).is_err());
        let row = doc.select_records(&[[1, 1]]).unwrap().page(0).unwrap();
        assert_eq!(row.text, "\u{feff}x");
        assert_eq!(row.file_offset, 14);
        assert_eq!(row.length, 4);
        let blank = doc.select_records(&[[3, 3]]).unwrap().page(20).unwrap();
        assert_eq!((blank.pages, blank.page, blank.length), (1, 0, 0));
    }

    #[test]
    fn refuses_unindexed_overlapping_reversed_and_out_of_bounds_intervals() {
        let (f, doc) = source(Utf8, "a\nb\nc");
        for ranges in [&[][..], &[[1, 0]], &[[0, 2], [2, 2]], &[[0, 3]]] {
            assert!(doc.select_records(ranges).is_err());
        }
        let mut partial = DocFile::open_deferred(f.path(), u64::MAX).unwrap();
        partial.index_step(3).unwrap();
        assert!(partial.select_records(&[[0, 0]]).is_ok());
        assert!(partial.select_records(&[[1, 1]]).is_err());
    }

    #[test]
    fn verifies_samples_again_after_a_same_size_write_with_restored_mtime() {
        let (f, doc) = source(Utf8, &"a".repeat(2 * COPY_BYTES));
        let mut records = doc.select_records(&[[0, 0]]).unwrap();
        let mut writer = fs::OpenOptions::new().write(true).open(f.path()).unwrap();
        let result = records.write_to(&mut io::sink(), |n| {
            if n == COPY_BYTES as u64 {
                writer.seek(SeekFrom::End(-1)).unwrap();
                writer.write_all(b"X").unwrap();
                writer.set_modified(doc.mtime()).unwrap();
            }
            true
        });
        assert!(matches!(result, Err(CoreError::Io(_))));
    }

    #[test]
    fn refuses_clipped_copy_and_stale_source_and_cancels_mid_record() {
        let (f, doc) = source(Utf8, &"A".repeat(COPY_BYTES * 3));
        let mut sel = doc.select_records(&[[0, 0]]).unwrap();
        assert!(matches!(sel.text(false, 10), Err(CoreError::TooLarge)));
        let mut out = vec![];
        assert!(!sel.write_to(&mut out, |n| n < COPY_BYTES as u64).unwrap());
        assert_eq!(out.len(), COPY_BYTES);
        let mut changed = false;
        let result = sel.write_to(&mut io::sink(), |n| {
            if n > 0 && !changed {
                fs::OpenOptions::new()
                    .append(true)
                    .open(f.path())
                    .unwrap()
                    .write_all(b"x")
                    .unwrap();
                changed = true;
            }
            true
        });
        assert!(matches!(result, Err(CoreError::Io(_))));
        assert!(doc.select_records(&[[0, 0]]).is_err());
    }
}
