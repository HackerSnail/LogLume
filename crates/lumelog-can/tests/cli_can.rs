//! End-to-end CLI tests + the M2 engine 100k-frame acceptance (spec §7.5 / §12).
//!
//! Uses `CARGO_BIN_EXE_lumelog-can` so the *real* built binary is exercised, and
//! `lumelog_can::tests_common::gen_candump` for the synthetic 100k corpus.

use std::path::PathBuf;
use std::process::{Command, Output};

use lumelog_can::source::{CandumpSource, FrameSource};
use lumelog_can::tests_common::gen_candump;

fn data(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/data").join(name)
}

fn cli(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lumelog-can")).args(args).output().expect("run cli")
}

fn stdout(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).into_owned()
}

#[test]
fn dbc_summary_counts_messages() {
    let out = cli(&["dbc", "--file", &data("sample.dbc").to_string_lossy(), "--lenient"]);
    assert!(out.status.success(), "dbc --lenient should succeed");
    let text = stdout(&out);
    assert!(text.contains("\"messages\":3"), "3 messages, got: {text}");
    assert!(text.contains("\"errors\":1"), "the bad SG_ line counted, got: {text}");
}

#[test]
fn decode_candump_counts_and_sample() {
    let out = cli(&[
        "decode",
        "--log",
        &data("candump_basic.log").to_string_lossy(),
        "--format",
        "candump",
        "--limit",
        "1",
    ]);
    assert!(out.status.success());
    let text = stdout(&out);
    assert!(text.contains("\"decoded\":7,\"skipped\":2"), "stats, got: {text}");
    // First frame is the (ts) 123#DEADBEEF line.
    assert!(text.contains("\"id\":\"0x123\""), "sample frame present, got: {text}");
}

#[test]
fn decode_with_dbc_emits_signal_physical() {
    let out = cli(&[
        "decode",
        "--log",
        &data("cli_intel.log").to_string_lossy(),
        "--format",
        "candump",
        "--dbc",
        &data("bitorder.dbc").to_string_lossy(),
        "--out",
        "jsonl",
    ]);
    assert!(out.status.success());
    let text = stdout(&out);
    assert!(text.contains("\"message_name\":\"IntelMsg\""), "msg matched, got: {text}");
    assert!(text.contains("\"name\":\"I_S16\""), "signals decoded, got: {text}");
    // Physical values must equal the cantools golden (Task 3 authority).
    assert!(text.contains("\"raw\":-16723"), "I_S16 raw, got: {text}");
    assert!(text.contains("-8371.5"), "I_S16 physical, got: {text}");
}

#[test]
fn no_args_exits_2() {
    let out = cli(&[]);
    assert_eq!(out.status.code(), Some(2), "usage error -> 2");
}

#[test]
fn explicit_limit_caps_frames_in_both_formats_but_counts_the_whole_file() {
    let path = data("candump_basic.log");
    for (format, n) in [("jsonl", 0), ("jsonl", 2), ("csv", 0), ("csv", 2)] {
        let out = cli(&["decode", "--log", &path.to_string_lossy(), "--format", "candump",
            "--out", format, "--limit", &n.to_string()]);
        assert!(out.status.success());
        let text = stdout(&out);
        assert_eq!(text.lines().count(), n + 1, "{text}");
        if format == "jsonl" {
            assert!(text.ends_with("{\"decoded\":7,\"skipped\":2}\n"));
        } else {
            assert!(text.starts_with("line,ts,channel,id,dlc,data\n"));
            assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "# decoded=7 skipped=2");
        }
    }
}

#[test]
fn stdin_stream_preserves_line_numbers_and_default_limits() {
    use std::io::Write;
    use std::process::Stdio;
    for (extra, printed) in [(&[][..], 20), (&["--out", "jsonl"], 25)] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
            .args(["decode", "--log", "-", "--format", "candump"])
            .args(extra).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let input = format!("\ninvalid\r\n{}", "can0 123#42\r\n".repeat(25));
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        let text = stdout(&out);
        assert_eq!(text.lines().count(), printed + 1);
        assert!(text.starts_with("{\"line\":3,"));
        assert!(text.ends_with("{\"decoded\":25,\"skipped\":1}\n"));
    }
}

#[test]
fn failed_stream_does_not_report_a_successful_summary() {
    use std::io::Write;
    use std::process::Stdio;
    let mut child = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
        .args(["decode", "--log", "-", "--format", "candump"])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(b"can0 123#42\n\xff\ncan0 456#43\n").unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(!stdout(&out).contains("\"decoded\""));
    assert!(String::from_utf8_lossy(&out.stderr).contains("line 2"));
}

#[test]
fn help_and_invalid_arguments_do_not_require_a_file() {
    for args in [&["decode", "--help"][..], &["dbc", "-h"]] {
        let out = cli(args);
        assert!(out.status.success());
        assert!(stdout(&out).contains("--limit"));
    }
    for option in ["--limit", "--bogus", "--out", "--dbc"] {
        let out = cli(&["decode", "--log", "missing", "--format", "candump", option]);
        assert_eq!(out.status.code(), Some(2), "{option}");
        assert!(out.stdout.is_empty());
    }
}

#[test]
fn blf_decodes_real_objects_and_surfaces_a_truncated_tail() {
    // Minimal uncompressed BLF with one classic message in one container.
    let mut bytes = vec![0; 72 + 32 + 48];
    bytes[..4].copy_from_slice(b"LOGG");
    bytes[4] = 72;
    for (at, size, kind) in [(72, 80, 10), (104, 48, 1)] {
        bytes[at..at + 4].copy_from_slice(b"LOBJ");
        bytes[at + 4] = 16;
        bytes[at + 6] = 1;
        bytes[at + 8] = size;
        bytes[at + 12] = kind;
    }
    bytes[96] = 48;
    bytes[136..146].copy_from_slice(&[1, 0, 0, 2, 0x23, 1, 0, 0, 0xab, 0xcd]);
    let path = std::env::temp_dir().join(format!("lumelog-cli-{}.blf", std::process::id()));
    let decode = || cli(&["decode", "--log", &path.to_string_lossy(), "--format", "blf"]);
    std::fs::write(&path, &bytes).unwrap();
    let timing = || cli(&["timing", "--log", &path.to_string_lossy(), "--format", "blf"]);
    let timed = timing();
    assert!(timed.status.success());
    assert!(stdout(&timed).contains(r#""id":"0x123","extended":false,"kind":"classic""#));
    assert!(stdout(&timed).contains(r#""frames":1,"intervals":0,"mean_us":null"#));
    let ok = decode();
    assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));
    assert!(stdout(&ok).contains("\"id\":\"0x123\",\"dlc\":2,\"data\":\"ABCD\""));
    assert!(stdout(&ok).ends_with("{\"decoded\":1,\"skipped\":0}\n"));
    bytes.extend_from_slice(b"LOBJ");
    std::fs::write(&path, bytes).unwrap();
    let bad = decode();
    let partial = timing();
    assert_eq!(partial.status.code(), Some(1));
    assert!(partial.stdout.is_empty(), "a truncated BLF must not emit timing summaries");
    std::fs::remove_file(path).unwrap();
    assert_eq!(bad.status.code(), Some(1));
    assert!(!stdout(&bad).contains("\"decoded\""));
}

#[test]
fn bad_format_exits_2() {
    let out = cli(&[
        "decode",
        "--log",
        &data("candump_basic.log").to_string_lossy(),
        "--format",
        "nope",
    ]);
    assert_eq!(out.status.code(), Some(2), "unknown format -> 2");
}

#[test]
fn missing_file_exits_1() {
    let out = cli(&[
        "decode",
        "--log",
        "Z:/definitely/not/here.canlog",
        "--format",
        "candump",
    ]);
    assert_eq!(out.status.code(), Some(1), "missing log -> 1");
}

/// M2 engine correctness face (§12 "10 万帧…解码正确"): a 100k synthetic corpus
/// decodes faithfully — every frame's id/dlc/data matches the generator, nothing
/// is skipped. Also records throughput for the CHANGELOG.
#[test]
fn decodes_100k_frames_faithfully() {
    const N: u64 = 100_000;
    let gen = gen_candump(N, 0xC0FFEE);
    assert_eq!(gen.len() as u64, N);

    let lines = gen.iter().map(|g| (g.line_number, g.text.clone())).collect::<Vec<_>>();
    let mut src = CandumpSource::new(lines.into_iter());

    let t0 = std::time::Instant::now();
    let mut decoded = Vec::with_capacity(N as usize);
    while let Some(f) = src.next_frame() {
        decoded.push(f);
    }
    let elapsed = t0.elapsed();

    let st = src.stats();
    assert_eq!(st.decoded, N, "all frames decoded");
    assert_eq!(st.skipped, 0, "synthetic corpus has no bad lines");
    assert_eq!(decoded.len() as u64, N);

    for (f, g) in decoded.iter().zip(&gen) {
        assert_eq!(f.line_number, g.line_number);
        assert_eq!(f.can_id, g.can_id, "id fidelity @{}", g.line_number);
        assert_eq!(f.dlc as usize, g.data.len(), "dlc fidelity @{}", g.line_number);
        assert_eq!(&f.data[..g.data.len()], &g.data[..], "data fidelity @{}", g.line_number);
    }

    // Throughput note (engine side; UI smoothness is Plan 3 / §12 P4).
    let per_frame = elapsed.as_micros() as f64 / N as f64;
    println!(
        "decoded {N} frames in {:?} ({per_frame:.1} µs/frame)",
        elapsed
    );
}
