//! DBC subset parser (spec §7.1). Line-oriented: a strict `parse` aborts on the
//! first malformed construct; `parse_lenient` records it (with 1-based line +
//! context) and keeps going ("跳过坏行继续解析"). Only the grammar subset the
//! spec names is modelled; comments (`CM_`), attributes (`BA_*`) and value tables
//! (`VAL_TABLE_`) are recognised and skipped without gaining semantics.

mod types;

use super::{ByteOrder, Database, Message, Mux, Signal, SignalType};
use crate::error::CanError;
use regex::{Captures, Regex};

/// Result of a lenient parse: the best-effort database plus every skipped line.
#[derive(Debug)]
pub struct ParseOutcome {
    pub database: Database,
    pub errors: Vec<CanError>,
}

/// Strict parse: aborts at the first bad construct.
pub fn parse(src: &str) -> Result<Database, CanError> {
    parse_impl(src, false, None).map(|o| o.database)
}

/// Lenient parse: never fails; malformed lines land in `errors`.
pub fn parse_lenient(src: &str) -> ParseOutcome {
    parse_impl(src, true, None).expect("lenient parse collects errors instead of failing")
}

/// One-based declaration lines for a parsed message and each retained signal.
/// Kept separate so ordinary decoding needs neither paths nor source metadata.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct MessageLines {
    pub message: usize,
    pub signals: Vec<SignalSource>,
}

/// Preserve the declaration bounds verbatim, even outside f64's exact integer range.
#[derive(Debug, PartialEq, Eq)]
pub struct SignalSource {
    pub line: usize,
    pub minimum: String,
    pub maximum: String,
}

pub fn parse_lenient_with_lines(src: &str) -> (ParseOutcome, Vec<MessageLines>) {
    let mut lines = Vec::new();
    let parsed = parse_impl(src, true, Some(&mut lines))
        .expect("lenient parse collects errors instead of failing");
    (parsed, lines)
}

fn syntax(line: usize, ctx: &str, kind: &str) -> CanError {
    CanError::DbcSyntax { line, context: ctx.to_string(), kind: kind.to_string() }
}

/// In lenient mode push the error and continue; in strict mode return it.
fn note(errors: &mut Vec<CanError>, lenient: bool, e: CanError) -> Result<(), CanError> {
    if lenient {
        errors.push(e);
        Ok(())
    } else {
        Err(e)
    }
}

/// A queued `VAL_` application: (original DBC id, signal name, enum table).
type ValEntry = (u32, String, Vec<(i128, String)>);

fn parse_impl(
    src: &str,
    lenient: bool,
    mut lines: Option<&mut Vec<MessageLines>>,
) -> Result<ParseOutcome, CanError> {
    // Each regex is compiled once per file; DBC import is a one-shot operation.
    let bo = Regex::new(r"^BO_\s+(\d+)\s+(\w+)\s*:\s*(\d+)\s*(\w*)").unwrap();
    let sg = Regex::new(concat!(
        r"^SG_\s+(\w+)\s*",
        // Standard "Name m1 :" plus the legacy "Name : m1" dialect.
        r"((?:M|m[0-9]+)\s*:|:\s*(?:M|m[0-9]+)?)\s*",
        r"(\d+)\|(\d+)@([01])([+-])\s+",
        r"\(([^,]+),([^)]+)\)\s+",
        r"\[([^|]*)\|([^\]]*)\]\s+",
        r#""([^"]*)"\s*"#,
        r"(.*)$"
    ))
    .unwrap();
    let val = Regex::new(r"^VAL_\s+(\d+)\s+(\w+)\s+(.*);").unwrap();
    let version = Regex::new(r#"^VERSION\s+"([^"]*)""#).unwrap();
    let pair = Regex::new(r#"^\s*(-?[0-9]+)\s+"((?:[^"\\]|\\.)*)""#).unwrap();

    let signal_type = Regex::new(r"^SIG_VALTYPE_\s+(\d+)\s+(\w+)(.*)$").unwrap();
    let mut type_queue = Vec::new();
    let mut db = Database::default();
    let mut errors: Vec<CanError> = Vec::new();
    let mut current: Option<usize> = None;
    // Retain bit 31 until the table has been attached to the right message.
    let mut val_queue: Vec<ValEntry> = Vec::new();

    for (idx, raw) in src.trim_start_matches('\u{feff}').lines().enumerate() {
        let lineno = idx + 1;
        let t = raw.trim();
        if t.is_empty() || t.starts_with("//") {
            continue;
        }

        let keyword = t.split_whitespace().next().unwrap_or_default();
        if t.starts_with("VERSION") {
            if let Some(c) = version.captures(t) {
                db.version = c[1].to_string();
            }
        } else if t.starts_with("NS_")
            || t.starts_with("BS_")
            || t.starts_with("VAL_TABLE_")
            || t.starts_with("CM_")
            || t.starts_with("BA_")
        {
            // namespace / baudrate / value-table / comment / attribute: skipped
            // (spec §7.1 — semantics not implemented, must not error).
        } else if t.starts_with("BU_") {
            let rest = t.trim_start_matches("BU_").trim_start_matches(':');
            db.nodes = rest.split_whitespace().map(|s| s.to_string()).collect();
        } else if keyword == "BO_" {
            // A malformed BO_ also ends the previous signal group. Without
            // this reset lenient import would move signals to another CAN ID.
            current = None;
            match bo.captures(t) {
                Some(c) => match build_message(lineno, t, &c) {
                    Ok(m) => {
                        if let Some(lines) = &mut lines {
                            lines.push(MessageLines { message: lineno, signals: Vec::new() });
                        }
                        db.messages.push(m);
                        current = Some(db.messages.len() - 1);
                    }
                    Err(e) => note(&mut errors, lenient, e)?,
                },
                None => note(&mut errors, lenient, syntax(lineno, t, "bad BO_"))?,
            }
        } else if keyword == "SG_" {
            match sg.captures(t) {
                Some(c) => match build_signal(lineno, t, &c) {
                    Ok(sig) => match current {
                        Some(mi) => {
                            if let Some(lines) = &mut lines {
                                lines[mi].signals.push(SignalSource {
                                    line: lineno,
                                    minimum: c[9].trim().to_owned(),
                                    maximum: c[10].trim().to_owned(),
                                });
                            }
                            db.messages[mi].signals.push(sig);
                        }
                        None => {
                            note(&mut errors, lenient, syntax(lineno, t, "SG_ outside BO_"))?
                        }
                    },
                    Err(e) => note(&mut errors, lenient, e)?,
                },
                None => note(&mut errors, lenient, syntax(lineno, t, "bad SG_"))?,
            }
        } else if keyword == "SIG_VALTYPE_" && t != "SIG_VALTYPE_" {
            let result = signal_type
                .captures(t)
                .ok_or_else(|| syntax(lineno, t, "bad SIG_VALTYPE_"))
                .and_then(|c| types::Declaration::read(lineno, t, c));
            match result {
                Ok(declaration) => type_queue.push(declaration),
                Err(e) => note(&mut errors, lenient, e)?,
            }
        } else if keyword == "VAL_" && t != "VAL_" {
            match val.captures(t) {
                Some(c) => {
                    let Ok(id) = c[1].parse::<u32>() else {
                        note(&mut errors, lenient, syntax(lineno, t, "bad VAL_ id"))?;
                        continue;
                    };
                    let name = c[2].to_string();
                    let mut table = Vec::new();
                    let mut rest = c[3].trim();
                    while !rest.is_empty() {
                        let Some(p) = pair.captures(rest) else {
                            note(&mut errors, lenient, syntax(lineno, t, "bad VAL_ pair"))?;
                            break;
                        };
                        rest = &rest[p.get(0).unwrap().end()..];
                        match p[1].parse::<i128>() {
                            Ok(v) if (i64::MIN as i128..=u64::MAX as i128).contains(&v) => {
                                table.push((v, p[2].replace("\\\"", "\"").replace("\\\\", "\\")));
                            }
                            _ => note(&mut errors, lenient, syntax(lineno, t, "bad VAL_ value"))?,
                        }
                    }
                    if !table.is_empty() {
                        val_queue.push((id, name, table));
                    }
                }
                None => note(&mut errors, lenient, syntax(lineno, t, "bad VAL_"))?,
            }
        }
        // Any other unrecognised line (e.g. `[NODE]` inside NS_) is ignored: the
        // subset does not model it and it is not a malformed construct.
    }

    if !type_queue.is_empty() {
        types::attach(&mut db, type_queue, lenient, &mut errors, lines.map(Vec::as_mut_slice))?;
        errors.sort_by_key(|e| match e {
            CanError::DbcSyntax { line, .. } => *line,
            _ => 0,
        });
    }

    // Attach enum value tables to their signals now that all messages exist.
    for (id, name, table) in val_queue {
        if let Some(m) = db.messages.iter_mut().find(|m| m.dbc_id() == id) {
            if let Some(s) = m.signals.iter_mut().find(|s| s.name == name) {
                s.value_table = table;
            }
        }
    }

    Ok(ParseOutcome { database: db, errors })
}

fn build_message(lineno: usize, ctx: &str, c: &Captures) -> Result<Message, CanError> {
    let raw_id: u32 = c[1].parse().map_err(|_| syntax(lineno, ctx, "bad BO_ id"))?;
    let dlc: u8 = c[3].parse().map_err(|_| syntax(lineno, ctx, "bad BO_ dlc"))?;
    Ok(Message {
        id: raw_id & 0x1FFF_FFFF,
        name: c[2].to_string(),
        dlc,
        transmitter: c[4].to_string(),
        is_extended: raw_id & 0x8000_0000 != 0,
        signals: Vec::new(),
    })
}

fn build_signal(lineno: usize, ctx: &str, c: &Captures) -> Result<Signal, CanError> {
    let mux = match c[2].trim_matches(':').trim() {
        "" => Mux::NonMuxed,
        "M" => Mux::Selector,
        s => {
            let n: u32 = s[1..].parse().map_err(|_| syntax(lineno, ctx, "bad mux index"))?;
            Mux::Indexed(n)
        }
    };
    let start_bit: u32 = c[3].parse().map_err(|_| syntax(lineno, ctx, "bad start_bit"))?;
    let length: u32 = c[4].parse().map_err(|_| syntax(lineno, ctx, "bad length"))?;
    // A DBC signal spans at most one 64-bit (CAN-FD) frame; reject out-of-range
    // lengths here so `decode::extract_raw` can never shift by >= 64.
    if length == 0 || length > 64 {
        return Err(syntax(lineno, ctx, "signal length out of range"));
    }
    let byte_order = if &c[5] == "1" { ByteOrder::LittleEndian } else { ByteOrder::BigEndian };
    let is_signed = &c[6] == "-";
    let factor: f64 = c[7].trim().parse().map_err(|_| syntax(lineno, ctx, "bad factor"))?;
    let offset: f64 = c[8].trim().parse().map_err(|_| syntax(lineno, ctx, "bad offset"))?;
    if !factor.is_finite() || !offset.is_finite() {
        return Err(syntax(lineno, ctx, "non-finite factor or offset"));
    }
    let minimum: f64 = c[9].trim().parse().unwrap_or(0.0);
    let maximum: f64 = c[10].trim().parse().unwrap_or(0.0);
    let receivers = c[12].split(',').map(|s| s.trim()).filter(|s| !s.is_empty()).map(String::from).collect();
    Ok(Signal {
        name: c[1].to_string(),
        start_bit,
        length,
        byte_order,
        is_signed,
        value_type: SignalType::Integer,
        factor,
        offset,
        minimum,
        maximum,
        unit: c[11].to_string(),
        receivers,
        value_table: Vec::new(),
        mux,
    })
}
