//! Extended signal types may precede their BO_/SG_ lines. Resolve by the
//! original (including bit 31) DBC identifier and signal name after parsing.

use super::{note, syntax, CanError, Database, Mux, SignalType};
use regex::Captures;
use std::collections::{HashMap, HashSet};

pub(super) struct Declaration<'a> {
    line: usize,
    text: &'a str,
    id: u32,
    name: &'a str,
    kind: Option<SignalType>,
}

impl<'a> Declaration<'a> {
    pub(super) fn read(
        line: usize,
        text: &'a str,
        captures: Captures<'a>,
    ) -> Result<Self, CanError> {
        let id = captures[1]
            .parse()
            .map_err(|_| syntax(line, text, "bad SIG_VALTYPE_ id"))?;
        let name = captures.get(2).unwrap().as_str();
        let body = captures[3].split("//").next().unwrap_or("").trim();
        let code = body
            .strip_prefix(':')
            .and_then(|s| s.strip_suffix(';'))
            .map(str::trim);
        let kind = match code {
            Some("0") => Some(SignalType::Integer),
            Some("1") => Some(SignalType::Float32),
            Some("2") => Some(SignalType::Float64),
            _ => None,
        };
        Ok(Self {
            line,
            text,
            id,
            name,
            kind,
        })
    }
}

pub(super) fn attach(
    db: &mut Database,
    entries: Vec<Declaration<'_>>,
    lenient: bool,
    errors: &mut Vec<CanError>,
    mut lines: Option<&mut [super::MessageLines]>,
) -> Result<(), CanError> {
    if entries.is_empty() {
        return Ok(());
    }
    // Only index referenced names. Multiple matches are ambiguous, including
    // duplicate signal names in separate multiplexer branches.
    let mut targets = HashMap::new();
    for entry in &entries {
        targets
            .entry(entry.id)
            .or_insert_with(HashMap::new)
            .entry(entry.name)
            .or_insert_with(Vec::new);
    }
    for (mi, msg) in db.messages.iter().enumerate() {
        let Some(names) = targets.get_mut(&msg.dbc_id()) else {
            continue;
        };
        for (si, signal) in msg.signals.iter().enumerate() {
            if let Some(v) = names.get_mut(signal.name.as_str()) {
                v.push((mi, si));
            }
        }
    }
    let mut seen = HashMap::new();
    let mut invalid = HashSet::new();
    for e in entries {
        let positions = &targets[&e.id][e.name];
        let reason = match positions.as_slice() {
            [] => "SIG_VALTYPE_ references an unknown signal",
            &[(mi, si)] => {
                let signal = &mut db.messages[mi].signals[si];
                match e.kind {
                    None => "bad SIG_VALTYPE_ (expected 0, 1 or 2 and a semicolon)",
                    Some(kind) if seen.insert((mi, si), kind).is_some_and(|old| old != kind) => {
                        "conflicting SIG_VALTYPE_ declarations"
                    }
                    Some(kind) if kind != SignalType::Integer && signal.mux == Mux::Selector => {
                        "SIG_VALTYPE_ selector must be an integer"
                    }
                    Some(SignalType::Float32) if signal.length != 32 => {
                        "SIG_VALTYPE_ 1 requires 32 bits"
                    }
                    Some(SignalType::Float64) if signal.length != 64 => {
                        "SIG_VALTYPE_ 2 requires 64 bits"
                    }
                    Some(kind) => {
                        signal.value_type = kind;
                        continue;
                    }
                }
            }
            _ => "ambiguous SIG_VALTYPE_ signal",
        };
        note(errors, lenient, syntax(e.line, e.text, reason))?;
        invalid.extend(positions.iter().copied());
    }
    // In tolerant mode never present an invalid floating declaration as an
    // integer measurement. Keep unrelated signals in the same message usable.
    if !invalid.is_empty() {
        for (mi, msg) in db.messages.iter_mut().enumerate() {
            let keep = |si: &mut usize| {
                let valid = !invalid.contains(&(mi, *si));
                *si += 1;
                valid
            };
            let mut si = 0;
            msg.signals.retain(|_| keep(&mut si));
            if let Some(ref mut locations) = lines {
                si = 0;
                locations[mi].signals.retain(|_| keep(&mut si));
            }
        }
    }
    Ok(())
}
