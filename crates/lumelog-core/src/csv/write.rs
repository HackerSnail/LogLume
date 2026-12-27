use super::index::check;
use super::{delimiter, Table};
use crate::error::CoreError;
use std::io::{self, Write};
use std::ops::Range;

/// An empty column selection keeps the original width of each record.
/// Otherwise write only the selected columns, in the requested order.
#[derive(Debug, Clone)]
pub struct Output {
    pub delimiter: char,
    pub header: bool,
    pub line_numbers: bool,
    pub bom: bool,
    pub columns: Vec<usize>,
}

impl Default for Output {
    fn default() -> Self {
        Self {
            delimiter: ',',
            header: true,
            line_numbers: false,
            bom: true,
            columns: Vec::new(),
        }
    }
}

fn field(out: &mut impl Write, text: &str, delim: char, force: bool) -> io::Result<()> {
    if force || text.contains([delim, '"', '\r', '\n']) {
        out.write_all(b"\"")?;
        let mut parts = text.split('"');
        if let Some(first) = parts.next() {
            out.write_all(first.as_bytes())?;
        }
        for part in parts {
            out.write_all(b"\"\"")?;
            out.write_all(part.as_bytes())?;
        }
        out.write_all(b"\"")
    } else {
        out.write_all(text.as_bytes())
    }
}

impl Output {
    /// Write one escaped record to an existing stream, with optional source
    /// line number. A missing number labels the header when line_numbers is set.
    pub fn record(
        &self,
        out: &mut impl Write,
        cells: &[String],
        number: Option<u64>,
    ) -> io::Result<()> {
        let delim = self.delimiter;
        let mut encoded = [0; 4];
        let sep = delim.encode_utf8(&mut encoded).as_bytes();
        if self.line_numbers {
            if let Some(n) = number {
                write!(out, "{n}")?;
            } else {
                field(out, "原始行号", delim, false)?;
            }
        }
        let width = if self.columns.is_empty() {
            cells.len()
        } else {
            self.columns.len()
        };
        for i in 0..width {
            if self.line_numbers || i > 0 {
                out.write_all(sep)?;
            }
            let col = self.columns.get(i).copied().unwrap_or(i);
            let text = cells.get(col).map_or("", String::as_str);
            // Preserve a quoted empty record, distinct from a blank line.
            field(
                out,
                text,
                delim,
                !self.line_numbers && width == 1 && text.is_empty(),
            )?;
        }
        out.write_all(b"\r\n")
    }
}

/// Disarm text that a spreadsheet could interpret as a formula. Signed
/// decimal values remain usable for calculations.
pub fn spreadsheet_cell(s: &mut String) {
    let trimmed = s.trim();
    if s.starts_with(['\t', '\r', '\n'])
        || (trimmed.starts_with(['=', '+', '-', '@'])
            && !trimmed.parse::<f64>().is_ok_and(f64::is_finite))
    {
        s.insert(0, '\'');
    }
}

impl Table {
    /// Write decoded UTF-8 records. Callers stage files and only publish after
    /// success. Cancellation and I/O failures cannot be mistaken for EOF.
    pub fn write(
        &self,
        range: Range<usize>,
        options: &Output,
        out: &mut impl Write,
        mut progress: impl FnMut(usize),
        cancel: impl Fn() -> bool,
    ) -> Result<usize, CoreError> {
        delimiter(&options.delimiter.to_string())?;
        if range.start > range.end
            || range.end > self.len()
            || options.columns.len() > super::MAX_COLUMNS
            || options.columns.iter().any(|&i| i >= self.summary().columns)
        {
            return Err(CoreError::LineOutOfRange);
        }
        check(cancel())?;
        let mut written = 0;
        if options.bom {
            out.write_all(b"\xef\xbb\xbf")?;
        }
        if options.header && self.summary().columns > 0 {
            let generated;
            let labels = if let Some(header) = &self.summary().header {
                header
            } else {
                generated = (1..=self.summary().columns)
                    .map(|n| format!("列{n}"))
                    .collect();
                &generated
            };
            options.record(out, labels, None)?;
        }
        self.visit_checked(
            range,
            |row| {
                options.record(out, row.cells, Some(row.line))?;
                written += 1;
                if written % 4096 == 0 {
                    progress(written);
                }
                Ok(())
            },
            &cancel,
        )?;
        check(cancel())?;
        progress(written);
        Ok(written)
    }
}
