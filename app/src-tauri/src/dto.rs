//! Serde data-transfer objects crossing the IPC boundary, aligned with spec §9.
//! `char_map` deliberately stays inside the core (the front end renders text;
//! in-line coordinate mapping returns with the Plan 3 search UI). `IpcError`
//! carries a stable machine `code` plus a human `message` and optional `detail`.

use lumelog_can::dbc::{Database, Message};
use lumelog_can::decode::indexed_signals;
use lumelog_can::error::CanError;
use lumelog_can::frame::{Frame, SignalValue};
use lumelog_core::error::{CoreError, OpenReject};
use lumelog_core::export::ExportStats as CoreExportStats;
use crate::can_export::CanExportStats;
use lumelog_core::filter::{CondKind, CondMode, CondSpec, Cu16Range, TimeFormat, TimeSpec};
use serde::{Deserialize, Serialize};

/// Summary returned by `doc_open`. Indexing is synchronous in v1, so
/// `total_lines` is `Some`; the field is `Option` to leave the §9 background
/// "estimate then exact" shape intact for the large-file path (Task 10).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocInfo {
    pub doc_id: u64,
    /// Opaque identity of the disk snapshot read by this view.
    pub revision: u64,
    pub size: u64,
    pub mtime_millis: u64,
    pub encoding: String,
    /// Dominant line-ending style the core detected on open (spec §4.4). The
    /// front end MUST save back with this value (unless the user overrides it)
    /// so a CRLF bench log is not silently rewritten to LF.
    pub eol: String,
    /// Which view the front end should mount: `"edit"` (CodeMirror, ≤200MB)
    /// or `"readonly"` (virtual list, >200MB). Single source for the §4.3/A1
    /// threshold so the shell and front end cannot drift apart.
    pub mode: String,
    /// Whether leaving explicit monitoring can open an editor at this size.
    pub can_edit: bool,
    pub line_count_estimate: u64,
    pub total_lines: Option<u64>,
}

/// One decoded block, streamed to the front end over a `Channel`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkPayload {
    pub start_line: u64,
    pub text: String,
    pub invalid_count: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub clipped: Vec<(u32, u64)>,
}

/// Progress of the background index build (`on_index_progress`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProgress {
    pub doc_id: u64,
    pub indexed_bytes: u64,
    /// Lines visible in the (partial) index at tick time.
    pub indexed_lines: u64,
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A single search hit, batched to the front end (`on_batch`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchJson {
    pub line: u64,
    pub byte_in_line: u64,
    pub len: u64,
    pub snippet: String,
}

/// Terminal search tally (`on_done`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchStatsJson {
    pub matches: u64,
    pub scanned_bytes: u64,
    pub cancelled: bool,
}

/// Outcome of `doc_save`, mirroring the core `SaveReport`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveReportJson {
    pub replace_count: u64,
    pub conflict: bool,
    pub info: DocInfo,
}

/// A row of the currently-open documents (`doc_list`, front-end restore).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocEntry {
    pub doc_id: u64,
    pub path: String,
    pub encoding: String,
    pub size: u64,
    pub total_lines: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveLossJson {
    pub count: usize,
    pub characters: String,
    pub utf8_confirmation: String,
}

/// Structured IPC error. `code` is one of: `not_found`, `is_directory`,
/// `permission_denied`, `too_large`, `io`, `conflict`, `unmappable`, `locked`,
/// `line_out_of_range`, `encoding_unsupported`, `invalid_pattern`, `unknown_doc`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Returned only for a retryable document save prompt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loss: Option<Box<SaveLossJson>>,
}

impl IpcError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            detail: None,
            confirmation: None,
            loss: None,
        }
    }

    /// Map a core engine error to a stable IPC code (spec §9).
    pub fn from_core(e: CoreError) -> Self {
        let (code, detail) = match &e {
            CoreError::Io(_) => ("io", None),
            CoreError::TooLarge => ("too_large", None),
            CoreError::LineOutOfRange => ("line_out_of_range", None),
            CoreError::Encoding(_) => ("encoding_unsupported", None),
            CoreError::InvalidPattern(_) => ("invalid_pattern", None),
            CoreError::Conflict {
                disk: (size, _),
                unmappable,
            } => {
                // One informed confirmation: fold the lossy-encode consequence
                // into the conflict detail so a single force prompt discloses
                // both gates the plan's single knob couples (final-review I-1).
                let detail = if *unmappable > 0 {
                    format!(
                        "磁盘现为 {size} 字节。按所选编码覆盖会把 {unmappable} 处字符写为 ?。"
                    )
                } else {
                    format!("磁盘现为 {size} 字节")
                };
                ("conflict", Some(detail))
            }
            CoreError::Unmappable(n) => ("unmappable", Some(n.to_string())),
            CoreError::SaveChanged => {
                return Self::new("invalid_argument", "保存期间文件或文档再次变化，已停止覆盖，请重新保存");
            }
            CoreError::PermissionDenied => ("permission_denied", None),
            CoreError::Locked => ("locked", None),
        };
        Self {
            code: code.to_string(),
            message: e.to_string(),
            detail,
            confirmation: None,
            loss: None,
        }
    }

    /// Map a pre-open validation rejection to an IPC code.
    pub fn from_open_reject(r: OpenReject) -> Self {
        let (code, detail) = match &r {
            OpenReject::NotFound => ("not_found", None),
            OpenReject::IsDirectory => ("is_directory", None),
            OpenReject::PermissionDenied => ("permission_denied", None),
            OpenReject::TooLarge(size, limit) => {
                ("too_large", Some(format!("{size} > {limit} bytes")))
            }
        };
        Self {
            code: code.to_string(),
            message: r.to_string(),
            detail,
            confirmation: None,
            loss: None,
        }
    }

    /// Map a CAN engine error to a stable IPC code (spec §9). The five codes
    /// mirror `CanError::ipc_code()` — the frontend's Chinese copy table keys off
    /// exactly these strings, so a rename here MUST land in `ipc.ts` in tandem.
    pub fn from_can(e: CanError) -> Self {
        let (code, detail) = match &e {
            CanError::Io(_) => ("io", None),
            CanError::DbcSyntax {
                line,
                context,
                kind,
            } => ("dbc_syntax", Some(format!("第 {line} 行：{context}（{kind}）"))),
            CanError::BadRegex(m) => ("bad_regex", Some(m.clone())),
            CanError::RegexCompile(m) => ("regex_compile", Some(m.clone())),
            CanError::SourceFormat(m) => ("source_format", Some(m.clone())),
        };
        Self {
            code: code.to_string(),
            message: e.to_string(),
            detail,
            confirmation: None,
            loss: None,
        }
    }
}

// ---- CAN DTOs (spec §7.4 / §9). camelCase to match ipc.ts ------------------

/// One decoded signal within a frame (mirrors core `SignalValue`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalValueJson {
    /// Only transmit the original position if multiplexing or truncation
    /// skipped an earlier definition. Dense signal lists need no extra bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dbc_index: Option<usize>,
    pub name: String,
    pub raw: i128,
    /// Exact decimal text when the numeric field is outside JS's safe range.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_exact: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub float_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_float: Option<String>,
    pub physical: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_text: Option<String>,
    /// Explicit for matched IEEE readings. Integer keys equal the raw field.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_code: Option<RawLimit>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub enum_missing: bool,
    pub unit: String,
}

/// One frame + its optional DBC decoding, streamed to the CanPanel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameJson {
    pub line_number: u64,
    /// Milliseconds; core carries seconds. `None` when the line has no timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp_ms: Option<f64>,
    pub channel: u8,
    pub can_id: u32,
    pub can_id_hex: String,
    pub dlc: u8,
    pub data_hex: String,
    #[serde(default)]
    pub is_extended: bool,
    pub is_remote: bool,
    pub is_fd: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brs: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub esi: Option<bool>,
    pub error_frame: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub msg_name: Option<String>,
    pub signals: Vec<SignalValueJson>,
}

/// A message row in the `dbc_import` summary.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbcMsgSummary {
    pub id: u32,
    pub line: usize,
    pub transmitter: String,
    pub name: String,
    pub dlc: u8,
    pub signal_count: u32,
}

/// A lenient-parse warning row (from `CanError::DbcSyntax`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbcErrorJson {
    pub line: u64,
    pub context: String,
    pub kind: String,
}

/// Outcome of `dbc_import`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbcInfo {
    pub dbc_id: u64,
    pub version: String,
    pub node_count: usize,
    pub messages: Vec<DbcMsgSummary>,
    pub errors: Vec<DbcErrorJson>,
}

/// Terminal `can_parse` tally.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanStatsJson {
    pub decoded: u64,
    pub skipped: u64,
    pub cancelled: bool,
    pub error: Option<String>,
}

// ---- CAN export DTOs (spec §7.5 / §9). camelCase to match ipc.ts -------------

/// Signal comparison operator for the CanPanel signal condition (mirrors the
/// `signalOp` string values used by `canfilter.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SignalOp {
    #[serde(rename = ">")]
    Gt,
    #[serde(rename = "<")]
    Lt,
    #[serde(rename = ">=")]
    Ge,
    #[serde(rename = "<=")]
    Le,
    #[serde(rename = "==")]
    Eq,
    #[serde(rename = "!=")]
    Ne,
    #[serde(rename = "present")]
    Present,
    #[serde(rename = "missing")]
    Missing,
    #[serde(rename = "nonfinite")]
    NonFinite,
    #[serde(rename = "unmapped")]
    Unmapped,
}

/// The UI sends a normalized decimal string. Parse once when receiving the
/// export request, so threshold checks never convert a 64-bit value to f64.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct RawLimit(pub i128);

impl TryFrom<String> for RawLimit {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        text.parse::<i128>()
            .ok()
            .filter(|v| (i64::MIN as i128..=u64::MAX as i128).contains(v))
            .map(Self)
            .ok_or("invalid 64-bit CAN raw limit")
    }
}

impl From<RawLimit> for String {
    fn from(limit: RawLimit) -> Self {
        limit.0.to_string()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CanFrameKind {
    Classic,
    Fd,
    Remote,
    Error,
}

impl FrameJson {
    pub fn kind(&self) -> CanFrameKind {
        if self.error_frame {
            CanFrameKind::Error
        } else if self.is_remote {
            CanFrameKind::Remote
        } else if self.is_fd {
            CanFrameKind::Fd
        } else {
            CanFrameKind::Classic
        }
    }
}

/// The CanPanel view filter, mirrored server-side so `export_csv`/`export_jsonl`
/// reproduce exactly what the panel shows. Field-for-field equal to
/// `canfilter.ts`'s `CanFilter`; every axis optional (absent = not applied).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CanFilterJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_kind: Option<CanFrameKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extended: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_hex: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id_from: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id_to: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub msg_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_name: Option<String>,
    /// One-based position in the DBC message, independent of multiplexing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_position: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_op: Option<SignalOp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_raw: Option<RawLimit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_enum: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_enum_code: Option<RawLimit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_from_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_to_ms: Option<f64>,
}

/// Throttled CAN-export progress (`export_csv`/`export_jsonl` `on_progress`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanExportProgress {
    pub written: u64,
}

/// Terminal CAN-export tally (`on_done`), mirroring core `CanExportStats`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanExportStatsJson {
    pub written: u64,
    pub scanned: u64,
    pub cancelled: bool,
    pub errored: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_message: Option<String>,
}

impl From<CanExportStats> for CanExportStatsJson {
    fn from(s: CanExportStats) -> Self {
        CanExportStatsJson {
            written: s.written,
            scanned: s.scanned,
            cancelled: s.cancelled,
            errored: s.errored,
            output_message: None,
        }
    }
}

/// Result of a tail poll (`doc_tail_append`, Roadmap: tail 跟随).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailAppendJson {
    pub encoding: String,
    pub can_edit: bool,
    pub revision: u64,
    /// The file was truncated/replaced: the caller must `doc_reload`.
    pub rotated: bool,
    pub lines_added: u64,
    pub total_lines: u64,
    pub size: u64,
    pub mtime_millis: u64,
    pub eol: String,
}

/// Result of a BLF parse run (`can_parse_blf`, Roadmap: BLF).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlfStatsJson {
    pub decoded: u64,
    pub cancelled: bool,
    /// Unsupported/unknown objects skipped (LIN, statistics, ...).
    pub skipped: u64,
    /// Fatal parse error after the stream stopped (frames already sent stay).
    pub error: Option<String>,
}

// ---- M3 filter DTOs (spec §6.4 / §9). camelCase to match ipc.ts ------------

/// One filter condition as it arrives from the query panel. `mode` is
/// `"include"`/`"exclude"`, `kind` is `"literal"`/`"regex"`; unknown strings
/// degrade to include/literal rather than erroring (the panel only emits the
/// four known values, and a typo must not abort the whole scan).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterCondition {
    pub mode: String,
    pub kind: String,
    pub text: String,
}

impl FilterCondition {
    pub fn to_core(&self) -> CondSpec {
        CondSpec {
            mode: if self.mode.eq_ignore_ascii_case("exclude") {
                CondMode::Exclude
            } else {
                CondMode::Include
            },
            kind: if self.kind.eq_ignore_ascii_case("regex") {
                CondKind::Regex
            } else {
                CondKind::Literal
            },
            text: self.text.clone(),
        }
    }
}

/// A highlight span in UTF-16 code units within a line (front-end `String.slice`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cu16RangeJson {
    pub cu16_start: u32,
    pub cu16_len: u32,
}

impl From<Cu16Range> for Cu16RangeJson {
    fn from(r: Cu16Range) -> Self {
        Cu16RangeJson { cu16_start: r.start, cu16_len: r.len }
    }
}

/// One kept line + its include-match highlight ranges, batched (`on_batch`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineHit {
    pub line: u64,
    pub ranges: Vec<Cu16RangeJson>,
}

/// Terminal `filter_run` tally (`on_done`). `truncated` is set when range output
/// was capped at `HIT_RANGE_CAP` (later kept lines carry empty `ranges`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterStats {
    pub kept: u64,
    pub scanned: u64,
    pub truncated: bool,
}

/// One requested line's decoded text, keyed by its original 0-based index.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedText {
    pub index: u32,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_bytes: Option<u64>,
}

/// Payload of `doc_lines_at` (`on_data`) — a sparse subset of line texts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineContentPayload {
    pub lines: Vec<IndexedText>,
    pub invalid_count: u64,
}

// ---- M3 timeline + export DTOs (spec §3 / §9). camelCase to match ipc.ts ------

/// Timeline constraint for `filter_run`/`export_lines`: a regex with a named
/// group `ts` + a built-in format (`iso`/`epoch_s`/`epoch_ms`) + optional
/// `[from,to]` bound strings parsed by that format, and whether lines whose `ts`
/// is absent survive the window.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeSpecJson {
    pub extract_pattern: String,
    pub format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    pub keep_when_no_ts: bool,
}

impl TimeSpecJson {
    pub fn to_core(&self) -> TimeSpec {
        TimeSpec {
            extract: self.extract_pattern.clone(),
            format: match self.format.as_str() {
                "clock" => TimeFormat::Clock,
                "epoch_s" => TimeFormat::EpochSec,
                "epoch_ms" => TimeFormat::EpochMillis,
                _ => TimeFormat::Iso,
            },
            from: self.from.clone(),
            to: self.to.clone(),
            keep_when_no_ts: self.keep_when_no_ts,
        }
    }
}

/// Throttled export progress (`on_progress`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    pub request_id: u64,
    pub scanned: u64,
    pub written: u64,
    pub bytes: u64,
    pub total: u64,
}

/// Terminal `export_lines` tally (`on_done`), mirroring core `ExportStats`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportStatsJson {
    pub written: u64,
    pub scanned: u64,
    pub cancelled: bool,
    pub errored: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_message: Option<String>,
}

impl From<CoreExportStats> for ExportStatsJson {
    fn from(s: CoreExportStats) -> Self {
        ExportStatsJson {
            written: s.written,
            scanned: s.scanned,
            cancelled: s.cancelled,
            errored: s.errored,
            output_message: None,
        }
    }
}

pub(crate) fn signal_value_json((position, (dbc_index, s)): (usize, (usize, SignalValue))) -> SignalValueJson {
    let (float_type, raw_float) = s.float_info().unzip();
    SignalValueJson {
        dbc_index: (position != dbc_index).then_some(dbc_index),
        float_type: float_type.map(str::to_owned),
        raw_float,
        raw_exact: s.raw_exact(),
        enum_code: s.float_enum_code().map(RawLimit),
        enum_missing: s.enum_missing,
        name: s.name,
        raw: s.raw,
        physical: s.physical,
        enum_text: s.enum_text,
        unit: s.unit,
    }
}

/// Suppress a single rounding step at six decimal places (ns for ms values).
/// A scaled timestamp such as 1.001 * 1000 must match an inclusive 1001 ms
/// filter. Keep sub-nanosecond data and large values with coarser spacing.
pub(crate) fn tidy_can_decimal(v: f64) -> f64 {
    let rounded = (v * 1e6).round() / 1e6;
    if rounded != 0.0 && v.abs() < 1e9 && v.to_bits().abs_diff(rounded.to_bits()) <= 1 {
        rounded
    } else {
        v
    }
}

/// Build the wire frame: hex id, ms timestamp, uppercase payload hex, and — when
/// a DBC message matches by id — its decoded signals. Never panics; a frame with
/// no matching message just carries its raw hex (`signals: []`, `msg_name: None`).
pub fn frame_json(f: &Frame, db: Option<&Database>) -> FrameJson {
    frame_json_with_message(f, db.and_then(|d| d.message_for(f)))
}

pub fn frame_json_with_message(f: &Frame, matched: Option<&Message>) -> FrameJson {
    let data_hex = f.data_hex();
    let (msg_name, signals) = match matched {
        Some(m) => (
            Some(m.name.clone()),
            indexed_signals(m, f.payload()).enumerate().map(signal_value_json).collect(),
        ),
        None => (None, Vec::new()),
    };
    FrameJson {
        line_number: f.line_number,
        timestamp_ms: f.timestamp.map(|s| tidy_can_decimal(s * 1000.0)).filter(|ms| ms.is_finite()),
        channel: f.channel,
        can_id: f.can_id,
        can_id_hex: format!("0x{:X}", f.can_id),
        dlc: f.dlc,
        data_hex,
        is_extended: f.flags.is_extended,
        is_remote: f.flags.is_remote,
        is_fd: f.flags.is_fd,
        brs: f.flags.is_fd.then_some(f.flags.brs),
        esi: f.flags.is_fd.then_some(f.flags.esi),
        error_frame: f.flags.is_error_frame,
        msg_name,
        signals,
    }
}

#[cfg(test)]
mod blf_stats_tests {
    use super::*;

    #[test]
    fn blf_stats_camel_case() {
        let ok = serde_json::to_value(BlfStatsJson {
            cancelled: false,
            decoded: 12,
            skipped: 3,
            error: None,
        })
        .unwrap();
        assert_eq!(ok["decoded"], 12);
        assert_eq!(ok["skipped"], 3);
        assert!(ok["error"].is_null());

        let bad = serde_json::to_value(BlfStatsJson {
            cancelled: false,
            decoded: 1,
            skipped: 0,
            error: Some("blf: bad".into()),
        })
        .unwrap();
        assert_eq!(bad["error"], "blf: bad");
    }
}

#[cfg(test)]
mod can_tests {
    use super::*;
    use lumelog_can::frame::FrameFlags;

    fn sample_db() -> Database {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../crates/lumelog-can/tests/data/sample.dbc"
        );
        let src = std::fs::read_to_string(path).unwrap();
        // sample.dbc has a deliberately broken SG_ line, so strict `parse`
        // errors — the lenient path yields the good messages + a warning.
        lumelog_can::dbc::parse_lenient(&src).database
    }

    fn frame(can_id: u32, data: [u8; 64], dlc: u8, ts: Option<f64>, flags: FrameFlags) -> Frame {
        Frame {
            line_number: 3,
            timestamp: ts,
            channel: 1,
            can_id,
            dlc,
            data,
            flags,
        }
    }

    #[test]
    fn frame_json_maps_fields() {
        let mut data = [0u8; 64];
        for (i, b) in [0xDEu8, 0xAD, 0xBE, 0xEF, 0x12, 0x34, 0x56, 0x78]
            .iter()
            .enumerate()
        {
            data[i] = *b;
        }
        let f = frame(0x1A0, data, 8, Some(1.5), FrameFlags::default());
        let j = frame_json(&f, None);
        assert_eq!(j.can_id_hex, "0x1A0");
        assert_eq!(j.data_hex, "DEADBEEF12345678");
        assert_eq!(j.timestamp_ms, Some(1500.0));
        assert!(j.signals.is_empty());
        assert_eq!(j.msg_name, None);
    }

    #[test]
    fn wire_time_preserves_inclusive_ms_limits_without_erasing_small_measurements() {
        let at = |s| frame_json(&frame(1, [0; 64], 0, Some(s), FrameFlags::default()), None);
        for i in -50_000..=50_000 {
            let ms = f64::from(i);
            assert_eq!(at(ms / 1000.0).timestamp_ms, Some(ms));
        }
        for s in [1e-15, -5.02e-10, 0.0010000000001, 1_738_964_104.123_456] {
            assert_eq!(at(s).timestamp_ms, Some(s * 1000.0));
        }
    }

    #[test]
    fn frame_json_exposes_fd_status_bits_only_for_fd_frames() {
        let flags = FrameFlags { is_fd: true, brs: true, ..Default::default() };
        let fd = frame_json(&frame(1, [0; 64], 0, Some(f64::MAX), flags), None);
        assert_eq!(fd.timestamp_ms, None);
        let json = serde_json::to_value(fd).unwrap();
        assert_eq!(json["brs"], true);
        assert_eq!(json["esi"], false);
        let classic = frame_json(&frame(1, [0; 64], 0, None, FrameFlags::default()), None);
        let json = serde_json::to_value(classic).unwrap();
        assert!(json.get("brs").is_none() && json.get("esi").is_none());
    }

    #[test]
    fn multiplexed_rows_preserve_definition_indices_only_where_they_differ() {
        let db = lumelog_can::dbc::parse(concat!(
            "BO_ 1 Dual: 2 ECU\n",
            " SG_ Mode M : 0|8@1+ (1,0) [0|255] \"\" R\n",
            " SG_ Speed m0 : 8|8@1+ (1,0) [0|255] \"\" R\n",
            " SG_ Speed m1 : 8|8@1+ (2,0) [0|510] \"\" R\n"
        ))
        .unwrap();
        let mut data = [0; 64];
        for mode in 0..2 {
            data[0] = mode;
            let decoded = frame_json(&frame(1, data, 2, None, FrameFlags::default()), Some(&db));
            let row = serde_json::to_value(decoded).unwrap();
            let v = &row["signals"];
            assert_eq!(v.as_array().unwrap().len(), 2);
            assert!(v[0].get("dbcIndex").is_none());
            if mode == 0 {
                assert!(v[1].get("dbcIndex").is_none());
            } else {
                assert_eq!(v[1]["dbcIndex"], 2);
            }
        }
    }

    #[test]
    fn frame_json_decodes_signals_when_matched() {
        let db = sample_db();
        let mut data = [0u8; 64];
        // EngineData id 291: EngineSpeed 16@0 Intel factor .125, CoolantTemp 8@16 signed -40
        data[0] = 0x00;
        data[1] = 0x10; // EngineSpeed raw = 0x1000 = 4096 -> phys 512.0
        data[2] = 90; // CoolantTemp raw = 90 -> phys 50.0, VAL_ 90 -> "Normal"
        let f = frame(291, data, 8, None, FrameFlags::default());
        let j = frame_json(&f, Some(&db));
        assert_eq!(j.msg_name.as_deref(), Some("EngineData"));
        let speed = j.signals.iter().find(|s| s.name == "EngineSpeed").unwrap();
        assert_eq!(speed.raw, 4096);
        assert!((speed.physical - 512.0).abs() < 1e-9);
        let temp = j.signals.iter().find(|s| s.name == "CoolantTemp").unwrap();
        assert!((temp.physical - 50.0).abs() < 1e-9);
        assert_eq!(temp.enum_text.as_deref(), Some("Normal"));
        assert_eq!(temp.unit, "degC");
    }

    #[test]
    fn ipc_and_jsonl_keep_unsigned_raw_and_exact_display_text_without_bloating_small_values() {
        let db = lumelog_can::dbc::parse(include_str!(
            "../../../crates/lumelog-can/tests/data/integers.dbc"
        )).unwrap();
        let row = frame_json(&frame(291, [255; 64], 8, None, FrameFlags::default()), Some(&db));
        let wire = serde_json::to_value(&row).unwrap();
        let signals = &wire["signals"];
        assert_eq!(signals[0]["raw"].as_u64(), Some(u64::MAX));
        assert_eq!(signals[0]["rawExact"], u64::MAX.to_string());
        assert_eq!(signals[0]["enumText"], "Maximum");
        assert_eq!(signals[1]["raw"], -1);
        assert!(signals[1].get("rawExact").is_none());
        assert!(signals[3]["physical"].is_null());
        let line = crate::can_export::jsonl_line(&row);
        assert!(line.contains(r#""raw":18446744073709551615,"#));
        assert!(line.contains(r#""rawExact":"18446744073709551615""#));
    }

    #[test]
    fn remote_and_error_frames_never_decode_padding_as_signals() {
        let db = sample_db();
        for flags in [
            FrameFlags { is_remote: true, ..Default::default() },
            FrameFlags { is_error_frame: true, ..Default::default() },
        ] {
            let j = frame_json(&frame(291, [0; 64], 8, None, flags), Some(&db));
            assert_eq!(j.dlc, 8);
            assert!(j.data_hex.is_empty());
            assert!(j.signals.is_empty());
        }
    }

    #[test]
    fn error_frame_has_no_signals_and_empty_data() {
        let flags = FrameFlags {
            is_error_frame: true,
            ..Default::default()
        };
        let f = frame(0, [0u8; 64], 0, None, flags);
        let j = frame_json(&f, None);
        assert!(j.data_hex.is_empty());
        assert!(j.signals.is_empty());
        assert!(j.error_frame);
    }

    #[test]
    fn from_can_codes_are_stable() {
        let cases = [
            (CanError::Io(std::io::Error::other("x")), "io"),
            (
                CanError::DbcSyntax {
                    line: 7,
                    context: "SG_ ...".into(),
                    kind: "bad SG_".into(),
                },
                "dbc_syntax",
            ),
            (CanError::BadRegex("r".into()), "bad_regex"),
            (CanError::RegexCompile("r".into()), "regex_compile"),
            (CanError::SourceFormat("s".into()), "source_format"),
        ];
        for (err, code) in cases {
            assert_eq!(IpcError::from_can(err).code, code);
        }
    }

    #[test]
    fn frame_json_serializes_camel_case() {
        let f = frame(0x100, [0u8; 64], 0, Some(2.0), FrameFlags::default());
        let v = serde_json::to_value(frame_json(&f, None)).unwrap();
        assert!(v.get("lineNumber").is_some());
        assert!(v.get("canIdHex").is_some());
        assert!(v.get("timestampMs").is_some());
        assert!(v.get("isRemote").is_some());
        assert!(v.get("errorFrame").is_some());
    }
}

#[cfg(test)]
mod filter_dto_tests {
    use super::*;

    #[test]
    fn filter_condition_deserializes_and_maps_to_core() {
        let c: FilterCondition =
            serde_json::from_str(r#"{"mode":"exclude","kind":"regex","text":"a"}"#).unwrap();
        let spec = c.to_core();
        assert_eq!(spec.mode, CondMode::Exclude);
        assert_eq!(spec.kind, CondKind::Regex);
        assert_eq!(spec.text, "a");
        // unknown strings degrade to include/literal, never error
        let u: FilterCondition =
            serde_json::from_str(r#"{"mode":"x","kind":"y","text":"z"}"#).unwrap();
        assert_eq!(u.to_core().mode, CondMode::Include);
        assert_eq!(u.to_core().kind, CondKind::Literal);
    }

    #[test]
    fn line_hit_serializes_camel_case() {
        let hit = LineHit {
            line: 5,
            ranges: vec![Cu16RangeJson { cu16_start: 3, cu16_len: 2 }],
        };
        let v = serde_json::to_value(&hit).unwrap();
        assert_eq!(v.get("line").unwrap(), 5);
        let r = &v["ranges"][0];
        assert_eq!(r.get("cu16Start").unwrap(), 3);
        assert_eq!(r.get("cu16Len").unwrap(), 2);
    }

    #[test]
    fn filter_stats_shape() {
        let v = serde_json::to_value(FilterStats {
            kept: 1,
            scanned: 2,
            truncated: true,
        })
        .unwrap();
        assert_eq!(v.get("kept").unwrap(), 1);
        assert_eq!(v.get("scanned").unwrap(), 2);
        assert_eq!(v.get("truncated").unwrap(), true);
    }

    #[test]
    fn cu16_range_from_core() {
        let j: Cu16RangeJson = Cu16Range { start: 7, len: 4 }.into();
        assert_eq!((j.cu16_start, j.cu16_len), (7, 4));
    }
}

#[cfg(test)]
mod timeline_export_dto_tests {
    use super::*;

    #[test]
    fn time_spec_maps_formats() {
        let mk = |f: &str| TimeSpecJson {
            extract_pattern: "(?<ts>x)".into(),
            format: f.into(),
            from: None,
            to: Some("5".into()),
            keep_when_no_ts: true,
        };
        assert_eq!(mk("clock").to_core().format, TimeFormat::Clock);
        assert_eq!(mk("epoch_ms").to_core().format, TimeFormat::EpochMillis);
        assert_eq!(mk("epoch_s").to_core().format, TimeFormat::EpochSec);
        assert_eq!(mk("iso").to_core().format, TimeFormat::Iso);
        assert_eq!(mk("garbage").to_core().format, TimeFormat::Iso, "unknown -> Iso");
        assert_eq!(mk("iso").to_core().to.as_deref(), Some("5"));
    }

    #[test]
    fn export_stats_json_camel_case() {
        let v = serde_json::to_value(ExportStatsJson {
            written: 1,
            scanned: 2,
            cancelled: true,
            errored: false,
            output_message: Some("部分结果".into()),
        })
        .unwrap();
        assert_eq!(v["outputMessage"], "部分结果");
        assert_eq!(v.get("written").unwrap(), 1);
        assert_eq!(v.get("scanned").unwrap(), 2);
        assert_eq!(v.get("cancelled").unwrap(), true);
        assert_eq!(v.get("errored").unwrap(), false);
    }

    #[test]
    fn export_stats_from_core_maps() {
        let j: ExportStatsJson = CoreExportStats {
            written: 3,
            scanned: 9,
            cancelled: false,
            errored: true,
        }
        .into();
        assert_eq!((j.written, j.scanned, j.cancelled, j.errored), (3, 9, false, true));
    }
}
