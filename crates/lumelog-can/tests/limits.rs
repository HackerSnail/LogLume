use lumelog_can::dbc::{parse, Database};
use lumelog_can::frame::{Frame, FrameFlags};
use lumelog_can::limits::{Bounds, Clock, Direction, Event, Options, Report, Scan};
use lumelog_can::timing::SeriesFilter;
use std::io::{self, Write};
use std::process::{Command, Output, Stdio};

const DBC: &str = include_str!("data/limits.dbc");

fn frame(line: u64, ms: Option<i64>, bytes: &[u8]) -> Frame {
    let mut data = [0; 64];
    data[..bytes.len()].copy_from_slice(bytes);
    Frame {
        line_number: line,
        timestamp: ms.map(|n| n as f64 / 1000.0),
        channel: 0,
        can_id: 0x123,
        dlc: bytes.len() as u8,
        data,
        flags: FrameFlags::default(),
    }
}

fn filter(id: u32) -> SeriesFilter {
    SeriesFilter {
        id_from: Some(id),
        id_to: Some(id),
        ..Default::default()
    }
}

fn scan(db: &Database, options: Options, frames: &[Frame]) -> (Report, Vec<Event>) {
    let mut check = Scan::new(db, options).unwrap();
    let mut events = Vec::new();
    let mut save = |e| {
        events.push(e);
        Ok(())
    };
    for f in frames {
        check.push(f, &mut save).unwrap();
    }
    let report = check.finish(&mut save).unwrap();
    assert_eq!(report.totals.events as usize, events.len());
    (report, events)
}

#[test]
fn physical_limits_split_at_the_boundaries_branches_short_frames_and_eof() {
    let db = parse(DBC).unwrap();
    let values: &[&[u8]] = &[
        &[0, 20],
        &[0, 40],
        &[0, 42],
        &[0, 50],
        &[0, 50],
        &[0, 8],
        &[1, 0xfb],
        &[0, 6],
        &[0],
        &[],
        &[0, 8],
        &[1, 4],
    ];
    let frames: Vec<_> = values
        .iter()
        .enumerate()
        .map(|(i, b)| frame(i as u64 + 1, Some(i as i64 * 10), b))
        .collect();
    let (r, e) = scan(&db, Options::default(), &frames);
    assert_eq!(r.totals.ignored_bounds, 2);
    assert_eq!(r.totals.definitions, 5);
    assert_eq!(r.totals.selected, 12);
    assert_eq!(r.series.len(), 2);
    let a = &r.series[0];
    let b = &r.series[1];
    assert_eq!(
        (a.readings, a.inactive, a.short, a.below, a.above),
        (8, 2, 2, 3, 3)
    );
    assert_eq!(
        (b.readings, b.inactive, b.short, b.below, b.above),
        (2, 9, 1, 1, 1)
    );
    assert_eq!((a.frames(), b.frames()), (12, 12));
    assert_eq!((a.events, b.events), (4, 2));
    assert_eq!((e[0].first_line, e[0].last_line, e[0].peak.line), (3, 5, 4));
    assert_eq!(
        (e[0].peak.raw, e[0].peak.value, e[0].excess()),
        (50, 15., Some(5.))
    );
    assert_eq!(e[0].span_us(), Some(20_000));
    assert_eq!(e[1].direction, Direction::Below);
    assert_eq!(e[2].peak.raw, -5);
    assert_eq!(e.last().unwrap().last_line, 12);
    assert_eq!(a.maximum.unwrap().line, 4);
    assert_eq!(a.minimum.unwrap().line, 8);
}

#[test]
fn clock_resets_gaps_and_unknown_duration_are_distinct_from_missing_readings() {
    let db = parse(DBC).unwrap();
    let times = [
        Some(0),
        Some(10),
        Some(21),
        Some(31),
        Some(30),
        None,
        Some(80),
        Some(90),
    ];
    let frames: Vec<_> = times
        .into_iter()
        .enumerate()
        .map(|(i, t)| frame(i as u64 + 1, t, &[0, 2]))
        .collect();
    let (r, e) = scan(&db, Options::default(), &frames);
    assert_eq!(
        (e.len(), e[0].clock, e[0].span_us()),
        (1, Clock::Missing, None)
    );
    assert_eq!((r.totals.unknown_span, r.totals.readings), (1, 8));
    let (_, e) = scan(&db, Options::default(), &frames[..5]);
    assert_eq!(e[0].clock, Clock::Reversed);
    let (r, e) = scan(
        &db,
        Options {
            min_span_us: Some(0),
            ..Default::default()
        },
        &frames,
    );
    assert!(e.is_empty());
    assert_eq!((r.totals.excluded, r.totals.excluded_frames), (1, 8));
    let (r, e) = scan(
        &db,
        Options {
            min_span_us: Some(10_000),
            max_gap_us: Some(10_000),
            min_frames: Some(2),
            ..Default::default()
        },
        &frames,
    );
    assert_eq!(r.totals.splits, 4);
    assert_eq!((r.totals.excluded, r.totals.excluded_frames), (2, 2));
    assert_eq!(
        e.iter().map(|e| e.first_line).collect::<Vec<_>>(),
        [1, 3, 7]
    );
    assert!(e.iter().all(|e| e.span_us() == Some(10_000)));
}

#[test]
fn separate_channels_fd_and_extended_format_rtr_and_errors_do_not_cross() {
    let db = parse(DBC).unwrap();
    let mut frames: Vec<_> = (1..=10).map(|i| frame(i, None, &[0, 50])).collect();
    frames[1].channel = 2;
    frames[2].flags.is_fd = true;
    frames[3].flags.is_extended = true;
    frames[4].flags.is_remote = true;
    frames[5].flags.is_error_frame = true;
    frames[6].can_id = 0x199;
    frames[7].can_id = 0x126;
    frames[8].flags.is_extended = true;
    frames[8].data[0] = 0xff;
    frames[8].data[1] = 0xc0;
    let (r, e) = scan(&db, Options::default(), &frames);
    assert_eq!(
        (r.totals.unmatched, r.totals.no_bounds, r.totals.selected),
        (1, 1, 6)
    );
    assert_eq!((r.series.len(), e.len()), (7, 5));
    assert_eq!((e[0].first_line, e[0].key.message), (4, 1));
    assert!(e
        .iter()
        .any(|e| e.first_line == 1 && e.last_line == 10 && e.frames == 2));
    assert!(e.iter().any(|e| e.peak.raw == -64 && e.key.series.extended));
}

#[test]
fn nonfinite_floats_break_runs_and_never_become_peaks() {
    let db = parse(DBC).unwrap();
    let frames: Vec<_> = [40f32, f32::NAN, f32::NEG_INFINITY, 32., -20.]
        .into_iter()
        .enumerate()
        .map(|(i, n)| Frame {
            can_id: 0x125,
            ..frame(i as u64 + 1, None, &n.to_le_bytes())
        })
        .collect();
    let (r, e) = scan(&db, Options::default(), &frames);
    assert_eq!(
        (r.totals.non_finite, r.totals.readings, r.totals.events),
        (2, 3, 3)
    );
    assert_eq!(e[0].peak.raw, 40f32.to_bits() as i128);
    assert_eq!(
        (e[0].peak.value, e[1].peak.value, e[2].peak.value),
        (15., 11., -15.)
    );
    assert!(r.totals.fails_check());
}

#[test]
fn custom_limits_replace_both_sides_require_one_definition_and_can_include_constants() {
    let db = parse(DBC).unwrap();
    let options = Options {
        filter: filter(0x123),
        bounds: Some(Bounds {
            lower: None,
            upper: Some(0.),
        }),
        signal: Some("RPM".into()),
        ..Default::default()
    };
    assert!(Scan::new(&db, options.clone()).is_err());
    let mut options = Options {
        position: Some(2),
        ..options
    };
    let frames = [
        frame(1, None, &[0, 6]),
        frame(2, None, &[0, 20]),
        frame(3, None, &[0, 22]),
    ];
    let (r, e) = scan(&db, options.clone(), &frames);
    assert_eq!(r.totals.readings, 3);
    assert_eq!(e.len(), 1);
    assert_eq!(e[0].first_line, 3);
    options.position = Some(1);
    options.signal = None;
    // Definition 1 exists under both standard and extended ID 0x123.
    assert!(Scan::new(&db, options.clone()).is_err());
    options.filter.extended = Some(false);
    let (r, e) = scan(&db, options, &frames);
    assert!(e.is_empty());
    assert!(!r.totals.fails_check());
}

#[test]
fn on_disk_write_errors_at_eof_and_in_the_middle_stop_the_report() {
    let db = parse(DBC).unwrap();
    let mut check = Scan::new(&db, Options::default()).unwrap();
    let mut fail = |_| Err(io::Error::other("full"));
    check.push(&frame(1, None, &[0, 5]), &mut fail).unwrap();
    assert!(check.finish(&mut fail).is_err());
    let mut check = Scan::new(&db, Options::default()).unwrap();
    check.push(&frame(1, None, &[0, 5]), &mut fail).unwrap();
    assert!(check.push(&frame(2, None, &[0, 25]), &mut fail).is_err());
}

fn cli(input: &[u8], args: &[&str]) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
        .args([
            "limits",
            "--log",
            "-",
            "--format",
            "candump",
            "--dbc",
            "tests/data/limits.dbc",
        ])
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    child.wait_with_output().unwrap()
}

#[test]
fn event_cap_does_not_change_coverage_or_exit_code_and_raw_is_exact() {
    let input = b"header\ncan0 124#FFFFFFFFFFFFFFFF\ncan0 124#01\ncan0 124#1F00000000000000\n";
    let out = cli(input, &["--events", "1", "--check"]);
    assert_eq!(out.status.code(), Some(3));
    let text = String::from_utf8(out.stdout).unwrap();
    assert_eq!(text.lines().count(), 3);
    assert!(text.contains(r#""peak_raw":"18446744073709551615""#));
    assert!(text.contains(r#""first_line":2,"peak_line":2,"last_line":2"#));
    assert!(text.contains(r#""decoded":3,"skipped":1,"selected":3"#));
    assert!(text.contains(r#""events":2,"shown":1"#));
    assert!(text.contains(r#""short":1"#));
    let out = cli(
        input,
        &[
            "--first",
            "4",
            "--last",
            "4",
            "--min-frames",
            "2",
            "--check",
            "--out",
            "csv",
        ],
    );
    assert!(out.status.success());
    assert!(String::from_utf8(out.stderr)
        .unwrap()
        .contains("events=0 shown=0 excluded=1 excluded_frames=1"));
    let out = cli(input, &["--events", "0", "--out", "csv", "--check"]);
    assert_eq!(out.status.code(), Some(3));
    assert_eq!(String::from_utf8(out.stdout).unwrap().lines().count(), 1);
}

#[test]
fn csv_selection_keeps_decimal_precision_and_quotes_commas() {
    let out = cli(
        b"(0.01) can0 123#0032\n(0.02) can0 123#002B\n(0.03) can1 123#0000\n",
        &[
            "--id",
            "0x123",
            "--channel",
            "0",
            "--signal-index",
            "2",
            "--signal",
            "RPM",
            "--upper",
            "10.5",
            "--min-span-us",
            "10000",
            "--events",
            "all",
            "--out",
            "csv",
        ],
    );
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let text = String::from_utf8(out.stdout).unwrap();
    assert_eq!(text.lines().count(), 2);
    assert!(text.contains(r#"Motor,2,RPM,"r,min",,10.5,1,10000,,above,1,1,2,2,15,50,4.5,10000,10000,20000,10000,valid"#),"{text}");
}

#[test]
fn bad_options_and_an_incomplete_source_cannot_succeed() {
    for args in [
        &["--signal-index", "1"][..],
        &["--id", "291", "--signal-index", "0"],
        &["--lower", "NaN"],
        &["--lower", "-1e-9000"],
        &["--first", "9", "--last", "2"],
        &["--min-frames", "0"],
        &["--signal", "notPresent"],
        &["--kind", "error"],
        &["--id", "0x123", "--signal", "RPM", "--upper", "100"],
        &["--max-gap-us", "-1"],
        &["--id", "291", "--signal", "Mode"],
        &["--check", "--check"],
        &["--events", "no"],
        &[
            "--signal-index",
            "2",
            "--id",
            "291",
            "--lower",
            "3",
            "--upper",
            "1",
        ],
    ] {
        let out = cli(b"", args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty());
    }
    let out = cli(b"can0 124#0000000000000000\n\xff\n", &["--check"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
    let out = cli(b"can0 124#01\n", &["--check"]);
    assert_eq!(out.status.code(), Some(3));
    let out = cli(b"can0 124#0000000000000000\n", &["--check"]);
    assert!(out.status.success());
}

#[test]
fn asc_and_regex_match_on_identical_timestamped_measurements() {
    let submit = |args: &[&str], content: &[u8]| {
        let mut proc = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
            .args([
                "limits",
                "--log",
                "-",
                "--dbc",
                "tests/data/limits.dbc",
                "--id",
                "291",
                "--signal-index",
                "2",
                "--events",
                "all",
                "--format",
            ])
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        proc.stdin.take().unwrap().write_all(content).unwrap();
        let out = proc.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    };
    let asc = submit(
        &["asc"],
        b"1.000 1 123 Rx d 2 00 32\n1.010 1 123 Rx d 2 00 40\n",
    );
    let regex = submit(
        &[
            "regex",
            "--regex",
            r"(?<ts_ms>\d+)/(?<channel>\d+):(?<id>\w+)=(?<data>\w+)",
        ],
        b"1000/1:123=0032\n1010/1:123=0040\n",
    );
    assert_eq!(asc, regex);
    assert!(asc.contains(r#""peak_raw":"64""#));
    assert!(asc.contains(r#""span_us":"10000""#));
}

#[test]
fn absent_and_multiple_selectors_cannot_produce_fabricated_values() {
    for selectors in [
        "",
        " SG_ A M : 0|8@1+ (1,0) [0|0] \"\" HIL\n SG_ B M : 0|8@1+ (1,0) [0|0] \"\" HIL\n",
    ] {
        let db = parse(&format!(
            "BO_ 291 Device: 8 ECU\n{selectors} SG_ V m1 : 8|8@1+ (1,0) [0|10] \"\" HIL\n"
        ))
        .unwrap();
        let (r, e) = scan(&db, Options::default(), &[frame(1, None, &[1, 50])]);
        assert!(e.is_empty());
        assert_eq!((r.totals.readings, r.totals.bad_selector), (0, 1));
        assert!(r.totals.fails_check());
    }
}

#[test]
fn malformed_dbc_requires_explicit_lenient_mode_and_reports_skipped_definitions() {
    let check = |lenient| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_lumelog-can"));
        cmd.args([
            "limits",
            "--log",
            "tests/data/candump_basic.log",
            "--format",
            "candump",
            "--dbc",
            "tests/data/sample.dbc",
        ]);
        if lenient {
            cmd.arg("--lenient");
        }
        cmd.output().unwrap()
    };
    let strict = check(false);
    assert_eq!(strict.status.code(), Some(1));
    assert!(strict.stdout.is_empty());
    let out = check(true);
    assert!(out.status.success());
    assert!(String::from_utf8(out.stderr)
        .unwrap()
        .contains("skipped 1 malformed"));
    assert!(String::from_utf8(out.stdout)
        .unwrap()
        .contains("\"type\":\"totals\""));
}
