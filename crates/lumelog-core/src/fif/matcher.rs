use crate::doc::MAX_TEXT_BYTES;
use crate::encoding::EncodingLabel;
use crate::error::CoreError;
use crate::issues::{classify, Level};
use encoding_rs::{CoderResult, Decoder};
use regex::{Regex, RegexBuilder};
use std::ops::Range;

const PREVIEW: usize = 500;
const LEAD: usize = 160;

#[derive(Debug)]
pub struct FifMatcher {
    regex: Regex,
    /// Number of Unicode scalars, independent of byte width during case folding.
    literal_width: Option<usize>,
}

impl FifMatcher {
    pub fn build(pattern: &str, mode: &str, case_sensitive: bool) -> Result<Self, String> {
        Self::with_words(pattern, mode, case_sensitive, false)
    }

    pub fn with_words(
        pattern: &str,
        mode: &str,
        case_sensitive: bool,
        words: bool,
    ) -> Result<Self, String> {
        if pattern.is_empty() {
            return Err("查找内容为空".into());
        }
        let (mut source, literal_width) = match mode {
            "literal" if pattern.contains(['\n', '\r']) => {
                return Err("目录查找按行匹配，请使用单行查找内容".into())
            }
            "literal" => (regex::escape(pattern), Some(pattern.chars().count())),
            "regex" => (pattern.to_owned(), None),
            other => return Err(format!("未知匹配模式 {other}")),
        };
        if words {
            source = format!(r"\b(?:{source})\b");
        }
        let regex = RegexBuilder::new(&source)
            .case_insensitive(!case_sensitive)
            .build()
            .map_err(|e| format!("正则无效：{e}"))?;
        Ok(Self {
            regex,
            literal_width,
        })
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Preview {
    pub level: Option<Level>,
    pub text: String,
    /// One-based column in the original line, in editor (UTF-16) units.
    pub column: u64,
    pub length: u64,
    /// Half-open UTF-16 range within the preview.
    pub mark: [usize; 2],
}

fn units(s: &str) -> u64 {
    if s.is_ascii() {
        s.len() as u64
    } else {
        s.encode_utf16().count() as u64
    }
}

fn body(s: &str) -> &str {
    let s = s.strip_suffix('\n').unwrap_or(s);
    s.strip_suffix('\r').unwrap_or(s)
}

fn preview(text: &str, hit: Range<usize>, base: u64, more: bool) -> Preview {
    let column = base + units(&text[..hit.start]) + 1;
    let length = units(&text[hit.clone()]);
    let mut start = if text.len() <= PREVIEW && base == 0 {
        0
    } else {
        hit.start
            .saturating_sub(LEAD)
            .min(text.len().saturating_sub(PREVIEW - 6))
    };
    while !text.is_char_boundary(start) {
        start += 1;
    }
    let left = if start > 0 || base > 0 { "…" } else { "" };
    let mut end = text.len();
    let right = if more || end - start + left.len() > PREVIEW {
        end = end.min(start + PREVIEW - left.len() - "…".len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        "…"
    } else {
        ""
    };
    let from = left.len().min(1) + units(&text[start..hit.start]) as usize;
    let to = from + units(&text[hit.start..hit.end.min(end)]) as usize;
    Preview {
        level: None,
        text: format!("{left}{}{right}", &text[start..end]),
        column,
        length,
        mark: [from, to],
    }
}

#[derive(Clone, Copy)]
enum Rule<'a> {
    Pattern(&'a FifMatcher),
    Severity(Level),
}

impl Rule<'_> {
    fn check(&self, text: &str, count_only: bool) -> Outcome {
        match self {
            Self::Pattern(m) if count_only => {
                if m.regex.is_match(text) {
                    Outcome::Hit(Preview::default())
                } else {
                    Outcome::Miss
                }
            }
            Self::Pattern(m) => m.regex.find(text).map_or(Outcome::Miss, |hit| {
                Outcome::Hit(preview(text, hit.range(), 0, false))
            }),
            Self::Severity(min) => {
                let Some(hit) = classify(text).filter(|hit| hit.level >= *min) else {
                    return Outcome::Miss;
                };
                Outcome::Hit(Preview {
                    level: Some(hit.level),
                    ..preview(text, hit.start..hit.end, 0, false)
                })
            }
        }
    }
}

/// Ordinary rows borrow UTF-8 directly from the input block. For split rows
/// retain only sufficient decoder and match context for literal searches.
/// Regexes may depend on the entire record, including anchors at either end.
pub(crate) struct LineSearch<'a> {
    rule: Rule<'a>,
    label: EncodingLabel,
    count_only: bool,
    raw: Vec<u8>,
    decoder: Option<Decoder>,
    tail: String,
    base: u64,
    found: Option<Preview>,
    skip: bool,
    pub invalid: bool,
    max_regex_bytes: usize,
}

pub(crate) enum Outcome {
    Pending,
    Miss,
    Hit(Preview),
    TooLong,
}

impl<'a> LineSearch<'a> {
    pub fn new(matcher: &'a FifMatcher, label: EncodingLabel, count_only: bool) -> Self {
        Self::with_rule(Rule::Pattern(matcher), label, count_only)
    }

    pub(crate) fn severity(min: Level, label: EncodingLabel) -> Self {
        Self::with_rule(Rule::Severity(min), label, false)
    }

    pub(crate) fn limit_record(&mut self, bytes: usize) {
        self.max_regex_bytes = bytes;
    }

    fn with_rule(rule: Rule<'a>, label: EncodingLabel, count_only: bool) -> Self {
        Self {
            rule,
            label,
            count_only,
            raw: vec![],
            decoder: None,
            tail: String::new(),
            base: 0,
            found: None,
            skip: false,
            invalid: false,
            max_regex_bytes: MAX_TEXT_BYTES as usize,
        }
    }

    pub fn push(&mut self, part: &[u8], last: bool) -> Result<Outcome, CoreError> {
        let literal = match self.rule {
            Rule::Pattern(m) => m.literal_width.map(|width| (m, width)),
            Rule::Severity(_) => None,
        };
        if let Some((matcher, width)) = literal {
            if !last || self.decoder.is_some() {
                return self.literal(matcher, width, part, last);
            }
        } else {
            if self.skip || part.len() > self.max_regex_bytes.saturating_sub(self.raw.len()) {
                self.raw = Vec::new();
                self.skip = !last;
                return Ok(if last {
                    Outcome::TooLong
                } else {
                    Outcome::Pending
                });
            }
            if !last || !self.raw.is_empty() {
                self.raw.extend_from_slice(part);
                if !last {
                    return Ok(Outcome::Pending);
                }
            }
        }
        let bytes = if self.raw.is_empty() { part } else { &self.raw };
        let (decoded, invalid) = self.label.encoding().decode_without_bom_handling(bytes);
        self.invalid |= invalid;
        let text = body(&decoded);
        let result = self.rule.check(text, self.count_only);
        self.raw.clear();
        Ok(result)
    }

    fn literal(
        &mut self,
        matcher: &FifMatcher,
        width: usize,
        bytes: &[u8],
        last: bool,
    ) -> Result<Outcome, CoreError> {
        let decoder = self
            .decoder
            .get_or_insert_with(|| self.label.encoding().new_decoder_without_bom_handling());
        let mut remaining = bytes;
        // Decode directly into the overlap so we can distinguish actual errors
        // from a literal U+FFFD in the text, just as for an ordinary line.
        loop {
            let capacity = decoder
                .max_utf8_buffer_length(remaining.len())
                .ok_or_else(|| CoreError::Encoding("查找行过长".into()))?;
            self.tail.reserve(capacity);
            let (status, read, errors) = decoder.decode_to_string(remaining, &mut self.tail, last);
            self.invalid |= errors;
            remaining = &remaining[read..];
            if status == CoderResult::InputEmpty {
                break;
            }
        }
        if last {
            self.decoder = None;
        }
        if self.found.is_none() {
            let text = if last { body(&self.tail) } else { &self.tail };
            // The first character of an overlap is left context, not a
            // synthetic start of line or a word boundary.
            let from = if self.base == 0 {
                0
            } else {
                text.chars().next().map_or(0, char::len_utf8)
            };
            if let Some(m) = matcher.regex.find_at(text, from) {
                // Defer a match at the right seam until the following word
                // boundary and enough preview context are known.
                if last || text.len() - m.end() > PREVIEW {
                    self.found = Some(if self.count_only {
                        Preview::default()
                    } else {
                        preview(text, m.range(), self.base, !last)
                    });
                }
            }
        }
        if last {
            self.base = 0;
            self.tail.clear();
            return Ok(self.found.take().map_or(Outcome::Miss, Outcome::Hit));
        }
        if self.found.is_some() {
            self.tail.clear();
        } else {
            let keep = width + 2 * PREVIEW + 2;
            if let Some((cut, _)) = self.tail.char_indices().rev().nth(keep - 1) {
                self.base += units(&self.tail[..cut]);
                self.tail.drain(..cut);
            }
        }
        Ok(Outcome::Pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::encode_all;

    #[test]
    fn every_byte_split_preserves_utf16_columns_crlf_and_real_word_boundaries() {
        let matcher = FifMatcher::with_words("fault", "literal", false, true).unwrap();
        for enc in [
            EncodingLabel::Utf8,
            EncodingLabel::Utf16Le,
            EncodingLabel::Utf16Be,
            EncodingLabel::Gb18030,
        ] {
            let source = "中🚗 faulted!FAULT_\tFaulT\r\n";
            let raw = encode_all(enc, source).bytes;
            let bytes = &raw[crate::encoding::leading_bom_len(enc, &raw)..];
            let start = source.find("FaulT").unwrap();
            let expected = preview(body(source), start..start + 5, 0, false);
            for i in 1..bytes.len() {
                let mut reader = LineSearch::new(&matcher, enc, false);
                assert!(matches!(
                    reader.push(&bytes[..i], false).unwrap(),
                    Outcome::Pending
                ));
                let Outcome::Hit(found) = reader.push(&bytes[i..], true).unwrap() else {
                    panic!("{enc:?} {i}");
                };
                assert_eq!(found, expected, "{enc:?} {i}");
            }
        }
    }

    #[test]
    fn artificial_window_edges_never_create_word_hits_or_lose_true_seam_hits() {
        let matcher = FifMatcher::with_words("fault", "literal", false, true).unwrap();
        let width = 5 + 2 * PREVIEW + 2;
        for prefix in ["a", " "] {
            let text = format!("first{prefix}fault{}", " ".repeat(width - 5));
            let mut reader = LineSearch::new(&matcher, EncodingLabel::Utf8, false);
            reader.push(text.as_bytes(), false).unwrap();
            let hit = reader.push(b"end", true).unwrap();
            assert_eq!(matches!(hit, Outcome::Hit(_)), prefix == " ");
        }
        let mut reader = LineSearch::new(&matcher, EncodingLabel::Utf8, false);
        for part in ["x".repeat(4000), " fault".into(), "ed fau".into()] {
            reader.push(part.as_bytes(), false).unwrap();
        }
        let Outcome::Hit(found) = reader.push(b"lt", true).unwrap() else {
            panic!()
        };
        assert_eq!(found.column, 4010);
    }

    #[test]
    fn oversize_regex_skips_only_that_line_and_resets_for_next_row() {
        let re = FifMatcher::build("last$", "regex", true).unwrap();
        let mut search = LineSearch::new(&re, EncodingLabel::Utf8, false);
        search.max_regex_bytes = 12;
        for _ in 0..6 {
            assert!(matches!(
                search.push(b"abcd", false).unwrap(),
                Outcome::Pending
            ));
        }
        assert!(matches!(
            search.push(b"last\n", true).unwrap(),
            Outcome::TooLong
        ));
        assert!(matches!(
            search.push(b"last\r\n", true).unwrap(),
            Outcome::Hit(_)
        ));
    }
}
