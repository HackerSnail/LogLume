//! Stream the first occurrence on each matching line in a directory tree.
use super::{json_escape, Args, CliError};
use lumelog_core::encoding::EncodingLabel;
use lumelog_core::fif::{self, Event, FifMatcher, Masks, Options};
use std::collections::HashSet;
use std::io::{self, Write};
use std::path::Path;

pub(super) const OPTIONS: &[&str] = &[
    "dir",
    "pattern",
    "encoding",
    "regex",
    "ignore-case",
    "word",
    "include",
    "exclude",
    "no-recursive",
    "hidden-dirs",
    "max",
    "max-mib",
];

fn parse_options(args: &Args) -> Result<Options, CliError> {
    let mut seen = HashSet::new();
    let mut included = vec![];
    let mut excluded = vec![];
    for (key, value) in &args.flags {
        match key.as_str() {
            "include" | "exclude" => {
                let mask = value.as_deref().unwrap_or_default();
                if mask.split(';').all(|s| s.trim().is_empty()) {
                    return Err(CliError::Usage(format!("--{key} requires a file mask")));
                }
                if key == "include" {
                    included.push(mask.to_owned());
                } else {
                    excluded.push(mask.to_owned());
                }
            }
            _ if !seen.insert(key) => return Err(CliError::Usage(format!("duplicate --{key}"))),
            _ => {}
        }
    }
    let mut settings = Options {
        masks: Masks::new(&included, &excluded).map_err(|e| CliError::Usage(e.to_string()))?,
        recursive: !args.has("no-recursive"),
        hidden_dirs: args.has("hidden-dirs"),
        ..Options::default()
    };
    if let Some(s) = args.get("encoding") {
        settings.encoding = Some(
            EncodingLabel::from_label(s)
                .ok_or_else(|| CliError::Usage(format!("unknown encoding '{s}'")))?,
        );
    }
    if let Some(n) = args.get("max") {
        settings.max_hits = n
            .parse()
            .map_err(|_| CliError::Usage("--max must be a nonnegative integer".into()))?;
    }
    if let Some(n) = args.get("max-mib") {
        settings.max_file_bytes = n
            .parse::<u64>()
            .ok()
            .and_then(|mib| mib.checked_mul(1024 * 1024))
            .filter(|bytes| *bytes != 0)
            .ok_or_else(|| CliError::Usage("--max-mib requires a positive size".into()))?;
    }
    Ok(settings)
}

pub(super) fn run(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    let options = parse_options(args)?;
    let dir = args
        .get("dir")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CliError::Usage("missing --dir".into()))?;
    let pattern = args
        .get("pattern")
        .ok_or_else(|| CliError::Usage("missing --pattern".into()))?;
    let matcher = FifMatcher::with_words(
        pattern,
        if args.has("regex") {
            "regex"
        } else {
            "literal"
        },
        !args.has("ignore-case"),
        args.has("word"),
    )
    .map_err(CliError::Usage)?;
    let stats = fif::scan(
        Path::new(dir),
        &matcher,
        &options,
        |event| {
            match event {
                Event::Hit(h) => writeln!(
                    out,
                    r#"{{"path":"{}","absolute":"{}","line":{},"column":{},"length":{},"encoding":"{}","text":"{}","mark":[{},{}]}}"#,
                    json_escape(&h.path),
                    json_escape(&h.absolute),
                    h.line,
                    h.column,
                    h.length,
                    h.encoding.as_str(),
                    json_escape(&h.text),
                    h.mark[0],
                    h.mark[1],
                )?,
                Event::Issue { path, reason } => {
                    writeln!(io::stderr().lock(), "lumelog: {path}: {reason}")?
                }
                Event::Progress { .. } => {}
            }
            Ok(())
        },
        || false,
    )?;
    writeln!(
        out,
        r#"{{"files":{},"matched_files":{},"hits":{},"scanned_bytes":{},"truncated":{},"skipped":{},"binary":{},"oversized":{},"errors":{},"invalid_files":{},"long_lines":{}}}"#,
        stats.files,
        stats.matched_files,
        stats.hits,
        stats.bytes,
        stats.truncated,
        stats.skipped,
        stats.binary,
        stats.oversized,
        stats.errors,
        stats.invalid_files,
        stats.long_lines,
    )?;
    if stats.errors > 0 || stats.long_lines > 0 {
        return Err(io::Error::other("directory search incomplete (see diagnostics above)").into());
    }
    Ok(())
}
