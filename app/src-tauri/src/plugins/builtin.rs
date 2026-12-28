//! Built-in log formats share the plugin result grid. Columns can grow when
//! a sparse key first appears. An earlier row always keeps its original prefix.
pub mod export;
pub mod preview;

use super::{
    ParserBatches, ParserColumnJson, ParserEntry, ParserRowJson, ParserStats, MAX_COLUMNS,
};
use crate::input::DocLines;
use lumelog_core::fields::{valid_key, Format, Parser, MAX_FIELDS};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

const MAX_ROWS: u64 = 200_000;
const MAX_TEXT: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Request {
    Builtin(Options),
    Plugin(ParserEntry),
}

#[derive(Serialize, Clone)]
#[serde(untagged)]
pub enum Frame {
    Rows(Vec<ParserRowJson>),
    Fields {
        columns: Vec<ParserColumnJson>,
        rows: Vec<ParserRowJson>,
    },
}

#[derive(Clone, Copy, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
enum Kind {
    #[default]
    Auto,
    Jsonl,
    Logfmt,
    Text,
    Regex,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    builtin: Kind,
    pattern: Option<String>,
    #[serde(default)]
    ignore_case: bool,
    keys: Vec<String>,
    #[serde(default)]
    prior: Vec<String>,
    from: u64,
    to: Option<u64>,
    contains: String,
    errors_only: bool,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    keys: Vec<String>,
    more_keys: bool,
    pub malformed: u64,
    pub first_error: Option<u64>,
    pub first_reason: Option<&'static str>,
    next_line: Option<u64>,
    from: u64,
}

impl Request {
    pub fn run(
        self,
        dir: &std::path::Path,
        lines: DocLines,
        on_batch: &mut dyn FnMut(Frame),
        on_console: &mut dyn FnMut(crate::script::ScriptConsole),
        cancel: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> ParserStats {
        match self {
            Self::Plugin(entry) => entry.run(
                dir,
                lines,
                &mut |rows| on_batch(Frame::Rows(rows)),
                on_console,
                cancel,
            ),
            Self::Builtin(options) => options.run(lines, on_batch, MAX_ROWS, MAX_TEXT),
        }
    }
}

fn column(key: &str) -> ParserColumnJson {
    ParserColumnJson {
        key: key.into(),
        label: key.into(),
    }
}

impl Options {
    fn parser(&self) -> Result<Parser, String> {
        if self.from == 0 || self.to.is_some_and(|n| n < self.from) || self.contains.len() > 4096 {
            return Err("请检查起止行和原文筛选条件".into());
        }
        if !matches!(self.builtin, Kind::Regex) && (self.pattern.is_some() || self.ignore_case) {
            return Err("仅自定义正则格式可设置表达式和忽略大小写".into());
        }
        Ok(match self.builtin {
            Kind::Auto => Parser::Builtin(Format::Auto),
            Kind::Jsonl => Parser::Builtin(Format::Jsonl),
            Kind::Logfmt => Parser::Builtin(Format::Logfmt),
            Kind::Text => Parser::Builtin(Format::Text),
            Kind::Regex => Parser::regex(self.pattern.as_deref().unwrap_or(""), self.ignore_case)?,
        })
    }

    fn run(
        &self,
        mut lines: DocLines,
        on_batch: &mut dyn FnMut(Frame),
        max_rows: u64,
        max_text: usize,
    ) -> ParserStats {
        let mut stats = ParserStats::default();
        let mut report = Report {
            from: self.from,
            ..Default::default()
        };
        let mut send = |columns: &[ParserColumnJson], rows| {
            on_batch(Frame::Fields {
                columns: columns.to_vec(),
                rows,
            })
        };
        let mut sink = ParserBatches::new(0, &mut send);
        let result = self.scan(
            &mut lines,
            &mut sink,
            &mut stats,
            &mut report,
            max_rows,
            max_text,
        );
        stats.cancelled = lines.cancelled();
        stats.error = lines
            .finish()
            .err()
            .map(|e| e.message)
            .or_else(|| result.err());
        if stats.error.is_none() {
            sink.flush();
        }
        stats.fields = Some(report);
        stats
    }

    fn scan(
        &self,
        lines: &mut DocLines,
        sink: &mut ParserBatches<'_>,
        stats: &mut ParserStats,
        report: &mut Report,
        max_rows: u64,
        max_text: usize,
    ) -> Result<(), String> {
        let mut parser = self.parser()?;
        let fixed = parser.fixed_keys();
        let mut index = HashMap::new();
        let initial: &[String] = if !self.keys.is_empty() {
            &self.keys
        } else if let Some(keys) = &fixed {
            &keys[..keys.len().min(MAX_COLUMNS)]
        } else {
            &self.prior
        };
        if initial.len() > MAX_COLUMNS {
            return Err("最多选择 32 列".into());
        }
        for key in initial {
            if fixed.as_ref().is_some_and(|keys| !keys.contains(key)) {
                return Err(format!("未找到命名组「{key}」，请重新选列"));
            }
            if !valid_key(key) || index.insert(key.clone(), index.len()).is_some() {
                return Err("字段名无效或重复".into());
            }
        }
        sink.schema = if self.errors_only {
            vec![
                ParserColumnJson {
                    key: "reason".into(),
                    label: "未识别原因".into(),
                },
                ParserColumnJson {
                    key: "text".into(),
                    label: "原始内容".into(),
                },
            ]
        } else {
            initial.iter().map(|key| column(key)).collect()
        };
        let dynamic = fixed.is_none();
        if let Some(keys) = fixed {
            report.keys = keys;
        } else if self.keys.is_empty() {
            report.keys.clone_from(&self.prior);
        }
        let mut discovered: std::collections::HashSet<_> = report.keys.iter().cloned().collect();
        let mut bytes = 0;
        while stats.lines < self.to.unwrap_or(u64::MAX) {
            let Some(row) = lines.next_record().map_err(|e| e.message)? else {
                break;
            };
            let n = row.number;
            stats.lines = n;
            if n < self.from {
                continue;
            }
            let body = row.body();
            if !body.contains(&self.contains) || (body.trim().is_empty() && !row.invalid) {
                stats.skipped += 1;
                continue;
            }
            let result = if row.invalid {
                Err("记录包含无效编码")
            } else {
                parser.parse(body)
            };
            let old_keys = report.keys.len();
            let old_schema = sink.schema.len();
            let more = report.more_keys;
            let cells = match result {
                Ok(fields) => {
                    if dynamic {
                        for (key, _) in &fields {
                            if discovered.contains(key) {
                                continue;
                            }
                            if discovered.len() == MAX_FIELDS {
                                report.more_keys = true;
                                break;
                            }
                            discovered.insert(key.clone());
                            report.keys.push(key.clone());
                            if !self.errors_only
                                && self.keys.is_empty()
                                && index.len() < MAX_COLUMNS
                            {
                                index.insert(key.clone(), index.len());
                                sink.schema.push(column(key));
                            }
                        }
                    }
                    if self.errors_only {
                        stats.skipped += 1;
                        continue;
                    }
                    let mut cells = vec![String::new(); index.len()];
                    for (key, value) in fields {
                        if let Some(&i) = index.get(&key) {
                            cells[i] = value;
                        }
                    }
                    cells
                }
                Err(reason) => {
                    report.malformed += 1;
                    report.first_error.get_or_insert(n);
                    report.first_reason.get_or_insert(reason);
                    if !self.errors_only {
                        stats.skipped += 1;
                        continue;
                    }
                    vec![
                        reason.into(),
                        body.chars().take(super::MAX_CELL_CHARS + 1).collect(),
                    ]
                }
            };
            // Keep a bounded page. Leave the first omitted row available as
            // the exact start of the next page, even with filtered gaps.
            let size: usize = cells
                .iter()
                .map(|s| s.len().min(super::MAX_CELL_CHARS * 4))
                .sum();
            if stats.rows == max_rows || (stats.rows != 0 && bytes + size > max_text) {
                report.keys.truncate(old_keys);
                report.more_keys = more;
                sink.schema.truncate(old_schema);
                report.next_line = Some(n);
                if self.errors_only {
                    report.malformed -= 1;
                }
                stats.lines = n - 1;
                break;
            }
            bytes += size;
            sink.columns = sink.schema.len();
            sink.push(ParserRowJson { line: n, cells }, stats)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
