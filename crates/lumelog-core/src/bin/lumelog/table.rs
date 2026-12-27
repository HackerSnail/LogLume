//! Inspect or export a delimited file without opening a desktop window.
use super::{json_escape, open_doc, output, Args, CliError};
use lumelog_core::csv::{
    self, Comparison, Condition, Data, Options, Order, Output, SortMode, Summary, Table,
    MAX_COLUMNS,
};
use lumelog_core::error::CoreError;
use std::collections::HashSet;
use std::io::{self, Write};
use std::path::Path;

pub(super) const OPTIONS: &[&str] = &[
    "file",
    "encoding",
    "delimiter",
    "skip",
    "no-header",
    "where",
    "ignore-case",
    "sort",
    "desc",
    "text-sort",
    "head",
    "columns",
    "out",
    "format",
    "line-numbers",
    "no-bom",
    "overwrite",
];

fn column(s: &str) -> Result<usize, CliError> {
    s.parse::<usize>()
        .ok()
        .filter(|i| (1..=MAX_COLUMNS).contains(i))
        .map(|i| i - 1)
        .ok_or_else(|| {
            CliError::Usage(format!(
                "expected a column number in 1..={MAX_COLUMNS}, got '{s}'"
            ))
        })
}

fn condition(input: &str, case_sensitive: bool) -> Result<Condition, CliError> {
    use Comparison::*;
    let mut parts = input.splitn(3, ':');
    let col = parts.next().unwrap_or_default();
    let column = if col == "*" { None } else { Some(column(col)?) };
    let comparison = match parts.next() {
        Some("contains") => Contains,
        Some("excludes") => Excludes,
        Some("equals") => Equals,
        Some("regex") => Regex,
        Some("not-regex") => NotRegex,
        Some("empty") => Empty,
        Some("nonempty") => NonEmpty,
        Some("lt") => Less,
        Some("le") => LessEqual,
        Some("gt") => Greater,
        Some("ge") => GreaterEqual,
        Some("eq") => NumberEqual,
        _ => {
            return Err(CliError::Usage(format!(
                "invalid --where '{input}', expected COLUMN:OP:VALUE"
            )))
        }
    };
    let value = parts.next().unwrap_or_default();
    if value.is_empty() != matches!(comparison, Empty | NonEmpty) {
        return Err(CliError::Usage(
            "only empty and nonempty take no value".into(),
        ));
    }
    Ok(Condition {
        column,
        comparison,
        value: value.into(),
        case_sensitive,
    })
}

fn options(args: &Args) -> Result<Options, CliError> {
    let mut used = HashSet::new();
    let mut conditions = vec![];
    for (key, value) in &args.flags {
        if key == "where" {
            conditions.push(condition(
                value.as_deref().unwrap_or_default(),
                !args.has("ignore-case"),
            )?);
        } else if !used.insert(key) {
            return Err(CliError::Usage(format!("duplicate --{key}")));
        }
    }
    let delimiter = match args.get("delimiter").unwrap_or("auto") {
        "auto" => None,
        "comma" => Some(','),
        "tab" | "\\t" => Some('\t'),
        "semicolon" => Some(';'),
        "pipe" => Some('|'),
        other => Some(
            csv::delimiter(other)
                .map_err(|_| CliError::Usage(format!("invalid --delimiter '{other}'")))?,
        ),
    };
    if (args.has("desc") || args.has("text-sort")) && !args.has("sort") {
        return Err(CliError::Usage(
            "--desc and --text-sort require --sort".into(),
        ));
    }
    let order = args
        .get("sort")
        .map(column)
        .transpose()?
        .map(|column| Order {
            column,
            descending: args.has("desc"),
            mode: if args.has("text-sort") {
                SortMode::Text
            } else {
                SortMode::Auto
            },
        });
    let skip_lines = args
        .get("skip")
        .unwrap_or("0")
        .parse::<u64>()
        .map_err(|_| CliError::Usage("--skip must be a nonnegative integer".into()))?;
    Ok(Options {
        delimiter,
        header: !args.has("no-header"),
        skip_lines,
        conditions,
        order,
    })
}

fn output_options(args: &Args) -> Result<Output, CliError> {
    output::validate(args)?;
    if !args.has("out") {
        for flag in ["format", "line-numbers", "no-bom"] {
            if args.has(flag) {
                return Err(CliError::Usage(format!("--{flag} requires --out")));
            }
        }
        if args.has("columns") && !args.has("head") {
            return Err(CliError::Usage("--columns requires --out or --head".into()));
        }
    }
    let delimiter = match args.get("format") {
        Some("tsv") => '\t',
        Some("csv") => ',',
        Some(v) => return Err(CliError::Usage(format!("unknown --format '{v}'"))),
        None if args
            .get("out")
            .and_then(|p| Path::new(p).extension())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tsv")) =>
        {
            '\t'
        }
        None => ',',
    };
    let mut columns = vec![];
    if let Some(list) = args.get("columns") {
        let mut seen = HashSet::new();
        for field in list.split(',') {
            let i = column(field.trim())?;
            if !seen.insert(i) {
                return Err(CliError::Usage(format!("duplicate column {}", i + 1)));
            }
            columns.push(i);
        }
    }
    Ok(Output {
        delimiter,
        columns,
        header: !args.has("no-header"),
        bom: !args.has("no-bom"),
        line_numbers: args.has("line-numbers"),
    })
}

fn cells(out: &mut impl Write, row: &[String], columns: &[usize]) -> io::Result<()> {
    write!(out, "[")?;
    let count = if columns.is_empty() {
        row.len()
    } else {
        columns.len()
    };
    for i in 0..count {
        if i > 0 {
            write!(out, ",")?;
        }
        let col = columns.get(i).copied().unwrap_or(i);
        write!(
            out,
            "\"{}\"",
            json_escape(row.get(col).map_or("", String::as_str))
        )?;
    }
    write!(out, "]")
}

fn summary(
    out: &mut impl Write,
    s: &Summary,
    matched: usize,
    encoding: &str,
    columns: &[usize],
) -> Result<(), CliError> {
    write!(out, "{{\"records\":{},\"matched\":{},\"columns\":{},\"lines\":{},\"skipped\":{},\"multiline\":{},\"ragged\":{},\"first_ragged\":{},\"invalid_lines\":{},\"delimiter\":\"{}\",\"encoding\":\"{}\",\"header\":",
        s.records, matched, s.columns, s.lines, s.skipped, s.multiline, s.ragged,
        s.first_ragged.map_or_else(|| "null".into(), |n| n.to_string()), s.invalid_lines, json_escape(&s.delimiter.to_string()), encoding)?;
    if let Some(header) = &s.header {
        cells(out, header, columns)?;
    } else {
        write!(out, "null")?;
    }
    writeln!(out, "}}")?;
    Ok(())
}

fn table_error(e: CoreError) -> CliError {
    match e {
        CoreError::InvalidPattern(reason) => CliError::Usage(reason),
        e => CliError::Engine(e),
    }
}

pub(super) fn run(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    let opts = options(args)?;
    let export = output_options(args)?;
    let head = args
        .get("head")
        .unwrap_or("0")
        .parse::<usize>()
        .map_err(|_| CliError::Usage("--head must be a nonnegative integer".into()))?;
    let source = open_doc(args)?.read_snapshot()?;
    let target = output::prepare(args, source.path())?;
    let data = Data::File(source);
    let enc = data.encoding().as_str();
    let check = |s: &Summary| {
        if let Some(col) = export.columns.iter().find(|&&c| c >= s.columns) {
            return Err(CliError::Usage(format!(
                "column {} exceeds table width {}",
                col + 1,
                s.columns
            )));
        }
        Ok(())
    };
    if target.is_none() && head == 0 {
        let (s, matched) = Table::summarize(&data, &opts, |_| {}, || false).map_err(table_error)?;
        check(&s)?;
        return summary(out, &s, matched, enc, &export.columns);
    }

    let table = Table::build(data, opts, |_| {}, || false).map_err(table_error)?;
    check(table.summary())?;
    if head > 0 {
        table.visit(0..table.len().min(head), |r| {
            write!(out, "{{\"line\":{},\"cells\":", r.line)?;
            cells(out, r.cells, &export.columns)?;
            writeln!(out, "}}")?;
            Ok(())
        })?;
    }
    if let Some(target) = target {
        output::publish(target, |writer| {
            table.write(0..table.len(), &export, writer, |_| {}, || false)
        })?;
    }
    summary(out, table.summary(), table.len(), enc, &export.columns)
}
