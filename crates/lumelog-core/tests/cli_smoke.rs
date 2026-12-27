//! M0 CLI smoke test for the `lumelog` binary (Task 7). Runs the compiled bin
//! via `CARGO_BIN_EXE_lumelog` (set by cargo for this package's bins) against a
//! committed GBK sample, and pins the summary JSON + exit codes.

use lumelog_core::encoding::{encode_all, EncodingLabel};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::Command;

fn sample_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/data/sample_gbk.log")
}

/// 20 GBK bench lines with NO trailing newline (so `lines == 20`), written to
/// `tests/data/sample_gbk.log` when it is missing or stale. Returns the bytes.
fn ensure_sample() -> Vec<u8> {
    let mut text = String::new();
    for i in 0..20 {
        if i > 0 {
            text.push('\n');
        }
        text.push_str(&format!(
            "2026-10-24 12:00:{i:02} INFO 台架 HIL 测试 记录 完成 val={i}"
        ));
    }
    let bytes = encode_all(EncodingLabel::Gbk, &text).bytes;
    if fs::read(sample_path()).map(|b| b != bytes).unwrap_or(true) {
        fs::create_dir_all(sample_path().parent().unwrap()).unwrap();
        fs::write(sample_path(), &bytes).unwrap();
    }
    bytes
}

/// A `lumelog` invocation rooted at the crate dir so relative paths resolve.
fn lumelog() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_lumelog"));
    cmd.current_dir(env!("CARGO_MANIFEST_DIR"));
    cmd
}

#[test]
fn explicit_utf16_alias_uses_code_unit_boundaries_and_original_eol() {
    let p = std::env::temp_dir().join(format!("lumelog-utf16-switch-{}.log", std::process::id()));
    let text = "上车上海上报\r\n上行\r\n末行";
    for (label, alias) in [(EncodingLabel::Utf16Le, "utf16le"), (EncodingLabel::Utf16Be, "utf_16_be")] {
        let bytes = encode_all(label, text).bytes;
        fs::write(&p, &bytes[2..]).unwrap();
        let out = lumelog().args(["open", "--file", p.to_str().unwrap(), "--encoding", alias, "--tail", "2"])
            .output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let result = String::from_utf8(out.stdout).unwrap();
        assert!(result.contains("\"lines\":3"), "{result}");
        assert!(result.contains("\"eol\":\"crlf\""), "{result}");
        assert!(result.ends_with("上行\n末行\n"), "{result}");
    }
    fs::remove_file(p).ok();
}

#[test]
fn open_prints_summary_json() {
    let bytes = ensure_sample();
    let out = lumelog()
        .args(["open", "--file", "tests/data/sample_gbk.log"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "open failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    assert!(
        stdout.contains(&format!("\"size\":{}", bytes.len())),
        "size mismatch: {stdout}"
    );
    assert!(stdout.contains("\"lines\":20"), "lines: {stdout}");
    assert!(
        stdout.contains("\"encoding\":\"GBK\"") || stdout.contains("\"encoding\":\"GB18030\""),
        "encoding: {stdout}"
    );
    assert!(stdout.contains("\"eol\":\"lf\""), "eol should be lf: {stdout}");
}

#[test]
fn open_line_count_flag_prints_only_count() {
    ensure_sample();
    let out = lumelog()
        .args(["open", "--file", "tests/data/sample_gbk.log", "--line-count"])
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "20");
}

#[test]
fn search_regex_keeps_utf16_offsets_and_count_when_capped() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("传感器.log");
    for label in [EncodingLabel::Utf16Le, EncodingLabel::Utf16Be] {
        let bytes = encode_all(label, "🚗错误-01\r\n设备错误-02\n错误-03").bytes;
        fs::write(&path, &bytes).unwrap();
        for cap in [0, 1] {
            let out = lumelog().args(["search", "--file"]).arg(&path)
                .args(["--pattern", r"错误-\d+", "--regex", "--max", &cap.to_string()])
                .output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            let text = String::from_utf8(out.stdout).unwrap();
            assert_eq!(text.lines().count(), cap + 1);
            if cap != 0 {
                assert_eq!(text.lines().next().unwrap(),
                    r#"{"line":0,"byte_in_line":6,"len":10,"snippet":"🚗错误-01"}"#);
            }
            assert!(text.contains(&format!(r#""matches":3,"scanned_bytes":{},"cancelled":false,"truncated":true"#, bytes.len())), "{text}");
        }
    }
}

#[test]
fn search_accepts_literal_leading_dashes_and_embedded_equals() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("args.log");
    fs::write(&path, "run --help=v").unwrap();
    let out = lumelog().args(["search", "--file"]).arg(&path)
        .args(["--pattern=--help=v", "--max=1"]).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(text.contains(r#""byte_in_line":4,"len":8"#), "{text}");
    assert!(text.contains(r#""matches":1"#), "{text}");
}

#[test]
fn search_counts_literal_gbk_hits() {
    ensure_sample();
    let out = lumelog()
        .args([
            "search",
            "--file",
            "tests/data/sample_gbk.log",
            "--pattern",
            "台架",
            "--encoding",
            "GBK",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "search failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("\"matches\":20"), "expected 20 hits: {stdout}");
    // Each hit line carries CodeMirror-ready coordinates.
    assert!(stdout.contains("\"byte_in_line\":") && stdout.contains("\"snippet\":"));
}

#[test]
fn save_roundtrips_gbk_from_stdin() {
    ensure_sample();
    let tmp = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/data/_save_roundtrip.log");
    fs::copy(sample_path(), &tmp).unwrap();
    let mut child = lumelog()
        .args(["save", "--file", tmp.to_str().unwrap(), "--encoding", "GBK"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    // Replace the document with a short Chinese line; save re-encodes to GBK.
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all("新的一行\n".as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "save failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let written = fs::read(&tmp).unwrap();
    assert_eq!(
        written,
        encode_all(EncodingLabel::Gbk, "新的一行\n").bytes,
        "saved bytes must be the GBK re-encoding of stdin"
    );
    fs::remove_file(&tmp).ok();
}

#[test]
fn no_args_exits_with_code_2() {
    let out = lumelog().output().unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(!out.stderr.is_empty(), "usage should print to stderr");
}

#[test]
fn unknown_subcommand_exits_2() {
    let out = lumelog().arg("frobnicate").output().unwrap();
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn help_does_not_open_files_or_read_stdin() {
    for args in [
        &["help"][..], &["-h"], &["--help"], &["open", "--file", "missing", "--help"],
        &["search", "-h"], &["save", "--help"], &["table", "--help"],
    ] {
        let out = lumelog().args(args).output().unwrap();
        assert!(out.status.success(), "{args:?}");
        assert!(String::from_utf8_lossy(&out.stdout).contains("--tail"));
        assert!(out.stderr.is_empty());
    }
}

#[test]
fn invalid_options_fail_before_open_or_save() {
    for args in [
        &["open", "--file", "missing", "--head"][..],
        &["open", "--file", "missing", "--head", "1", "--tail", "1"],
        &["open", "--file", "missing", "--tail", "-1"],
        &["open", "--file", "missing", "--line-count", "yes"],
        &["save", "--file", "missing", "--out"],
        &["save", "--file", "missing", "--encoding", "--stdin"],
        &["search", "--file", "missing", "--pattern", "x", "--max"],
    ] {
        let out = lumelog().args(args).output().unwrap();
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty());
    }
}

#[test]
fn streamed_head_normalizes_a_split_crlf_and_preserves_interior_cr() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("long-lines.log");
    let before = "x".repeat(256 * 1024 - 1);
    let middle = "y".repeat(256 * 1024 - 2);
    fs::write(&file, format!("{before}\r\n{middle}\r🚗\nend")).unwrap();
    let output = lumelog().args(["open", "--file"]).arg(file).args(["--head", "3"]).output().unwrap();
    assert!(output.status.success());
    let all = String::from_utf8(output.stdout).unwrap();
    assert_eq!(all.split_once('\n').unwrap().1, format!("{before}\n{middle}\r🚗\nend\n"));
}

#[test]
fn tail_ignores_only_the_phantom_line_and_preserves_real_blank_lines() {
    let path = std::env::temp_dir().join(format!("lumelog-tail-{}.log", std::process::id()));
    for (text, n, expected) in [
        ("one\r\n\r\nthree\r\n", "2", "\nthree\n"),
        ("one\n二\n三", "2", "二\n三\n"),
        ("one\n\n", "1", "\n"),
        ("one\n", "0", ""),
        ("", "1", ""),
        ("one\ntwo\n", "10", "one\ntwo\n"),
    ] {
        fs::write(&path, text).unwrap();
        let out = lumelog().args(["open", "--file", path.to_str().unwrap(), "--tail", n])
            .output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let stdout = String::from_utf8(out.stdout).unwrap();
        assert_eq!(stdout.split_once('\n').unwrap().1, expected, "{text:?}");
    }
    fs::remove_file(path).unwrap();
}

#[test]
fn missing_file_is_error_code_1() {
    let out = lumelog()
        .args(["open", "--file", "tests/data/does_not_exist.log"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
}

/// A missing required flag is a *usage* error (exit 2), not a runtime error
/// (exit 1) — the M0 exit-code contract classifies it as usage.
#[test]
fn missing_required_flag_is_usage_exit_2() {
    let out = lumelog().arg("open").output().unwrap();
    assert_eq!(out.status.code(), Some(2));
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("missing --file"), "stderr: {err}");
}

#[test]
fn bad_flag_value_is_usage_exit_2() {
    ensure_sample();
    let out = lumelog()
        .args(["open", "--file", "tests/data/sample_gbk.log", "--head", "abc"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("--head must be a number"));
}

#[test]
fn empty_file_flag_is_usage_exit_2() {
    let out = lumelog()
        .args(["open", "--file", "", "--line-count"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("--file must not be empty"), "stderr: {err}");
    assert!(out.stdout.is_empty());
}

#[test]
fn bad_head_value_prints_no_summary() {
    ensure_sample();
    let out = lumelog()
        .args(["open", "--file", "tests/data/sample_gbk.log", "--head", "abc"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(
        out.stdout.is_empty(),
        "summary must not precede the usage error"
    );
}

#[test]
fn head_on_crlf_file_drops_carriage_return() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/data/_crlf_head.log");
    fs::write(&path, b"line1\r\nline2\r\n").unwrap();
    let out = lumelog()
        .args(["open", "--file", path.to_str().unwrap(), "--head", "2"])
        .output()
        .unwrap();
    fs::remove_file(&path).ok();
    assert!(
        out.status.success(),
        "open failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(!stdout.contains('\r'), "CR leaked into --head: {stdout:?}");
    assert!(stdout.contains("line1\nline2\n"), "stdout: {stdout:?}");
}

#[test]
fn negative_max_reports_range_error() {
    ensure_sample();
    let out = lumelog()
        .args([
            "search",
            "--file",
            "tests/data/sample_gbk.log",
            "--pattern",
            "INFO",
            "--max",
            "-1",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        err.contains("--max must be a non-negative integer"),
        "stderr: {err}"
    );
    assert!(!err.contains("unknown option"), "stderr: {err}");
}

/// Manual M0 P2/P3 smoke (opt-in): builds a ~1 GiB log and times the CLI
/// `open` path end to end — the whole in-memory line index is built before the
/// summary JSON returns, so the wall time is the P3 index-build reference. Run
/// with `cargo test -p lumelog-core --test cli_smoke -- --ignored --nocapture`.
#[test]
#[ignore = "manual 1 GiB open timing; slow + large temp file"]
fn open_1gb_wall_time() {
    use std::time::Instant;
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/data/_bench_1gb.log");
    let bytes = lumelog_core::tests_common::gen_log(1024); // deterministic UTF-8, ~1 GiB
    let size = bytes.len();
    fs::write(&path, &bytes).unwrap();
    drop(bytes);
    let start = Instant::now();
    let out = lumelog()
        .args(["open", "--file", path.to_str().unwrap()])
        .output()
        .unwrap();
    let elapsed = start.elapsed();
    assert!(
        out.status.success(),
        "open failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    println!(
        "1GiB open: {} bytes, summary={}, wall={elapsed:?}",
        size,
        String::from_utf8_lossy(&out.stdout).trim()
    );
    fs::remove_file(&path).ok();
}
