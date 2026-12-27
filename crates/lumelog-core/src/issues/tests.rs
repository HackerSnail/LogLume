use super::*;

fn analyze(lines: &[&str], grouping: Grouping) -> Report {
    let mut engine = Analyzer::new(Level::Warn, grouping, false);
    for (i, s) in lines.iter().enumerate() {
        engine.observe((i + 1) as u64, s, false, None);
    }
    engine.finish(500)
}

#[test]
fn honors_severity_and_counts_one_candidate_per_record() {
    for (line, level) in [
        ("[WARN] retry failed after timeout", Level::Warn),
        (
            "2026-04-30 12:30:11.0 [WARNING] connection refused",
            Level::Warn,
        ),
        (
            r#"{"level":"warn","message":"error while retrying"}"#,
            Level::Warn,
        ),
        ("ECU 过流警告", Level::Warn),
        ("🚗 报文超时", Level::Error),
        ("ERROR socket timed out", Level::Error),
        ("can0 BUS_OFF", Level::Error),
        ("java.lang.NullPointerException: bad", Level::Error),
        ("TypeError: x is undefined", Level::Error),
        ("CAN-FD CRC Error", Level::Error),
        ("[ERR] fault", Level::Error),
        ("[PANIC] abort", Level::Fatal),
        ("[2026-04-18T20:00:00Z] 致命错误", Level::Fatal),
        ("thread 'main' panicked at app.rs", Level::Fatal),
        ("critical: out of memory", Level::Fatal),
    ] {
        assert_eq!(classify(line).map(|c| c.level), Some(level), "{line}");
    }
    let got = analyze(
        &[
            "WARN retry failed",
            "PANIC error timeout",
            "[ERR] 错误 错误",
        ],
        Grouping::Message,
    );
    assert_eq!(got.counts.matched(), 3);
    assert_eq!(
        got.groups.iter().map(|g| g.level).collect::<Vec<_>>(),
        [Level::Fatal, Level::Error, Level::Warn]
    );
}

#[test]
fn does_not_flag_ordinary_substrings_settings_or_zero_status() {
    for line in [
        "total bytes 0",
        "after failover",
        "error_count=1",
        "timeout=5000",
        "NO ERROR",
        "no fault",
        "terror",
        "无异常",
        "未超时",
        "error=0",
        "err: OK",
        "WARNING: false",
        r#"{"error":null,"timeout":1000}"#,
        "defaultValue",
        "warningThreshold",
        "without error",
    ] {
        assert!(classify(line).is_none(), "{line}");
    }
    assert!(classify("timeout=5000 but failed to read").is_some());
    assert!(classify("error=0x17").is_some());
}

#[test]
fn ignores_prefixes_not_error_codes_and_can_identifiers() {
    let rows = [
        "2026-12-22 06:00:00.125 ERROR can0 0x18FF01 DTC=P0123",
        "[06:00:01,222] ERROR can0 0x18FF01 DTC=P0123",
        "2026-12-22T06:00:02+08:00 ERROR can0 0x18FF01 DTC=P0123",
        "1735570998123 ERROR can0 0x18FF02 DTC=P0123",
        "1735570999.9 ERROR can0 0x18FF01 DTC=P0124",
        "(06:00:06) ERROR can0 0x18FF01 DTC=P0123",
    ];
    let report = analyze(&rows, Grouping::Message);
    assert_eq!(report.tracked, 3);
    let g = &report.groups[0];
    assert_eq!(g.examples, [1, 2, 3, 6]);
    assert_eq!(g.count, 4);
    assert_eq!(g.first_time, "2026-12-22 06:00:00.125");
    assert_eq!(g.last_time, "06:00:06");
    assert_eq!(analyze(&rows, Grouping::Exact).tracked, 6);
    assert_eq!(analyze(&rows, Grouping::Fold).tracked, 3);
}

#[test]
fn folded_grouping_only_coalesces_named_volatile_fields() {
    let rows = [
        "WARN seq=1 tid=92 req_id=aba1c2d3 duration=1.3ms code=500",
        "WARN seq=2 tid=12 req_id=bba1c2d3 duration=482ms code=500",
        "WARN seq=3 tid=01 req_id=99367642 duration=752ms code=404",
        "WARN seq=4 tid=03 req_id=11111111 duration=5s code=500",
    ];
    let report = analyze(&rows, Grouping::Fold);
    assert_eq!(report.tracked, 3);
    assert_eq!(report.groups[0].examples, [1, 2]);
    assert_eq!(analyze(&rows, Grouping::Message).tracked, 4);
}

#[test]
fn bounded_index_keeps_counting_known_keys_and_discloses_every_skipped_line() {
    let mut analyzer = Analyzer::new(Level::Warn, Grouping::Message, false);
    analyzer.limit = 1;
    analyzer.budget = 10;
    analyzer.observe(1, "error first long", false, None);
    for n in 2..=100 {
        analyzer.observe(
            n,
            if n % 2 == 0 { "WARN a" } else { "ERROR x" },
            n == 5,
            None,
        );
    }
    let report = analyzer.finish(20);
    assert_eq!(report.counts.matched(), 100);
    assert_eq!(report.counts.invalid_lines, 1);
    assert_eq!(report.counts.ungrouped, 50);
    assert_eq!(report.counts.first_ungrouped, Some(1));
    assert_eq!(report.groups[0].count, 50);
    assert_eq!(report.groups[0].examples, [2, 4, 6, 8, 10, 12, 14, 100]);
    assert_eq!(report.groups[0].last, 100);
}

#[test]
fn different_long_messages_do_not_merge_when_their_examples_match() {
    let base = format!("🚗{} WARN {}", "中".repeat(1000), "x".repeat(2000));
    let long = format!("{} ERROR", "x".repeat(MAX_KEY_BYTES));
    let r = analyze(
        &[&format!("{base}A"), &format!("{base}B"), &long],
        Grouping::Message,
    );
    assert_eq!(r.tracked, 2);
    assert_eq!(r.groups[0].sample, r.groups[1].sample);
    assert!(r.groups[0].sample.contains("WARN"));
    assert!(r.groups[0].clipped);
    assert_eq!(r.groups[0].column, 1004);
    assert_eq!(r.counts.ungrouped, 1);
    assert_eq!(r.counts.first_ungrouped, Some(3));
}

#[test]
fn csv_protects_formula_like_lines_and_preserves_json_source_text() {
    let line = "=cmd,\"x\" ERROR";
    let r = analyze(&[line], Grouping::Message);
    let mut out = Vec::new();
    r.write_csv(&mut out).unwrap();
    let csv = String::from_utf8(out).unwrap();
    assert!(csv.contains("\"'=cmd,\"\"x\"\" ERROR\""));
    assert_eq!(r.groups[0].sample, line);
}
