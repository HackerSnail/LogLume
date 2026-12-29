//! lumelog-can decode CLI (spec §7.5 / §12 M2 engine acceptance).
//!
//! Hand-rolled `std::env::args` parsing — no clap, no serde (JSON/CSV via
//! `format!`). Subcommands:
//!
//!   lumelog-can dbc    --file PATH|- [--lenient] [--check [--limit N] [--out jsonl|csv]]
//!   lumelog-can decode --log PATH --format candump|asc|regex|blf
//!                      [--regex STR] [--dbc PATH] [--limit N] [--out jsonl|csv]
//!
//!   lumelog-can timing --log PATH --format candump|asc|regex|blf [--min-us N] [--max-us N]
//!
//!   lumelog-can limits --log PATH --format candump|asc|regex|blf --dbc PATH
//!
//! Exit codes: 2 = usage error, 1 = file/parse error, 3 = failed check.

mod dbc;
mod limits;
mod selection;
mod timing;

use std::fs::File;
use std::io::{self, BufRead, BufReader, Write};
use std::process::ExitCode;

use lumelog_can::dbc::{parse_lenient, Database, Message};
use lumelog_can::decode::decode_signals;
use lumelog_can::frame::{Frame, SourceStats};
use lumelog_can::BlfSource;
use lumelog_can::source::{AscSource, CandumpSource, FrameSource, RegexSource};

const USAGE: &str = "usage:
  lumelog-can dbc    --file PATH|- [--lenient] [--check [--limit N] [--out jsonl|csv]]
  lumelog-can decode --log PATH|- --format candump|asc|regex|blf [--regex STR] [--dbc PATH] [--limit N] [--out jsonl|csv]

  lumelog-can timing --log PATH|- --format candump|asc|regex|blf [--regex STR]
                     [--id DEC|0xHEX] [--id-format standard|extended] [--channel N]
                     [--kind classic|fd|remote|error]
                     [--min-us N] [--max-us N] [--events N|all] [--out jsonl|csv] [--check]

  lumelog-can limits --log PATH|- --format candump|asc|regex|blf [--regex STR] --dbc PATH [--lenient]
                     [--id DEC|0xHEX] [--id-format standard|extended] [--channel N] [--kind classic|fd]
                     [--first N] [--last N] [--signal NAME] [--signal-index N] [--lower N] [--upper N]
                     [--min-frames N] [--min-span-us N] [--max-gap-us N] [--events N|all] [--out jsonl|csv] [--check]

Use --log - for UTF-8 lines from stdin. BLF requires a file.
--regex captures: id and data (hex) required. Optional channel, extended, kind
(classic|fd|remote|error), fd, brs, esi, dlc (RTR only), and one time field:
ts (seconds), ts_ms, ts_us or ts_ns. Use 0/1 or false/true for flags.
dbc: UTF-8 DBC file or stdin. Default strict summary, --lenient keeps valid definitions.
--check reports syntax and layout diagnostics in source order. --limit only caps details.
--check exits 3 for any finding or no usable message.
decode: default preview is 20 frames.
--out prints all frames unless --limit is given. --limit 0 prints no frames.
Totals always cover the whole input (stderr for CSV, last line for JSON).
timing: per-channel/ID/format/kind periods in microseconds. Bounds are inclusive.
--events shows missing timestamps, clock reversals and out-of-range intervals.
JSONL includes summaries. CSV prints summaries or, with --events, only the events.
--check exits 3 on an anomaly or no measurable intervals.
limits: check all DBC signals with lower < upper. --signal-index is one-based within --id.
Custom --lower or --upper replaces both limits and requires one ID and one signal.
--first/--last refer to original lines or BLF frame numbers. --events prints completed runs.
--check exits 3 on qualifying runs, invalid or short readings, or no valid reading.
exit codes: 2 = usage error, 1 = file/parse error, 3 = failed check";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    ExitCode::from(run(&args))
}

fn run(args: &[String]) -> u8 {
    let Some(sub) = args.first() else {
        eprintln!("{USAGE}");
        return 2;
    };
    let options = &args[1..];
    let allowed: &[&str] = match sub.as_str() {
        "dbc" => dbc::OPTIONS,
        "decode" => &["--log", "--format", "--regex", "--dbc", "--limit", "--out"],
        "timing" => timing::OPTIONS,
        "limits" => limits::OPTIONS,
        "help" | "-h" | "--help" => {
            println!("{USAGE}");
            return 0;
        }
        other => {
            eprintln!("unknown subcommand: {other}\n{USAGE}");
            return 2;
        }
    };
    let mut iter = options.iter();
    while let Some(key) = iter.next() {
        if matches!(key.as_str(), "--help" | "-h") {
            println!("{USAGE}");
            return 0;
        }
        if !allowed.contains(&key.as_str()) {
            eprintln!("{sub}: unknown option '{key}'\n{USAGE}");
            return 2;
        }
        if matches!(sub.as_str(), "timing" | "dbc" | "limits") && options.iter().filter(|v| *v == key).count() > 1 {
            eprintln!("{sub}: repeated option '{key}'");
            return 2;
        }
        if !matches!(key.as_str(), "--lenient" | "--check") && iter.next().is_none_or(|v| v.starts_with("--")) {
            eprintln!("{sub}: {key} requires a value\n{USAGE}");
            return 2;
        }
    }
    match sub.as_str() {
        "dbc" => dbc::run(options),
        "timing" => timing::run(options),
        "limits" => limits::run(options),
        _ => cmd_decode(options),
    }
}

/// Value of `--flag NEXT`, if `--flag` is present.
fn flag<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).map(String::as_str))
}

fn has(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}

fn load_db(path: &str) -> Option<Database> {
    let src = std::fs::read_to_string(path).map_err(|e| eprintln!("cannot read {path}: {e}")).ok()?;
    Some(parse_lenient(&src).database)
}

fn cmd_decode(args: &[String]) -> u8 {
    if let Some(bad) = flag(args, "--out").filter(|o| !matches!(*o, "jsonl" | "csv")) {
        eprintln!("decode: --out must be jsonl or csv (got {bad})");
        return 2;
    }
    let out = flag(args, "--out");
    let limit = match flag(args, "--limit") {
        Some(s) => match s.parse::<usize>() {
            Ok(n) => n,
            Err(_) => {
                eprintln!("decode: --limit must be a non-negative integer (got {s})");
                return 2;
            }
        },
        None if out.is_some() => usize::MAX,
        None => 20,
    };
    let dbc = match flag(args, "--dbc") {
        Some(path) => match load_db(path) {
            Some(db) => Some(db),
            None => return 1,
        },
        None => None,
    };
    let mut writer = io::stdout().lock();
    let csv = out == Some("csv");
    match with_source("decode", args, |source| {
        write_frames(&mut writer, source, dbc.as_ref(), csv, limit)
    }) {
        Ok((result, stats)) => finish_output(&mut writer, csv, result, stats),
        Err(code) => code,
    }
}

/// Report completion only after the source confirms a clean end of stream.
/// All commands share line numbers, stdin handling and deferred BLF errors.
fn with_source<R>(
    command: &str,
    args: &[String],
    consume: impl FnOnce(&mut dyn FrameSource) -> R,
) -> Result<(R, SourceStats), u8> {
    let Some(log) = flag(args, "--log") else {
        eprintln!("{command}: --log PATH is required\n{USAGE}");
        return Err(2);
    };
    let Some(format) = flag(args, "--format") else {
        eprintln!("{command}: --format candump|asc|regex|blf is required\n{USAGE}");
        return Err(2);
    };
    if format == "blf" {
        if log == "-" {
            eprintln!("{command}: BLF requires a file path");
            return Err(2);
        }
        let mut source = match BlfSource::open(std::path::Path::new(log)) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("cannot read {log}: {e}");
                return Err(1);
            }
        };
        let result = consume(&mut source);
        if let Some(e) = source.take_error() {
            eprintln!("cannot read {log}: {e}");
            return Err(1);
        }
        return Ok((result, source.stats()));
    }
    let input: Box<dyn BufRead> = if log == "-" {
        Box::new(io::stdin().lock())
    } else {
        match File::open(log) {
            Ok(file) => Box::new(BufReader::new(file)),
            Err(e) => {
                eprintln!("cannot read {log}: {e}");
                return Err(1);
            }
        }
    };
    // Sources take infallible lines. Stop at the first I/O or UTF-8 error and
    // retain it separately so an incomplete scan never emits success totals.
    let mut read_error = None;
    let lines = input.lines().enumerate().map_while(|(i, result)| match result {
        Ok(line) => Some((i as u64 + 1, line)),
        Err(e) => {
            read_error = Some((i + 1, e));
            None
        }
    });
    let mut src: Box<dyn FrameSource + '_> = match format {
        "candump" => Box::new(CandumpSource::new(lines)),
        "asc" => Box::new(AscSource::new(lines)),
        "regex" => {
            let Some(pat) = flag(args, "--regex") else {
                eprintln!("{command}: --format regex requires --regex STR");
                return Err(2);
            };
            match RegexSource::new(lines, pat) {
                Ok(s) => Box::new(s),
                Err(e) => {
                    eprintln!("{command}: {e}");
                    return Err(2);
                }
            }
        }
        other => {
            eprintln!("{command}: --format must be candump|asc|regex|blf (got {other})\n{USAGE}");
            return Err(2);
        }
    };

    let result = consume(&mut *src);
    let st = src.stats();
    drop(src);
    if let Some((line, error)) = read_error {
        eprintln!("cannot read {log} at line {line}: {error}");
        return Err(1);
    }
    Ok((result, st))
}

fn finish_output(writer: &mut impl Write, csv: bool, result: io::Result<()>, st: SourceStats) -> u8 {
    let result = result.and_then(|()| {
        if csv {
            writeln!(io::stderr(), "# decoded={} skipped={}", st.decoded, st.skipped)
        } else {
            writeln!(writer, "{{\"decoded\":{},\"skipped\":{}}}", st.decoded, st.skipped)
        }
    });
    output_status(result, 0)
}

fn output_status(result: io::Result<()>, success: u8) -> u8 {
    match result {
        Ok(()) => success,
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => 0,
        Err(e) => {
            eprintln!("cannot write output: {e}");
            1
        }
    }
}

fn write_frames(
    writer: &mut impl Write,
    src: &mut dyn FrameSource,
    dbc: Option<&Database>,
    csv: bool,
    limit: usize,
) -> io::Result<()> {
    if csv {
        writeln!(writer, "line,ts,channel,id,dlc,data")?;
    }
    let messages = dbc.filter(|_| !csv && limit != 0).map(Database::message_index);
    let mut printed = 0usize;
    while let Some(f) = src.next_frame() {
        if printed >= limit {
            continue; // still drain to reach the end-of-stream stats
        }
        printed += 1;
        if csv {
            writeln!(writer, "{}", frame_csv(&f))?;
        } else {
            let msg = messages.as_ref().and_then(|index| index.lookup(&f)).map(|(_, m)| m);
            writeln!(writer, "{}", frame_json(&f, msg))?;
        }
    }
    Ok(())
}

fn frame_csv(f: &Frame) -> String {
    let ts = f.timestamp.map(|t| t.to_string()).unwrap_or_default();
    format!("{},{},{},0x{:X},{},{}", f.line_number, ts, f.channel, f.can_id, f.dlc, f.data_hex())
}

fn frame_json(f: &Frame, msg: Option<&Message>) -> String {
    let ts = f.timestamp.map(|t| t.to_string()).unwrap_or_else(|| "null".to_string());
    let mut s = format!(
        "{{\"line\":{},\"ts\":{ts},\"channel\":{},\"id\":\"0x{:X}\",\"dlc\":{},\"data\":\"{}\"",
        f.line_number, f.channel, f.can_id, f.dlc, f.data_hex()
    );
    if let Some(m) = msg {
        let sigs: Vec<String> = decode_signals(m, f.payload())
            .iter()
            .map(|sv| {
                let mut signal = format!(
                    "{{\"name\":\"{}\",\"raw\":{},\"physical\":{},\"unit\":\"{}\"",
                    json_escape(&sv.name),
                    sv.raw,
                    if sv.physical.is_finite() { format!("{:?}", sv.physical) } else { "null".to_string() },
                    json_escape(&sv.unit)
                );
                if let Some((kind, text)) = sv.float_info() {
                    signal.push_str(&format!(",\"float_type\":\"{kind}\",\"raw_float\":\"{text}\""));
                }
                if let Some(exact) = sv.raw_exact() {
                    signal.push_str(&format!(",\"raw_exact\":\"{exact}\""));
                }
                if let Some(label) = &sv.enum_text {
                    signal.push_str(&format!(",\"enum_text\":\"{}\"", json_escape(label)));
                    if let Some(code) = sv.float_enum_code() {
                        signal.push_str(&format!(",\"enum_code\":\"{code}\""));
                    }
                } else if sv.enum_missing {
                    signal.push_str(",\"enum_missing\":true");
                }
                signal.push('}');
                signal
            })
            .collect();
        s.push_str(&format!(",\"message_name\":\"{}\"", json_escape(&m.name)));
        s.push_str(&format!(",\"signals\":[{}]", sigs.join(",")));
    }
    if f.flags.is_remote {
        s.push_str(",\"is_remote\":true");
    }
    if f.flags.is_error_frame {
        s.push_str(",\"is_error_frame\":true");
    }
    if f.flags.is_extended {
        s.push_str(",\"is_extended\":true");
    }
    if f.flags.is_fd {
        s.push_str(&format!(",\"is_fd\":true,\"brs\":{},\"esi\":{}", f.flags.brs, f.flags.esi));
    }
    s.push('}');
    s
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\0'..='\x1f' => out.push_str(&format!("\\u{:04x}", ch as u32)),
            _ => out.push(ch),
        }
    }
    out
}
