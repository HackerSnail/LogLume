//! Offline log diagnosis. One JSON object per group, then an independent tally.
use super::{filter, json_escape, open_doc, output, Args, CliError};
use lumelog_core::filter::LineFilter;
use lumelog_core::issues::{Analyzer, Grouping, Level, MAX_GROUPS};
use std::io::Write;

pub(super) const OPTIONS: &[&str] = &[
    "file",
    "encoding",
    "min-level",
    "group",
    "top",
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

pub(super) fn run(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    output::validate(args)?;
    let specs = filter::conditions(args)?;
    let time = filter::timeline(args)?;
    let range = filter::line_range(args)?;
    let matcher = LineFilter::build(specs, !args.has("ignore-case"), time, range)
        .map_err(|e| CliError::Usage(e.to_string()))?
        .with_any(args.has("any"));
    let min = match args.get("min-level").unwrap_or("warn") {
        "warn" => Level::Warn,
        "error" => Level::Error,
        "fatal" => Level::Fatal,
        _ => {
            return Err(CliError::Usage(
                "--min-level expects warn, error or fatal".into(),
            ))
        }
    };
    let group = match args.get("group").unwrap_or("message") {
        "message" => Grouping::Message,
        "exact" => Grouping::Exact,
        "fold" => Grouping::Fold,
        _ => {
            return Err(CliError::Usage(
                "--group expects message, exact or fold".into(),
            ))
        }
    };
    let top = args
        .get("top")
        .unwrap_or("50")
        .parse::<usize>()
        .ok()
        .filter(|&n| n <= MAX_GROUPS)
        .ok_or_else(|| CliError::Usage(format!("--top expects 0 through {MAX_GROUPS}")))?;
    if top == 0 && args.has("out") {
        return Err(CliError::Usage(
            "choose a positive --top for a CSV group report".into(),
        ));
    }
    let mut src = open_doc(args)?.read_snapshot()?;
    let target = output::prepare(args, src.path())?;
    let mut analyzer = Analyzer::new(min, group, top == 0);
    analyzer.scan_file(
        &mut src,
        matcher.has_conditions().then_some(&matcher),
        range.map_or(u64::MAX, |r| r.1),
    )?;
    let report = analyzer.finish(top);
    if let Some(target) = target {
        output::publish(target, |file| report.write_csv(file))?;
    }
    for group in &report.groups {
        let examples = group
            .examples
            .iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join(",");
        writeln!(
            out,
            r#"{{"level":"{}","count":{},"first_line":{},"last_line":{},"first_time":"{}","last_time":"{}","examples":[{}],"sample":"{}","clipped":{},"column":{},"length":{}}}"#,
            group.level.label(),
            group.count,
            group.first,
            group.last,
            json_escape(&group.first_time),
            json_escape(&group.last_time),
            examples,
            json_escape(&group.sample),
            group.clipped,
            group.column,
            group.length
        )?;
    }
    let s = report.counts;
    let first = s
        .first_ungrouped
        .map_or_else(|| "null".into(), |n| n.to_string());
    writeln!(
        out,
        r#"{{"scanned":{},"considered":{},"matched":{},"warnings":{},"errors":{},"fatal":{},"tracked":{},"listed":{},"ungrouped":{},"first_ungrouped":{},"invalid_lines":{},"count_only":{},"encoding":"{}"}}"#,
        s.scanned,
        s.considered,
        s.matched(),
        s.warnings,
        s.errors,
        s.fatal,
        report.tracked,
        report.groups.len(),
        s.ungrouped,
        first,
        s.invalid_lines,
        top == 0,
        src.encoding().as_str()
    )?;
    Ok(())
}
