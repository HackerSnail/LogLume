//! CAN view-filter predicate and streaming CSV / JSONL output — spec §7.5 / §9,
//! M3 increment 3. `frame_matches` is a faithful port of the front-end
//! `canfilter.ts` predicate and operates on the SAME `FrameJson` shape the panel
//! renders, so backend export can never drift from what the user sees.

use std::collections::HashMap;
use std::io::Write;
#[cfg(test)]
use std::sync::{Arc, Mutex};

use lumelog_can::dbc::Database;
use lumelog_can::source::FrameSource;
#[cfg(test)]
use lumelog_core::doc::DocFile;

use crate::commands::build_frame_source;
use crate::input::DocLines;
use crate::dto::{frame_json_with_message, tidy_can_decimal, CanFilterJson, FrameJson, SignalOp, SignalValueJson};

/// Keep the seven metadata columns ahead of DBC signals in declaration order.
const CSV_META: [&str; 7] = [
    "lineNumber",
    "timestampMs",
    "channel",
    "canIdHex",
    "msgName",
    "dlc",
    "dataHex",
];

/// A column is identified by its message position and original signal
/// position, even if another message or mux branch uses the same label.
struct WideCsv {
    header: String,
    starts: Vec<usize>,
    /// A sparse row contains one comma before every signal cell. Empty runs
    /// can be appended by slicing this string without materializing each cell.
    commas: String,
}

impl WideCsv {
    fn new(db: Option<&Database>) -> Self {
        let mut header = CSV_META.join(",");
        let mut starts = Vec::new();
        let mut names = HashMap::<String, usize>::new();
        let mut count = 0;
        for m in db.into_iter().flat_map(|db| &db.messages) {
            starts.push(count);
            for sig in &m.signals {
                let mut label = format!("{}.{}", m.name, sig.name);
                lumelog_core::csv::spreadsheet_cell(&mut label);
                // DBC identifiers cannot contain '#'. Count occurrences once
                // so even a file with many repeated names takes linear time.
                let n = names.entry(label.clone()).or_default();
                *n += 1;
                if *n > 1 {
                    label.push_str(&format!("#{n}"));
                }
                header.push(',');
                push_csv(&mut header, &label);
                count += 1;
            }
        }
        header.push_str("\r\n");
        Self {
            header,
            starts,
            commas: ",".repeat(count),
        }
    }

    fn row(&self, fj: &FrameJson, message: Option<usize>, out: &mut String) {
        use std::fmt::Write as _;
        out.clear();
        let ts = fj.timestamp_ms.map(fmt_physical).unwrap_or_default();
        write!(
            out,
            "{},{ts},{},{},",
            fj.line_number, fj.channel, fj.can_id_hex
        )
        .unwrap();
        if let Some(name) = &fj.msg_name {
            let mut text = name.clone();
            lumelog_core::csv::spreadsheet_cell(&mut text);
            push_csv(out, &text);
        }
        write!(out, ",{},", fj.dlc).unwrap();
        push_csv(out, &fj.data_hex);
        let mut written = 0;
        if let Some(i) = message {
            let start = self.starts[i];
            for (position, s) in fj.signals.iter().enumerate() {
                // indexed_signals yields only active, complete signals, in
                // ascending declaration order. Gaps remain empty cells.
                let next = start + s.dbc_index.unwrap_or(position) + 1;
                out.push_str(&self.commas[written..next]);
                out.push_str(&fmt_physical(s.physical));
                written = next;
            }
        }
        out.push_str(&self.commas[written..]);
        out.push_str("\r\n");
    }
}

fn push_csv(out: &mut String, field: &str) {
    if field.contains([',', '"', '\n', '\r']) {
        out.push('"');
        out.push_str(&field.replace('"', "\"\""));
        out.push('"');
    } else {
        out.push_str(field);
    }
}

/// Keep tidy six-place decimals when they differ only by a floating-point
/// rounding step. Preserve finer measurements and tiny nonzero values.
fn fmt_physical(v: f64) -> String {
    if !v.is_finite() {
        return String::new();
    }
    tidy_can_decimal(v).to_string()
}

/// One JSONL line: the frame serialized exactly like `can_parse` sends it.
pub fn jsonl_line(fj: &FrameJson) -> String {
    // FrameJson serializes to camelCase (matches the front-end shape), so a
    // failed to_string is unreachable; fall back to an empty object defensively.
    let mut s = serde_json::to_string(fj).unwrap_or_else(|_| "{}".to_string());
    s.push('\n');
    s
}

/// Tally of one `export_can` run (mirrors the log `export_lines` shape).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CanExportStats {
    pub written: u64,
    pub scanned: u64,
    pub cancelled: bool,
    pub errored: bool,
}

const CAN_EXPORT_BATCH: u64 = 512;

/// Stream an already-built frame source to `writer` as CSV (`wide=true`) or
/// JSONL. Shared by the text-document sources (`export_can`) and the BLF export
/// commands; `frame_json` decodes each frame once and `frame_matches` decides
/// inclusion. Write failure sets `errored` and stops (no `Result`); `cancel` is
/// checked per frame.
#[allow(clippy::too_many_arguments)] // dbc/filter/sink/callbacks
pub fn export_frames<W: Write>(
    src: &mut dyn FrameSource,
    dbc: Option<&Database>,
    filter: &CanFilterJson,
    writer: &mut W,
    on_progress: &mut dyn FnMut(u64),
    cancel: &dyn Fn() -> bool,
    wide: bool,
) -> CanExportStats {
    let messages = dbc.map(Database::message_index);
    let layout = wide.then(|| WideCsv::new(dbc));
    let mut row = String::new();
    if layout
        .as_ref()
        .is_some_and(|csv| writer.write_all(csv.header.as_bytes()).is_err())
    {
        return CanExportStats {
            written: 0,
            scanned: 0,
            cancelled: false,
            errored: true,
        };
    }
    let (mut written, mut scanned) = (0u64, 0u64);
    loop {
        if cancel() {
            on_progress(written);
            return CanExportStats {
                written,
                scanned,
                cancelled: true,
                errored: false,
            };
        }
        let Some(f) = src.next_frame() else { break };
        scanned += 1;
        let matched = messages.as_ref().and_then(|index| index.lookup(&f));
        let fj = frame_json_with_message(&f, matched.map(|(_, m)| m));
        if !frame_matches(&fj, filter) {
            continue;
        }
        if let Some(csv) = &layout {
            csv.row(&fj, matched.map(|(i, _)| i), &mut row);
        } else {
            row = jsonl_line(&fj);
        }
        if writer.write_all(row.as_bytes()).is_err() {
            return CanExportStats {
                written,
                scanned,
                cancelled: false,
                errored: true,
            };
        }
        written += 1;
        if scanned % CAN_EXPORT_BATCH == 0 {
            on_progress(written);
        }
    }
    on_progress(written);
    CanExportStats {
        written,
        scanned,
        cancelled: false,
        errored: false,
    }
}

/// Stream a CAN log's filtered frames to `writer` as CSV (`wide=true`) or JSONL.
/// Uses the same immutable input as the panel. The caller must check
/// `lines.finish()` before publishing the staged output.
#[allow(clippy::too_many_arguments)] // scan inputs (doc/dbc/source/filter/sink/callbacks)
pub fn export_can<W: Write>(
    lines: &mut DocLines,
    dbc: Option<&Database>,
    kind: &str,
    regex: &Option<String>,
    filter: &CanFilterJson,
    writer: &mut W,
    on_progress: &mut dyn FnMut(u64),
    cancel: &dyn Fn() -> bool,
    wide: bool,
) -> CanExportStats {
    let mut src = match build_frame_source(kind, regex, lines) {
        Ok(s) => s,
        Err(_) => {
            return CanExportStats {
                written: 0,
                scanned: 0,
                cancelled: false,
                errored: true,
            }
        }
    };
    export_frames(&mut *src, dbc, filter, writer, on_progress, cancel, wide)
}

fn matches_signal(frame: &FrameJson, f: &CanFilterJson) -> bool {
    let Some(op) = f.signal_op else { return true };
    if f.signal_name.is_none() && !matches!(op, SignalOp::NonFinite | SignalOp::Unmapped) {
        return true;
    }
    let any = frame.signals.iter().enumerate().any(|(i, s)| {
        if f.signal_position.is_some_and(|p| p != s.dbc_index.unwrap_or(i) + 1)
            || f.signal_name.as_ref().is_some_and(|name| name != &s.name)
        {
            return false;
        }
        match op {
            SignalOp::NonFinite => !s.physical.is_finite(),
            SignalOp::Unmapped => s.enum_missing,
            SignalOp::Present | SignalOp::Missing => true,
            _ => signal_comparison(s, f, op),
        }
    });
    if op == SignalOp::Missing { !any } else { any }
}

fn signal_comparison(signal: &SignalValueJson, f: &CanFilterJson, op: SignalOp) -> bool {
    if let Some(label) = &f.signal_enum {
        return signal.enum_text.as_ref().is_some_and(|text| match op {
            SignalOp::Eq => text == label,
            SignalOp::Ne => text != label,
            _ => false,
        });
    }
    let (order, equal) = if let Some(limit) = f.signal_enum_code {
        if signal.enum_text.is_none() {
            return false;
        }
        let code = match signal.enum_code {
            Some(value) => value.0,
            None if signal.float_type.is_none() => signal.raw,
            None => return false,
        };
        (code.cmp(&limit.0), code == limit.0)
    } else if let Some(raw) = f.signal_raw {
        (signal.raw.cmp(&raw.0), signal.raw == raw.0)
    } else if let Some(limit) = f.signal_value.filter(|_| signal.physical.is_finite()) {
        let Some(order) = signal.physical.partial_cmp(&limit) else {
            return false;
        };
        (order, signal.physical.to_bits() == limit.to_bits())
    } else {
        return false;
    };
    match op {
        SignalOp::Gt => order.is_gt(),
        SignalOp::Lt => order.is_lt(),
        SignalOp::Ge => order.is_ge(),
        SignalOp::Le => order.is_le(),
        SignalOp::Eq => equal,
        SignalOp::Ne => !equal,
        SignalOp::Present | SignalOp::Missing | SignalOp::NonFinite | SignalOp::Unmapped => unreachable!(),
    }
}

/// True iff `fj` satisfies every active axis of `f` (AND), matching
/// `canfilter.ts`'s `applyCanFilter` exactly — including `Object.is` float
/// equality for finite values. Non-finite measurements are null on the wire.
pub fn frame_matches(fj: &FrameJson, f: &CanFilterJson) -> bool {
    if f.channel.is_some_and(|ch| ch != fj.channel)
        || f.frame_kind.is_some_and(|k| k != fj.kind())
        || f.extended.is_some_and(|ext| ext != fj.is_extended)
    {
        return false;
    }
    if let Some(needle) = f.data_hex.as_deref().filter(|s| !s.is_empty()) {
        if !needle.len().is_multiple_of(2)
            || !fj.data_hex.as_bytes().windows(needle.len()).step_by(2)
                .any(|part| part.eq_ignore_ascii_case(needle.as_bytes()))
        {
            return false;
        }
    }
    // ID closed range; a reversed range matches nothing.
    if let Some(from) = f.id_from {
        if fj.can_id < from {
            return false;
        }
    }
    if let Some(to) = f.id_to {
        if fj.can_id > to {
            return false;
        }
    }
    if let (Some(from), Some(to)) = (f.id_from, f.id_to) {
        if from > to {
            return false;
        }
    }
    // Message name exact (frames without a msg name are dropped when the axis is set).
    if let Some(name) = &f.msg_name {
        if fj.msg_name.as_deref() != Some(name.as_str()) {
            return false;
        }
    }
    if !matches_signal(fj, f) {
        return false;
    }
    // Time window: if either bound is set, frames without a timestamp drop out.
    if f.time_from_ms.is_some() || f.time_to_ms.is_some() {
        let ts = match fj.timestamp_ms {
            Some(t) => t,
            None => return false,
        };
        if let Some(from) = f.time_from_ms {
            if ts < from {
                return false;
            }
        }
        if let Some(to) = f.time_to_ms {
            if ts > to {
                return false;
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sig(name: &str, physical: f64) -> SignalValueJson {
        SignalValueJson {
            dbc_index: None,
            name: name.to_string(),
            raw: physical as i128,
            raw_exact: None,
            float_type: None,
            raw_float: None,
            physical,
            enum_text: None,
            enum_code: None,
            enum_missing: false,
            unit: String::new(),
        }
    }
    fn frame(can_id: u32, msg_name: Option<&str>, ts: Option<f64>, signals: Vec<SignalValueJson>) -> FrameJson {
        FrameJson {
            line_number: 1,
            timestamp_ms: ts,
            channel: 0,
            can_id,
            can_id_hex: format!("0x{can_id:X}"),
            dlc: 8,
            data_hex: String::new(),
            is_extended: false,
            is_remote: false,
            is_fd: false,
            brs: None,
            esi: None,
            error_frame: false,
            msg_name: msg_name.map(|s| s.to_string()),
            signals,
        }
    }
    fn f() -> CanFilterJson {
        CanFilterJson::default()
    }

    #[test]
    fn enum_codes_use_unscaled_integers_and_unknown_filters_require_a_table() {
        use crate::dto::RawLimit;
        use lumelog_can::{dbc::parse, frame::Frame};
        let db = parse(concat!(
            "BO_ 1 Motor: 8 ECU\n",
            " SG_ State : 0|64@1+ (0.5,100) [0|1000] \"\" N\n",
            "SIG_VALTYPE_ 1 State : 2;\n",
            "VAL_ 1 State 0 \"\" 1 \"Run\" -1 \"Run\" 9007199254740994 \"Wide\" ;\n",
        )).unwrap();
        let wire = |value: f64, dlc| {
            let mut data = [0; 64];
            data[..8].copy_from_slice(&value.to_le_bytes());
            crate::dto::frame_json(&Frame {
                line_number: 1, timestamp: None, channel: 0, can_id: 1, dlc, data, flags: Default::default(),
            }, Some(&db))
        };
        let unknown = CanFilterJson { signal_op: Some(SignalOp::Unmapped), ..f() };
        let mut code = CanFilterJson {
            signal_name: Some("State".into()),
            signal_op: Some(SignalOp::Eq),
            signal_enum_code: Some(RawLimit(0)),
            ..f()
        };
        for v in [0.0, -0.0, 1.0, -1.0, 9007199254740994.0] {
            let row = wire(v, 8);
            let json = serde_json::to_value(&row.signals[0]).unwrap();
            assert_eq!(json["enumCode"], (v as i128).to_string());
            assert!(json.get("enumMissing").is_none());
            code.signal_enum_code = Some(RawLimit(v as i128));
            assert!(frame_matches(&row, &code));
            assert!(!frame_matches(&row, &unknown));
            code.signal_enum_code = Some(RawLimit(v as i128 + 1));
            assert!(!frame_matches(&row, &code));
        }
        code.signal_op = Some(SignalOp::Ne);
        for v in [2.0, -0.25, f64::INFINITY, f64::NAN] {
            let row = wire(v, 8);
            let json = serde_json::to_value(&row.signals[0]).unwrap();
            assert_eq!(json["enumMissing"], true);
            assert!(json.get("enumCode").is_none());
            assert!(frame_matches(&row, &unknown));
            assert!(!frame_matches(&row, &code));
        }
        assert!(!frame_matches(&wire(2.0, 7), &unknown));
        let mut reading = sig("State", 0.0);
        assert!(!frame_matches(&frame(1, None, None, vec![reading.clone()]), &unknown));
        reading.enum_text = Some(String::new());
        reading.raw = i128::from(u64::MAX);
        code.signal_enum_code = Some(RawLimit(i128::from(u64::MAX)));
        code.signal_op = Some(SignalOp::Eq);
        assert!(frame_matches(&frame(1, None, None, vec![reading]), &code));
    }

    #[test]
    fn empty_filter_keeps_all() {
        assert!(frame_matches(&frame(0x100, None, None, vec![]), &f()));
    }

    #[test]
    fn id_closed_range() {
        let mut flt = f();
        flt.id_from = Some(0x100);
        flt.id_to = Some(0x1ff);
        assert!(frame_matches(&frame(0x100, None, None, vec![]), &flt));
        assert!(frame_matches(&frame(0x1ff, None, None, vec![]), &flt));
        assert!(!frame_matches(&frame(0x200, None, None, vec![]), &flt));
    }

    #[test]
    fn id_reversed_matches_none() {
        let mut flt = f();
        flt.id_from = Some(0x200);
        flt.id_to = Some(0x100);
        assert!(!frame_matches(&frame(0x180, None, None, vec![]), &flt));
    }

    #[test]
    fn msg_name_exact() {
        let mut flt = f();
        flt.msg_name = Some("A".into());
        assert!(frame_matches(&frame(1, Some("A"), None, vec![]), &flt));
        assert!(!frame_matches(&frame(1, Some("B"), None, vec![]), &flt));
        assert!(!frame_matches(&frame(1, None, None, vec![]), &flt), "no msg dropped when set");
    }

    #[test]
    fn invalid_physical_checks_every_decoded_signal_or_a_named_one() {
        let mut filter = CanFilterJson { signal_op: Some(SignalOp::NonFinite), ..f() };
        let sample = frame(1, None, None, vec![sig("A", 0.0), sig("B", f64::NAN)]);
        assert!(frame_matches(&sample, &filter));
        assert!(!frame_matches(&frame(1, None, None, vec![]), &filter));
        filter.signal_name = Some("A".into());
        assert!(!frame_matches(&sample, &filter));
        filter.signal_name = Some("B".into());
        assert!(frame_matches(&sample, &filter));
    }

    #[test]
    fn repeated_names_use_any_matching_signal_or_the_exact_one_based_definition() {
        let a = sig("Speed", 3.0);
        let mut b = sig("Speed", 8.0);
        b.dbc_index = Some(2);
        b.raw = 4;
        b.enum_text = Some("Run".to_string());
        let both = frame(1, None, None, vec![a.clone(), b.clone()]);
        let left = frame(1, None, None, vec![a]);
        let right = frame(1, None, None, vec![b]);
        let mut filter = CanFilterJson {
            signal_name: Some("Speed".to_string()),
            signal_op: Some(SignalOp::Eq),
            signal_value: Some(8.0),
            ..f()
        };
        assert!(frame_matches(&both, &filter));
        filter.signal_position = Some(3);
        assert!(frame_matches(&right, &filter));
        assert!(!frame_matches(&left, &filter));
        filter.signal_value = None;
        filter.signal_raw = Some(crate::dto::RawLimit(4));
        assert!(frame_matches(&both, &filter));
        filter.signal_raw = None;
        filter.signal_enum = Some("Run".into());
        assert!(frame_matches(&right, &filter));
        filter.signal_enum = None;
        filter.signal_op = Some(SignalOp::Missing);
        assert!(frame_matches(&left, &filter));
        assert!(!frame_matches(&right, &filter));
        filter.signal_position = Some(2);
        assert!(frame_matches(&both, &filter));
        filter.signal_position = Some(1);
        assert!(!frame_matches(&left, &filter));
        let json = serde_json::to_value(&filter).unwrap();
        assert_eq!(json["signalPosition"], 1);
        filter.signal_op = Some(SignalOp::NonFinite);
        let invalid = frame(1, None, None, vec![sig("Speed", 1.0), sig("Speed", f64::INFINITY)]);
        assert!(!frame_matches(&invalid, &filter));
        filter.signal_position = Some(2);
        assert!(frame_matches(&invalid, &filter));
    }

    #[test]
    fn signal_gt_and_missing() {
        let mut flt = f();
        flt.signal_name = Some("Speed".into());
        flt.signal_op = Some(SignalOp::Gt);
        flt.signal_value = Some(100.0);
        assert!(frame_matches(&frame(1, Some("M"), None, vec![sig("Speed", 500.0)]), &flt));
        assert!(!frame_matches(&frame(1, Some("M"), None, vec![sig("Speed", 50.0)]), &flt));
        assert!(!frame_matches(&frame(1, Some("M"), None, vec![sig("Other", 500.0)]), &flt), "missing signal excludes");
    }

    #[test]
    fn signal_eq_object_is_semantics() {
        let mut flt = f();
        flt.signal_name = Some("S".into());
        flt.signal_op = Some(SignalOp::Eq);
        flt.signal_value = Some(0.0);
        assert!(!frame_matches(&frame(1, Some("M"), None, vec![sig("S", -0.0)]), &flt));
        flt.signal_value = Some(5.0);
        assert!(frame_matches(&frame(1, Some("M"), None, vec![sig("S", 5.0)]), &flt));
        assert!(!frame_matches(&frame(1, Some("M"), None, vec![sig("S", 5.0001)]), &flt));
    }

    #[test]
    fn overflow_is_not_a_measurement_for_any_filter() {
        for value in [f64::NEG_INFINITY, f64::NAN, f64::INFINITY] {
            let row = frame(1, Some("M"), None, vec![sig("V", value)]);
            assert!(frame_matches(&row, &f()));
            for op in [SignalOp::Gt, SignalOp::Lt, SignalOp::Ge, SignalOp::Le, SignalOp::Eq] {
                let filter = CanFilterJson {
                    signal_name: Some("V".into()),
                    signal_op: Some(op),
                    signal_value: Some(0.0),
                    ..Default::default()
                };
                assert!(!frame_matches(&row, &filter));
            }
        }
    }

    #[test]
    fn time_window_no_ts_drops() {
        let mut flt = f();
        flt.time_from_ms = Some(0.0);
        flt.time_to_ms = Some(1000.0);
        assert!(frame_matches(&frame(1, None, Some(500.0), vec![]), &flt));
        assert!(!frame_matches(&frame(1, None, Some(2000.0), vec![]), &flt));
        assert!(!frame_matches(&frame(1, None, None, vec![]), &flt), "ts-less dropped when window active");
    }

    #[test]
    fn axes_combine_with_and() {
        let mut flt = f();
        flt.id_from = Some(0x100);
        flt.id_to = Some(0x1ff);
        flt.msg_name = Some("EngineData".into());
        flt.signal_name = Some("Speed".into());
        flt.signal_op = Some(SignalOp::Ge);
        flt.signal_value = Some(60.0);
        assert!(frame_matches(&frame(0x123, Some("EngineData"), Some(10.0), vec![sig("Speed", 60.0)]), &flt));
        assert!(!frame_matches(&frame(0x999, Some("EngineData"), Some(10.0), vec![sig("Speed", 99.0)]), &flt), "id out");
    }

    // ---- text builders (Task 3) ----
    use lumelog_can::dbc::{ByteOrder, Message, Mux, Signal};

    fn dbc_sig(name: &str) -> Signal {
        Signal {
            name: name.to_string(),
            start_bit: 0,
            length: 8,
            byte_order: ByteOrder::LittleEndian,
            is_signed: false,
            value_type: lumelog_can::dbc::SignalType::Integer,
            factor: 1.0,
            offset: 0.0,
            minimum: 0.0,
            maximum: 0.0,
            unit: String::new(),
            receivers: vec![],
            value_table: vec![],
            mux: Mux::NonMuxed,
        }
    }
    fn dbc_msg(id: u32, name: &str, sigs: &[&str]) -> Message {
        Message {
            id,
            name: name.to_string(),
            dlc: 8,
            transmitter: String::new(),
            is_extended: false,
            signals: sigs.iter().map(|s| dbc_sig(s)).collect(),
        }
    }
    fn sample_db() -> Database {
        Database {
            version: String::new(),
            nodes: vec![],
            messages: vec![
                dbc_msg(1, "A", &["Speed", "Temp"]),
                dbc_msg(2, "B", &["Speed"]),
            ],
        }
    }

    #[test]
    fn qualified_columns_basic_and_dedup() {
        let mut db = sample_db();
        db.messages = vec![dbc_msg(1, "A", &["S", "S"]), dbc_msg(2, "A", &["S"])];
        let csv = WideCsv::new(Some(&db));
        assert!(csv.header.ends_with(",A.S,A.S#2,A.S#3\r\n"));
        assert_eq!(csv.starts, [0, 2]);
    }

    #[test]
    fn db_signal_columns_qualified_order() {
        let csv = WideCsv::new(Some(&sample_db()));
        assert_eq!(csv.starts, [0, 2]);
        assert_eq!(csv.commas, ",,,");
        assert_eq!(WideCsv::new(None).commas, "");
    }

    #[test]
    fn csv_header_meta_only_without_db() {
        assert_eq!(
            WideCsv::new(None).header,
            "lineNumber,timestampMs,channel,canIdHex,msgName,dlc,dataHex\r\n"
        );
    }

    #[test]
    fn csv_header_includes_signal_columns() {
        let h = WideCsv::new(Some(&sample_db())).header;
        assert!(h.ends_with(",A.Speed,A.Temp,B.Speed\r\n"), "{h}");
    }

    #[test]
    fn csv_row_places_signals_and_blanks_others() {
        let csv = WideCsv::new(Some(&sample_db()));
        let mut temp = sig("Temp", 90.0);
        temp.dbc_index = Some(1);
        let fj = frame(1, Some("A"), Some(1000.0), vec![sig("Speed", 500.0), temp]);
        let mut row = String::new();
        csv.row(&fj, Some(0), &mut row);
        assert_eq!(row, "1,1000,0,0x1,A,8,,500,90,\r\n");
        csv.row(
            &frame(2, Some("B"), None, vec![sig("Speed", 11.0)]),
            Some(1),
            &mut row,
        );
        assert_eq!(row, "1,,0,0x2,B,8,,,,11\r\n");
    }

    #[test]
    fn csv_row_escapes_and_handles_no_msg() {
        let csv = WideCsv::new(None);
        let mut row = String::new();
        let mut fj = frame(3, None, None, vec![]);
        fj.data_hex = "a,b".into();
        csv.row(&fj, None, &mut row);
        assert_eq!(row, "1,,0,0x3,,8,\"a,b\"\r\n");
    }

    #[test]
    fn fmt_physical_stable_and_nonfinite() {
        assert_eq!(fmt_physical(512.0), "512");
        assert_eq!(fmt_physical(50.25), "50.25");
        assert_eq!(fmt_physical(0.1 + 0.2), "0.3");
        for v in [1e-9, -1e-10, 1.123456789, f64::MIN_POSITIVE, 1e22, f64::MAX] {
            assert_eq!(fmt_physical(v).parse::<f64>(), Ok(v));
        }
        assert_eq!(fmt_physical(f64::NAN), "");
        assert_eq!(fmt_physical(f64::INFINITY), "");
    }

    #[test]
    fn jsonl_line_is_valid_json_with_signals() {
        let fj = frame(5, Some("A"), Some(1.5), vec![sig("Speed", 42.0)]);
        let line = jsonl_line(&fj);
        assert!(line.ends_with('\n'));
        let parsed: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(parsed["canId"].as_u64(), Some(5));
        assert_eq!(parsed["msgName"].as_str(), Some("A"));
        assert_eq!(parsed["signals"][0]["physical"].as_f64(), Some(42.0));
    }

    // ---- export_can (Task 4) ----
    use tempfile::NamedTempFile;

    fn doc_arc(text: &str) -> (NamedTempFile, Arc<Mutex<DocFile>>) {
        let mut f = NamedTempFile::new().unwrap();
        f.write_all(text.as_bytes()).unwrap();
        f.flush().unwrap();
        let d = DocFile::open(f.path(), 1 << 20).unwrap();
        (f, Arc::new(Mutex::new(d)))
    }
    const CANDUMP: &str = "can0 100#DEADBEEF\ncan0 101#CAFEBEEF\n";

    fn disk(arc: &Arc<Mutex<DocFile>>) -> DocLines {
        DocLines::capture(arc.clone(), None, None).unwrap()
    }

    #[test]
    fn truncated_can_source_is_not_reported_as_a_successful_export() {
        let (file, arc) = doc_arc(CANDUMP);
        let mut lines = disk(&arc);
        file.as_file().set_len(1).unwrap();
        let stats = export_can(&mut lines, None, "candump", &None, &f(), &mut Vec::new(), &mut |_| {}, &|| false, false);
        assert!(lines.finish().is_err());
        assert_eq!(stats.written, 0);
    }

    #[test]
    fn export_jsonl_writes_valid_frame_lines() {
        let (_k, arc) = doc_arc(CANDUMP);
        let mut out: Vec<u8> = Vec::new();
        let s = export_can(&mut disk(&arc), None, "candump", &None, &f(), &mut out, &mut |_| {}, &|| false, false);
        let text = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(s.written, 2);
        assert_eq!(s.scanned, 2);
        let p0: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(p0["canId"].as_u64(), Some(0x100));
        assert!(!s.errored && !s.cancelled);
    }

    #[test]
    fn frame_type_channel_and_data_filter_matches_view_for_both_exports() {
        let (_k, arc) = doc_arc(concat!(
            "can0 00000123##1DEAD\ncan1 00000123##1DEAD\ncan1 123##1DEAD\n",
            "can1 00000123#DEAD\ncan1 00000123##1ADEADB\ncan1 00000123##1FFDEADAA\n"
        ));
        let filter: CanFilterJson = serde_json::from_str(
            r#"{"channel":1,"frameKind":"fd","extended":true,"dataHex":"DEAD"}"#,
        ).unwrap();
        for wide in [true, false] {
            let mut out = Vec::new();
            let stats = export_can(&mut disk(&arc), None, "candump", &None, &filter, &mut out, &mut |_| {}, &|| false, wide);
            let body = String::from_utf8(out).unwrap();
            assert_eq!(stats.written, 2, "{body}");
            assert_eq!(stats.scanned, 6);
            assert!(!body.contains("ADEADB"));
            assert!(body.contains("FFDEADAA"));
        }
    }

    #[test]
    fn raw_limits_round_trip_as_strings_and_reject_rounded_or_invalid_numbers() {
        for value in ["-9223372036854775808", "0", "9007199254740993", "18446744073709551615"] {
            let json = serde_json::json!({ "signalRaw": value });
            let filter: CanFilterJson = serde_json::from_value(json.clone()).unwrap();
            assert_eq!(serde_json::to_value(filter).unwrap(), json);
        }
        for input in [r#""18446744073709551616""#, r#""-9223372036854775809""#, r#""1.5""#, "100"] {
            let json = format!(r#"{{"signalRaw":{input}}}"#);
            assert!(serde_json::from_str::<CanFilterJson>(&json).is_err());
        }
    }

    #[test]
    fn signal_predicates_preserve_integer_order_and_require_decoded_values() {
        let mut row = frame(1, Some("M"), None, vec![sig("X", f64::INFINITY)]);
        let mut filter: CanFilterJson = serde_json::from_str(
            r#"{"signalName":"X","signalRaw":"9007199254740993","signalOp":">="}"#,
        ).unwrap();
        for (op, matches) in [
            (SignalOp::Eq, [false, true, false]),
            (SignalOp::Ne, [true, false, true]),
            (SignalOp::Le, [true, true, false]),
            (SignalOp::Lt, [true, false, false]),
            (SignalOp::Ge, [false, true, true]),
            (SignalOp::Gt, [false, false, true]),
        ] {
            filter.signal_op = Some(op);
            for (i, yes) in matches.into_iter().enumerate() {
                row.signals[0].raw = (1_i128 << 53) + i as i128;
                assert_eq!(frame_matches(&row, &filter), yes);
            }
        }
        filter.signal_raw = None;
        filter.signal_enum = Some("Ready".into());
        filter.signal_op = Some(SignalOp::Ne);
        assert!(!frame_matches(&row, &filter));
        row.signals[0].enum_text = Some("READY".into());
        assert!(frame_matches(&row, &filter));
        filter.signal_op = Some(SignalOp::Missing);
        assert!(!frame_matches(&row, &filter));
        row.signals.clear();
        assert!(frame_matches(&row, &filter));
        filter.signal_op = Some(SignalOp::Present);
        assert!(!frame_matches(&row, &filter));
    }

    #[test]
    fn exact_raw_enum_and_presence_select_the_same_csv_and_jsonl_lines() {
        let (_k, arc) = doc_arc(concat!(
            "can0 123#0000000000002000\ncan0 123#0100000000002000\n",
            "can0 123#FFFFFFFFFFFFFFFF\ncan0 123#00\ncan0 123#R8\n",
        ));
        let db = lumelog_can::dbc::parse(include_str!(
            "../../../crates/lumelog-can/tests/data/integers.dbc"
        )).unwrap();
        for (clause, expected) in [
            (r#""signalOp":"==","signalRaw":"9007199254740993""#, vec![2]),
            (r#""signalOp":">=","signalRaw":"18446744073709551615""#, vec![3]),
            (r#""signalOp":"==","signalEnum":"Maximum""#, vec![3]),
            (r#""signalOp":"!=","signalEnum":"Maximum""#, vec![]),
            (r#""signalOp":"present""#, vec![1, 2, 3]),
            (r#""signalOp":"missing""#, vec![4, 5]),
        ] {
            let json = format!(r#"{{"signalName":"Full",{clause}}}"#);
            let filter: CanFilterJson = serde_json::from_str(&json).unwrap();
            for wide in [true, false] {
                let mut out = Vec::new();
                let stats = export_can(
                    &mut disk(&arc), Some(&db), "candump", &None, &filter, &mut out,
                    &mut |_| {}, &|| false, wide,
                );
                assert!(!stats.errored && !stats.cancelled);
                assert_eq!(stats.scanned, 5);
                let body = String::from_utf8(out).unwrap();
                let lines: Vec<u64> = body.lines().skip(usize::from(wide)).map(|line| {
                    if wide {
                        line.split(',').next().unwrap().parse().unwrap()
                    } else {
                        serde_json::from_str::<serde_json::Value>(line).unwrap()["lineNumber"].as_u64().unwrap()
                    }
                }).collect();
                assert_eq!(lines, expected, "{clause} csv={wide}");
            }
        }
    }

    #[test]
    fn export_csv_header_and_id_filter() {
        let (_k, arc) = doc_arc(CANDUMP);
        let mut flt = f();
        flt.id_from = Some(0x101);
        flt.id_to = Some(0x101);
        let mut out: Vec<u8> = Vec::new();
        let s = export_can(&mut disk(&arc), None, "candump", &None, &flt, &mut out, &mut |_| {}, &|| false, true);
        let text = String::from_utf8(out).unwrap();
        assert!(text.starts_with("lineNumber,timestampMs,channel,canIdHex,msgName,dlc,dataHex\r\n"));
        // only the 0x101 (257) frame survives the id filter
        assert_eq!(s.written, 1);
        assert_eq!(s.scanned, 2);
        assert!(text.contains(",0x101,"), "{text}");
    }

    #[test]
    fn export_csv_includes_dbc_signal_columns() {
        let (_k, arc) = doc_arc("can0 1#AABBCCDD\n"); // id 1 -> message A(id 1)
        let mut db = sample_db(); // A(1){Speed,Temp}, B(2){Speed}
        db.messages[0].id = 1;
        let mut out: Vec<u8> = Vec::new();
        let s = export_can(&mut disk(&arc), Some(&db), "candump", &None, &f(), &mut out, &mut |_| {}, &|| false, true);
        let text = String::from_utf8(out).unwrap();
        assert!(text.starts_with("lineNumber,timestampMs,channel,canIdHex,msgName,dlc,dataHex,A.Speed,A.Temp,B.Speed\r\n"), "{text}");
        assert_eq!(s.written, 1);
    }

    #[test]
    fn duplicate_labels_use_message_and_signal_positions_after_mux_and_short_payloads() {
        let text = "can0 123#01\ncan0 124#02\ncan0 00000123#03\ncan0 125#0003\ncan0 125#0104\ncan0 125#01\ncan0 126#01\ncan0 127#11\n";
        let (_k, arc) = doc_arc(text);
        let db = lumelog_can::dbc::parse(concat!(
            "BO_ 291 Status: 1 ECU\n SG_ Speed : 0|8@1+ (1,0) [0|255] \"\" ECU\n",
            "BO_ 292 Status: 1 ECU\n SG_ Speed : 0|8@1+ (2,0) [0|510] \"\" ECU\n",
            "BO_ 2147483939 Status: 1 ECU\n SG_ Speed : 0|8@1+ (3,0) [0|765] \"\" ECU\n",
            "BO_ 293 Dual: 2 ECU\n SG_ State M : 0|8@1+ (1,0) [0|255] \"\" ECU\n",
            " SG_ Speed m0 : 8|8@1+ (1,0) [0|255] \"\" ECU\n",
            " SG_ Speed m1 : 8|8@1+ (2,0) [0|510] \"\" ECU\n",
            "BO_ 294 Meter: 1 ECU\n SG_ Voltage : 0|8@1+ (1e-9,0) [0|1] \"V\" ECU\n",
        ))
        .unwrap();
        let mut out = Vec::new();
        let stats = export_can(
            &mut disk(&arc),
            Some(&db),
            "candump",
            &None,
            &f(),
            &mut out,
            &mut |_| {},
            &|| false,
            true,
        );
        assert_eq!(stats.written, 8);
        let text = String::from_utf8(out).unwrap();
        let body: Vec<_> = text
            .lines()
            .map(|s| s.split(',').skip(7).collect::<Vec<_>>().join(","))
            .collect();
        assert_eq!(body, [
            "Status.Speed,Status.Speed#2,Status.Speed#3,Dual.State,Dual.Speed,Dual.Speed#2,Meter.Voltage",
            "1,,,,,,",
            ",4,,,,,",
            ",,9,,,,",
            ",,,0,3,,",
            ",,,1,,8,",
            ",,,1,,,",
            ",,,,,,0.000000001",
            ",,,,,,",
        ]);
    }

    #[test]
    fn float_measurements_filter_by_physical_value_or_exact_wire_bits() {
        let db = lumelog_can::dbc::parse(include_str!(
            "../../../crates/lumelog-can/tests/data/floats.dbc"
        ))
        .unwrap();
        let (_k, arc) =
            doc_arc("can0 124#11EA2D819997713D\ncan0 124#000000000000F0FF\ncan0 124#01\n");
        for (condition, expected) in [
            (r#""signalOp":">","signalValue":0"#, 1),
            (r#""signalOp":"!=","signalValue":0"#, 1),
            (r#""signalOp":"==","signalRaw":"18442240474082181120""#, 2),
            (r#""signalOp":"nonfinite""#, 2),
            (r#""signalOp":"missing""#, 3),
        ] {
            let filter: CanFilterJson =
                serde_json::from_str(&format!(r#"{{"signalName":"Interval",{condition}}}"#))
                    .unwrap();
            for wide in [true, false] {
                let mut output = Vec::new();
                let stats = export_can(
                    &mut disk(&arc),
                    Some(&db),
                    "candump",
                    &None,
                    &filter,
                    &mut output,
                    &mut |_| {},
                    &|| false,
                    wide,
                );
                assert_eq!(stats.written, 1);
                let text = String::from_utf8(output).unwrap();
                if wide {
                    let line = text.lines().nth(1).unwrap();
                    assert!(line.starts_with(&format!("{expected},")));
                    let physical = line.split(',').nth(10).unwrap();
                    assert_eq!(physical, if expected == 1 { "0.000000000001" } else { "" });
                } else {
                    let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                    assert_eq!(frame["lineNumber"], expected);
                    if expected == 2 {
                        let sig = &frame["signals"][0];
                        assert_eq!(sig["rawFloat"], "-inf");
                        assert_eq!(sig["floatType"], "f64");
                        assert_eq!(sig["rawExact"], "18442240474082181120");
                        assert!(sig["physical"].is_null());
                    }
                }
            }
        }
    }

    #[test]
    fn mux_and_remote_csv_rows_leave_inactive_measurements_blank() {
        let (_k, arc) = doc_arc("can0 064#00000A00\ncan0 064#04000A00\ncan0 064#R8\n");
        let db = lumelog_can::dbc::parse(concat!(
            "BO_ 100 Status: 4 ECU\n",
            " SG_ Mode M : 2|8@1+ (1,0) [0|255] \"\" R\n",
            " SG_ Speed m0 : 16|16@1+ (1,0) [0|65535] \"\" R\n",
            " SG_ Temp m1 : 16|16@1+ (0.1,-20) [-20|200] \"\" R\n",
        )).unwrap();
        let mut out = Vec::new();
        let s = export_can(&mut disk(&arc), Some(&db), "candump", &None, &f(), &mut out, &mut |_| {}, &|| false, true);
        assert_eq!(s.written, 3);
        let text = String::from_utf8(out).unwrap();
        let rows: Vec<_> = text.lines().collect();
        assert!(rows[1].ends_with(",0,10,"), "{text}");
        assert!(rows[2].ends_with(",1,,-19"), "{text}");
        assert!(rows[3].ends_with(",8,,,,"), "{text}");
    }

    #[test]
    fn export_cancel_stops_and_is_prefix() {
        let big = "can0 100#AA\n".repeat(20);
        let (_k, arc) = doc_arc(&big);
        let seen = std::cell::Cell::new(0u32);
        let mut out: Vec<u8> = Vec::new();
        let s = export_can(
            &mut disk(&arc),
            None,
            "candump",
            &None,
            &f(),
            &mut out,
            &mut |_| {},
            &|| {
                let c = seen.get();
                seen.set(c + 1);
                c >= 3
            },
            false,
        );
        assert!(s.cancelled, "cancel reported");
        assert!((s.written as usize) < 20);
    }
}
