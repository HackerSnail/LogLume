//! Stream decoded text without materializing a full interval or line.
use super::{changed, RecordSelection, COPY_BYTES};
use crate::encoding::IncrementalDecoder;
use crate::error::CoreError;
use std::io::{Read, Seek, SeekFrom, Write};

struct Lines<'a, W> {
    output: &'a mut W,
    row: u64,
    last: u64,
    numbered: bool,
    cr: bool,
}

impl<W: Write> Lines<'_, W> {
    fn start(&mut self, separate: bool) -> Result<(), CoreError> {
        if separate {
            self.output.write_all(b"\n")?;
        }
        if self.numbered {
            write!(self.output, "{}\t", self.row + 1)?;
        }
        Ok(())
    }

    fn feed(&mut self, mut text: &str) -> Result<(), CoreError> {
        while !text.is_empty() {
            if self.row > self.last {
                return Err(changed());
            }
            if std::mem::take(&mut self.cr) && !text.starts_with('\n') {
                self.output.write_all(b"\r")?;
            }
            if let Some((line, rest)) = text.split_once('\n') {
                self.output
                    .write_all(line.strip_suffix('\r').unwrap_or(line).as_bytes())?;
                self.row += 1;
                if self.row <= self.last {
                    self.start(true)?;
                }
                text = rest;
            } else {
                // A carriage return can be either content or the first
                // half of a CRLF that straddles two decoder chunks.
                self.cr = text.ends_with('\r');
                self.output
                    .write_all(text.strip_suffix('\r').unwrap_or(text).as_bytes())?;
                return Ok(());
            }
        }
        Ok(())
    }

    fn finish(self) -> Result<(), CoreError> {
        if self.row < self.last {
            return Err(changed());
        }
        if self.cr {
            self.output.write_all(b"\r")?;
        }
        Ok(())
    }
}

impl RecordSelection {
    /// Same normalized UTF-8 representation as `text`, with optional original
    /// line numbers and no additional terminator. Progress counts input bytes.
    /// On cancellation or error the caller must discard the whole output.
    pub fn write_text(
        &mut self,
        writer: &mut impl Write,
        numbered: bool,
        mut keep_going: impl FnMut(u64) -> bool,
    ) -> Result<bool, CoreError> {
        let mut buffer = vec![0; COPY_BYTES];
        let mut consumed = self.prefix();
        for (index, r) in self.ranges.iter().enumerate() {
            if !keep_going(consumed) {
                return Ok(false);
            }
            let mut lines = Lines {
                output: writer,
                row: u64::from(r.first),
                last: u64::from(r.last),
                numbered,
                cr: false,
            };
            lines.start(index != 0)?;
            let start = r.start.max(self.source.bom_len as u64);
            let mut left = r.end.checked_sub(start).ok_or_else(changed)?;
            consumed += start - r.start;
            let mut decoder = IncrementalDecoder::at_offset(self.source.label, start)?;
            self.source.file.seek(SeekFrom::Start(start))?;
            while left > 0 {
                let n = left.min(buffer.len() as u64) as usize;
                self.source.file.read_exact(&mut buffer[..n])?;
                lines.feed(&decoder.feed(&buffer[..n]).text)?;
                consumed += n as u64;
                left -= n as u64;
                if !keep_going(consumed) {
                    return Ok(false);
                }
            }
            lines.feed(&decoder.finish().text)?;
            lines.finish()?;
        }
        if !keep_going(consumed) {
            return Ok(false);
        }
        self.verify_while(|| keep_going(consumed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc::DocFile;
    use crate::encoding::{encode_all, EncodingLabel::*};
    use std::io;

    #[test]
    fn incremental_output_matches_complete_text_for_mixed_endings_encodings_and_holes() {
        for label in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030] {
            let mut f = tempfile::NamedTempFile::new().unwrap();
            let text = format!(
                "标题\r\n忽略\n\u{feff}{}甲\r\n\n中\r间\n排除\n末行\r",
                "车".repeat(300_000)
            );
            f.write_all(&encode_all(label, &text).bytes).unwrap();
            let file = DocFile::open_with_encoding(f.path(), u64::MAX, label).unwrap();
            for ranges in [&[[0, 0], [2, 4], [6, 6]][..], &[[2, 3], [6, 6]][..]] {
                for numbered in [false, true] {
                    let mut records = file.select_records(ranges).unwrap();
                    let expected = records.text(numbered, 2_000_000).unwrap();
                    let mut out = Vec::new();
                    let mut pos = 0;
                    let ok = records
                        .write_text(&mut out, numbered, |n| {
                            assert!(pos <= n);
                            pos = n;
                            true
                        })
                        .unwrap();
                    assert!(ok);
                    assert_eq!(pos, records.bytes());
                    assert_eq!(out.len(), expected.len());
                    assert!(out == expected.as_bytes());
                }
            }
        }
    }

    #[test]
    fn crlf_and_nonterminal_carriage_returns_work_at_every_split() {
        let input = "a\r\nb\r\r\n\rx\n\nfinal\r";
        for split in 0..=input.len() {
            let mut out = Vec::new();
            let mut lines = Lines {
                output: &mut out,
                row: 4,
                last: 8,
                numbered: true,
                cr: false,
            };
            lines.start(false).unwrap();
            lines.feed(&input[..split]).unwrap();
            lines.feed("").unwrap();
            lines.feed(&input[split..]).unwrap();
            lines.finish().unwrap();
            assert_eq!(out, b"5\ta\n6\tb\r\n7\t\rx\n8\t\n9\tfinal\r");
        }
    }

    #[test]
    fn streaming_stops_mid_record_and_propagates_write_errors() {
        struct Full;
        impl Write for Full {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::Error::other("disk full"))
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(&vec![b'x'; COPY_BYTES * 3]).unwrap();
        let file = DocFile::open(f.path(), u64::MAX).unwrap();
        let mut sel = file.select_records(&[[0, 0]]).unwrap();
        let mut out = Vec::new();
        assert!(!sel.write_text(&mut out, false, |p| p == 0).unwrap());
        assert_eq!(out.len(), COPY_BYTES);
        assert!(sel.write_text(&mut Full, true, |_| true).is_err());
    }

    #[test]
    fn frozen_export_keeps_the_old_half_line_and_rejects_a_rewritten_source() {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(b"a\r\nb\r").unwrap();
        let mut file = DocFile::open(f.path(), u64::MAX).unwrap();
        let prefix = file.record_prefix();
        f.write_all(b"\nc\n").unwrap();
        file.try_append().unwrap();
        let mut sel = file.select_record_prefix(&[[0, 1]], &prefix).unwrap();
        let mut out = Vec::new();
        assert!(sel.write_text(&mut out, true, |_| true).unwrap());
        assert_eq!(out, b"1\ta\n2\tb\r");
        f.seek(SeekFrom::Start(1)).unwrap();
        f.write_all(b"x").unwrap();
        assert!(sel.verify_while(|| true).is_err());
    }
}
