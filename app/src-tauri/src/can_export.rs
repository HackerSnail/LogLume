//! CAN view-filter predicate + (later) export text builders — spec §7.5 / §9,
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
use crate::dto::{frame_json, CanFilterJson, FrameJson, SignalOp};

/// Qualified signal-column header shared by the CSV builder and the column index.
const CSV_META: [&str; 7] = [
    "lineNumber",
    "timestampMs",
    "channel",
    "canIdHex",
    "msgName",
    "dlc",
    "dataHex",
];

/// Turn `(message, signals)` pairs into qualified `消息名.信号名` column names in
/// order, de-duplicating exact repeats with a `#n` suffix. Pure + testable
/// without constructing `Signal`s.
pub(crate) fn qualified_columns(msgs: &[(String, Vec<String>)]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (msg, sigs) in msgs {
        for s in sigs {
            let mut name = format!("{msg}.{s}");
            if out.contains(&name) {
                let mut n = 2;
                while out.contains(&format!("{name}#{n}")) {
                    n += 1;
                }
                name = format!("{name}#{n}");
            }
            out.push(name);
        }
    }
    out
}

/// Signal column names from an optional DBC (empty when none imported).
pub fn db_signal_columns(db: Option<&Database>) -> Vec<String> {
    let pairs: Vec<(String, Vec<String>)> = db
        .map(|d| {
            d.messages
                .iter()
                .map(|m| (m.name.clone(), m.signals.iter().map(|s| s.name.clone()).collect()))
                .collect()
        })
        .unwrap_or_default();
    qualified_columns(&pairs)
}

/// Wrap a field in CSV quotes only when needed; double embedded quotes.
fn csv_escape(field: &str) -> String {
    if field.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_string()
    }
}

/// Stable ASCII float rendering for physical values: `{:.6}` then trailing zeros
/// (and a lone trailing `.`) trimmed. Non-finite -> empty string.
fn fmt_physical(v: f64) -> String {
    if !v.is_finite() {
        return String::new();
    }
    let s = format!("{v:.6}");
    let t = s.trim_end_matches('0').trim_end_matches('.');
    t.to_string()
}

/// CSV header line: 7 meta columns + one per DBC signal, CRLF-terminated.
pub fn csv_header(db: Option<&Database>) -> String {
    let mut cells: Vec<String> = CSV_META.iter().map(|s| s.to_string()).collect();
    cells.extend(db_signal_columns(db));
    let line = cells
        .iter()
        .map(|c| csv_escape(c))
        .collect::<Vec<_>>()
        .join(",");
    format!("{line}\r\n")
}

/// One CSV data row. `col_index` maps a qualified `消息名.信号名` to its column
/// offset (0-based within the signal-column block); `ncols` is the total column
/// count. Cells for signals the frame lacks stay empty. CRLF-terminated.
pub fn csv_row(fj: &FrameJson, col_index: &HashMap<String, usize>, ncols: usize) -> String {
    let mut cells = vec![String::new(); ncols];
    cells[0] = fj.line_number.to_string();
    cells[1] = fj.timestamp_ms.map(fmt_ts).unwrap_or_default();
    cells[2] = fj.channel.to_string();
    cells[3] = fj.can_id_hex.clone();
    cells[4] = fj.msg_name.clone().unwrap_or_default();
    cells[5] = fj.dlc.to_string();
    cells[6] = fj.data_hex.clone();
    if let Some(msg) = &fj.msg_name {
        for s in &fj.signals {
            let key = format!("{msg}.{}", s.name);
            if let Some(&col) = col_index.get(&key) {
                cells[col] = fmt_physical(s.physical);
            }
        }
    }
    let line = cells
        .iter()
        .map(|c| csv_escape(c))
        .collect::<Vec<_>>()
        .join(",");
    format!("{line}\r\n")
}

/// Timestamp cell: whole ms as integer-ish, else the trimmed float (ms domain).
fn fmt_ts(ms: f64) -> String {
    if ms.is_finite() && (ms - ms.round()).abs() < 1e-9 {
        format!("{}", ms.round() as i64)
    } else {
        fmt_physical(ms)
    }
}

/// One JSONL line: the frame serialized exactly like `can_parse` sends it.
pub fn jsonl_line(fj: &FrameJson) -> String {
    // FrameJson serializes to camelCase (matches the front-end shape), so a
    // failed to_string is unreachable; fall back to an empty object defensively.
    let s = serde_json::to_string(fj).unwrap_or_else(|_| "{}".to_string());
    format!("{s}\n")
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
    let cols = db_signal_columns(dbc);
    let col_index: HashMap<String, usize> = cols
        .iter()
        .enumerate()
        .map(|(i, c)| (c.clone(), CSV_META.len() + i))
        .collect();
    let ncols = CSV_META.len() + cols.len();
    if wide && writer.write_all(csv_header(dbc).as_bytes()).is_err() {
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
        let fj = frame_json(&f, dbc);
        if !frame_matches(&fj, filter) {
            continue;
        }
        let row = if wide {
            csv_row(&fj, &col_index, ncols)
        } else {
            jsonl_line(&fj)
        };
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
    let (Some(name), Some(op)) = (&f.signal_name, f.signal_op) else {
        return true;
    };
    let hit = frame.signals.iter().find(|s| &s.name == name);
    let Some(signal) = hit else {
        return op == SignalOp::Missing;
    };
    if matches!(op, SignalOp::Present | SignalOp::Missing) {
        return op == SignalOp::Present;
    }
    if let Some(label) = &f.signal_enum {
        return signal.enum_text.as_ref().is_some_and(|text| match op {
            SignalOp::Eq => text == label,
            SignalOp::Ne => text != label,
            _ => false,
        });
    }
    let (order, equal) = if let Some(raw) = f.signal_raw {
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
        SignalOp::Present | SignalOp::Missing => unreachable!(),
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
    use crate::dto::SignalValueJson;

    fn sig(name: &str, physical: f64) -> SignalValueJson {
        SignalValueJson {
            name: name.to_string(),
            raw: physical as i128,
            raw_exact: None,
            physical,
            enum_text: None,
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
        let cols = qualified_columns(&[("A".into(), vec!["S".into(), "S".into()])]);
        assert_eq!(cols, vec!["A.S", "A.S#2"]);
    }

    #[test]
    fn db_signal_columns_qualified_order() {
        assert_eq!(db_signal_columns(Some(&sample_db())), vec!["A.Speed", "A.Temp", "B.Speed"]);
        assert!(db_signal_columns(None).is_empty());
    }

    #[test]
    fn csv_header_meta_only_without_db() {
        assert_eq!(
            csv_header(None),
            "lineNumber,timestampMs,channel,canIdHex,msgName,dlc,dataHex\r\n"
        );
    }

    #[test]
    fn csv_header_includes_signal_columns() {
        let h = csv_header(Some(&sample_db()));
        assert!(h.ends_with(",A.Speed,A.Temp,B.Speed\r\n"), "{h}");
    }

    #[test]
    fn csv_row_places_signals_and_blanks_others() {
        let sig_cols = db_signal_columns(Some(&sample_db()));
        let mut index = HashMap::new();
        for (i, name) in sig_cols.iter().enumerate() {
            index.insert(name.clone(), CSV_META.len() + i);
        }
        let ncols = CSV_META.len() + sig_cols.len();
        let fj = frame(1, Some("A"), Some(1000.0), vec![sig("Speed", 500.0), sig("Temp", 90.0)]);
        assert_eq!(csv_row(&fj, &index, ncols), "1,1000,0,0x1,A,8,,500,90,\r\n");
    }

    #[test]
    fn csv_row_escapes_and_handles_no_msg() {
        let index = HashMap::new();
        let ncols = CSV_META.len();
        let mut fj = frame(3, None, None, vec![]);
        fj.data_hex = "a,b".into(); // comma triggers quoting
        // `frame()` helper pins lineNumber=1, channel=0, dlc=8; canIdHex=0x3, msgName empty.
        assert_eq!(csv_row(&fj, &index, ncols), "1,,0,0x3,,8,\"a,b\"\r\n");
    }

    #[test]
    fn fmt_physical_stable_and_nonfinite() {
        assert_eq!(fmt_physical(512.0), "512");
        assert_eq!(fmt_physical(50.25), "50.25");
        assert_eq!(fmt_physical(0.1 + 0.2), "0.3"); // {:.6} then trim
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
