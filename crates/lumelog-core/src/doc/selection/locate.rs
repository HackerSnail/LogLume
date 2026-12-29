//! Stream UTF-16 positions for very long lines without passing the whole line
//! through IPC. A dense run of matches needs just one bucket per source page.
use super::{RecordSelection, PAGE_BYTES};
use crate::error::CoreError;
use encoding_rs::CoderResult;
use std::io::{Read, Seek, SeekFrom};

const MAX_PATTERN: usize = 8192;
const MAX_BUCKETS: usize = 131_072;

#[derive(Debug, Clone, Copy)]
pub enum RecordTarget<'a> {
    /// One-based UTF-16 column, clamped to the last caret position.
    Column(u64),
    /// Non-overlapping, case-sensitive matches in the entire line body.
    Literal(&'a str),
}

/// First and last are UTF-16 offsets within the page. With a known literal
/// the client can reconstruct every intervening start in the displayed page.
/// A match crossing the page boundary belongs to its starting page only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecordBucket {
    pub page: u64,
    pub column: u64,
    pub first: u32,
    pub last: u32,
    pub count: u32,
}

fn units(s: &str) -> u64 {
    if s.is_ascii() {
        s.len() as u64
    } else {
        s.encode_utf16().count() as u64
    }
}

fn add(
    buckets: &mut Vec<RecordBucket>,
    page: u64,
    column: u64,
    offset: u64,
) -> Result<(), CoreError> {
    let offset = offset as u32;
    if let Some(bucket) = buckets.last_mut().filter(|b| b.page == page) {
        bucket.last = offset;
        bucket.count += 1;
    } else {
        if buckets.len() >= MAX_BUCKETS {
            return Err(CoreError::InvalidPattern(
                "匹配分布在超过 131072 页，请使用更具体的查找词".into(),
            ));
        }
        buckets.push(RecordBucket {
            page,
            column,
            first: offset,
            last: offset,
            count: 1,
        });
    }
    Ok(())
}

struct Literal<'a> {
    needle: &'a str,
    width: u64,
    /// The unconsumed suffix is shorter than the needle. The pattern limit
    /// keeps this suffix within the preceding page.
    rest: String,
    previous_column: u64,
}

impl Literal<'_> {
    fn scan(
        &mut self,
        text: &str,
        page: u64,
        column: u64,
        out: &mut Vec<RecordBucket>,
    ) -> Result<(), CoreError> {
        let prefix = self.rest.len();
        let mut cursor = column - units(&self.rest);
        self.rest.push_str(text);
        let mut consumed = 0;
        for (at, _) in self.rest.match_indices(self.needle) {
            cursor += units(&self.rest[consumed..at]);
            let (start_page, start_column) = if at < prefix {
                (page - 1, self.previous_column)
            } else {
                (page, column)
            };
            add(out, start_page, start_column, cursor - start_column)?;
            cursor += self.width;
            consumed = at + self.needle.len();
        }
        let mut cut = consumed.max(self.rest.len().saturating_sub(self.needle.len() - 1));
        while !self.rest.is_char_boundary(cut) {
            cut += 1;
        }
        self.rest.drain(..cut);
        self.previous_column = column;
        Ok(())
    }
}

impl RecordSelection {
    /// Read once in page-sized increments with one decoder. A scalar that
    /// spans two reads belongs to the next page, just as in `page()`. None
    /// signals cancellation, distinct from a successful scan with no matches.
    pub fn locate(
        &mut self,
        target: RecordTarget<'_>,
        mut keep_going: impl FnMut(u64, u64) -> bool,
    ) -> Result<Option<Vec<RecordBucket>>, CoreError> {
        let (origin, length) = self.body_range()?;
        let mut literal = match target {
            RecordTarget::Column(0) => return Err(CoreError::LineOutOfRange),
            RecordTarget::Column(_) => None,
            RecordTarget::Literal(needle) => {
                if needle.is_empty() || needle.len() > MAX_PATTERN || needle.contains('\n') {
                    return Err(CoreError::InvalidPattern(
                        "请输入单行查找词，最多 8192 个 UTF-8 字节".into(),
                    ));
                }
                Some(Literal {
                    needle,
                    width: units(needle),
                    rest: String::new(),
                    previous_column: 1,
                })
            }
        };
        let source = &mut self.source;
        source.file.seek(SeekFrom::Start(origin))?;
        let mut decoder = source.label.encoding().new_decoder_without_bom_handling();
        let mut raw = vec![0; length.min(PAGE_BYTES) as usize];
        let mut text = String::new();
        let mut buckets = Vec::new();
        let mut column = 1;
        let mut pos = 0;
        for page in 0..length.div_ceil(PAGE_BYTES).max(1) {
            if !keep_going(pos, length) {
                return Ok(None);
            }
            let n = (length - pos).min(PAGE_BYTES) as usize;
            source.file.read_exact(&mut raw[..n])?;
            pos += n as u64;
            let last = pos == length;
            text.clear();
            let mut input = &raw[..n];
            loop {
                text.reserve(
                    decoder
                        .max_utf8_buffer_length(input.len())
                        .ok_or(CoreError::TooLarge)?,
                );
                let (status, read, _) = decoder.decode_to_string(input, &mut text, last);
                input = &input[read..];
                if status == CoderResult::InputEmpty {
                    break;
                }
            }
            let next = column + units(&text);
            if let Some(matcher) = &mut literal {
                matcher.scan(&text, page, column, &mut buckets)?;
            } else if let RecordTarget::Column(desired) = target {
                if desired < next || last {
                    let mut offset = desired.min(next) - column;
                    // A caret inside a surrogate pair belongs at its start.
                    if offset > 0
                        && !text.is_ascii()
                        && text
                            .encode_utf16()
                            .nth(offset as usize)
                            .is_some_and(|c| (0xDC00..=0xDFFF).contains(&c))
                    {
                        offset -= 1;
                    }
                    add(&mut buckets, page, column, offset)?;
                    break;
                }
            }
            column = next;
        }
        if !keep_going(pos, length) || !self.verify_while(|| keep_going(pos, length))? {
            return Ok(None);
        }
        Ok(Some(buckets))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc::DocFile;
    use crate::encoding::{
        encode_all,
        EncodingLabel::{self, *},
    };
    use std::io::Write;

    fn selected(label: EncodingLabel, content: &str) -> (tempfile::NamedTempFile, RecordSelection) {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        let data = encode_all(label, &format!("first\r\n{content}\r\nend"));
        assert_eq!(data.replace_count, 0);
        file.write_all(&data.bytes).unwrap();
        let doc = DocFile::open_with_encoding(file.path(), u64::MAX, label).unwrap();
        (file, doc.select_records(&[[1, 1]]).unwrap())
    }

    fn find(sel: &mut RecordSelection, needle: &str) -> Vec<RecordBucket> {
        sel.locate(RecordTarget::Literal(needle), |_, _| true)
            .unwrap()
            .unwrap()
    }

    fn column(sel: &mut RecordSelection, target: u64) -> RecordBucket {
        sel.locate(RecordTarget::Column(target), |_, _| true)
            .unwrap()
            .unwrap()[0]
    }

    #[test]
    fn page_hits_match_a_whole_string_scan_across_byte_and_character_seams() {
        for (label, cut, symbol) in [
            (Utf8Bom, 65534, "🚗"),
            (Utf16Le, 32766, "🚗"),
            (Utf16Be, 32766, "🚗"),
            (Gb18030, 65534, "🚗"),
            (Gbk, 65534, "中"),
            (Big5, 65534, "台"),
            (ShiftJis, 65534, "車"),
            (EucJp, 65534, "車"),
            (EucKr, 65534, "차"),
        ] {
            let needle = format!("A{symbol}END");
            let body = format!(
                "{}{}{}{}{}",
                "1".repeat(cut),
                needle,
                needle,
                symbol.repeat(75_000),
                needle
            );
            let (_file, mut sel) = selected(label, &body);
            let buckets = find(&mut sel, &needle);
            assert_eq!(buckets.len(), 3, "{label:?}");
            let mut expected = body.match_indices(&needle);
            for b in &buckets {
                let offset = expected.next().unwrap().0;
                let pos = 1 + units(&body[..offset]);
                assert_eq!((b.count, b.column + b.first as u64), (1, pos), "{label:?}");
                assert_eq!(column(&mut sel, pos), *b);
                let page = sel.page(b.page).unwrap();
                let mut text = page.text;
                if page.page + 1 < page.pages {
                    text.push_str(&sel.page(b.page + 1).unwrap().text);
                }
                let value = String::from_utf16(
                    &text
                        .encode_utf16()
                        .skip(b.first as usize)
                        .take(units(&needle) as usize)
                        .collect::<Vec<_>>(),
                )
                .unwrap();
                assert_eq!(value, needle);
            }
            assert!(expected.next().is_none());
            let eof = column(&mut sel, u64::MAX);
            assert_eq!(eof.column + eof.first as u64, units(&body) + 1);
        }
    }

    #[test]
    fn nonoverlapping_dense_matches_use_one_entry_per_page_and_keep_cross_page_alignment() {
        let n = 1024 * 1024 + 2;
        let (_file, mut sel) = selected(Utf8, &"a".repeat(n));
        let buckets = find(&mut sel, "aaa");
        // Only the last two characters are on page 17. The match that
        // consumes them starts at the final character of page 16.
        assert_eq!(buckets.len(), 16);
        assert_eq!(buckets.last().unwrap().last, 65535);
        assert_eq!(
            buckets.iter().map(|b| b.count as usize).sum::<usize>(),
            n / 3
        );
        for b in buckets {
            assert_eq!((b.column - 1 + b.first as u64) % 3, 0);
            assert_eq!(b.last - b.first, (b.count - 1) * 3);
            assert!(b.first < 3);
        }
        assert!(find(&mut sel, "aaaaab").is_empty());
        let (_file, mut sel) = selected(Utf8, "a🚗b");
        assert_eq!(column(&mut sel, 3).first, 1);
        assert_eq!(column(&mut sel, 4).first, 3);
        let (_file, mut sel) = selected(Utf8, "");
        assert_eq!(column(&mut sel, 999).first, 0);
        assert!(find(&mut sel, "x").is_empty());
    }

    #[test]
    fn cancelled_scan_rejects_partial_counts_and_stale_versions() {
        let (mut file, mut sel) = selected(Utf8, &"xy".repeat(200_000));
        let found = sel
            .locate(RecordTarget::Literal("x"), |pos, _| pos < PAGE_BYTES)
            .unwrap();
        assert!(found.is_none());
        for needle in ["", "a\nb", &"z".repeat(MAX_PATTERN + 1)] {
            assert!(sel
                .locate(RecordTarget::Literal(needle), |_, _| true)
                .is_err());
        }
        assert!(sel.locate(RecordTarget::Column(0), |_, _| true).is_err());
        let mut changed = false;
        let result = sel.locate(RecordTarget::Literal("z"), |pos, _| {
            if pos > 0 && !changed {
                changed = true;
                file.write_all(b"other").unwrap();
            }
            true
        });
        assert!(matches!(result, Err(CoreError::Io(_))));
    }
}
