//! Resolve deferred VAL_ declarations against the unmodified signal positions.
//! Name-only references cannot disambiguate repeated multiplexed definitions.

use super::{note, referenced_signals, syntax, CanError, Database};
use regex::{Captures, Regex};
use std::collections::{hash_map::Entry, HashMap, HashSet};

pub(super) struct Declaration<'a> {
    line: usize,
    text: &'a str,
    id: u32,
    name: &'a str,
    table: Vec<(i128, String)>,
}

impl<'a> Declaration<'a> {
    pub(super) fn read(
        line: usize,
        text: &'a str,
        captures: Captures<'a>,
        pair: &Regex,
        lenient: bool,
        errors: &mut Vec<CanError>,
    ) -> Result<Option<Self>, CanError> {
        let Ok(id) = captures[1].parse::<u32>() else {
            note(errors, lenient, syntax(line, text, "bad VAL_ id"))?;
            return Ok(None);
        };
        let name = captures.get(2).unwrap().as_str();
        let mut rest = captures[3].trim_start();
        let mut table = Vec::new();
        // A diagnostic includes the entire source line. Keep just one copy
        // even if thousands of entries on that same line are out of range.
        let mut problem = None;
        loop {
            if let Some(tail) = rest.strip_prefix(';') {
                let tail = tail.trim_start();
                if !tail.is_empty() && !tail.starts_with("//") {
                    problem.get_or_insert("unexpected text after VAL_");
                }
                if table.is_empty() {
                    problem.get_or_insert("empty VAL_");
                }
                break;
            }
            if rest.is_empty() || rest.starts_with("//") {
                problem.get_or_insert("missing VAL_ semicolon");
                table.clear();
                break;
            }
            // Consume complete quoted pairs before looking for the delimiter.
            // A semicolon or '//' inside a label is ordinary text.
            let Some(p) = pair.captures(rest) else {
                problem.get_or_insert("bad VAL_ pair");
                break;
            };
            rest = rest[p.get(0).unwrap().end()..].trim_start();
            match p[1].parse::<i128>() {
                Ok(v) if (i128::from(i64::MIN)..=i128::from(u64::MAX)).contains(&v) => {
                    table.push((v, p[2].replace("\\\"", "\"").replace("\\\\", "\\")));
                }
                _ => {
                    problem.get_or_insert("bad VAL_ value");
                }
            }
        }
        if let Some(kind) = problem {
            note(errors, lenient, syntax(line, text, kind))?;
        }
        Ok((!table.is_empty()).then_some(Self {
            line,
            text,
            id,
            name,
            table,
        }))
    }
}

pub(super) fn attach(
    db: &mut Database,
    entries: Vec<Declaration<'_>>,
    lenient: bool,
    errors: &mut Vec<CanError>,
) -> Result<(), CanError> {
    let targets = referenced_signals(db, entries.iter().map(|e| (e.id, e.name)));
    let mut seen = HashMap::new();
    let mut conflicts = HashSet::new();
    for e in entries {
        let positions = &targets[&e.id][e.name];
        let &[(mi, si)] = positions.as_slice() else {
            let reason = if positions.is_empty() {
                "VAL_ references an unknown signal"
            } else {
                "ambiguous VAL_ signal"
            };
            note(errors, lenient, syntax(e.line, e.text, reason))?;
            continue;
        };
        let table = &mut db.messages[mi].signals[si].value_table;
        let mut conflict = None;
        for (raw, label) in e.table {
            match seen.entry((mi, si, raw)) {
                Entry::Vacant(slot) => {
                    slot.insert(table.len());
                    table.push((raw, label));
                }
                Entry::Occupied(slot) => {
                    if table[*slot.get()].1 != label {
                        conflicts.insert((mi, si, raw));
                        conflict.get_or_insert(raw);
                    }
                }
            }
        }
        if let Some(value) = conflict {
            let reason = format!("conflicting VAL_ labels (first conflicting raw value: {value})");
            note(errors, lenient, syntax(e.line, e.text, &reason))?;
        }
    }
    // Do this after processing every declaration. A third copy of a value
    // cannot bring back a label that was already found to be ambiguous.
    if !conflicts.is_empty() {
        for (mi, msg) in db.messages.iter_mut().enumerate() {
            for (si, signal) in msg.signals.iter_mut().enumerate() {
                signal
                    .value_table
                    .retain(|(raw, _)| !conflicts.contains(&(mi, si, *raw)));
            }
        }
    }
    Ok(())
}
