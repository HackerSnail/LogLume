use lumelog_can::frame::{Frame, FrameFlags};
use lumelog_can::timing::{FrameKind, Issue, Limits, SeriesKey, Timing};
use std::io::Write;
use std::process::{Command, Output, Stdio};

fn frame(line: u64, time: Option<f64>) -> Frame {
    Frame {
        line_number: line,
        timestamp: time,
        channel: 0,
        can_id: 0x123,
        dlc: 1,
        data: [0; 64],
        flags: FrameFlags::default(),
    }
}

#[test]
fn intervals_do_not_bridge_gaps_or_clock_resets_and_boundaries_are_inclusive() {
    let mut t = Timing::new(Limits {
        min_us: Some(9_000),
        max_us: Some(11_000),
    });
    let base = 1_780_000_000.0;
    let inputs = [
        Some(0),
        Some(9),
        Some(20),
        None,
        Some(500),
        Some(508),
        Some(520),
        Some(510),
        Some(520),
        Some(520),
    ];
    let mut events = Vec::new();
    for (i, ms) in inputs.into_iter().enumerate() {
        let mut f = frame(i as u64 + 1, ms.map(|n| base + n as f64 / 1000.));
        f.dlc = if i < 5 { 1 } else { 2 };
        if let Some(e) = t.push(&f) {
            events.push((e.issue, e.previous_line, e.line, e.delta_us));
        }
    }
    assert_eq!(
        events,
        vec![
            (Issue::NoTimestamp, Some(3), 4, None),
            (Issue::TooShort, Some(5), 6, Some(8000)),
            (Issue::TooLong, Some(6), 7, Some(12000)),
            (Issue::Reversal, Some(7), 8, Some(-10000)),
            (Issue::TooShort, Some(9), 10, Some(0)),
        ]
    );
    let series = t.groups().values().next().unwrap();
    assert_eq!(series.frames, 10);
    assert_eq!(series.intervals, 6);
    assert_eq!(series.shortest.unwrap().line, 10);
    assert_eq!(series.longest.unwrap().line, 7);
    assert_eq!(series.mean_us(), Some(50000.0 / 6.0));
    assert_eq!(series.zeros, 1);
    assert_eq!(series.dlc_changes, 1);
    assert_eq!(t.issues(), 5);
}

#[test]
fn interleaved_channels_kinds_and_identifiers_never_cross() {
    let original = frame(1, Some(2.));
    let mut t = Timing::default();
    let mut rows = vec![original.clone(); 7];
    rows[1].flags.is_fd = true;
    rows[2].flags.is_extended = true;
    rows[3].flags.is_remote = true;
    rows[4].flags.is_error_frame = true;
    rows[5].channel = 1;
    rows[6].can_id = 0x124;
    for (i, row) in rows.iter_mut().enumerate() {
        row.line_number += i as u64;
        assert_eq!(t.push(row), None);
    }
    assert_eq!(t.groups().len(), 7);
    assert!(t.groups().values().all(|s| s.mean_us().is_none()));
    assert!(t.groups().keys().any(|s| s.kind == FrameKind::Error));
    t.push(&frame(8, Some(2.000_010)));
    t.push(&frame(9, Some(2.000_020)));
    let series = &t.groups()[&SeriesKey::from(&original)];
    assert_eq!(series.mean_us(), Some(10.0));
    let first = series.longest.unwrap();
    assert_eq!((first.previous_line, first.line), (1, 8));
    assert_eq!(t.frames(), 9);
    assert_eq!(t.issues(), 0);
}

#[test]
fn invalid_timestamps_are_missing_and_very_large_spans_cannot_wrap() {
    let mut t = Timing::default();
    for (i, ts) in [f64::INFINITY, f64::NAN, 1e300].into_iter().enumerate() {
        let e = t.push(&frame(i as u64 + 1, Some(ts))).unwrap();
        assert_eq!(e.issue, Issue::NoTimestamp);
    }
    t.push(&frame(4, Some(-9e12)));
    t.push(&frame(5, Some(9e12)));
    let e = t.push(&frame(6, Some(-9e12))).unwrap();
    assert_eq!(e.delta_us, Some(-18_000_000_000_000_000_000));
    let series = t.groups().values().next().unwrap();
    assert_eq!(series.longest.unwrap().us, 18_000_000_000_000_000_000);
    assert_eq!(series.intervals, 1);
    assert_eq!(series.missing, 3);
}

fn run(format: &str, input: &[u8], args: &[&str]) -> Output {
    let mut process = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
        .args(["timing", "--log", "-", "--format", format])
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    process.stdin.take().unwrap().write_all(input).unwrap();
    process.wait_with_output().unwrap()
}

const BUS: &str = concat!(
    "(1.000) can0 123#42\n(1.000) can1 123#43\n(1.000) can0 00000123#43\n",
    "(1.010) can0 123#44\nnoise\n(1.035) can0 123#45\n(1.034) can0 123#46\n",
    "(1.050) can0 123##142\n(1.080) can0 123#R8\ncan0 123#00\n",
);

#[test]
fn triggers_exit_three_and_keeps_complete_counts_even_when_events_are_capped() {
    let o = run(
        "candump",
        BUS.as_bytes(),
        &[
            "--id",
            "0x123",
            "--channel",
            "0",
            "--kind",
            "classic",
            "--id-format",
            "standard",
            "--check",
            "--events",
            "1",
            "--max-us",
            "10000",
        ],
    );
    assert_eq!(o.status.code(), Some(3));
    let body = String::from_utf8(o.stdout).unwrap();
    let lines: Vec<_> = body.lines().collect();
    assert_eq!(lines.len(), 3, "{body}");
    assert!(lines[0].contains(r#""previous_line":4,"line":6,"delta_us":25000,"issue":"too_long""#));
    assert!(lines[1].contains(r#""max_previous_line":4,"max_line":6"#));
    assert!(lines[1].contains(r#""missing_time":1,"reversals":1"#));
    assert_eq!(
        lines[2],
        r#"{"type":"totals","decoded":9,"skipped":1,"selected":5,"groups":1,"intervals":2,"issues":3,"events":1}"#
    );
}

#[test]
fn csv_supports_both_summary_and_event_modes_and_empty_cells() {
    let o = run("candump", BUS.as_bytes(), &["--out", "csv"]);
    assert!(o.status.success());
    let body = String::from_utf8(o.stdout).unwrap();
    assert_eq!(body.lines().count(), 6, "{body}");
    for line in body.lines() {
        assert_eq!(line.split(',').count(), 19, "{line}");
    }
    assert!(body.contains("0,0x123,true,classic,1,0,,,,,,,,0,0,0,0,0,0\n"));
    let o = run(
        "candump",
        BUS.as_bytes(),
        &["--events", "all", "--out", "csv"],
    );
    let body = String::from_utf8(o.stdout).unwrap();
    assert_eq!(body.lines().count(), 3);
    assert!(body.contains("0,0x123,false,classic,6,7,-1000,reversal\n"));
    assert!(body.contains("0,0x123,false,classic,7,10,,missing_time\n"));
    assert!(String::from_utf8(o.stderr)
        .unwrap()
        .contains("issues=2 events=2"));
}

#[test]
fn asc_and_regex_use_the_shared_source_and_check_requires_a_measurable_interval() {
    let data = b"0.01 1 123 Rx d 1 00\n0.02 1 123 Rx d 1 42\n";
    let o = run(
        "asc",
        data,
        &[
            "--check", "--id", "291", "--min-us", "10000", "--max-us", "10000",
        ],
    );
    assert!(o.status.success());
    assert!(String::from_utf8(o.stdout)
        .unwrap()
        .contains(r#""intervals":1,"mean_us":10000.000"#));
    let o = run(
        "regex",
        b"0.010/123:00\n0.020/123:42\n",
        &["--regex", r"(?<ts>\S+)/(?<id>\w+):(?<data>\w+)", "--check"],
    );
    assert!(o.status.success());
    assert!(String::from_utf8(o.stdout)
        .unwrap()
        .contains(r#""intervals":1,"mean_us":10000.000"#));
    for extra in [
        vec!["--check", "--channel", "7"],
        vec!["--check", "--kind", "fd"],
    ] {
        assert_eq!(
            run("candump", BUS.as_bytes(), &extra).status.code(),
            Some(3)
        );
    }
}

#[test]
fn usage_errors_are_distinct_from_anomalies_and_io_failures() {
    for invalid in [
        &["--min-us", "123", "--max-us", "122"][..],
        &["--id", "0x20000000"],
        &["--min-us", "9000", "--min-us", "8000"],
        &["--channel", "256"],
        &["--events", "-1"],
        &["--max-us", "abc"],
        &["--kind", "bad"],
        &["--id-format", "unknown"],
        &["--min-us"],
        &["--out", "txt"],
    ] {
        let o = run("candump", b"", invalid);
        assert_eq!(o.status.code(), Some(2), "{invalid:?}");
        assert!(o.stdout.is_empty());
    }
    let o = run(
        "candump",
        b"(1) can0 123#42\n\xff\n",
        &["--check", "--events", "all"],
    );
    assert_eq!(o.status.code(), Some(1));
    assert!(o.stdout.is_empty());
    assert!(String::from_utf8(o.stderr).unwrap().contains("line 2"));
}
