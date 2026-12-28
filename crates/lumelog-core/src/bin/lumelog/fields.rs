//! Extract structured logs without collecting all rows. A delimited export
//! with no requested columns needs a discovery pass for late, sparse keys.
use super::{filter, open_doc, output, Args, CliError};
use lumelog_core::doc::{ReadSnapshot, MAX_TEXT_BYTES};
use lumelog_core::error::CoreError;
use lumelog_core::fields::stream::{Destination, Extraction, Policy, Report};
use lumelog_core::fields::{Format, Parser};
use lumelog_core::filter::LineFilter;
use std::io::{self, Write};

pub(super) const OPTIONS: &[&str] = &[
    "file",
    "encoding",
    "input",
    "pattern",
    "field",
    "strict",
    "errors-only",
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
    extraction: Extraction,
    filter: LineFilter,
    last: u64,
    head: u64,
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
        let selected = args
            .flags
            .iter()
            .filter(|(k, _)| k == "field")
            .filter_map(|(_, v)| v.clone())
            .collect();
        let policy = match (args.has("strict"), args.has("errors-only")) {
            (true, true) => {
                return Err(CliError::Usage(
                    "--strict conflicts with --errors-only".into(),
                ))
            }
            (true, false) => Policy::Strict,
            (false, true) => Policy::ErrorsOnly,
            (false, false) => Policy::Skip,
        };
        let extraction = Extraction::new(parser, selected, policy).map_err(CliError::Usage)?;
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
            extraction,
            filter,
            last: range.map_or(u64::MAX, |r| r.1),
            head,
        })
    }

    fn visit(
        self,
        src: &mut ReadSnapshot,
        dest: Destination,
        writer: impl Write,
        out: &mut impl Write,
    ) -> Result<Report, CoreError> {
        let mut stream = self.extraction.start(dest, writer)?;
        let filtered = self.filter.has_conditions();
        loop {
            let mut reader = src.records(MAX_TEXT_BYTES as usize)?;
            while stream.report().scanned < self.last {
                let Some(row) = reader.next_line()? else {
                    break;
                };
                let include = !filtered || self.filter.matches(row.number - 1, row.body());
                let preview =
                    (stream.report().rows < self.head).then_some(&mut *out as &mut dyn Write);
                stream.push(&row, include, preview)?;
            }
            src.verify()?;
            if !stream.next_pass()? {
                break;
            }
        }
        stream.finish()
    }
}

fn output_format(args: &Args) -> Result<Destination, CliError> {
    output::validate(args)?;
    if !args.has("out") && !args.has("format") {
        return Ok(Destination::Count);
    }
    match args.get("format") {
        Some(_) if !args.has("out") => Err(CliError::Usage("--format requires --out".into())),
        Some("csv") => Ok(Destination::Csv),
        Some("tsv") => Ok(Destination::Tsv),
        Some("jsonl") => Ok(Destination::Jsonl),
        Some(_) => Err(CliError::Usage("--format expects csv, tsv or jsonl".into())),
        None => {
            let path = args.get("out").unwrap_or("").to_ascii_lowercase();
            if path.ends_with(".jsonl") || path.ends_with(".ndjson") {
                Ok(Destination::Jsonl)
            } else if path.ends_with(".tsv") {
                Ok(Destination::Tsv)
            } else {
                Ok(Destination::Csv)
            }
        }
    }
}

pub(super) fn run(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    let format = output_format(args)?;
    let scan = Scan::options(args)?;
    let mut src = open_doc(args)?.read_snapshot()?;
    let target = output::prepare(args, src.path())?;
    let report = if let Some(target) = target {
        output::publish(target, |writer| scan.visit(&mut src, format, writer, out))?
    } else {
        scan.visit(&mut src, format, io::sink(), out)?
    };
    writeln!(
        out,
        "{}",
        serde_json::json!({
            "rows":report.rows, "scanned":report.scanned, "parsed":report.parsed, "blank":report.blank,
            "malformed":report.malformed, "invalid_lines":report.invalid,
            "first_error":report.first_error.map(|(line, reason)| serde_json::json!({"line":line,"reason":reason})),
            "keys":report.keys, "more_keys":report.more_keys, "encoding":src.encoding().as_str()
        })
    )?;
    Ok(())
}
