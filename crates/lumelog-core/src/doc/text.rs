//! Byte-bounded text access. Display previews may clip a giant record, but
//! every caller that consumes document content either gets it all or an error.

use super::DocFile;
use crate::encoding::{self, IncrementalDecoder};
use crate::error::CoreError;
use std::io::{self, ErrorKind};

/// Also the maximum size of a document the editor materializes in memory.
pub const MAX_TEXT_BYTES: u64 = 200 * 1024 * 1024;
const STREAM_BYTES: usize = 256 * 1024;

#[derive(Default, Debug)]
pub struct TextWindow {
    pub text: String,
    pub invalid_count: usize,
    /// (absolute zero-based line number, source length including line ending).
    /// Populated only for explicitly requested display previews.
    pub clipped: Vec<(u32, u64)>,
}

impl DocFile {
    fn line_span(&self, first: usize, count: usize) -> Result<(u64, u64), CoreError> {
        let (start, _) = self
            .line_byte_range(first)
            .ok_or(CoreError::LineOutOfRange)?;
        if count == 0 {
            return Ok((start, start));
        }
        let last = first.saturating_add(count).min(self.line_count()) - 1;
        let (_, end) = self
            .line_byte_range(last)
            .ok_or(CoreError::LineOutOfRange)?;
        Ok((start, end))
    }

    fn exact_window(&mut self, offset: u64, size: usize) -> Result<Vec<u8>, CoreError> {
        let bytes = self.read_window(offset, size)?;
        if bytes.len() != size {
            return Err(io::Error::new(ErrorKind::UnexpectedEof, "file shrank during read").into());
        }
        Ok(bytes)
    }

    fn decode_span(&mut self, start: u64, end: u64) -> Result<encoding::Decoded, CoreError> {
        if end - start > MAX_TEXT_BYTES {
            return Err(CoreError::TooLarge);
        }
        let bytes = self.exact_window(start, (end - start) as usize)?;
        Ok(if start == 0 {
            encoding::decode_all(self.encoding(), &bytes)
        } else {
            encoding::decode_region(self.encoding(), &bytes)
        })
    }

    /// Decode full text without duplicating it in the character map or LRU.
    pub fn text_at(&mut self, first: usize, count: usize) -> Result<TextWindow, CoreError> {
        let (start, end) = self.line_span(first, count)?;
        let decoded = self.decode_span(start, end)?;
        Ok(TextWindow {
            text: decoded.text,
            invalid_count: decoded.invalid_count,
            clipped: Vec::new(),
        })
    }

    /// A display-only budget shared among the requested rows. Never flush a
    /// partially decoded code point at the cut, or it would create a false
    /// invalid-encoding warning. Keep a separator for every following record.
    pub fn preview_at(
        &mut self,
        first: usize,
        count: usize,
        budget: usize,
    ) -> Result<TextWindow, CoreError> {
        let (start, end) = self.line_span(first, count)?;
        let budget = budget.min(MAX_TEXT_BYTES as usize);
        if end - start <= budget as u64 {
            return self.text_at(first, count);
        }
        let count = count.min(self.line_count() - first);
        let limit = budget / count;
        if limit < 4 {
            return Err(CoreError::TooLarge);
        }
        let mut result = TextWindow::default();
        let mut pending = start;
        for line in first..first + count {
            let (a, b) = self
                .line_byte_range(line)
                .ok_or(CoreError::LineOutOfRange)?;
            if b - a <= limit as u64 {
                continue;
            }
            if pending < a {
                let part = self.decode_span(pending, a)?;
                result.text.push_str(&part.text);
                result.invalid_count += part.invalid_count;
            }
            let raw = self.exact_window(a, limit)?;
            let mut decoder = IncrementalDecoder::at_offset(self.encoding(), a)?;
            let part = decoder.feed(&raw);
            result.text.push_str(&part.text);
            result.invalid_count += part.invalid_count;
            result.clipped.push((line as u32, b - a));
            if line + 1 < self.line_count() {
                result.text.push('\n');
            }
            pending = b;
        }
        if pending < end {
            let part = self.decode_span(pending, end)?;
            result.text.push_str(&part.text);
            result.invalid_count += part.invalid_count;
        }
        Ok(result)
    }

    /// Number of complete lines fitting in a scan buffer. Always let the caller
    /// attempt one long record so a small budget cannot cause an endless loop.
    pub fn lines_fitting(&self, first: usize, count: usize, budget: u64) -> usize {
        let mut hi = count.min(self.line_count().saturating_sub(first));
        if hi <= 1 {
            return hi;
        }
        let mut lo = 1;
        while lo < hi {
            let mid = lo + (hi - lo).div_ceil(2);
            if self
                .line_span(first, mid)
                .is_ok_and(|(a, b)| b - a <= budget)
            {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        lo
    }

    /// Decode any range of complete records incrementally, even a single
    /// multi-gigabyte line. The callback may stop on an output error.
    pub fn stream_text(
        &mut self,
        first: usize,
        count: usize,
        mut write: impl FnMut(&str) -> io::Result<()>,
    ) -> Result<(), CoreError> {
        let (mut at, end) = self.line_span(first, count)?;
        let mut decoder = IncrementalDecoder::at_offset(self.encoding(), at)?;
        while at < end {
            let want = (end - at).min(STREAM_BYTES as u64) as usize;
            let bytes = self.exact_window(at, want)?;
            write(&decoder.feed(&bytes).text)?;
            at += want as u64;
        }
        write(&decoder.finish().text)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::{encode_all, EncodingLabel};
    use std::io::Write;

    #[test]
    fn preview_clipping_preserves_rows_and_does_not_create_replacement_characters() {
        for label in [
            EncodingLabel::Utf8Bom,
            EncodingLabel::Utf16Le,
            EncodingLabel::Utf16Be,
            EncodingLabel::Gb18030,
        ] {
            let text = format!("ok\n🚗{}🚗\nEND", "🚗".repeat(100));
            let mut file = tempfile::NamedTempFile::new().unwrap();
            let bytes = encode_all(label, &text).bytes;
            file.write_all(&bytes).unwrap();
            let mut doc = DocFile::open_with_encoding(file.path(), 1024, label).unwrap();
            let preview = doc.preview_at(0, 3, 33).unwrap();
            assert_eq!(preview.text, "ok\n🚗🚗\nEND", "{label:?}");
            assert_eq!(preview.invalid_count, 0);
            assert_eq!(preview.clipped.len(), 1);
            assert_eq!(preview.clipped[0].0, 1);
            assert!(preview.clipped[0].1 > 400);
            let full = doc.text_at(0, 3).unwrap();
            assert_eq!(full.text, text);
            assert!(full.clipped.is_empty());
            assert_eq!(doc.lines_fitting(0, 3, 33), 1);
            assert_eq!(doc.lines_fitting(1, 3, 33), 1);
            assert_eq!(doc.lines_fitting(0, 3, 1024), 3);
            assert_eq!(doc.lines_fitting(3, 3, 1024), 0);
        }
    }

    #[test]
    fn streamed_ranges_retain_interior_boms_and_cross_surrogate_boundaries() {
        for label in [
            EncodingLabel::Utf8Bom,
            EncodingLabel::Utf16Le,
            EncodingLabel::Utf16Be,
        ] {
            let line = format!("\u{feff}{}🚗\r\n", "a".repeat(STREAM_BYTES / 2 - 2));
            let mut file = tempfile::NamedTempFile::new().unwrap();
            let bytes = encode_all(label, &format!("abc\n{line}tail")).bytes;
            file.write_all(&bytes).unwrap();
            let mut doc = DocFile::open(file.path(), MAX_TEXT_BYTES).unwrap();
            let mut text = String::new();
            doc.stream_text(1, 1, |s| {
                text.push_str(s);
                Ok(())
            })
            .unwrap();
            assert_eq!(text, line, "{label:?}");
            assert!(doc
                .stream_text(1, 1, |_| Err(io::Error::other("output closed")))
                .is_err());
        }
    }
}
