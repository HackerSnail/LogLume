//! Map the UTF-8 positions of regex matches back to the bytes read from disk.
//! The cursor is lazy. Counting hits past an output cap requires no per-hit
//! mapping, and dense hits on one very long line never rescan its whole prefix.

use crate::encoding::EncodingLabel;
use encoding_rs::DecoderResult;

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Boundary {
    /// Earlier UTF-8 boundary if a Big5 pair decoded to two scalars.
    pub utf8: usize,
    /// Raw start of the enclosing sequence.
    pub raw: usize,
    /// Raw end for a match ending *inside* the same sequence.
    pub end: usize,
}

pub(super) struct Offsets<'a> {
    label: EncodingLabel,
    raw: &'a [u8],
    text: &'a str,
    identity: bool,
    utf8_pos: usize,
    raw_pos: usize,
}

impl<'a> Offsets<'a> {
    pub fn new(label: EncodingLabel, raw: &'a [u8], text: &'a str, identity: bool) -> Self {
        Self {
            label,
            raw,
            text,
            identity,
            utf8_pos: 0,
            raw_pos: 0,
        }
    }

    pub fn at(&mut self, target: usize) -> Boundary {
        debug_assert!(self.text.is_char_boundary(target));
        if self.identity || target == self.text.len() {
            let raw = if self.identity {
                target
            } else {
                self.raw.len()
            };
            return Boundary {
                utf8: target,
                raw,
                end: raw,
            };
        }
        if self.utf8_pos > target {
            self.raw_pos = 0;
            self.utf8_pos = 0;
        }
        if matches!(self.label, EncodingLabel::Utf16Le | EncodingLabel::Utf16Be) {
            self.raw_pos += self.text[self.utf8_pos..target].encode_utf16().count() * 2;
            self.utf8_pos = target;
        } else {
            // None of our ASCII-compatible encodings can contain an LF inside
            // a multi-byte sequence. Skip whole records without transcoding.
            let part = &self.text.as_bytes()[self.utf8_pos..target];
            if part.len() > 128 {
                if let Some(last) = memchr::memrchr(b'\n', part) {
                    let lines = memchr::memchr_iter(b'\n', &part[..last]).count();
                    if let Some(i) =
                        memchr::memchr_iter(b'\n', &self.raw[self.raw_pos..]).nth(lines)
                    {
                        self.utf8_pos += last + 1;
                        self.raw_pos += i + 1;
                    }
                }
            }
            while self.utf8_pos < target {
                let rest = &self.raw[self.raw_pos..];
                let (bytes, utf8) = if rest[0].is_ascii() {
                    let len = rest.len().min(target - self.utf8_pos);
                    let count = rest[..len]
                        .iter()
                        .position(|b| !b.is_ascii())
                        .unwrap_or(len);
                    (count, count)
                } else {
                    scalar_width(self.label, rest)
                };
                if self.utf8_pos + utf8 > target {
                    return Boundary {
                        utf8: self.utf8_pos,
                        raw: self.raw_pos,
                        end: self.raw_pos + bytes,
                    };
                }
                self.raw_pos += bytes;
                self.utf8_pos += utf8;
            }
        }
        Boundary {
            utf8: self.utf8_pos,
            raw: self.raw_pos,
            end: self.raw_pos,
        }
    }
}

// Count source bytes, including invalid sequences and non-canonical legacy
// encodings, by asking the same decoder that produced the text. Re-encoding
// a replacement character or a Big5 decomposition cannot recover this length.
fn scalar_width(label: EncodingLabel, bytes: &[u8]) -> (usize, usize) {
    let mut decoder = label.encoding().new_decoder_without_bom_handling();
    let mut buf = [0; 8];
    for (i, byte) in bytes.iter().take(4).enumerate() {
        let (status, _, written) = decoder.decode_to_utf8_without_replacement(
            std::slice::from_ref(byte),
            &mut buf,
            i + 1 == bytes.len(),
        );
        if let DecoderResult::Malformed(bad, _) = status {
            return (usize::from(bad), char::REPLACEMENT_CHARACTER.len_utf8());
        }
        if written > 0 {
            return (i + 1, written);
        }
    }
    // All supported codecs are stateless and consume at most four bytes.
    (1, char::REPLACEMENT_CHARACTER.len_utf8())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offset_cursor_tracks_decoder_even_with_malformed_and_noncanonical_bytes() {
        let mut seed: u32 = 154_325;
        for label in [
            EncodingLabel::Utf8,
            EncodingLabel::Utf16Le,
            EncodingLabel::Utf16Be,
            EncodingLabel::Gbk,
            EncodingLabel::Gb18030,
            EncodingLabel::Big5,
            EncodingLabel::ShiftJis,
            EncodingLabel::Iso88591,
            EncodingLabel::EucJp,
            EncodingLabel::EucKr,
            EncodingLabel::Koi8R,
            EncodingLabel::Koi8U,
        ] {
            for n in 1..=96 {
                let data: Vec<u8> = (0..n)
                    .map(|_| {
                        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                        (seed >> 24) as u8
                    })
                    .collect();
                let (text, _) = label.encoding().decode_without_bom_handling(&data);
                let mut map = Offsets::new(label, &data, &text, false);
                for (i, _) in text.char_indices() {
                    let b = map.at(i);
                    assert!(b.raw <= b.end && b.end <= data.len(), "{label:?} {b:?}");
                    // A truncated prefix can change how malformed GB18030 is
                    // grouped. Restarting at a boundary must reproduce the suffix.
                    let (suffix, _) = label.encoding().decode_without_bom_handling(&data[b.raw..]);
                    assert_eq!(suffix, &text[b.utf8..], "{label:?} {data:?} at {b:?}");
                }
            }
        }
    }

    #[test]
    fn big5_decomposition_is_one_raw_range_for_both_scalars() {
        let data = [0x88, 0x62, b'A'];
        let label = EncodingLabel::Big5;
        let (text, _) = label.encoding().decode_without_bom_handling(&data);
        assert_eq!(text, "Ê\u{304}A");
        let mut map = Offsets::new(label, &data, &text, false);
        let mid = map.at("Ê".len());
        assert_eq!((mid.raw, mid.end, mid.utf8), (0, 2, 0));
        assert_eq!(map.at("Ê\u{304}".len()).raw, 2);
    }
}
