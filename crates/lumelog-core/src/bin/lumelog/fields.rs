//! Extract structured logs without collecting all rows. A delimited export
//! with no requested columns needs a discovery pass for late, sparse keys.
use super::{filter, open_doc, output, Args, CliError};
use lumelog_core::csv::{spreadsheet_cell, Output};
use lumelog_core::doc::{ReadSnapshot, MAX_TEXT_BYTES};
use lumelog_core::error::CoreError;
use lumelog_core::fields::{valid_key, Fields, Format, Parser, MAX_FIELDS};
use lumelog_core::filter::LineFilter;
use std::collections::{HashMap, HashSet};
use std::io::{self, Write};

pub(super) const OPTIONS: &[&str] = &[
    "file",
    "encoding",
    "input",
    "pattern",
    "field",
    "strict",
    "head",
    "format",
    "out",
    "overwrite",
    "include",
    "include-regex",
    "exclude",
    "exclude-regex",
    "any",
    "ignore-case",
    "from-line",
    "to-line",
    "time-format",
    "time-pattern",
    "since",
    "until",
    "keep-untimed",
];

struct Scan {
    parser: Parser,
    filter: LineFilter,
    last: u64,
    strict: bool,
    head: u64,
    selected: Vec<String>,
}

#[derive(Default)]
struct Report {
    scanned: u64,
    parsed: u64,
    blank: u64,
    invalid: u64,
    malformed: u64,
    first_error: Option<(u64, &'static str)>,
    keys: Vec<String>,
    more_keys: bool,
}

impl Scan {
    fn options(args: &Args) -> Result<Self, CliError> {
        let pattern = args.get("pattern");
        let kind = args
            .get("input")
            .unwrap_or(if pattern.is_some() { "regex" } else { "auto" });
        if pattern.is_some() && kind != "regex" {
            return Err(CliError::Usage(
                "--pattern requires --input regex or no --input".into(),
            ));
        }
        let parser = match kind {
            "auto" => Parser::Builtin(Format::Auto),
            "jsonl" => Parser::Builtin(Format::Jsonl),
            "logfmt" => Parser::Builtin(Format::Logfmt),
            "text" => Parser::Builtin(Format::Text),
            "regex" => {
                let pattern = pattern
                    .ok_or_else(|| CliError::Usage("--input regex requires --pattern".into()))?;
                Parser::regex(pattern, args.has("ignore-case")).map_err(CliError::Usage)?
            }
            _ => {
                return Err(CliError::Usage(
                    "--input expects auto, jsonl, logfmt, text or regex".into(),
                ))
            }
        };
        let head = args
            .get("head")
            .unwrap_or("0")
            .parse::<u64>()
            .map_err(|_| CliError::Usage("--head expects a nonnegative integer".into()))?;
        let mut selected = Vec::new();
        for (name, value) in &args.flags {
            if name != "field" {
                continue;
            }
            let key = value.as_deref().unwrap_or_default();
            if !valid_key(key) || selected.len() >= MAX_FIELDS || selected.iter().any(|s| s == key)
            {
                return Err(CliError::Usage(
                    "choose up to 256 unique nonempty --field keys, each at most 256 bytes".into(),
                ));
            }
            selected.push(key.to_owned());
        }
        if let Some(keys) = parser.fixed_keys() {
            if let Some(key) = selected.iter().find(|key| !keys.contains(key)) {
                return Err(CliError::Usage(format!(
                    "--field `{key}` is not a named capture in --pattern"
                )));
            }
        }
        let range = filter::line_range(args)?;
        let filter = LineFilter::build(
            filter::conditions(args)?,
            !args.has("ignore-case"),
            filter::timeline(args)?,
            range,
        )
        .map_err(|e| CliError::Usage(e.to_string()))?
        .with_any(args.has("any"));
        Ok(Self {
            parser,
            filter,
            last: range.map_or(u64::MAX, |r| r.1),
            strict: args.has("strict"),
            head,
            selected,
        })
    }

    fn visit(
        &mut self,
        src: &mut ReadSnapshot,
        mut receive: impl FnMut(u64, u64, Fields) -> Result<(), CoreError>,
    ) -> Result<Report, CoreError> {
        let fixed = self.parser.fixed_keys();
        let dynamic = fixed.is_none();
        let mut report = Report {
            keys: fixed.unwrap_or_default(),
            ..Report::default()
        };
        let mut seen = HashSet::new();
        let mut reader = src.records(MAX_TEXT_BYTES as usize)?;
        while report.scanned < self.last {
            let Some(row) = reader.next_line()? else {
                break;
            };
            let n = row.number;
            report.scanned = n;
            if self.filter.has_conditions() && !self.filter.matches(n - 1, row.body()) {
                continue;
            }
            if row.body().trim().is_empty() && !row.invalid {
                report.blank += 1;
                continue;
            }
            let result = if row.invalid {
                report.invalid += 1;
                Err("记录包含无效编码")
            } else {
                self.parser.parse(row.body())
            };
            let fields = match result {
                Ok(fields) => fields,
                Err(reason) => {
                    if self.strict {
                        return Err(CoreError::Encoding(format!("第 {n} 行：{reason}")));
                    }
                    report.malformed += 1;
                    report.first_error.get_or_insert((n, reason));
                    continue;
                }
            };
            report.parsed += 1;
            if dynamic {
                for (key, _) in &fields {
                    if seen.contains(key)
                        || (!self.selected.is_empty() && !self.selected.contains(key))
                    {
                        continue;
                    }
                    if seen.len() == MAX_FIELDS {
                        report.more_keys = true;
                        break;
                    }
                    seen.insert(key.clone());
                    report.keys.push(key.clone());
                }
            }
            receive(n, report.parsed, fields)?;
        }
        src.verify()?;
        if let Some(missing) = self.selected.iter().find(|k| dynamic && !seen.contains(*k)) {
            return Err(CoreError::Encoding(format!(
                "未找到所选字段 `{missing}`，请检查字段名和过滤条件"
            )));
        }
        if !self.selected.is_empty() {
            report.keys.clone_from(&self.selected);
        }
        Ok(report)
    }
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

fn output_format(args: &Args) -> Result<&str, CliError> {
    output::validate(args)?;
    match args.get("format") {
        Some(_) if !args.has("out") => Err(CliError::Usage("--format requires --out".into())),
        Some(fmt @ ("csv" | "tsv" | "jsonl")) => Ok(fmt),
        Some(_) => Err(CliError::Usage("--format expects csv, tsv or jsonl".into())),
        None => {
            let path = args.get("out").unwrap_or("").to_ascii_lowercase();
            if path.ends_with(".jsonl") || path.ends_with(".ndjson") {
                Ok("jsonl")
            } else if path.ends_with(".tsv") {
                Ok("tsv")
            } else {
                Ok("csv")
            }
        }
    }
}

pub(super) fn run(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    let format = output_format(args)?;
    let mut scan = Scan::options(args)?;
    let head = scan.head;
    let selected = scan.selected.clone();
    let mut src = open_doc(args)?.read_snapshot()?;
    let target = output::prepare(args, src.path())?;
    let mut preview = |line, ordinal, fields: &Fields| -> io::Result<()> {
        if ordinal <= head {
            json_row(out, line, fields, &selected)?;
        }
        Ok(())
    };
    let report = if let Some(target) = target {
        output::publish(target, |writer| {
            let report = if format == "jsonl" {
                scan.visit(&mut src, |line, ordinal, fields| {
                    preview(line, ordinal, &fields)?;
                    json_row(writer, line, &fields, &selected)?;
                    Ok(())
                })?
            } else {
                let columns = if !selected.is_empty() {
                    selected.clone()
                } else if let Some(keys) = scan.parser.fixed_keys() {
                    keys
                } else {
                    let found = scan.visit(&mut src, |_, _, _| Ok(()))?;
                    if found.more_keys {
                        return Err(CoreError::Encoding(
                            "总字段超过 256 个，请用 --field 指定列或导出 JSONL".into(),
                        ));
                    }
                    found.keys
                };
                let csv = Output {
                    delimiter: if format == "tsv" { '\t' } else { ',' },
                    line_numbers: true,
                    ..Default::default()
                };
                writer.write_all(b"\xef\xbb\xbf")?;
                let mut header = columns.clone();
                header.iter_mut().for_each(spreadsheet_cell);
                csv.record(writer, &header, None)?;
                let positions: HashMap<_, _> =
                    columns.iter().enumerate().map(|(i, k)| (k, i)).collect();
                scan.visit(&mut src, |line, ordinal, fields| {
                    preview(line, ordinal, &fields)?;
                    let mut cells = vec![String::new(); columns.len()];
                    for (key, mut value) in fields {
                        if let Some(&i) = positions.get(&key) {
                            spreadsheet_cell(&mut value);
                            cells[i] = value;
                        } else if selected.is_empty() {
                            return Err(CoreError::Encoding(
                                "两次扫描间字段发生变化，请重新运行".into(),
                            ));
                        }
                    }
                    csv.record(writer, &cells, Some(line))?;
                    Ok(())
                })?
            };
            if report.parsed == 0 {
                return Err(CoreError::Encoding(
                    "没有解析到可导出的记录，未写入文件".into(),
                ));
            }
            Ok(report)
        })?
    } else {
        scan.visit(&mut src, |line, ordinal, fields| {
            preview(line, ordinal, &fields)?;
            Ok(())
        })?
    };
    writeln!(
        out,
        "{}",
        serde_json::json!({
            "scanned":report.scanned, "parsed":report.parsed, "blank":report.blank,
            "malformed":report.malformed, "invalid_lines":report.invalid,
            "first_error":report.first_error.map(|(line, reason)| serde_json::json!({"line":line,"reason":reason})),
            "keys":report.keys, "more_keys":report.more_keys, "encoding":src.encoding().as_str()
        })
    )?;
    Ok(())
}
