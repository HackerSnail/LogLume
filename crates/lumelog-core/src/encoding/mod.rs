//! Encoding detection, decoding, and encoding for the document engine.
//! Display labels are pinned by spec §5.1; detection order by spec §5.2;
//! decode error policy (U+FFFD replace) by spec §5.4.

use encoding_rs::Encoding;

/// User-facing encoding identities (spec §5.1). `GB2312` is intentionally
/// absent — its input is decoded as `GBK` (superset), see `from_label`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncodingLabel {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Gbk,
    Gb18030,
    Big5,
    ShiftJis,
    Iso88591,
    EucJp,
    EucKr,
    Koi8R,
    Koi8U,
}

impl EncodingLabel {
    /// Fixed display name shown in the status bar / menu (Global Constraints).
    pub fn as_str(self) -> &'static str {
        match self {
            EncodingLabel::Utf8 => "UTF-8",
            EncodingLabel::Utf8Bom => "UTF-8 BOM",
            EncodingLabel::Utf16Le => "UTF-16 LE",
            EncodingLabel::Utf16Be => "UTF-16 BE",
            EncodingLabel::Gbk => "GBK",
            EncodingLabel::Gb18030 => "GB18030",
            EncodingLabel::Big5 => "BIG5",
            EncodingLabel::ShiftJis => "Shift-JIS",
            EncodingLabel::Iso88591 => "ISO-8859-1",
            EncodingLabel::EucJp => "EUC-JP",
            EncodingLabel::EucKr => "EUC-KR",
            EncodingLabel::Koi8R => "KOI8-R",
            EncodingLabel::Koi8U => "KOI8-U",
        }
    }

    /// Accept display labels and common CLI/code-page aliases. UTF-16 always
    /// needs an explicit byte order when there is no detection step.
    pub fn from_label(s: &str) -> Option<EncodingLabel> {
        let key = s.trim().to_ascii_uppercase().replace(['-', '_', ' '], "");
        match key.as_str() {
            "UTF8" => Some(Self::Utf8),
            "UTF8BOM" | "UTF8SIG" => Some(Self::Utf8Bom),
            "UTF16LE" | "CP1200" => Some(Self::Utf16Le),
            "UTF16BE" | "CP1201" => Some(Self::Utf16Be),
            "GBK" | "GB2312" | "GB231280" | "CP936" | "WINDOWS936" => Some(Self::Gbk),
            "GB18030" => Some(Self::Gb18030),
            "BIG5" | "CP950" => Some(Self::Big5),
            "SHIFTJIS" | "SJIS" | "CP932" => Some(Self::ShiftJis),
            "ISO88591" | "WINDOWS1252" | "CP1252" => Some(Self::Iso88591),
            "EUCJP" => Some(Self::EucJp),
            "EUCKR" => Some(Self::EucKr),
            "KOI8R" => Some(Self::Koi8R),
            "KOI8U" => Some(Self::Koi8U),
            _ => None,
        }
    }

    /// The `encoding_rs` codec backing this label.
    pub(crate) fn encoding(self) -> &'static Encoding {
        match self {
            EncodingLabel::Utf8 | EncodingLabel::Utf8Bom => encoding_rs::UTF_8,
            EncodingLabel::Utf16Le => encoding_rs::UTF_16LE,
            EncodingLabel::Utf16Be => encoding_rs::UTF_16BE,
            EncodingLabel::Gbk => encoding_rs::GBK,
            EncodingLabel::Gb18030 => encoding_rs::GB18030,
            EncodingLabel::Big5 => encoding_rs::BIG5,
            EncodingLabel::ShiftJis => encoding_rs::SHIFT_JIS,
            EncodingLabel::Iso88591 => encoding_rs::WINDOWS_1252,
            EncodingLabel::EucJp => encoding_rs::EUC_JP,
            EncodingLabel::EucKr => encoding_rs::EUC_KR,
            EncodingLabel::Koi8R => encoding_rs::KOI8_R,
            EncodingLabel::Koi8U => encoding_rs::KOI8_U,
        }
    }
}

/// Byte-order-mark length for the label (0 if none expected).
pub fn bom_len(label: EncodingLabel) -> usize {
    match label {
        EncodingLabel::Utf8Bom => 3,
        EncodingLabel::Utf16Le | EncodingLabel::Utf16Be => 2,
        _ => 0,
    }
}

/// How many leading bytes `decode_all` would strip as a BOM from `bytes`.
pub fn leading_bom_len(label: EncodingLabel, bytes: &[u8]) -> usize {
    if has_bom(label, bytes) {
        bom_len(label)
    } else {
        0
    }
}

/// Strip the leading BOM matching `label`, if present.
fn strip_bom(label: EncodingLabel, bytes: &[u8]) -> &[u8] {
    let n = bom_len(label);
    if bytes.len() >= n && has_bom(label, bytes) {
        &bytes[n..]
    } else {
        bytes
    }
}

pub(crate) fn has_bom(label: EncodingLabel, bytes: &[u8]) -> bool {
    match label {
        EncodingLabel::Utf8Bom => bytes.starts_with(&[0xEF, 0xBB, 0xBF]),
        EncodingLabel::Utf16Le => bytes.starts_with(&[0xFF, 0xFE]),
        EncodingLabel::Utf16Be => bytes.starts_with(&[0xFE, 0xFF]),
        _ => false,
    }
}

/// Result of decoding a whole buffer.
pub struct Decoded {
    pub text: String,
    /// Number of U+FFFD replacement characters produced (spec §5.4 heuristic).
    pub invalid_count: usize,
}

/// Heuristic for UTF-16 logs without a BOM. ASCII characters leave a `0x00`
/// byte on every other code unit, so a strong even/odd NUL bias is a much
/// better signal than chardetng (which reads the NULs as ISO-8859-1) or the
/// strict UTF-8 pass (NUL is legal UTF-8, so pure ASCII UTF-16 looks UTF-8).
fn detect_utf16_without_bom(head: &[u8]) -> Option<EncodingLabel> {
    const MIN_SAMPLE: usize = 4;
    const MIN_NULS: usize = 2;
    const NUL_RATIO_PCT: usize = 25;
    const PARITY_BIAS_PCT: usize = 80;
    const PRINTABLE_RATIO_PCT: usize = 90;

    if head.len() < MIN_SAMPLE {
        return None;
    }
    let nul_even = head.iter().step_by(2).filter(|&&b| b == 0).count();
    let nul_odd = head.iter().skip(1).step_by(2).filter(|&&b| b == 0).count();
    let nuls = nul_even + nul_odd;
    if nuls < MIN_NULS || nuls * 100 < head.len() * NUL_RATIO_PCT {
        return None;
    }
    let label = if nul_odd * 100 > nuls * PARITY_BIAS_PCT {
        EncodingLabel::Utf16Le
    } else if nul_even * 100 > nuls * PARITY_BIAS_PCT {
        EncodingLabel::Utf16Be
    } else {
        return None;
    };
    // A sample ending mid-code-unit is not clean UTF-16 evidence. Leave those
    // truncated tails to the existing detector path (and to D-02) instead of
    // changing how such files have always been decoded.
    if !head.len().is_multiple_of(2) {
        return None;
    }
    let decoded = decode_all(label, head);
    if decoded.invalid_count != 0 {
        return None;
    }
    let total = decoded.text.chars().count();
    if total == 0 {
        return None;
    }
    // Newlines/tabs are normal in logs; only U+FFFD and other control chars
    // count against the "printable" verdict.
    let printable = decoded
        .text
        .chars()
        .filter(|&c| matches!(c, '\n' | '\r' | '\t') || (!c.is_control() && c != '\u{FFFD}'))
        .count();
    if printable * 100 > total * PRINTABLE_RATIO_PCT {
        Some(label)
    } else {
        None
    }
}

/// Whether the sample contains a complete GB18030 four-byte sequence.
/// GB18030 encodes supplementary-plane characters as
/// `81-FE 30-39 81-FE 30-39`; no other supported double-byte codec uses a
/// digit as a trail byte, so a full group is unambiguous evidence of the
/// wider label. This only inspects the already-bounded detection window.
fn has_gb18030_four_byte(head: &[u8]) -> bool {
    head.windows(4).any(|w| {
        (0x81..=0xFE).contains(&w[0])
            && (0x30..=0x39).contains(&w[1])
            && (0x81..=0xFE).contains(&w[2])
            && (0x30..=0x39).contains(&w[3])
    })
}

/// A writer can leave half of the final UTF-16 unit in the current
/// sample. Test only complete pairs for NUL parity, keeping BOM priority.
/// The stricter detection used by ordinary file opens is unchanged.
pub(crate) fn detect_growing(head: &[u8]) -> EncodingLabel {
    let detected = detect(head);
    if !head.len().is_multiple_of(2) && leading_bom_len(detected, head) == 0 {
        if let Some(wide) = detect_utf16_without_bom(&head[..head.len() - 1]) {
            return wide;
        }
    }
    detected
}

/// Detect the encoding of a file from its leading bytes (spec §5.2).
/// `head` is the first up-to-64KB of the file.
pub fn detect(head: &[u8]) -> EncodingLabel {
    // 1. BOM
    if head.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return EncodingLabel::Utf8Bom;
    }
    if head.starts_with(&[0xFF, 0xFE]) {
        // UTF-16LE BOM; distinguish UTF-32LE (0xFF 0xFE 0x00 0x00) not supported in v1.
        return EncodingLabel::Utf16Le;
    }
    if head.starts_with(&[0xFE, 0xFF]) {
        return EncodingLabel::Utf16Be;
    }
    // 1b. BOM-less UTF-16: NUL parity is a stronger signal than either the
    // UTF-8 pass (pure ASCII UTF-16 is valid UTF-8) or chardetng (NULs skew it).
    if let Some(label) = detect_utf16_without_bom(head) {
        return label;
    }
    // 2. strict UTF-8 over the head. A truncated sequence at the very end
    //    (error_len() == None) is just the 64KB window cutting a char in half —
    //    still UTF-8, not a real invalid byte.
    match std::str::from_utf8(head) {
        Ok(_) => return EncodingLabel::Utf8,
        Err(e) if e.error_len().is_none() => return EncodingLabel::Utf8,
        _ => {}
    }
    // 3. chardetng, hinting a Chinese TLD (spec §5.2). chardetng 0.1 returns
    //    (encoding, plausible): `plausible` means it beat at least one other
    //    candidate — the crate's proxy for confidence. We require it. allow_utf8
    //    = true so a head truncated mid-char that failed step 2 can still land UTF-8.
    let mut det = chardetng::EncodingDetector::new();
    det.feed(head, true);
    let (enc, plausible) = det.guess_assess(Some(b"cn"), true);
    if plausible {
        if let Some(label) = label_from_encoding(enc) {
            // The `cn` hint pushes double-byte CJK families toward GBK: a 1KB
            // Traditional-Chinese/Japanese sample already reads as plausible GBK.
            // Re-ask WITHOUT the hint and accept only the verdicts that the hint
            // cannot produce for real Chinese text (probed: GBK/GB18030 samples
            // stay GBK/GB18030 without a hint). Everything else keeps the hinted
            // answer.
            if matches!(label, EncodingLabel::Gbk | EncodingLabel::Gb18030) {
                let mut unbiased = chardetng::EncodingDetector::new();
                unbiased.feed(head, true);
                let (enc2, plausible2) = unbiased.guess_assess(None, true);
                if plausible2 {
                    if let Some(retry) = label_from_encoding(enc2) {
                        if matches!(
                            retry,
                            EncodingLabel::EucJp
                                | EncodingLabel::EucKr
                                | EncodingLabel::Big5
                                | EncodingLabel::ShiftJis
                        ) {
                            return retry;
                        }
                    }
                }
            }
            // D-03: chardetng has no notion of GB18030's four-byte form and
            // reports GBK for files containing `𠀀`. GBK decodes those bytes
            // but rejects them on save, so promote the label here — after the
            // Big5/Shift-JIS retry above has had its say.
            if label == EncodingLabel::Gbk && has_gb18030_four_byte(head) {
                return EncodingLabel::Gb18030;
            }
            return label;
        }
    }
    // 4. fallback
    EncodingLabel::Gb18030
}

/// Map an `encoding_rs::Encoding` (from chardetng) to our label set.
fn label_from_encoding(enc: &'static Encoding) -> Option<EncodingLabel> {
    if enc == encoding_rs::UTF_8 {
        Some(EncodingLabel::Utf8)
    } else if enc == encoding_rs::UTF_16LE {
        Some(EncodingLabel::Utf16Le)
    } else if enc == encoding_rs::UTF_16BE {
        Some(EncodingLabel::Utf16Be)
    } else if enc == encoding_rs::GBK {
        Some(EncodingLabel::Gbk)
    } else if enc == encoding_rs::GB18030 {
        Some(EncodingLabel::Gb18030)
    } else if enc == encoding_rs::BIG5 {
        Some(EncodingLabel::Big5)
    } else if enc == encoding_rs::SHIFT_JIS {
        Some(EncodingLabel::ShiftJis)
    } else if enc == encoding_rs::WINDOWS_1252 {
        Some(EncodingLabel::Iso88591)
    } else if enc == encoding_rs::EUC_JP {
        Some(EncodingLabel::EucJp)
    } else if enc == encoding_rs::EUC_KR {
        Some(EncodingLabel::EucKr)
    } else if enc == encoding_rs::KOI8_R {
        Some(EncodingLabel::Koi8R)
    } else if enc == encoding_rs::KOI8_U {
        // chardetng reports KOI8-U for Russian text too — Russian letters sit at
        // identical code points in both variants, so the decode is correct
        // either way (see spec §1.1 / §3).
        Some(EncodingLabel::Koi8U)
    } else {
        None
    }
}

/// Decode an entire buffer in one shot. `invalid_count` is the number of
/// U+FFFD in the output (spec §5.4 heuristic — a literal U+FFFD in valid text
/// also counts; documented approximation, kept consistent with `feed`).
pub fn decode_all(label: EncodingLabel, bytes: &[u8]) -> Decoded {
    let body = strip_bom(label, bytes);
    let (cow, _had_errors) = label.encoding().decode_without_bom_handling(body);
    let invalid_count = cow.matches('\u{FFFD}').count();
    Decoded {
        text: cow.into_owned(),
        invalid_count,
    }
}

/// Decode a byte slice taken from the *middle* of a stream: never strips a BOM
/// (a `EF BB BF` / `FF FE` sequence inside a chunk is content, e.g. a stray
/// U+FEFF, not a file mark). Used by the chunk reader for any line whose byte
/// span does not start at file offset 0.
pub fn decode_region(label: EncodingLabel, bytes: &[u8]) -> Decoded {
    let (cow, _had_errors) = label.encoding().decode_without_bom_handling(bytes);
    let invalid_count = cow.matches('\u{FFFD}').count();
    Decoded {
        text: cow.into_owned(),
        invalid_count,
    }
}

/// One segment produced by `IncrementalDecoder::feed`.
pub struct DecodeSegment {
    pub text: String,
    pub invalid_count: usize,
}

/// Stateful decoder that yields output identical to `decode_all` regardless of
/// where the input byte stream is split (pinned by proptest). One instance
/// decodes exactly one stream: `feed` any number of times, then `finish` (which
/// consumes the decoder — encoding_rs forbids reusing a flushed decoder).
pub struct IncrementalDecoder {
    label: EncodingLabel,
    decoder: encoding_rs::Decoder,
    /// Leading bytes buffered until we have enough to decide whether a BOM is
    /// present. Cleared once the BOM decision is made (`bom_done`).
    head: Vec<u8>,
    bom_done: bool,
}

impl IncrementalDecoder {
    /// Construct for a whole-stream decode starting at byte 0 (BOM-aware).
    pub fn new(label: EncodingLabel) -> Result<Self, crate::error::CoreError> {
        let decoder = label.encoding().new_decoder_without_bom_handling();
        Ok(Self {
            label,
            decoder,
            head: Vec::new(),
            // Labels without a BOM concept need no buffering.
            bom_done: bom_len(label) == 0,
        })
    }

    /// A range inside a document can begin with U+FEFF as actual content.
    pub(crate) fn at_offset(label: EncodingLabel, start: u64) -> Result<Self, crate::error::CoreError> {
        let mut decoder = Self::new(label)?;
        decoder.bom_done |= start != 0;
        Ok(decoder)
    }

    pub fn feed(&mut self, bytes: &[u8]) -> DecodeSegment {
        if self.bom_done {
            return self.decode_body(bytes, false);
        }
        // Accumulate the head until we can tell whether a BOM is present.
        self.head.extend_from_slice(bytes);
        if self.head.len() < bom_len(self.label) {
            return DecodeSegment {
                text: String::new(),
                invalid_count: 0,
            };
        }
        let body = self.take_bom_stripped_head();
        self.decode_body(&body, false)
    }

    /// Flush trailing incomplete sequences (emits U+FFFD for a truncated
    /// multi-byte tail) and return the flushed text + replacement count.
    /// Consumes `self`: a flushed `encoding_rs::Decoder` must not be reused.
    pub fn finish(mut self) -> DecodeSegment {
        // If the stream ended before we could size the BOM, decide now.
        let pending = if self.bom_done {
            Vec::new()
        } else {
            self.take_bom_stripped_head()
        };
        let mut seg = self.decode_body(&pending, false);
        let tail = self.decode_body(&[], true);
        seg.text.push_str(&tail.text);
        seg.invalid_count += tail.invalid_count;
        seg
    }

    /// Uses the accumulated `head` exactly once: strips a matching BOM prefix
    /// and returns the remaining bytes as an owned buffer.
    fn take_bom_stripped_head(&mut self) -> Vec<u8> {
        let n = bom_len(self.label);
        let body = if has_bom(self.label, &self.head) {
            self.head[n..].to_vec()
        } else {
            std::mem::take(&mut self.head)
        };
        self.head.clear();
        self.bom_done = true;
        body
    }

    /// Decode `bytes` (already BOM-free) into a fresh segment. `last` flushes
    /// the decoder at end-of-stream. Loops until the input is fully consumed.
    fn decode_body(&mut self, bytes: &[u8], last: bool) -> DecodeSegment {
        let mut out = String::new();
        let mut invalid = 0usize;
        let mut src = bytes;
        loop {
            out.reserve(src.len() * 3 + 16);
            let before = out.len();
            let (result, read, _replaced) = self.decoder.decode_to_string(src, &mut out, last);
            invalid += out[before..].matches('\u{FFFD}').count();
            src = &src[read..];
            // InputEmpty = all input consumed. OutputFull = dst filled; loop
            // reserves more and drains the rest of `src` (read > 0 guarantees
            // forward progress there).
            if matches!(result, encoding_rs::CoderResult::InputEmpty) {
                break;
            }
        }
        DecodeSegment {
            text: out,
            invalid_count: invalid,
        }
    }
}

/// Result of encoding text to bytes.
pub struct Encoded {
    pub bytes: Vec<u8>,
    /// Number of characters that could not be represented (spec §4.4 confirm flow).
    pub replace_count: usize,
}

/// Encode `text` to `label`'s bytes. UTF variants are laid out by hand so byte
/// order / BOM are deterministic; legacy codecs delegate to `encoding_rs`.
pub fn encode_all(label: EncodingLabel, text: &str) -> Encoded {
    encode_tracking(label, text, |_| {})
}

/// Report original scalars without constructing a full second copy of a log.
pub(crate) fn encode_tracking(
    label: EncodingLabel,
    text: &str,
    mut missing: impl FnMut(char),
) -> Encoded {
    match label {
        EncodingLabel::Utf8 => Encoded {
            bytes: text.as_bytes().to_vec(),
            replace_count: 0,
        },
        EncodingLabel::Utf8Bom => {
            let mut bytes = Vec::with_capacity(text.len() + 3);
            bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            bytes.extend_from_slice(text.as_bytes());
            Encoded {
                bytes,
                replace_count: 0,
            }
        }
        EncodingLabel::Utf16Le | EncodingLabel::Utf16Be => {
            let le = label == EncodingLabel::Utf16Le;
            let mut bytes = Vec::with_capacity(text.len() * 2 + 2);
            bytes.extend_from_slice(if le { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
            for unit in text.encode_utf16() {
                if le {
                    bytes.extend_from_slice(&unit.to_le_bytes());
                } else {
                    bytes.extend_from_slice(&unit.to_be_bytes());
                }
            }
            Encoded {
                bytes,
                replace_count: 0,
            }
        }
        other => {
            // The replacement encoder emits HTML decimal references. Keep a
            // single encoder running through each unmappable scalar instead:
            // even one emoji in a large log must not force a per-character
            // second pass over all preceding CJK text.
            let mut encoder = other.encoding().new_encoder();
            // Use a slice: the Vec encoder touches every spare page on each
            // call, which becomes quadratic with many unrepresentable scalars.
            let mut bytes = vec![0; text.len() + 8];
            let mut written = 0;
            let mut input = text;
            let mut replace_count = 0;
            loop {
                let (status, read, count) =
                    encoder.encode_from_utf8_without_replacement(input, &mut bytes[written..], true);
                input = &input[read..];
                written += count;
                match status {
                    encoding_rs::EncoderResult::InputEmpty => break,
                    encoding_rs::EncoderResult::OutputFull => {
                        // GB18030 may expand a three-byte scalar into four bytes.
                        bytes.resize(bytes.len() + input.len().clamp(16, 64 * 1024), 0);
                    }
                    encoding_rs::EncoderResult::Unmappable(c) => {
                        missing(c);
                        if written == bytes.len() {
                            bytes.push(b'?');
                        } else {
                            bytes[written] = b'?';
                        }
                        written += 1;
                        replace_count += 1;
                    }
                }
            }
            bytes.truncate(written);
            Encoded { bytes, replace_count }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_encoder_preserves_every_segment_and_replaces_each_unmapped_scalar_once() {
        let sample = "é🚘中¥💧?💧€가‾\u{e5e5}ｱ㐀П測試В菜😊\r\n&&#123;❌";
        for label in [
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
            let mut expected = Vec::new();
            let mut missing = 0;
            for c in sample.chars() {
                let mut scalar = [0; 4];
                let (bytes, _, bad) = label.encoding().encode(c.encode_utf8(&mut scalar));
                if bad {
                    expected.push(b'?');
                    missing += 1;
                } else {
                    expected.extend_from_slice(&bytes);
                }
            }
            let actual = encode_all(label, &sample.repeat(75));
            assert_eq!(actual.replace_count, missing * 75, "{label:?}");
            assert_eq!(actual.bytes, expected.repeat(75), "{label:?}");
            assert!(encode_all(label, "").bytes.is_empty());
        }
    }

    #[test]
    fn gb18030_expansion_handles_repeated_output_full_and_final_unmappable() {
        let text = "\u{0081}".repeat(150_000);
        let encoded = encode_all(EncodingLabel::Gb18030, &format!("{text}\u{e5e5}"));
        assert_eq!(encoded.replace_count, 1);
        assert_eq!(encoded.bytes.len(), 600_001);
        assert_eq!(
            decode_all(EncodingLabel::Gb18030, &encoded.bytes).text,
            format!("{text}?")
        );
    }

    #[test]
    fn detect_bom_variants() {
        assert_eq!(
            detect(&[0xEF, 0xBB, 0xBF, b'h', b'i']),
            EncodingLabel::Utf8Bom
        );
        assert_eq!(detect(&[0xFF, 0xFE, 0x00, 0x00]), EncodingLabel::Utf16Le);
        assert_eq!(detect(&[0xFE, 0xFF, 0x00, 0x00]), EncodingLabel::Utf16Be);
    }

    #[test]
    fn detect_utf16le_without_bom() {
        // Same 42-byte sample described in D-01 (report fixture).
        let text = "UTF16LE 无BOM 第一行\n第二行\n";
        let bytes: Vec<u8> = text
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        assert_eq!(bytes.len(), 42);
        assert_eq!(detect(&bytes), EncodingLabel::Utf16Le);
        assert_eq!(decode_all(EncodingLabel::Utf16Le, &bytes).text, text);
    }

    #[test]
    fn detect_utf16be_without_bom() {
        let text = "UTF16LE 无BOM 第一行\n第二行\n";
        let bytes: Vec<u8> = text
            .encode_utf16()
            .flat_map(|u| u.to_be_bytes())
            .collect();
        assert_eq!(detect(&bytes), EncodingLabel::Utf16Be);
        assert_eq!(decode_all(EncodingLabel::Utf16Be, &bytes).text, text);
    }

    #[test]
    fn detect_pure_ascii_utf16_without_bom_beats_utf8() {
        // NUL is legal UTF-8, so the strict UTF-8 pass alone calls this UTF-8.
        let text = "hello world\nsecond line\n";
        let le: Vec<u8> = text
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        let be: Vec<u8> = text
            .encode_utf16()
            .flat_map(|u| u.to_be_bytes())
            .collect();
        assert_eq!(detect(&le), EncodingLabel::Utf16Le);
        assert_eq!(detect(&be), EncodingLabel::Utf16Be);
    }

    #[test]
    fn detect_utf8_strict_beats_chardetng() {
        // "中文" in UTF-8 is valid UTF-8 and would otherwise confuse a
        // statistical detector; step 2 must win.
        let head = "台架 HIL 测试 OK\n".as_bytes();
        assert_eq!(detect(head), EncodingLabel::Utf8);
    }

    #[test]
    fn detect_gbk_sample_is_chinese() {
        let (_, _, err) = encoding_rs::GBK.encode("动力系统控制台台架测试数据记录");
        assert!(!err);
        let gbk = encoding_rs::GBK.encode("动力系统控制台台架测试数据记录").0;
        let label = detect(&gbk);
        assert!(
            matches!(label, EncodingLabel::Gbk | EncodingLabel::Gb18030),
            "expected a Chinese label, got {label:?}"
        );
    }

    #[test]
    fn detect_falls_back_when_result_not_in_label_set() {
        // Cyrillic in WINDOWS_1251 is valid & plausible for chardetng but NOT
        // in our supported label map -> detection must fall through to GB18030.
        let cyr = encoding_rs::WINDOWS_1251.encode("Привет мир, это тест").0;
        assert_eq!(detect(&cyr), EncodingLabel::Gb18030);
    }

    #[test]
    fn from_label_gb2312_maps_to_gbk() {
        assert_eq!(
            EncodingLabel::from_label("GB2312"),
            Some(EncodingLabel::Gbk)
        );
        assert_eq!(EncodingLabel::Gbk.as_str(), "GBK");
    }

    #[test]
    fn from_label_accepts_new_labels_and_aliases() {
        for (name, label) in [
            ("  utf8  ", EncodingLabel::Utf8),
            ("utf-8-sig", EncodingLabel::Utf8Bom),
            ("utf16le", EncodingLabel::Utf16Le),
            ("utf_16_be", EncodingLabel::Utf16Be),
            ("cp936", EncodingLabel::Gbk),
            ("gb_2312-80", EncodingLabel::Gbk),
            ("sjis", EncodingLabel::ShiftJis),
            ("EUC-JP", EncodingLabel::EucJp),
            ("EUCJP", EncodingLabel::EucJp),
            ("EUC-KR", EncodingLabel::EucKr),
            ("EUCKR", EncodingLabel::EucKr),
            ("KOI8-R", EncodingLabel::Koi8R),
            ("KOI8R", EncodingLabel::Koi8R),
            ("KOI8-U", EncodingLabel::Koi8U),
            ("KOI8U", EncodingLabel::Koi8U),
        ] {
            assert_eq!(EncodingLabel::from_label(name), Some(label), "{name}");
        }
        assert_eq!(EncodingLabel::EucJp.as_str(), "EUC-JP");
        assert_eq!(EncodingLabel::EucKr.as_str(), "EUC-KR");
        assert_eq!(EncodingLabel::Koi8R.as_str(), "KOI8-R");
        assert_eq!(EncodingLabel::Koi8U.as_str(), "KOI8-U");
    }

    #[test]
    fn eucjp_euckr_koi8r_roundtrip() {
        let cases = [
            (EncodingLabel::EucJp, "システム起動ログ: 温度センサー値を記録"),
            (EncodingLabel::EucKr, "시스템 로그 테스트: 모터 토크 값 기록"),
            (EncodingLabel::Koi8R, "Запуск системы: журнал тестирования"),
            (EncodingLabel::Koi8U, "Запуск системы: журнал тестирования"),
        ];
        for (label, text) in cases {
            let enc = encode_all(label, text);
            assert_eq!(enc.replace_count, 0, "{label:?}");
            let dec = decode_all(label, &enc.bytes);
            assert_eq!(dec.text, text, "{label:?}");
            assert_eq!(dec.invalid_count, 0, "{label:?}");
        }
    }

    #[test]
    fn korean_emoji_is_unmappable() {
        // Same contract as `gbk_emoji_is_unmappable`: EUC-KR has no U+FFFD code
        // point, so the marker is a single `?` — no numeric reference, and the
        // placeholder must survive a re-decode.
        let enc = encode_all(EncodingLabel::EucKr, "ok💩");
        assert_eq!(enc.replace_count, 1);
        let dec = decode_all(EncodingLabel::EucKr, &enc.bytes);
        assert_eq!(dec.text, "ok?");
        assert!(!enc.bytes.windows(2).any(|w| w == b"&#"));
    }

    #[test]
    fn detect_euckr_sample() {
        let line = "시스템 로그 테스트: 모터 토크 값 기록 완료 2026-10-30\n";
        let text = line.repeat(20);
        let raw = encoding_rs::EUC_KR.encode(&text).0;
        assert_eq!(detect(&raw), EncodingLabel::EucKr);
    }

    #[test]
    fn detect_eucjp_sample() {
        let line = "システム起動ログ: 温度センサー値を記録しました 2026-10-30\n";
        let text = line.repeat(20);
        let raw = encoding_rs::EUC_JP.encode(&text).0;
        assert_eq!(detect(&raw), EncodingLabel::EucJp);
    }

    #[test]
    fn detect_big5_sample() {
        // The `cn` hint reads this as GBK; the unbiased retry must report Big5.
        let line = "繁體中文測試日誌 錯誤 溫度感測器異常 2026-10-30\n";
        let text = line.repeat(20);
        let raw = encoding_rs::BIG5.encode(&text).0;
        assert_eq!(detect(&raw), EncodingLabel::Big5);
    }

    #[test]
    fn detect_shiftjis_sample() {
        // Same story as Big5: hinted GBK, unbiased retry restores Shift-JIS.
        let line = "システム起動ログ 温度センサー値を記録しました 2026-10-30\n";
        let text = line.repeat(20);
        let raw = encoding_rs::SHIFT_JIS.encode(&text).0;
        assert_eq!(detect(&raw), EncodingLabel::ShiftJis);
    }

    #[test]
    fn detect_gbk_not_mistaken_for_big5_or_shiftjis() {
        // Regression guard for the Big5/Shift-JIS retry: genuine Simplified-
        // Chinese GBK text (E02's fixture) must keep its Chinese label.
        let text = "动力系统控制台台架测试\n错误 记录: 传感器异常\n";
        let raw = encoding_rs::GBK.encode(text).0;
        assert!(
            matches!(
                detect(&raw),
                EncodingLabel::Gbk | EncodingLabel::Gb18030
            ),
            "genuine GBK must not be retried into Big5/Shift-JIS, got {:?}",
            detect(&raw)
        );
    }

    #[test]
    fn detect_gb18030_four_byte_sample_stays_chinese() {
        // D-03: a GB18030-only four-byte character (U+20000) must promote
        // the label; GBK would decode the bytes but reject them on save.
        let text = "扩展字符 𠀀 测试\n";
        let raw = encoding_rs::GB18030.encode(text).0;
        assert_eq!(detect(&raw), EncodingLabel::Gb18030);
    }

    #[test]
    fn detect_cyrillic_sample_is_koi8u() {
        // chardetng reports KOI8-U for Russian text (both hint passes); Russian
        // letters share code points with KOI8-R so the decode is correct. The
        // strict KOI8-R label stays available for manual selection.
        let line = "Запуск системы: журнал тестирования датчиков 2026-10-30\n";
        let text = line.repeat(20);
        let raw = encoding_rs::KOI8_R.encode(&text).0;
        assert_eq!(detect(&raw), EncodingLabel::Koi8U);
    }

    #[test]
    fn gbk_roundtrip() {
        let text = "台架HIL测试";
        let enc = encode_all(EncodingLabel::Gbk, text);
        assert_eq!(enc.replace_count, 0);
        let dec = decode_all(EncodingLabel::Gbk, &enc.bytes);
        assert_eq!(dec.text, text);
        assert_eq!(dec.invalid_count, 0);
    }

    #[test]
    fn gbk_emoji_is_unmappable() {
        let enc = encode_all(EncodingLabel::Gbk, "ok💩");
        assert_eq!(enc.replace_count, 1, "emoji cannot be represented in GBK");
        // Spec §4.4 promises a replacement char, not encoding_rs' HTML numeric
        // reference (`&#128169;`). GBK has no U+FFFD code point, so the marker is
        // `?`; crucially the output must not contain a numeric ref and must
        // re-decode to a single placeholder char (line length preserved).
        let dec = decode_all(EncodingLabel::Gbk, &enc.bytes);
        assert_eq!(dec.text, "ok?", "unmappable collapses to a single placeholder");
        assert!(!enc.bytes.windows(2).any(|w| w == b"&#"), "no numeric ref");
    }

    #[test]
    fn utf16le_roundtrip_with_bom() {
        let enc = encode_all(EncodingLabel::Utf16Le, "ab线");
        assert!(enc.bytes.starts_with(&[0xFF, 0xFE]));
        let dec = decode_all(EncodingLabel::Utf16Le, &enc.bytes);
        assert_eq!(dec.text, "ab线");
        assert_eq!(dec.invalid_count, 0);
    }

    #[test]
    fn utf16be_roundtrip_and_detect() {
        let enc = encode_all(EncodingLabel::Utf16Be, "ab线");
        assert!(enc.bytes.starts_with(&[0xFE, 0xFF]), "BE BOM first");
        assert_eq!(detect(&enc.bytes), EncodingLabel::Utf16Be);
        let dec = decode_all(EncodingLabel::Utf16Be, &enc.bytes);
        assert_eq!(dec.text, "ab线");
        assert_eq!(dec.invalid_count, 0);
    }

    // Deterministic lock-in for the two Critical streaming fixes: BOM split
    // across sub-`bom_len` chunks (Critical-3) and flushed tail text returned
    // by `finish` (Critical-1). proptest covers these only probabilistically.
    #[test]
    fn bom_split_across_tiny_chunks_and_finish_flush() {
        // UTF-8 BOM + "hi" + a literal U+FFFD.
        let raw = encode_all(EncodingLabel::Utf8Bom, "hi\u{FFFD}").bytes;
        let mut d = IncrementalDecoder::new(EncodingLabel::Utf8Bom).unwrap();
        let mut t = String::new();
        // Feed the 3 BOM bytes one at a time (each chunk < bom_len), then rest.
        for b in raw[..3].iter() {
            t.push_str(&d.feed(std::slice::from_ref(b)).text);
        }
        t.push_str(&d.feed(&raw[3..]).text);
        t.push_str(&d.finish().text);
        let whole = decode_all(EncodingLabel::Utf8Bom, &raw);
        assert_eq!(t, whole.text);
        assert_eq!(whole.invalid_count, 1, "literal U+FFFD counted once");
    }

    #[test]
    fn finish_returns_flushed_tail_text() {
        // A GBK stream truncated mid-character: the trailing lead byte must
        // surface as U+FFFD via `finish`, not be silently dropped.
        let mut raw = encode_all(EncodingLabel::Gbk, "数据线").bytes;
        raw.pop(); // drop one trail byte -> dangling lead byte held internally
        let mut d = IncrementalDecoder::new(EncodingLabel::Gbk).unwrap();
        let mut t = String::new();
        let mut invalid = 0usize;
        // Feed the whole (truncated) stream: the decoder holds the dangling
        // lead byte internally; `finish` flushes it into a U+FFFD.
        let seg = d.feed(&raw);
        t.push_str(&seg.text);
        invalid += seg.invalid_count;
        let tail = d.finish();
        t.push_str(&tail.text);
        invalid += tail.invalid_count;
        let whole = decode_all(EncodingLabel::Gbk, &raw);
        assert_eq!(t, whole.text, "flushed tail text must not be dropped");
        assert_eq!(invalid, whole.invalid_count, "flushed replacement must be counted");
        assert!(whole.invalid_count >= 1, "truncated char should yield a U+FFFD");
    }
}
