use lumelog_can::frame::{Frame, SourceStats};
use lumelog_can::source::{FrameSource, Line, RegexSource};
use std::io::Write;
use std::process::{Command, Output, Stdio};

fn frames(pattern: &str, text: &str) -> (Vec<Frame>, SourceStats) {
    let lines = text
        .lines()
        .enumerate()
        .map(|(i, v)| (i as u64 + 1, v.to_owned()));
    let mut source = RegexSource::new(lines, pattern).unwrap();
    let result = std::iter::from_fn(|| source.next_frame()).collect();
    (result, source.stats())
}

#[test]
fn numeric_and_named_buses_keep_low_extended_and_short_fd_flags() {
    let pattern = r"^(?<channel>\S+) (?<extended>\w+) (?<fd>\w+) (?<brs>\w+) (?<esi>\w+) (?<id>\w+)#(?<data>.*)$";
    let (rows, stats) = frames(pattern, "CAN1 ext FD BRS 0 0x123#AA:bb\nvcan255 11 1 0 ESI 7FF#01\t02\n0 standard FALSE false false 1#");
    assert_eq!(stats.decoded, 3);
    let a = &rows[0];
    assert_eq!((a.channel, a.can_id), (1, 0x123));
    assert!(a.flags.is_extended && a.flags.is_fd && a.flags.brs && !a.flags.esi);
    assert_eq!(a.payload(), [0xaa, 0xbb]);
    assert_eq!(rows[1].channel, 255);
    assert!(rows[1].flags.is_fd && rows[1].flags.esi && !rows[1].flags.is_extended);
    assert_eq!(rows[1].payload(), [1, 2]);
    assert_eq!(rows[2].channel, 0);
    assert!(!rows[2].flags.is_fd);
    assert_eq!(rows[2].payload(), []);
}

#[test]
fn malformed_bus_and_conflicting_metadata_do_not_turn_into_ordinary_frames() {
    let pattern = r"^(?<channel>\S+) (?<extended>\S+) (?<kind>\S+) (?<fd>\S+) (?<brs>\S+) (?<id>\w+)#(?<data>.*)$";
    let input = [
        "256 0 classic 0 0 123#00",
        "can-1 0 classic 0 0 123#00",
        "bus 0 classic 0 0 123#00",
        "1 0 classic 0 0 800#00",
        "1 ? classic 0 0 123#00",
        "1 0 unknown 0 0 123#00",
        "1 0 fd 0 0 123#00",
        "1 0 classic 0 1 123#00",
        "1 0 classic 0 0 123#000102030405060708",
        "1 0 error 0 0 123#00",
        "1 0 remote 0 0 123#00",
        "1 1 classic 0 0 20000000#00",
        "1 1 classic 0 0 1fffffff#01",
    ];
    let (rows, stats) = frames(pattern, &input.join("\n"));
    assert_eq!((stats.decoded, stats.skipped), (1, 12));
    assert_eq!((rows[0].can_id, rows[0].line_number), (0x1fffffff, 13));
}

#[test]
fn signed_id_and_dlc_or_ambiguous_kind_are_not_reinterpreted() {
    let pattern = r"^(?<kind>\S+) (?<dlc>\S+) (?<id>\S+)#(?<data>.*)$";
    let (rows, stats) = frames(
        pattern,
        "classic 1 +123#EE\n1 0 123#\nrtr +1 123#\nCAN 2 123#AA.BB",
    );
    assert_eq!((stats.decoded, stats.skipped), (1, 3));
    assert_eq!(rows[0].payload(), [0xaa, 0xbb]);
}

#[test]
fn empty_remote_and_error_frames_and_requested_dlc() {
    let pattern = r"^(?<kind>\w+) (?<dlc>\d+) (?<id>\w+)#(?<data>.*)$";
    let (rows, stats) = frames(
        pattern,
        "remote 8 123#\nRTR 9 123#\nERROR 0 0#\nclassic 8 123#55",
    );
    assert_eq!((stats.decoded, stats.skipped), (3, 1));
    assert!(rows[0].flags.is_remote);
    assert_eq!(rows[0].dlc, 8);
    assert!(rows[0].payload().is_empty());
    assert!(rows[1].flags.is_error_frame);
    assert_eq!(rows[2].dlc, 1);
}

#[test]
fn timestamp_units_and_optional_fields_preserve_missing_samples() {
    for (key, time) in [
        ("ts", "1.25"),
        ("ts_ms", "1250"),
        ("ts_us", "1250000"),
        ("ts_ns", "1250000000"),
    ] {
        let pat = format!(r"^(?:(?<{key}>\S+) (?<channel>\d+) )?(?<id>\w+)#(?<data>.*)$");
        let (rows, stats) = frames(
            &pat,
            &format!("{time} 3 123#A1\n123#AA\nNaN 3 123#\n-Inf 1 123#"),
        );
        assert_eq!(stats.decoded, 4);
        assert_eq!((rows[0].timestamp, rows[0].channel), (Some(1.25), 3));
        assert_eq!(rows[1].channel, 0);
        assert!(rows[1..].iter().all(|f| f.timestamp.is_none()));
    }
    let result = RegexSource::new(
        std::iter::empty::<Line>(),
        r"(?<ts>.*)(?<ts_ms>.*)(?<id>.*)(?<data>.*)",
    );
    assert!(result.unwrap_err().to_string().contains("ts_ms"));
}

#[test]
fn payload_infers_fd_and_ignores_oversized_or_non_ascii_records() {
    let input = format!(
        "123#{}\n123#{}\n123#🚗\n123#AA-BB,CC:dd\n",
        "AB".repeat(64),
        "FF".repeat(1_000_000)
    );
    let (rows, stats) = frames(r"^(?<id>\w+)#(?<data>.*)$", &input);
    assert_eq!((stats.decoded, stats.skipped), (2, 2));
    assert!(rows[0].flags.is_fd);
    assert_eq!(rows[0].payload(), [0xab; 64]);
    assert_eq!(rows[1].payload(), [0xaa, 0xbb, 0xcc, 0xdd]);
}

const PATTERN: &str =
    r"^(?<ts_us>\d+) (?<channel>\w+) (?<extended>\w+) (?<kind>\w+) (?<id>\w+)#(?<data>.*)$";
const LOG: &str = "0 can0 STD classic 123#01\n100 can1 STD classic 123#11\n200 can0 EXT classic 123#21\n300 can0 STD FD 123#31\n10000 can0 STD classic 123#02\n10100 can1 STD classic 123#12\n10200 can0 EXT classic 123#22\n10300 can0 STD FD 123#32\n11000 can1 STD error 123#\n";

fn cli(command: &str, extra: &[&str]) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
        .args([
            command, "--log", "-", "--format", "regex", "--regex", PATTERN,
        ])
        .args(extra)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(LOG.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

#[test]
fn cli_disambiguates_interleaved_channels_id_formats_and_fd_using_the_same_pattern() {
    let out = cli("decode", &["--out", "jsonl"]);
    let json = String::from_utf8(out.stdout).unwrap();
    assert!(out.status.success());
    assert!(json.contains(r#""channel":1"#));
    assert!(json.contains(r#""is_extended":true"#));
    assert!(json.contains(r#""is_fd":true"#));
    assert!(json.contains(r#""is_error_frame":true"#));

    let out = cli(
        "timing",
        &["--min-us", "10000", "--max-us", "10000", "--check"],
    );
    let report = String::from_utf8(out.stdout).unwrap();
    assert!(out.status.success(), "{report}");
    assert_eq!(report.lines().count(), 6, "{report}");
    assert!(report.contains(r#""intervals":4"#), "{report}");
    let out = cli(
        "timing",
        &[
            "--channel",
            "0",
            "--kind",
            "classic",
            "--id-format",
            "extended",
            "--check",
        ],
    );
    let selected = String::from_utf8(out.stdout).unwrap();
    assert!(out.status.success(), "{selected}");
    assert_eq!(selected.lines().count(), 2);
    assert!(selected.contains(r#""extended":true"#), "{selected}");
    assert!(selected.contains(r#""intervals":1"#), "{selected}");
}
