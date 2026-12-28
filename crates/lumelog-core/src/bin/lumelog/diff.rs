//! Line-oriented comparisons with independent decoding and line bounds.
use super::{open_doc, open_named_doc, output, Args, CliError};
use lumelog_core::compare::{Comparison, Lines, Options, Span};
use lumelog_core::doc::{ReadSnapshot, MAX_TEXT_BYTES};
use lumelog_core::error::CoreError;
use serde_json::json;
use std::collections::HashSet;
use std::io::Write;

pub(super) const OPTIONS: &[&str] = &[
    "file",
    "encoding",
    "against",
    "against-encoding",
    "left-range",
    "right-range",
    "ignore-case",
    "ignore-space",
    "head",
    "check",
    "out",
    "context",
    "overwrite",
];

fn read(source: &ReadSnapshot, span: Span, side: &str) -> Result<Lines, CoreError> {
    let mut data = Lines::new(span.first);
    let mut records = source.records(MAX_TEXT_BYTES as usize)?;
    while let Some(row) = records.next_line()? {
        if row.number >= span.first {
            data.push(&row).map_err(|e| match e {
                CoreError::Encoding(s) => CoreError::Encoding(format!("{side}侧{s}")),
                e => e,
            })?;
        }
        if row.number >= span.last {
            break;
        }
    }
    Ok(data)
}

pub(super) fn run(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    output::validate(args)?;
    let mut seen = HashSet::new();
    for (key, _) in &args.flags {
        if !seen.insert(key) {
            return Err(CliError::Usage(format!("duplicate --{key}")));
        }
    }
    let range =
        |key: &str| Span::parse(args.get(key)).map_err(|e| CliError::Usage(format!("--{key} {e}")));
    let count = |key: &str, default| {
        args.get(key).map_or(Ok(default), |s| {
            s.parse::<usize>()
                .map_err(|_| CliError::Usage(format!("--{key} expects a nonnegative number")))
        })
    };
    let left_span = range("left-range")?;
    let right_span = range("right-range")?;
    let head = count("head", 0)?;
    let context = count("context", 3)?;
    if args.has("context") && !args.has("out") {
        return Err(CliError::Usage("--context requires --out".into()));
    }
    let options = Options {
        ignore_case: args.has("ignore-case"),
        ignore_space: args.has("ignore-space"),
    };
    let mut a = open_doc(args)?.read_snapshot()?;
    let mut b = open_named_doc(args, "against", "against-encoding")?.read_snapshot()?;
    let target = output::prepare_sources(args, &[a.path(), b.path()])?;
    let diff = Comparison::build(
        read(&a, left_span, "左")?,
        read(&b, right_span, "右")?,
        options,
        || true,
    )?;
    if let Some(target) = target {
        output::publish(target, |writer| {
            diff.unified(writer, a.path(), b.path(), context, || true)?;
            a.verify()?;
            b.verify()
        })?;
    } else {
        a.verify()?;
        b.verify()?;
    }
    for (i, c) in diff.changes().iter().take(head).enumerate() {
        writeln!(
            out,
            "{}",
            json!({
                "block":i+1,"left_line":left_span.first + c.left as u64,"left_count":c.old,
                "right_line":right_span.first + c.right as u64,"right_count":c.new
            })
        )?;
    }
    let stats = diff.stats();
    let different = !diff.changes().is_empty();
    writeln!(
        out,
        "{}",
        json!({
            "different":different,"blocks":diff.changes().len(),
            "inserted":stats.inserted,"deleted":stats.deleted,"modified":stats.modified,
            "unchanged":stats.unchanged,"ignored":stats.ignored,"coarse":stats.coarse,
            "left_lines":diff.left().len(),"right_lines":diff.right().len(),
            "left_encoding":a.encoding().as_str(),"right_encoding":b.encoding().as_str(),
        })
    )?;
    if different && args.has("check") {
        return Err(CliError::Differences);
    }
    Ok(())
}
