//! Optional structural analysis for retained DBC definitions. Does not change
//! how a file imports or decodes. References are source lines, never inferred
//! from potentially repeated names.
use super::{ByteOrder, Database, Message, MessageLines, Mux, Signal, SignalSource, SignalType};
use crate::decode::signal_required_bytes;
use std::collections::HashMap;
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    DuplicateId,
    PayloadTooLong(u8),
    Overrun { required: usize, available: usize },
    Overlap(u16),
    DuplicateName,
    MissingSelector,
    MultipleSelectors,
    UnreachableBranch(u32),
    InvalidRange,
    ReversedRange,
    ZeroFactor,
    UnreachableEnum { first: i128, count: usize },
}

impl Kind {
    pub fn code(self) -> &'static str {
        match self {
            Self::DuplicateId => "duplicate_id",
            Self::PayloadTooLong(_) => "payload_too_long",
            Self::Overrun { .. } => "overrun",
            Self::Overlap(_) => "overlap",
            Self::DuplicateName => "duplicate_name",
            Self::MissingSelector => "missing_selector",
            Self::MultipleSelectors => "multiple_selectors",
            Self::UnreachableBranch(_) => "unreachable_branch",
            Self::InvalidRange => "invalid_range",
            Self::ReversedRange => "reversed_range",
            Self::ZeroFactor => "zero_factor",
            Self::UnreachableEnum { .. } => "unreachable_enum",
        }
    }
}

impl fmt::Display for Kind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DuplicateId => write!(
                f,
                "Repeated bus ID and frame format. Decoding uses the first message"
            ),
            Self::PayloadTooLong(n) => {
                write!(f, "Declared length {n} exceeds the 64-byte payload limit")
            }
            Self::Overrun {
                required,
                available,
            } => write!(
                f,
                "Signal needs {required} bytes, only {available} available"
            ),
            Self::Overlap(bit) => write!(f, "Simultaneous signals share DBC bit {bit}"),
            Self::DuplicateName => write!(f, "Simultaneous signals share this name"),
            Self::MissingSelector => write!(f, "Branch has no selector"),
            Self::MultipleSelectors => write!(f, "Multiple selectors disable branch decoding"),
            Self::UnreachableBranch(n) => write!(f, "Branch m{n} exceeds the selector width"),
            Self::InvalidRange => write!(f, "Declared range is missing or non-finite"),
            Self::ReversedRange => write!(f, "Declared minimum exceeds maximum"),
            Self::ZeroFactor => write!(
                f,
                "Zero scale gives a constant physical value for finite inputs"
            ),
            Self::UnreachableEnum { first, count } => {
                write!(f, "{count} unreachable enum code(s), first is {first}")
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Issue {
    /// Zero-based positions in the parsed database.
    pub message: usize,
    pub signal: Option<usize>,
    /// Source lines are one-based. Zero indicates no source metadata.
    pub line: usize,
    pub related_line: Option<usize>,
    pub kind: Kind,
}

fn range_issue(s: &Signal, src: Option<&SignalSource>) -> Option<Kind> {
    if let Some(src) = src {
        // In particular, adjacent 64-bit integers can round to the same f64.
        if let (Ok(lo), Ok(hi)) = (src.minimum.parse::<i128>(), src.maximum.parse::<i128>()) {
            return (lo > hi).then_some(Kind::ReversedRange);
        }
        if [&src.minimum, &src.maximum]
            .iter()
            .any(|v| !v.parse::<f64>().is_ok_and(f64::is_finite))
        {
            return Some(Kind::InvalidRange);
        }
    }
    if !s.minimum.is_finite() || !s.maximum.is_finite() {
        Some(Kind::InvalidRange)
    } else {
        (s.minimum > s.maximum).then_some(Kind::ReversedRange)
    }
}

/// Can this signal hold the exact unscaled integer used as a VAL_ key?
pub fn enum_representable(s: &Signal, n: i128) -> bool {
    if !(i128::from(i64::MIN)..=i128::from(u64::MAX)).contains(&n) {
        return false;
    }
    // Tables are signed i64 through unsigned u64. Scaling and physical
    // bounds do not participate in the decoder's enum lookup.
    match s.value_type {
        SignalType::Float32 => n as f32 as i128 == n,
        SignalType::Float64 => n as f64 as i128 == n,
        SignalType::Integer => {
            let width = s.length.clamp(1, 64);
            if s.is_signed {
                let half = 1_i128 << (width - 1);
                (-half..half).contains(&n)
            } else {
                (0..(1_i128 << width)).contains(&n)
            }
        }
    }
}

const FREE: usize = usize::MAX;

struct Layout<'a> {
    bits: [usize; 512],
    names: HashMap<&'a str, usize>,
}

impl<'a> Layout<'a> {
    fn new() -> Self {
        Self {
            bits: [FREE; 512],
            names: HashMap::new(),
        }
    }

    // Claim every bit even after a conflict, so later signals cannot miss
    // the previously unclaimed suffix. Report one witness per signal.
    fn insert(
        &mut self,
        common: Option<&Self>,
        i: usize,
        s: &'a Signal,
        mut report: impl FnMut(Kind, usize),
    ) {
        let owner = *self.names.entry(&s.name).or_insert(i);
        if let Some(&other) = common.and_then(|c| c.names.get(s.name.as_str())) {
            report(Kind::DuplicateName, other);
        } else if owner != i {
            report(Kind::DuplicateName, owner);
        }
        let mut bit = u64::from(s.start_bit);
        let mut reported = false;
        for _ in 0..s.length.min(64) {
            if bit >= 512 {
                break;
            }
            let slot = &mut self.bits[bit as usize];
            let base = common.map_or(FREE, |c| c.bits[bit as usize]);
            let other = if base != FREE { base } else { *slot };
            if !reported && other != FREE {
                report(Kind::Overlap(bit as u16), other);
                reported = true;
            }
            if *slot == FREE {
                *slot = i;
            }
            bit = match s.byte_order {
                ByteOrder::LittleEndian => bit + 1,
                ByteOrder::BigEndian if bit % 8 == 0 => bit + 15,
                ByteOrder::BigEndian => bit - 1,
            };
        }
    }
}

/// Check parsed definitions, preferably with the corresponding source metadata
/// from parse_lenient_with_lines. Passing an empty slice omits source locations.
pub fn check(db: &Database, lines: &[MessageLines]) -> Vec<Issue> {
    let mut found = Vec::new();
    let mut ids = HashMap::new();
    for (mi, msg) in db.messages.iter().enumerate() {
        let src = lines.get(mi);
        let line = src.map_or(0, |v| v.message);
        let key = (msg.id, msg.is_extended || msg.id > 0x7ff);
        let first = *ids.entry(key).or_insert(mi);
        if first != mi {
            found.push(Issue {
                message: mi,
                signal: None,
                line,
                related_line: lines.get(first).map(|v| v.message),
                kind: Kind::DuplicateId,
            });
        }
        if msg.dlc > 64 {
            found.push(Issue {
                message: mi,
                signal: None,
                line,
                related_line: None,
                kind: Kind::PayloadTooLong(msg.dlc),
            });
        }
        if !msg.signals.is_empty() {
            check_signals(mi, msg, src, &mut found);
        }
    }
    found.sort_by_key(|r| (r.message, r.signal));
    found
}

fn check_signals(mi: usize, msg: &Message, src: Option<&MessageLines>, found: &mut Vec<Issue>) {
    let source = |i: usize| src.and_then(|m| m.signals.get(i));
    let mut record = |i: usize, kind, other: Option<usize>| {
        found.push(Issue {
            message: mi,
            signal: Some(i),
            line: source(i).map_or(0, |v| v.line),
            related_line: other.and_then(source).map(|v| v.line),
            kind,
        });
    };
    let mut selectors = msg
        .signals
        .iter()
        .enumerate()
        .filter(|(_, s)| s.mux == Mux::Selector);
    let selector = selectors.next();
    let ambiguous = selectors.next().is_some();
    let mut common = Layout::new();
    let mut branches = HashMap::<u32, Vec<usize>>::new();
    let available = usize::from(msg.dlc.min(64));
    for (i, s) in msg.signals.iter().enumerate() {
        let required = signal_required_bytes(s);
        if required > available {
            record(
                i,
                Kind::Overrun {
                    required,
                    available,
                },
                None,
            );
        }
        if let Some(problem) = range_issue(s, source(i)) {
            record(i, problem, None);
        }
        if s.factor == 0.0 {
            record(i, Kind::ZeroFactor, None);
        }
        let mut invalid = s
            .value_table
            .iter()
            .map(|(n, _)| *n)
            .filter(|n| !enum_representable(s, *n));
        if let Some(first) = invalid.next() {
            record(
                i,
                Kind::UnreachableEnum {
                    first,
                    count: invalid.count() + 1,
                },
                None,
            );
        }
        if let Mux::Indexed(n) = s.mux {
            match selector {
                None => record(i, Kind::MissingSelector, None),
                Some(_) if ambiguous => (),
                Some((j, sel)) if sel.length < 32 && n >= 1u32 << sel.length => {
                    record(i, Kind::UnreachableBranch(n), Some(j));
                }
                _ => branches.entry(n).or_default().push(i),
            }
        } else {
            if s.mux == Mux::Selector {
                if let Some((j, _)) = selector.filter(|(j, _)| *j != i) {
                    record(i, Kind::MultipleSelectors, Some(j));
                }
            }
            common.insert(None, i, s, |kind, j| record(i, kind, Some(j)));
        }
    }
    // A common field can overlap a branch even if declared later. Branches
    // with different selector values can legally reuse both names and bits.
    if !branches.is_empty() {
        let mut overlay = Layout::new();
        for members in branches.values() {
            overlay.bits.fill(FREE);
            overlay.names.clear();
            for &i in members {
                overlay.insert(Some(&common), i, &msg.signals[i], |kind, j| {
                    record(i, kind, Some(j))
                });
            }
        }
    }
}
