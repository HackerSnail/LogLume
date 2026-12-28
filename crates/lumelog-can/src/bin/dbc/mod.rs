//! The default "dbc" summary stays unchanged. With --check, retain all
//! diagnostics and issue a nonzero status even when the detail limit is zero.
use super::{flag, has, json_escape};
use lumelog_can::dbc::{check, parse, parse_lenient, parse_lenient_with_lines, Database};
use lumelog_can::error::CanError;
use std::io::{self, Read, Write};

pub(super) const OPTIONS: &[&str] = &["--file", "--lenient", "--check", "--limit", "--out"];

fn source(path: &str) -> io::Result<String> {
    if path != "-" {
        return std::fs::read_to_string(path);
    }
    let mut text = String::new();
    io::stdin().lock().read_to_string(&mut text)?;
    Ok(text)
}

pub(super) fn run(args: &[String]) -> u8 {
    let Some(path) = flag(args, "--file") else {
        eprintln!("dbc: --file PATH or --file - is required");
        return 2;
    };
    let checking = has(args, "--check");
    if !checking && (has(args, "--limit") || has(args, "--out")) {
        eprintln!("dbc: --limit and --out require --check");
        return 2;
    }
    let csv = match flag(args, "--out") {
        None | Some("jsonl") => false,
        Some("csv") => true,
        _ => {
            eprintln!("dbc: --out must be csv or jsonl");
            return 2;
        }
    };
    let limit = match flag(args, "--limit").map(str::parse::<usize>).transpose() {
        Ok(n) => n.unwrap_or(usize::MAX),
        Err(_) => {
            eprintln!("dbc: --limit requires a non-negative integer");
            return 2;
        }
    };
    let text = match source(path) {
        Ok(text) => text,
        Err(err) => {
            eprintln!("dbc: cannot read {path}: {err}");
            return 1;
        }
    };
    let mut out = io::BufWriter::new(io::stdout().lock());
    let result = if checking {
        report(&mut out, &text, csv, limit)
    } else {
        let (db, errors) = if has(args, "--lenient") {
            let result = parse_lenient(&text);
            (result.database, result.errors.len())
        } else {
            match parse(&text) {
                Ok(db) => (db, 0),
                Err(e) => {
                    eprintln!("dbc: {e}");
                    return 1;
                }
            }
        };
        let messages = db.messages.len();
        let signals = signal_count(&db);
        writeln!(
            out,
            r#"{{"messages":{messages},"signals":{signals},"errors":{errors}}}"#
        )
        .map(|_| 0)
    };
    match result.and_then(|code| out.flush().map(|_| code)) {
        Ok(code) => code,
        Err(err) => {
            eprintln!("dbc: cannot write report: {err}");
            1
        }
    }
}

fn signal_count(db: &Database) -> usize {
    db.messages.iter().map(|m| m.signals.len()).sum()
}

enum Finding<'a> {
    Empty,
    Parse(&'a CanError),
    Structure(&'a check::Issue),
}

impl Finding<'_> {
    fn line(&self) -> usize {
        match self {
            Self::Parse(CanError::DbcSyntax { line, .. }) => *line,
            Self::Structure(issue) => issue.line,
            _ => 0,
        }
    }

    fn write(&self, out: &mut impl Write, db: &Database, csv: bool) -> io::Result<()> {
        let line = self.line();
        let (mut related, mut position) = (None, None);
        let (mut id, mut format) = (String::new(), "");
        let (mut message, mut signal, mut source) = ("", "", "");
        let (code, detail) = match self {
            Self::Empty => ("no_messages", "No usable messages".to_owned()),
            Self::Parse(CanError::DbcSyntax { kind, context, .. }) => {
                source = context;
                ("syntax", kind.clone())
            }
            Self::Parse(err) => ("syntax", err.to_string()),
            Self::Structure(issue) => {
                let m = &db.messages[issue.message];
                message = &m.name;
                id = format!("0x{:X}", m.id);
                format = if m.is_extended || m.id > 0x7ff {
                    "extended"
                } else {
                    "standard"
                };
                related = issue.related_line;
                if let Some(i) = issue.signal {
                    signal = &m.signals[i].name;
                    position = Some(i + 1);
                }
                (issue.kind.code(), issue.kind.to_string())
            }
        };
        let number = |n: Option<usize>| {
            n.map(|i| i.to_string())
                .unwrap_or_else(|| if csv { String::new() } else { "null".into() })
        };
        let line = number((line > 0).then_some(line));
        let related = number(related);
        let position = number(position);
        // Message and signal identifiers are restricted to word characters.
        // Quote all free text, including malformed input and embedded commas.
        if csv {
            let quote = |s: &str| s.replace('"', "\"\"");
            writeln!(
                out,
                "{line},{related},{code},{id},{format},{message},{position},{signal},\"{}\",\"{}\"",
                quote(&detail),
                quote(source)
            )
        } else {
            writeln!(
                out,
                concat!(
                    r#"{{"type":"diagnostic","line":{},"related_line":{},"code":"{}","id":"{}","format":"{}","#,
                    r#""message":"{}","position":{},"signal":"{}","detail":"{}","source":"{}"}}"#
                ),
                line,
                related,
                code,
                id,
                format,
                message,
                position,
                signal,
                json_escape(&detail),
                json_escape(source)
            )
        }
    }
}

fn report(out: &mut impl Write, text: &str, csv: bool, limit: usize) -> io::Result<u8> {
    let (result, lines) = parse_lenient_with_lines(text);
    let db = &result.database;
    let messages = db.messages.len();
    let signals = signal_count(db);
    let errors = result.errors.len();
    let found = check::check(db, &lines);
    let issues = found.len() + usize::from(messages == 0);
    let shown = (errors + issues).min(limit);
    if csv {
        writeln!(
            out,
            "line,related_line,code,id,format,message,position,signal,detail,source"
        )?;
    }
    // Both streams are already ordered. Do not allocate formatted diagnostics
    // for rows the user has opted to omit.
    let mut syntax = result.errors.iter().map(Finding::Parse).peekable();
    let mut structure = found
        .iter()
        .map(Finding::Structure)
        .chain((messages == 0).then_some(Finding::Empty))
        .peekable();
    for _ in 0..shown {
        let next = match (syntax.peek(), structure.peek()) {
            (Some(a), Some(b)) if b.line() != 0 && b.line() < a.line() => structure.next(),
            (Some(_), _) => syntax.next(),
            _ => structure.next(),
        };
        if let Some(row) = next {
            row.write(out, db, csv)?;
        }
    }
    if csv {
        out.flush()?;
        writeln!(
            io::stderr(),
            "# messages={messages} signals={signals} errors={errors} issues={issues} shown={shown}"
        )?;
    } else {
        writeln!(
            out,
            r#"{{"type":"totals","messages":{messages},"signals":{signals},"errors":{errors},"issues":{issues},"shown":{shown}}}"#
        )?;
    }
    Ok(if errors + issues == 0 { 0 } else { 3 })
}
