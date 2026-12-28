//! Streaming exports for built-in parsers. The caller owns the input snapshot,
//! filtering and staged destination. Delimited output needs a discovery pass
//! only when neither the parser nor the user supplied the column order.
use super::{valid_key, Fields, Parser, MAX_FIELDS, MAX_RECORD_BYTES};
use crate::csv::{spreadsheet_cell, Output};
use crate::doc::DecodedLine;
use crate::error::CoreError;
use std::collections::{HashMap, HashSet};
use std::io::{self, Write};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Destination {
    Count,
    Csv,
    Tsv,
    Jsonl,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    Skip,
    Strict,
    ErrorsOnly,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub scanned: u64,
    pub parsed: u64,
    pub blank: u64,
    pub invalid: u64,
    pub malformed: u64,
    pub first_error: Option<(u64, &'static str)>,
    pub keys: Vec<String>,
    pub more_keys: bool,
    pub rows: u64,
}

pub struct Extraction {
    parser: Parser,
    selected: Vec<String>,
    policy: Policy,
    fixed: Option<Vec<String>>,
}

impl Extraction {
    pub fn new(parser: Parser, selected: Vec<String>, policy: Policy) -> Result<Self, String> {
        let fixed = if policy == Policy::ErrorsOnly {
            Some(vec!["reason".into(), "text".into()])
        } else {
            parser.fixed_keys()
        };
        let mut names = HashSet::new();
        for key in &selected {
            if !valid_key(key) || !names.insert(key) || names.len() > MAX_FIELDS {
                return Err("最多选择 256 个不重复的有效字段，每个不超过 256 字节".into());
            }
            if fixed.as_ref().is_some_and(|keys| !keys.contains(key)) {
                return Err(format!("未找到所选字段「{key}」，请检查字段名"));
            }
        }
        Ok(Self {
            parser,
            selected,
            policy,
            fixed,
        })
    }

    fn initial_report(&self) -> Report {
        Report {
            keys: self.fixed.clone().unwrap_or_default(),
            ..Report::default()
        }
    }

    pub fn start<W: Write>(self, dest: Destination, writer: W) -> Result<Stream<W>, CoreError> {
        let csv = matches!(dest, Destination::Csv | Destination::Tsv).then(|| Output {
            delimiter: if dest == Destination::Tsv { '\t' } else { ',' },
            line_numbers: true,
            ..Default::default()
        });
        let discovering = csv.is_some() && self.selected.is_empty() && self.fixed.is_none();
        let report = self.initial_report();
        let mut stream = Stream {
            extraction: self,
            writer,
            dest,
            csv,
            report,
            discovering,
            seen: HashSet::new(),
            previous: None,
            positions: HashMap::new(),
        };
        if !discovering {
            stream.header()?;
        }
        Ok(stream)
    }
}

pub struct Stream<W> {
    extraction: Extraction,
    writer: W,
    dest: Destination,
    csv: Option<Output>,
    discovering: bool,
    positions: HashMap<String, usize>,
    report: Report,
    seen: HashSet<String>,
    previous: Option<Report>,
}

impl<W: Write> Stream<W> {
    pub fn discovering(&self) -> bool {
        self.discovering
    }

    pub fn report(&self) -> &Report {
        &self.report
    }

    fn header(&mut self) -> Result<(), CoreError> {
        let Some(csv) = &self.csv else { return Ok(()) };
        let keys = if !self.extraction.selected.is_empty() {
            &self.extraction.selected
        } else if let Some(first) = &self.previous {
            &first.keys
        } else {
            &self.report.keys
        };
        let mut header = keys.clone();
        for (i, name) in header.iter_mut().enumerate() {
            self.positions.insert(name.clone(), i);
            spreadsheet_cell(name);
        }
        self.writer.write_all(b"\xef\xbb\xbf")?;
        csv.record(&mut self.writer, &header, None)?;
        Ok(())
    }

    fn observe(&mut self, fields: &Fields) {
        if self.extraction.fixed.is_some() || self.report.more_keys {
            return;
        }
        let selected = &self.extraction.selected;
        for (key, _) in fields {
            if self.seen.contains(key) || (!selected.is_empty() && !selected.contains(key)) {
                continue;
            }
            if self.seen.len() == MAX_FIELDS {
                self.report.more_keys = true;
                break;
            }
            self.seen.insert(key.clone());
            self.report.keys.push(key.clone());
        }
    }

    /// Pass each original record, including excluded ones, so summary line
    /// numbers and range limits refer to the source. Previews are emitted
    /// once, on the output pass, before spreadsheet escaping.
    pub fn push(
        &mut self,
        row: &DecodedLine<'_>,
        include: bool,
        preview: Option<&mut dyn Write>,
    ) -> Result<(), CoreError> {
        let n = row.number;
        if self.report.scanned.checked_add(1) != Some(n) {
            return Err(CoreError::Encoding("原始行号不连续，请重新运行".into()));
        }
        self.report.scanned = n;
        if !include {
            return Ok(());
        }
        let body = row.body();
        if body.trim().is_empty() && !row.invalid {
            self.report.blank += 1;
            return Ok(());
        }
        let result = if row.invalid {
            self.report.invalid += 1;
            Err("记录包含无效编码")
        } else {
            self.extraction.parser.parse(body)
        };
        let fields = match result {
            Ok(fields) => {
                self.report.parsed += 1;
                if self.extraction.policy == Policy::ErrorsOnly {
                    return Ok(());
                }
                fields
            }
            Err(reason) => {
                self.report.malformed += 1;
                self.report.first_error.get_or_insert((n, reason));
                match self.extraction.policy {
                    Policy::Skip => return Ok(()),
                    Policy::Strict => {
                        return Err(CoreError::Encoding(format!("第 {n} 行：{reason}")))
                    }
                    Policy::ErrorsOnly => {
                        if self.dest == Destination::Count && preview.is_none() {
                            self.report.rows += 1;
                            return Ok(());
                        }
                        let mut fields = vec![("reason".into(), reason.into())];
                        let columns = &self.extraction.selected;
                        if columns.is_empty() || columns.iter().any(|key| key == "text") {
                            if body.len() > MAX_RECORD_BYTES {
                                return Err(CoreError::Encoding(format!(
                                    "第 {n} 行超过 16 MiB，无法完整输出原文，可仅导出 reason"
                                )));
                            }
                            fields.push(("text".into(), body.to_owned()));
                        }
                        fields
                    }
                }
            }
        };
        self.report.rows += 1;
        self.observe(&fields);
        if self.discovering {
            return Ok(());
        }
        if let Some(mut out) = preview {
            json_row(&mut out, n, &fields, &self.extraction.selected)?;
        }
        if let Some(csv) = &self.csv {
            let mut cells = vec![String::new(); self.positions.len()];
            for (key, mut value) in fields {
                if let Some(&i) = self.positions.get(&key) {
                    spreadsheet_cell(&mut value);
                    cells[i] = value;
                } else if self.extraction.selected.is_empty() {
                    return Err(changed());
                }
            }
            csv.record(&mut self.writer, &cells, Some(n))?;
        } else if self.dest == Destination::Jsonl {
            json_row(&mut self.writer, n, &fields, &self.extraction.selected)?;
        }
        Ok(())
    }

    /// Call after verifying the source. Only true requires another pass
    /// from the same snapshot. No data is written during discovery.
    pub fn next_pass(&mut self) -> Result<bool, CoreError> {
        if !self.discovering {
            return Ok(false);
        }
        self.check_output()?;
        if self.report.more_keys {
            return Err(CoreError::Encoding(
                "总字段超过 256 个，请指定列或导出 JSONL".into(),
            ));
        }
        let first = std::mem::replace(&mut self.report, self.extraction.initial_report());
        self.previous = Some(first);
        self.seen.clear();
        self.discovering = false;
        self.header()?;
        Ok(true)
    }

    fn check_output(&self) -> Result<(), CoreError> {
        if self.dest != Destination::Count && self.report.rows == 0 {
            let reason = if self.extraction.policy == Policy::ErrorsOnly {
                "没有未识别行，未写入文件"
            } else {
                "没有解析到可导出的记录，未写入文件"
            };
            return Err(CoreError::Encoding(reason.into()));
        }
        Ok(())
    }

    /// The caller must discard the staged output on any failure, including
    /// cancellation or a failed snapshot check just before publication.
    pub fn finish(mut self) -> Result<Report, CoreError> {
        self.check_output()?;
        if self.discovering || self.previous.is_some_and(|first| first != self.report) {
            return Err(changed());
        }
        if self.extraction.fixed.is_none() {
            if let Some(missing) = self
                .extraction
                .selected
                .iter()
                .find(|k| !self.seen.contains(*k))
            {
                return Err(CoreError::Encoding(format!(
                    "未找到所选字段 `{missing}`，请检查字段名和过滤条件"
                )));
            }
        }
        if !self.extraction.selected.is_empty() {
            self.report.keys = self.extraction.selected;
        }
        self.writer.flush()?;
        Ok(self.report)
    }
}

fn changed() -> CoreError {
    CoreError::Encoding("两次扫描间字段或记录发生变化，请重新运行".into())
}

fn json_row(
    out: &mut impl Write,
    line: u64,
    fields: &Fields,
    selected: &[String],
) -> io::Result<()> {
    write!(out, "{{\"line\":{line},\"fields\":")?;
    let mut serializer = serde_json::Serializer::new(&mut *out);
    if selected.is_empty() {
        serde::Serializer::collect_map(&mut serializer, fields.iter().map(|(k, v)| (k, v)))?;
    } else {
        serde::Serializer::collect_map(
            &mut serializer,
            selected
                .iter()
                .filter_map(|key| fields.iter().find(|(k, _)| k == key).map(|(k, v)| (k, v))),
        )?;
    }
    writeln!(out, "}}")
}

#[cfg(test)]
mod tests;
