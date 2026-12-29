//! Bounded physical records for tools that need complete decoded lines and
//! byte offsets before the document index is ready.
use crate::encoding::EncodingLabel;
use crate::error::CoreError;
use std::borrow::Cow;
use std::io::{Read, Seek, SeekFrom};

const BLOCK: usize = 256 * 1024;

pub struct DecodedLine<'a> {
    /// One-based source line, including blank lines.
    pub number: u64,
    /// Original byte offsets, excluding the initial BOM, including terminators.
    pub start: u64,
    pub end: u64,
    pub text: Cow<'a, str>,
    pub invalid: bool,
}

impl DecodedLine<'_> {
    pub fn body(&self) -> &str {
        let body = self.text.strip_suffix('\n').unwrap_or(&self.text);
        body.strip_suffix('\r').unwrap_or(body)
    }
}

/// A physical line can span many blocks. Consumers that only need a
/// bounded substring can use next_fragment instead of buffering the line.
pub(crate) struct Fragment<'a> {
    pub number: u64,
    pub end: u64,
    pub bytes: &'a [u8],
    pub complete: bool,
}

pub struct RecordReader<R> {
    reader: R,
    label: EncodingLabel,
    size: u64,
    origin: u64,
    offset: u64,
    block: Vec<u8>,
    consumed: usize,
    filled: usize,
    partial: Vec<u8>,
    limit: usize,
    line: u64,
}

impl<R: Read + Seek> RecordReader<R> {
    pub fn new(
        reader: R,
        size: u64,
        label: EncodingLabel,
        bom_len: usize,
        limit: usize,
    ) -> Result<Self, CoreError> {
        Self::at_offset(reader, size, label, bom_len as u64, limit)
    }

    /// Read a suffix from an indexed, aligned record boundary without
    /// truncating the source offset on a 32-bit platform.
    pub(crate) fn at_offset(
        mut reader: R,
        size: u64,
        label: EncodingLabel,
        offset: u64,
        limit: usize,
    ) -> Result<Self, CoreError> {
        if offset > size || limit == 0 {
            return Err(CoreError::LineOutOfRange);
        }
        reader.seek(SeekFrom::Start(offset))?;
        Ok(Self {
            reader,
            size,
            label,
            origin: offset,
            offset,
            block: vec![0; (size - offset).min(BLOCK as u64) as usize],
            consumed: 0,
            filled: 0,
            partial: Vec::new(),
            limit,
            line: 0,
        })
    }

    /// Replay the same snapshot after schema discovery. Discard buffered
    /// read-ahead and start after the BOM, even on an early range stop.
    pub fn rewind(&mut self) -> Result<(), CoreError> {
        self.reader.seek(SeekFrom::Start(self.origin))?;
        self.offset = self.origin;
        self.line = 0;
        self.partial.clear();
        self.filled = 0;
        self.consumed = 0;
        Ok(())
    }

    fn advance(&mut self) -> Result<(std::ops::Range<usize>, bool), CoreError> {
        if self.consumed == self.filled {
            self.consumed = 0;
            self.filled = (self.size - self.offset).min(self.block.len() as u64) as usize;
            self.reader.read_exact(&mut self.block[..self.filled])?;
        }
        let from = self.consumed;
        let bytes = &self.block[from..self.filled];
        let lf = line_end(bytes, self.label);
        let n = lf.unwrap_or(bytes.len());
        self.consumed += n;
        self.offset += n as u64;
        let complete = lf.is_some() || self.offset == self.size;
        if complete {
            self.line += 1;
        }
        Ok((from..self.consumed, complete))
    }

    pub(crate) fn next_fragment(&mut self) -> Result<Option<Fragment<'_>>, CoreError> {
        if self.offset == self.size {
            return Ok(None);
        }
        let number = self.line + 1;
        let (range, complete) = self.advance()?;
        Ok(Some(Fragment {
            number,
            end: self.offset,
            bytes: &self.block[range],
            complete,
        }))
    }

    /// A borrowed line stays valid until the next refill. Common UTF-8 lines
    /// entirely inside a block need neither a copy nor a per-line allocation.
    pub fn next_line(&mut self) -> Result<Option<DecodedLine<'_>>, CoreError> {
        self.next_line_while(|| true)
    }

    /// Check cancellation even inside a single huge record. Once stopped
    /// this reader is exhausted, so the suffix cannot become a new record.
    pub fn next_line_while(
        &mut self,
        mut running: impl FnMut() -> bool,
    ) -> Result<Option<DecodedLine<'_>>, CoreError> {
        if self.offset == self.size {
            return Ok(None);
        }
        self.partial.clear();
        let start = self.offset;
        let number = self.line + 1;
        let in_block = loop {
            if !running() {
                self.offset = self.size;
                return Ok(None);
            }
            let (range, complete) = self.advance()?;
            if range.len() > self.limit.saturating_sub(self.partial.len()) {
                return Err(CoreError::Encoding(format!(
                    "第 {} 行超过 {} 字节，无法作为单条记录读取",
                    number, self.limit
                )));
            }
            if complete && self.partial.is_empty() {
                break Some(range.start);
            }
            self.partial.extend_from_slice(&self.block[range]);
            if complete {
                break None;
            }
        };
        let raw = match in_block {
            Some(from) => &self.block[from..self.consumed],
            None => &self.partial[..],
        };
        let (text, invalid) = self.label.encoding().decode_without_bom_handling(raw);
        Ok(Some(DecodedLine {
            number: self.line,
            start,
            end: self.offset,
            text,
            invalid,
        }))
    }
}

/// Every block and preceding terminator is aligned to the start of a UTF-16
/// code unit. A byte equal to 0x0a inside another character is not a newline.
fn line_end(bytes: &[u8], label: EncodingLabel) -> Option<usize> {
    match label {
        EncodingLabel::Utf16Le => memchr::memchr_iter(b'\n', bytes)
            .find(|i| i % 2 == 0 && bytes.get(i + 1) == Some(&0))
            .map(|i| i + 2),
        EncodingLabel::Utf16Be => memchr::memchr_iter(b'\n', bytes)
            .find(|i| i % 2 == 1 && bytes[i - 1] == 0)
            .map(|i| i + 1),
        _ => memchr::memchr(b'\n', bytes).map(|i| i + 1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn lines_are_aligned_across_blocks_with_bom_empty_and_unterminated_records() {
        for label in [
            EncodingLabel::Utf8Bom,
            EncodingLabel::Utf16Le,
            EncodingLabel::Utf16Be,
            EncodingLabel::Gbk,
        ] {
            let text = "上A\r\n\n一二三\n末";
            let bytes = match label {
                EncodingLabel::Utf16Le => "\u{feff}上A\r\n\n一二三\n末"
                    .encode_utf16()
                    .flat_map(u16::to_le_bytes)
                    .collect(),
                EncodingLabel::Utf16Be => "\u{feff}上A\r\n\n一二三\n末"
                    .encode_utf16()
                    .flat_map(u16::to_be_bytes)
                    .collect(),
                EncodingLabel::Utf8Bom => format!("\u{feff}{text}").into_bytes(),
                _ => label.encoding().encode(text).0.into_owned(),
            };
            let bom = crate::encoding::leading_bom_len(label, &bytes);
            for block in [2, 4, 6, 8, 12, 16, 32] {
                let mut r =
                    RecordReader::new(Cursor::new(&bytes), bytes.len() as u64, label, bom, 1024)
                        .unwrap();
                r.block.resize(block, 0);
                let mut pos = bom as u64;
                for (i, expected) in text.split_inclusive('\n').enumerate() {
                    let line = r.next_line().unwrap().unwrap();
                    assert_eq!(line.number, i as u64 + 1);
                    assert_eq!(line.start, pos);
                    assert_eq!(line.text, expected);
                    assert!(!line.invalid);
                    pos = line.end;
                }
                assert_eq!(pos, bytes.len() as u64);
                assert!(r.next_line().unwrap().is_none());
                for _ in 0..2 {
                    r.rewind().unwrap();
                    let line = r.next_line().unwrap().unwrap();
                    assert_eq!(
                        (line.number, line.start, line.body()),
                        (1, bom as u64, "上A")
                    );
                }
            }
        }
    }

    #[test]
    fn cancellation_inside_a_record_does_not_return_its_suffix_as_a_new_line() {
        let data = vec![b'x'; BLOCK * 8];
        let mut r = RecordReader::new(
            Cursor::new(&data),
            data.len() as u64,
            EncodingLabel::Utf8,
            0,
            data.len(),
        )
        .unwrap();
        let mut blocks = 0;
        let row = r
            .next_line_while(|| {
                blocks += 1;
                blocks <= 2
            })
            .unwrap();
        assert!(row.is_none());
        assert_eq!(r.reader.position(), (BLOCK * 2) as u64);
        assert!(r.next_line().unwrap().is_none());
        r.rewind().unwrap();
        let row = r.next_line().unwrap().unwrap();
        assert_eq!(
            (row.start, row.number, row.body().len()),
            (0, 1, data.len())
        );
    }

    #[test]
    fn explicit_errors_distinguish_short_reads_oversize_and_invalid_text_from_eof() {
        let make = |n, limit| {
            RecordReader::new(Cursor::new(b"ok\n\xff"), n, EncodingLabel::Utf8, 0, limit).unwrap()
        };
        assert!(matches!(make(5, 100).next_line(), Err(CoreError::Io(_))));
        assert!(matches!(
            make(4, 2).next_line(),
            Err(CoreError::Encoding(_))
        ));
        let mut r = make(4, 3);
        assert_eq!(r.next_line().unwrap().unwrap().body(), "ok");
        assert!(r.next_line().unwrap().unwrap().invalid);
        assert!(r.next_line().unwrap().is_none());
        assert!(make(0, 3).next_line().unwrap().is_none());
    }
}
