//! Delimited records shared by CLI, parser dock and export. A record may
//! contain several physical lines. A quote in the middle of an unquoted
//! engineering unit such as 1/2" remains literal.
mod index;
mod predicate;
mod write;

use crate::error::CoreError;
pub use index::{Data, Options, Progress, Row, Summary, Table};
pub use predicate::{Comparison, Condition, Order, SortMode};
use std::collections::HashMap;
pub use write::{spreadsheet_cell, Output};

pub const MAX_COLUMNS: usize = 4096;
pub const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;

pub fn delimiter(value: &str) -> Result<char, CoreError> {
    let mut chars = value.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) if !matches!(c, '"' | '\r' | '\n' | '\0') => Ok(c),
        _ => Err(CoreError::InvalidPattern(
            "分隔符须为单个字符，不能是引号、换行或空字节".into(),
        )),
    }
}

fn malformed(line: u64, detail: &str) -> CoreError {
    CoreError::Encoding(format!("第 {line} 行开始的记录{detail}"))
}

/// For a single row of a known-good input. File import uses the checked,
/// multi-line parser below and reports malformed records with a line number.
pub fn split_line(line: &str, delim: char) -> Vec<String> {
    let mut data = Record::default();
    if data.feed(line, delim, 1).is_err() {
        return vec![line.to_string()];
    }
    data.cells
}

#[derive(Default)]
struct Record {
    cells: Vec<String>,
    quoted: bool,
}

impl Record {
    /// Consume one line (or one already indexed complete record) including
    /// its original terminator. Return false while a quoted field is open.
    /// Reuse field allocations from the preceding row.
    fn feed(&mut self, raw: &str, delim: char, line: u64) -> Result<bool, CoreError> {
        let body = raw.strip_suffix('\n').unwrap_or(raw);
        let mut rest = body.strip_suffix('\r').unwrap_or(body);
        let terminator = &raw[rest.len()..];
        let mut index = if self.quoted { self.cells.len() - 1 } else { 0 };
        loop {
            if index >= MAX_COLUMNS {
                return Err(malformed(line, "超过 4096 列，请核对分隔符"));
            }
            if index == self.cells.len() {
                self.cells.push(String::new());
            }
            let value = &mut self.cells[index];
            if !self.quoted {
                if value.capacity() > 16 * 1024 {
                    *value = String::new();
                }
                value.clear();
                if let Some(inner) = rest.strip_prefix('"') {
                    self.quoted = true;
                    rest = inner;
                } else if let Some((field, more)) = rest.split_once(delim) {
                    value.push_str(field);
                    rest = more;
                    index += 1;
                    continue;
                } else {
                    value.push_str(rest);
                    break;
                }
            }
            loop {
                let Some((prefix, suffix)) = rest.split_once('"') else {
                    value.push_str(rest);
                    value.push_str(terminator);
                    self.cells.truncate(index + 1);
                    return Ok(false);
                };
                value.push_str(prefix);
                if let Some(after) = suffix.strip_prefix('"') {
                    value.push('"');
                    rest = after;
                } else {
                    self.quoted = false;
                    rest = suffix.trim_start_matches(|c| c != delim && (c == ' ' || c == '\t'));
                    break;
                }
            }
            if rest.is_empty() {
                break;
            }
            rest = rest
                .strip_prefix(delim)
                .ok_or_else(|| malformed(line, "的结束引号后有多余字符"))?;
            index += 1;
        }
        self.cells.truncate(index + 1);
        Ok(true)
    }
}

fn blank(value: &str) -> bool {
    matches!(value, "" | "\r" | "\n" | "\r\n")
}

/// Prefer the separator that repeatedly produces the same multi-field
/// width. Decimal commas and delimiters inside quotes should not outvote a
/// consistently tab- or semicolon-separated file.
pub fn detect_delimiter(sample: &str) -> char {
    let mut best = ',';
    let mut score = (0usize, 0usize, 0usize, false, 0usize);
    // Consistently positioned decimal commas can produce a wider, equally
    // regular table when the device exports no header. Prefer an equally
    // consistent non-comma delimiter if every comma sits between digits.
    let bytes = sample.as_bytes();
    let decimal_commas = memchr::memchr_iter(b',', bytes).all(|i| {
        i > 0 && bytes[i - 1].is_ascii_digit() && bytes.get(i + 1).is_some_and(u8::is_ascii_digit)
    });
    for delim in [',', '\t', ';', '|'] {
        let mut rec = Record::default();
        let mut widths = HashMap::new();
        let mut multi = 0;
        let mut valid = 0;
        let mut bad = 0;
        for line in sample.split_inclusive('\n').take(128) {
            if !rec.quoted && blank(line) {
                continue;
            }
            match rec.feed(line, delim, 1) {
                Ok(true) => {
                    let width = rec.cells.len();
                    valid += 1;
                    if width > 1 {
                        multi += 1;
                        *widths.entry(width).or_insert(0usize) += 1;
                    }
                }
                Ok(false) => {}
                Err(_) => {
                    bad += 1;
                    rec = Record::default();
                }
            }
        }
        let (frequency, width) = widths
            .into_iter()
            .map(|(w, n)| (n, w))
            .max()
            .unwrap_or_default();
        if multi == 0 {
            continue;
        }
        let candidate = (
            frequency * 1000 / (valid + bad).max(1),
            multi,
            frequency,
            delim != ',' || !decimal_commas,
            width,
        );
        if candidate > score {
            best = delim;
            score = candidate;
        }
    }
    best
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod split_tests {
    use super::*;

    #[test]
    fn plain_and_empty_fields() {
        assert_eq!(split_line("a,b,c", ','), vec!["a", "b", "c"]);
        assert_eq!(split_line("a,,c", ','), vec!["a", "", "c"]);
        assert_eq!(split_line("", ','), vec![""]);
        assert_eq!(split_line("one", ','), vec!["one"]);
    }

    #[test]
    fn quoted_sections() {
        assert_eq!(split_line("a,\"b,c,d\",e", ','), vec!["a", "b,c,d", "e"]);
        assert_eq!(
            split_line("\"say \"\"hi\"\"\",x", ','),
            vec!["say \"hi\"", "x"]
        );
        // Delimiter inside quotes only: a quote toggling at line end still ends.
        assert_eq!(split_line("\"a;b\";c", ';'), vec!["a;b", "c"]);
    }

    #[test]
    fn crlf_tail_trimmed() {
        assert_eq!(split_line("a,b\r", ','), vec!["a", "b"]);
    }

    #[test]
    fn tab_and_pipe_delimiters() {
        assert_eq!(split_line("x\ty", '\t'), vec!["x", "y"]);
        assert_eq!(split_line("x|y|z", '|'), vec!["x", "y", "z"]);
    }
}
