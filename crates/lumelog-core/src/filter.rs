//! Multi-condition filtering over decoded record text. Include clauses may
//! require all or any matches. Exclusions, line and time bounds are always
//! enforced, including on optional context lines.

mod scan;
pub use scan::{ScanOptions, ScanStats, SelectedLine, MAX_CONTEXT};

use crate::error::CoreError;
use chrono::{DateTime, NaiveDateTime, NaiveTime, Timelike};
use regex::{Regex, RegexBuilder};
use std::borrow::Cow;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CondMode {
    Include,
    Exclude,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CondKind {
    Literal,
    Regex,
}

#[derive(Debug, Clone)]
pub struct CondSpec {
    pub mode: CondMode,
    pub kind: CondKind,
    pub text: String,
}

/// UTF-16 code units, ready for JavaScript String.slice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cu16Range {
    pub start: u32,
    pub len: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeFormat {
    Iso,
    Clock,
    EpochSec,
    EpochMillis,
}

impl TimeFormat {
    /// Common timestamps in device logs, optionally wrapped in brackets.
    pub fn default_extract(self) -> &'static str {
        match self {
            Self::Iso => {
                r"(?<ts>[0-9]{4}[-/][0-9]{2}[-/][0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.,][0-9]+)?(?:[Zz]|[+-][0-9]{2}:[0-9]{2})?)"
            }
            Self::Clock => r"(?<ts>[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.,][0-9]+)?)",
            Self::EpochSec | Self::EpochMillis => {
                r"(?<ts>[-+]?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?)"
            }
        }
    }
}

/// Extract timestamps with a named group "ts". Bounds are inclusive.
#[derive(Debug, Clone)]
pub struct TimeSpec {
    pub extract: String,
    pub format: TimeFormat,
    pub from: Option<String>,
    pub to: Option<String>,
    pub keep_when_no_ts: bool,
}

const SECOND: i128 = 1_000_000_000;

/// Scale a signed decimal number to nanoseconds without moving neighbouring
/// hardware samples onto the same f64 value. Reject NaN, infinity, overflow
/// and nonzero digits below nanosecond precision.
fn epoch_ns(s: &str, scale: u32) -> Option<i128> {
    let negative = s.starts_with('-');
    let s = s.strip_prefix(['-', '+']).unwrap_or(s);
    let (mantissa, power) = if let Some((m, e)) = s.split_once(['e', 'E']) {
        (m, e.parse::<i32>().ok()?)
    } else {
        (s, 0)
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if whole.is_empty() && fraction.is_empty() {
        return None;
    }
    let mut value = 0i128;
    for b in whole.bytes().chain(fraction.bytes()) {
        if !b.is_ascii_digit() {
            return None;
        }
        value = value.checked_mul(10)?.checked_add(i128::from(b - b'0'))?;
    }
    if value == 0 {
        return Some(0);
    }
    let places = power
        .checked_add(scale as i32)?
        .checked_sub(i32::try_from(fraction.len()).ok()?)?;
    let factor = 10i128.checked_pow(places.unsigned_abs())?;
    let ns = if places < 0 {
        if value % factor != 0 {
            return None;
        }
        value / factor
    } else {
        value.checked_mul(factor)?
    };
    Some(if negative { -ns } else { ns })
}

fn parse_time_ns(s: &str, format: TimeFormat) -> Option<i128> {
    let t = s.trim();
    match format {
        TimeFormat::EpochSec => epoch_ns(t, 9),
        TimeFormat::EpochMillis => epoch_ns(t, 6),
        TimeFormat::Clock | TimeFormat::Iso => {
            let t = if t.contains([',', '/']) {
                Cow::Owned(t.replace(',', ".").replace('/', "-"))
            } else {
                Cow::Borrowed(t)
            };
            if format == TimeFormat::Clock {
                let clock = NaiveTime::parse_from_str(&t, "%H:%M:%S%.f").ok()?;
                return Some(
                    i128::from(clock.num_seconds_from_midnight()) * SECOND
                        + i128::from(clock.nanosecond()),
                );
            }
            let instant = if let Ok(dt) = DateTime::parse_from_rfc3339(&t) {
                dt.to_utc()
            } else {
                ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"]
                    .iter()
                    .find_map(|pat| NaiveDateTime::parse_from_str(&t, pat).ok())?
                    .and_utc()
            };
            Some(
                i128::from(instant.timestamp()) * SECOND
                    + i128::from(instant.timestamp_subsec_nanos()),
            )
        }
    }
}

#[derive(Debug)]
struct CompiledTime {
    extract: Regex,
    format: TimeFormat,
    from: Option<i128>,
    to: Option<i128>,
    keep_when_no_ts: bool,
}

impl CompiledTime {
    fn build(t: TimeSpec) -> Result<Self, CoreError> {
        let extract = Regex::new(&t.extract)
            .map_err(|e| CoreError::InvalidPattern(format!("invalid time extract regex: {e}")))?;
        if !extract.capture_names().flatten().any(|n| n == "ts") {
            return Err(CoreError::InvalidPattern(
                "time extract regex must define a named group `ts`".to_string(),
            ));
        }
        let bound = |s: &str| {
            parse_time_ns(s, t.format)
                .ok_or_else(|| CoreError::InvalidPattern(format!("invalid timestamp: {s}")))
        };
        let from = t.from.as_deref().map(bound).transpose()?;
        let to = t.to.as_deref().map(bound).transpose()?;
        if t.format != TimeFormat::Clock && from.zip(to).is_some_and(|(a, b)| a > b) {
            return Err(CoreError::InvalidPattern(
                "start time is after end time".into(),
            ));
        }
        Ok(Self {
            extract,
            format: t.format,
            from,
            to,
            keep_when_no_ts: t.keep_when_no_ts,
        })
    }

    fn accepts(&self, text: &str) -> bool {
        let time = self
            .extract
            .captures(text)
            .and_then(|c| c.name("ts"))
            .and_then(|m| parse_time_ns(m.as_str(), self.format));
        let Some(t) = time else {
            return self.keep_when_no_ts;
        };
        // A clock-only interval such as 23:55–00:10 crosses midnight.
        if let (Some(a), Some(b)) = (self.from, self.to) {
            if a > b {
                return t >= a || t <= b;
            }
        }
        self.from.is_none_or(|f| t >= f) && self.to.is_none_or(|to| t <= to)
    }
}

#[derive(Debug)]
pub struct LineFilter {
    includes: Vec<Regex>,
    excludes: Vec<Regex>,
    any: bool,
    time: Option<CompiledTime>,
    line_range: Option<(u64, u64)>,
    /// Maximum literal length (in characters) when chunked matching is exact.
    literal_width: Option<usize>,
}

#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Exclude,
    Context,
    Hit,
}

impl LineFilter {
    /// One-based inclusive line range. All include conditions must match by
    /// default. Call with_any(true) to combine include conditions with OR.
    pub fn build(
        specs: Vec<CondSpec>,
        case_sensitive: bool,
        time: Option<TimeSpec>,
        line_range: Option<(u64, u64)>,
    ) -> Result<LineFilter, CoreError> {
        if line_range.is_some_and(|(a, b)| a == 0 || a > b) {
            return Err(CoreError::InvalidPattern("invalid line range".into()));
        }
        let mut literal_width = time.is_none().then_some(0usize);
        let mut includes = Vec::new();
        let mut excludes = Vec::new();
        for (i, spec) in specs.into_iter().enumerate() {
            if spec.text.is_empty() {
                return Err(CoreError::InvalidPattern("empty filter condition".into()));
            }
            let pattern = match spec.kind {
                CondKind::Literal => {
                    literal_width = literal_width.map(|w| w.max(spec.text.chars().count()));
                    regex::escape(&spec.text)
                }
                CondKind::Regex => {
                    literal_width = None;
                    spec.text
                }
            };
            let re = RegexBuilder::new(&pattern)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| CoreError::InvalidPattern(format!("condition {}: {e}", i + 1)))?;
            match spec.mode {
                CondMode::Include => includes.push(re),
                CondMode::Exclude => excludes.push(re),
            }
        }
        let time = time.map(CompiledTime::build).transpose()?;
        Ok(LineFilter {
            includes,
            excludes,
            any: false,
            time,
            line_range,
            literal_width,
        })
    }

    pub fn with_any(mut self, any: bool) -> Self {
        self.any = any;
        self
    }

    pub fn has_conditions(&self) -> bool {
        !self.includes.is_empty()
            || !self.excludes.is_empty()
            || self.time.is_some()
            || self.line_range.is_some()
    }

    fn in_range(&self, line: u64) -> bool {
        self.line_range
            .is_none_or(|(start, end)| line >= start - 1 && line < end)
    }

    fn classify(&self, line: u64, text: &str) -> Decision {
        if !self.in_range(line) || self.excludes.iter().any(|re| re.is_match(text)) {
            return Decision::Exclude;
        }
        let hit = self.includes.is_empty()
            || if self.any {
                self.includes.iter().any(|re| re.is_match(text))
            } else {
                self.includes.iter().all(|re| re.is_match(text))
            };
        if self.time.as_ref().is_some_and(|t| !t.accepts(text)) {
            return Decision::Exclude;
        }
        if hit {
            Decision::Hit
        } else {
            Decision::Context
        }
    }

    /// Collect byte ranges first. Sorting lets us merge overlaps and count
    /// UTF-16 code units in a single forward pass, even on a dense line.
    fn highlights(&self, text: &str, limit: usize) -> (Vec<Cu16Range>, bool) {
        if limit == 0 {
            return (Vec::new(), !self.includes.is_empty());
        }
        let mut spans = Vec::new();
        let mut truncated = false;
        // Bound work for zero-width regexes too. They select a record but
        // never create a visible range.
        let mut visited = 0usize;
        'outer: for re in &self.includes {
            for m in re.find_iter(text) {
                if visited >= limit.saturating_mul(2) {
                    truncated = true;
                    break 'outer;
                }
                visited += 1;
                if m.is_empty() {
                    continue;
                }
                if spans.len() == limit {
                    truncated = true;
                    break 'outer;
                }
                spans.push((m.start(), m.end()));
            }
        }
        spans.sort_unstable();
        let mut ranges: Vec<Cu16Range> = Vec::with_capacity(spans.len());
        let mut byte = 0;
        let mut pos = 0u32;
        for (start, end) in spans {
            if end <= byte {
                continue;
            }
            if start < byte {
                let extra = text[byte..end].encode_utf16().count() as u32;
                ranges.last_mut().unwrap().len += extra;
                pos += extra;
            } else {
                pos += text[byte..start].encode_utf16().count() as u32;
                let len = text[start..end].encode_utf16().count() as u32;
                ranges.push(Cu16Range { start: pos, len });
                pos += len;
            }
            byte = end;
        }
        (ranges, truncated)
    }

    /// Match without computing any highlight spans (exports and counts).
    pub fn matches(&self, line_no: u64, text: &str) -> bool {
        self.classify(line_no, text) == Decision::Hit
    }

    pub fn keep(&self, line_no: u64, line_text: &str) -> Option<Vec<Cu16Range>> {
        self.matches(line_no, line_text)
            .then(|| self.highlights(line_text, usize::MAX).0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inc(kind: CondKind, text: &str) -> CondSpec {
        CondSpec {
            mode: CondMode::Include,
            kind,
            text: text.to_string(),
        }
    }
    fn exc(text: &str) -> CondSpec {
        CondSpec {
            mode: CondMode::Exclude,
            kind: CondKind::Literal,
            text: text.to_string(),
        }
    }
    fn b(specs: Vec<CondSpec>, case: bool) -> LineFilter {
        LineFilter::build(specs, case, None, None).unwrap()
    }
    fn iso(from: Option<&str>, to: Option<&str>, keep: bool) -> TimeSpec {
        TimeSpec {
            extract: r"(?<ts>\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})".to_string(),
            format: TimeFormat::Iso,
            from: from.map(|s| s.to_string()),
            to: to.map(|s| s.to_string()),
            keep_when_no_ts: keep,
        }
    }

    #[test]
    fn literal_include_keeps_matching_lines() {
        let lf = b(vec![inc(CondKind::Literal, "错误")], true);
        assert_eq!(
            lf.keep(0, "系统 错误 记录"),
            Some(vec![Cu16Range { start: 3, len: 2 }])
        );
        assert_eq!(lf.keep(0, "正常 心跳"), None);
    }

    #[test]
    fn and_semantics_all_includes_required() {
        let lf = b(
            vec![inc(CondKind::Literal, "a"), inc(CondKind::Literal, "b")],
            true,
        );
        assert_eq!(lf.keep(0, "only a here"), None, "missing b -> excluded");
        assert_eq!(lf.keep(0, "b then a").expect("both present").len(), 2);
    }

    #[test]
    fn exclude_vetoes() {
        let lf = b(vec![inc(CondKind::Literal, "keep"), exc("drop")], true);
        assert_eq!(lf.keep(0, "keep drop"), None);
        assert!(lf.keep(0, "keep ok").is_some());
    }

    #[test]
    fn empty_include_only_exclude_vacuous_true() {
        let lf = b(vec![exc("x")], true);
        assert_eq!(lf.keep(0, "abc"), Some(vec![]));
        assert_eq!(lf.keep(0, "x ray"), None);
    }

    #[test]
    fn regex_case_insensitive() {
        let ci = b(vec![inc(CondKind::Regex, "Error")], false);
        assert!(ci.keep(0, "an error here").is_some());
        let cs = b(vec![inc(CondKind::Regex, "Error")], true);
        assert_eq!(
            cs.keep(0, "an error here"),
            None,
            "case-sensitive misses lowercase"
        );
        assert!(cs.keep(0, "Error").is_some());
    }

    #[test]
    fn literal_metachar_is_literal() {
        let lf = b(vec![inc(CondKind::Literal, "(a")], true);
        assert!(lf.keep(0, "has (a inside").is_some());
        assert_eq!(lf.keep(0, "regex a would match if not escaped"), None);
    }

    #[test]
    fn utf16_offsets_for_multibyte() {
        let lf = b(vec![inc(CondKind::Literal, "\u{1F600}")], true);
        assert_eq!(
            lf.keep(0, "错误 \u{1F600}x").unwrap(),
            vec![Cu16Range { start: 3, len: 2 }]
        );
    }

    #[test]
    fn empty_pattern_rejected() {
        let err =
            LineFilter::build(vec![inc(CondKind::Literal, "")], true, None, None).unwrap_err();
        assert!(matches!(err, CoreError::InvalidPattern(_)), "{err:?}");
    }

    #[test]
    fn invalid_regex_rejected() {
        let err = LineFilter::build(vec![inc(CondKind::Regex, "(")], true, None, None).unwrap_err();
        assert!(matches!(err, CoreError::InvalidPattern(_)), "{err:?}");
    }

    #[test]
    fn has_conditions_false_when_empty() {
        let lf = LineFilter::build(vec![], true, None, None).unwrap();
        assert!(
            !lf.has_conditions(),
            "all-empty filter must be 'do not scan'"
        );
    }

    // ---- M3 increment 2: timeline + line-range axes ----

    #[test]
    fn line_range_keeps_only_within() {
        let lf =
            LineFilter::build(vec![inc(CondKind::Literal, "x")], true, None, Some((2, 3))).unwrap();
        assert!(lf.keep(0, "x").is_none(), "line 1 out of [2,3]");
        assert!(lf.keep(1, "x").is_some(), "line 2 in");
        assert!(lf.keep(2, "x").is_some(), "line 3 in");
        assert!(lf.keep(3, "x").is_none(), "line 4 out");
    }

    #[test]
    fn time_iso_window() {
        let lf = LineFilter::build(
            vec![],
            true,
            Some(iso(
                Some("2026-01-01 00:00:00"),
                Some("2026-01-02 00:00:00"),
                false,
            )),
            None,
        )
        .unwrap();
        assert!(lf.keep(0, "2026-01-01 06:00:00 ok").is_some());
        assert!(lf.keep(0, "2025-12-31 23:00:00").is_none());
    }

    #[test]
    fn time_epoch_seconds() {
        let t = TimeSpec {
            extract: r"(?<ts>\d+)".to_string(),
            format: TimeFormat::EpochSec,
            from: Some("1000".to_string()),
            to: None,
            keep_when_no_ts: false,
        };
        let lf = LineFilter::build(vec![], true, Some(t), None).unwrap();
        assert!(lf.keep(0, "t=1500 x").is_some(), "1.5e6 >= 1.0e6 ms");
        assert!(lf.keep(0, "t=500 x").is_none(), "5e5 < 1.0e6 ms");
    }

    #[test]
    fn keep_when_no_ts_flags() {
        let keep = LineFilter::build(vec![], true, Some(iso(None, None, true)), None).unwrap();
        let drop = LineFilter::build(vec![], true, Some(iso(None, None, false)), None).unwrap();
        assert_eq!(keep.keep(0, "no timestamp here"), Some(vec![]));
        assert_eq!(drop.keep(0, "no timestamp here"), None);
    }

    #[test]
    fn extract_missing_ts_group_errors() {
        let t = TimeSpec {
            extract: "(a)".to_string(),
            format: TimeFormat::Iso,
            from: None,
            to: None,
            keep_when_no_ts: false,
        };
        let err = LineFilter::build(vec![], true, Some(t), None).unwrap_err();
        assert!(matches!(err, CoreError::InvalidPattern(_)), "{err:?}");
    }

    #[test]
    fn iso_offset_and_fraction_equal() {
        let base = parse_time_ns("2026-01-01T00:00:00Z", TimeFormat::Iso);
        let with_offset = parse_time_ns("2026-01-01T08:00:00+08:00", TimeFormat::Iso);
        assert_eq!(base, with_offset, "+08:00 at 08:00 == 00:00Z instant");
        let frac = parse_time_ns("2026-01-01T00:00:00.500Z", TimeFormat::Iso);
        assert_eq!(frac, base.map(|v| v + 500_000_000), ".500 -> +500 ms");
        assert_eq!(
            parse_time_ns("2026-01-01 00:00:00", TimeFormat::Iso),
            base,
            "space form == T form, no offset treated as UTC"
        );
    }
}

#[cfg(test)]
mod query_tests {
    use super::*;

    #[test]
    fn precise_timestamps_support_microseconds_clock_rollover_and_signed_exponents() {
        assert_eq!(
            parse_time_ns("-0.001", TimeFormat::EpochMillis),
            Some(-1000)
        );
        assert_eq!(
            parse_time_ns("1.234e3", TimeFormat::EpochSec),
            Some(1234 * SECOND)
        );
        assert_eq!(parse_time_ns("1e100000", TimeFormat::EpochSec), None);
        assert_eq!(parse_time_ns("1.0000000001", TimeFormat::EpochSec), None);
        let t = parse_time_ns("2026-12-26T12:00:00.000000001Z", TimeFormat::Iso);
        assert_eq!(
            t,
            parse_time_ns("2026/12/26 12:00:00,000000001", TimeFormat::Iso)
        );
        let mut clock = epoch("23:59:59,998", "00:00:00.002");
        clock.format = TimeFormat::Clock;
        let f = LineFilter::build(vec![], true, Some(clock), None).unwrap();
        assert!(f.matches(0, "ts=23:59:59,999"));
        assert!(f.matches(1, "ts=00:00:00.002"));
        assert!(!f.matches(2, "ts=00:00:00.002000001"));
        assert!(!f.matches(3, "ts=12:00:00"));
    }

    #[test]
    fn any_includes_share_vetoes_and_merge_overlapping_highlights_in_utf16() {
        let specs = [
            ("故障🚗", CondMode::Include),
            ("🚗码", CondMode::Include),
            ("skip", CondMode::Exclude),
        ]
        .into_iter()
        .map(|(text, mode)| CondSpec {
            mode,
            kind: CondKind::Literal,
            text: text.into(),
        })
        .collect();
        let f = LineFilter::build(specs, false, None, Some((1, 5)))
            .unwrap()
            .with_any(true);
        assert!(f.matches(0, "🚗码"));
        assert!(f.matches(1, "故障🚗"));
        assert!(!f.matches(2, "故障🚗 SKIP"));
        assert!(!f.matches(5, "故障🚗码"));
        assert_eq!(
            f.keep(3, "🚗故障🚗码"),
            Some(vec![Cu16Range { start: 2, len: 5 }])
        );
    }

    #[test]
    fn dense_ranges_are_capped_before_counting_the_prefix() {
        let f = LineFilter::build(
            vec![CondSpec {
                mode: CondMode::Include,
                kind: CondKind::Literal,
                text: "测".into(),
            }],
            true,
            None,
            None,
        )
        .unwrap();
        let text = "🚗测".repeat(200_000);
        let (hits, truncated) = f.highlights(&text, 128);
        assert!(truncated);
        assert_eq!(hits.len(), 128);
        assert_eq!(hits[127], Cu16Range { start: 383, len: 1 });
    }

    fn epoch(from: &str, to: &str) -> TimeSpec {
        TimeSpec {
            extract: r"ts=(?<ts>\S+)".into(),
            format: TimeFormat::EpochSec,
            from: Some(from.into()),
            to: Some(to.into()),
            keep_when_no_ts: false,
        }
    }

    #[test]
    fn reject_invalid_bounds_and_do_not_match_nonfinite_log_timestamps() {
        for (from, to) in [("NaN", "2"), ("0", "+inf"), ("-Inf", "2"), ("3", "2")] {
            assert!(
                LineFilter::build(vec![], true, Some(epoch(from, to)), None).is_err(),
                "{from} … {to}"
            );
        }
        let f = LineFilter::build(vec![], true, Some(epoch("1", "2")), None).unwrap();
        assert!(f.keep(0, "ts=NaN").is_none());
        for pair in [(0, 1), (4, 3)] {
            assert!(LineFilter::build(vec![], true, None, Some(pair)).is_err());
        }
    }

    #[test]
    fn adjacent_nanosecond_samples_at_modern_epoch_are_distinct() {
        let f = LineFilter::build(
            vec![],
            true,
            Some(epoch("1798309999.000000002", "1798309999.000000003")),
            None,
        )
        .unwrap();
        assert!(f.keep(1, "ts=1798309999.000000001").is_none());
        assert!(f.keep(2, "ts=1798309999.000000002").is_some());
        assert!(f.keep(3, "ts=1798309999.000000003").is_some());
        assert!(f.keep(4, "ts=1798309999.000000004").is_none());
    }
}
