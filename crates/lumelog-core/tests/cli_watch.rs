use lumelog_core::encoding::{encode_all, EncodingLabel::*};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdout, Command, Stdio};

fn command(path: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_lumelog"));
    cmd.args(["watch", "--file"])
        .arg(path)
        .args(args)
        .stdin(Stdio::null());
    cmd
}
fn run(path: &Path, args: &[&str], code: i32) -> Vec<Value> {
    let out = command(path, args).output().unwrap();
    assert_eq!(
        out.status.code(),
        Some(code),
        "{args:?} {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect()
}

struct Live {
    child: Child,
    reader: BufReader<ChildStdout>,
}
impl Live {
    fn open(path: &Path, args: &[&str]) -> Self {
        let mut cmd = command(path, args);
        if !args.contains(&"--timeout-ms") {
            cmd.args(["--timeout-ms", "5000"]);
        }
        if !args.contains(&"--interval-ms") {
            cmd.args(["--interval-ms", "25"]);
        }
        let mut child = cmd.stdout(Stdio::piped()).spawn().unwrap();
        let reader = BufReader::new(child.stdout.take().unwrap());
        Self { child, reader }
    }
    fn event(&mut self, name: &str) -> Value {
        let mut line = String::new();
        self.reader.read_line(&mut line).unwrap();
        assert!(!line.is_empty(), "expected {name}");
        let event: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(event["event"], name, "{event}");
        event
    }
    fn finish(mut self, reason: &str, code: i32) -> Value {
        let result = self.event("summary");
        assert_eq!(result["reason"], reason);
        assert_eq!(self.child.wait().unwrap().code(), Some(code));
        assert!(self.reader.fill_buf().unwrap().is_empty());
        result
    }
}
impl Drop for Live {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn accepts_all_codecs_and_tail_excludes_the_empty_eof_placeholder() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("测试 工位.log");
    for label in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030] {
        for ending in ["", "\r\n"] {
            let bytes = encode_all(
                label,
                &format!("ERROR old\r\nWARN 泵\r\n车 ERROR 失联{ending}"),
            )
            .bytes;
            fs::write(&path, &bytes).unwrap();
            let out = run(
                &path,
                &[
                    "--once",
                    "--encoding",
                    label.as_str(),
                    "--tail",
                    "2",
                    "--min-level",
                    "warn",
                ],
                0,
            );
            assert_eq!(out.len(), 4, "{label:?} {out:?}");
            assert_eq!(out[0]["first_line"], 2);
            assert_eq!(out[0]["encoding"], label.as_str());
            assert_eq!(out[1]["level"], "warn");
            assert_eq!(out[1]["line"], 2);
            assert_eq!(out[2]["text"], "车 ERROR 失联");
            assert_eq!(out[2]["partial"], ending.is_empty());
            assert_eq!(out[3]["scanned"], 2);
            assert_eq!(out[3]["pending"], false);
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
    }
}

#[test]
fn patterns_use_utf16_columns_first_match_per_record_and_a_distinct_check_exit() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("watch.log");
    fs::write(&path, "faulty\n🚗\tFaUlT fault \"quoted\"\n-fault\n\n").unwrap();
    let out = run(
        &path,
        &[
            "--once",
            "--pattern",
            "f[a-z]+lt",
            "--regex",
            "--word",
            "--ignore-case",
            "--check",
        ],
        3,
    );
    assert_eq!(out.len(), 4);
    assert_eq!(out[1]["text"], "🚗\tFaUlT fault \"quoted\"");
    assert_eq!(out[1]["column"], 4);
    assert_eq!(out[1]["length"], 5);
    assert_eq!(out[1]["mark"], json!([3, 8]));
    assert!(out[1]["level"].is_null());
    assert_eq!(out[2]["line"], 3);
    assert_eq!(out[3]["matched"], 2);
    assert_eq!(out[3]["scanned"], 4);
    let out = run(&path, &["--once", "--pattern=-fault"], 0);
    assert_eq!(out[1]["line"], 3);
    let out = run(&path, &["--once", "--pattern", "^$", "--regex"], 0);
    assert_eq!(out[1]["line"], 4);
    assert_eq!(out[1]["length"], 0);
    let out = run(&path, &["--once", "--check"], 3);
    assert_eq!(out[3]["matched"], 2);
    let out = run(&path, &["--once", "--min-level", "fatal", "--check"], 0);
    assert_eq!(out[1]["matched"], 0);
}

#[test]
fn stops_on_the_requested_hit_across_verified_batches_without_scanning_later_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("many.log");
    fs::write(&path, "OK\nERROR\n".repeat(1100)).unwrap();
    let out = run(
        &path,
        &["--all", "--max", "1025", "--timeout-ms", "15000"],
        0,
    );
    assert_eq!(out.len(), 1027);
    for (index, event) in out.iter().skip(1).take(1025).enumerate() {
        assert_eq!(event["line"], (index + 1) * 2);
    }
    assert_eq!(out[1026]["reason"], "max");
    assert_eq!(out[1026]["scanned"], 2050);
    assert_eq!(out[1026]["matched"], 1025);
    assert_eq!(out[1026]["pending"], true);
}

#[test]
fn empty_bom_only_and_no_tail_requests_are_not_records() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("empty.log");
    for data in [&b""[..], b"\xef\xbb\xbf", b"\xff\xfe", b"\xfe\xff"] {
        fs::write(&path, data).unwrap();
        let out = run(&path, &["--once", "--regex", "--pattern", "^$"], 0);
        assert_eq!(out[0]["records"], 0);
        assert_eq!(out[1]["scanned"], 0);
    }
    fs::write(&path, b"ERROR existing").unwrap();
    let out = run(&path, &["--once", "--tail", "0"], 0);
    assert_eq!(out[1]["scanned"], 0);
    let out = run(&path, &["--idle-ms", "60", "--interval-ms", "1000"], 0);
    assert_eq!(out[1]["reason"], "idle");
    assert_eq!(out[1]["pending"], true);
    assert_eq!(out[1]["matched"], 0);
}

#[test]
fn checks_do_not_report_clean_on_skipped_or_invalid_records() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("bad.log");
    let mut data = vec![b'A'; 8 * 1024 * 1024];
    data.extend_from_slice(b"\n\xff\n");
    fs::write(&path, data).unwrap();
    let out = run(&path, &["--encoding", "UTF-8", "--check", "--once"], 1);
    assert_eq!(out[1]["event"], "warning");
    assert_eq!(out[1]["skipped"], 1);
    assert_eq!(out[1]["first_line"], 1);
    assert_eq!(out[1]["last_line"], 1);
    assert_eq!(out[2]["event"], "warning");
    assert_eq!(out[2]["first_line"], 2);
    assert_eq!(out[2]["invalid"], true);
    assert_eq!(out[3]["invalid"], true);
    assert_eq!(out[3]["skipped"], 1);
    assert_eq!(out[3]["scanned"], 2);
    assert_eq!(out[3]["matched"], 0);
}

#[test]
fn holds_unfinished_records_until_lf_and_follows_an_open_writer() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("partial.log");
    fs::write(&path, b"FAULT\nFAU").unwrap();
    let mut live = Live::open(&path, &["--max", "2", "--pattern", "^FAULT$", "--regex"]);
    assert_eq!(live.event("ready")["first_line"], 2);
    let mut writer = OpenOptions::new().append(true).open(&path).unwrap();
    writer.write_all(b"LT").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(95));
    writer.write_all(b"Y\nFAULT\r\n").unwrap();
    let hit = live.event("match");
    assert_eq!(hit["line"], 3);
    assert_eq!(hit["partial"], false);
    writer.write_all(b"FAULT\n").unwrap();
    assert_eq!(live.event("match")["line"], 4);
    assert_eq!(live.finish("max", 0)["scanned"], 3);
}

#[test]
fn retries_creation_and_same_name_rotation_and_redetects_the_encoding() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("live.log");
    let mut live = Live::open(&path, &["--wait", "--max", "2", "--check"]);
    live.event("waiting");
    fs::write(&path, b"").unwrap();
    assert_eq!(live.event("ready")["generation"], 1);
    let mut writer = OpenOptions::new().append(true).open(&path).unwrap();
    writer
        .write_all(&encode_all(Utf16Le, "正常\r\nERROR first\r\n").bytes)
        .unwrap();
    assert_eq!(live.event("first_write")["encoding"], Utf16Le.as_str());
    assert_eq!(live.event("match")["line"], 2);
    drop(writer);
    fs::rename(&path, tmp.path().join("live.1")).unwrap();
    live.event("waiting");
    let new = tmp.path().join("new.log");
    fs::write(&new, b"FATAL second\n").unwrap();
    fs::rename(new, &path).unwrap();
    let switched = live.event("rotation");
    assert_eq!(switched["generation"], 2);
    assert_eq!(switched["encoding"], Utf8.as_str());
    let hit = live.event("match");
    assert_eq!(hit["generation"], 2);
    assert_eq!(hit["line"], 1);
    assert_eq!(hit["level"], "fatal");
    assert_eq!(live.finish("max", 3)["matched"], 2);
}

#[test]
fn a_shorter_rewrite_restarts_from_the_first_record_even_when_watching_only_new_lines() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("truncated.log");
    fs::write(&path, b"ERROR this line already existed\n").unwrap();
    let mut live = Live::open(&path, &["--max", "1"]);
    live.event("ready");
    fs::write(&path, b"ERROR\n").unwrap();
    live.event("rotation");
    assert_eq!(live.event("match")["line"], 1);
    assert_eq!(live.finish("max", 0)["scanned"], 1);
}

#[test]
fn a_short_deadline_consumes_the_final_poll_before_checking_the_limit() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("short.log");
    fs::write(&path, "old\n").unwrap();
    let mut live = Live::open(
        &path,
        &["--check", "--timeout-ms", "500", "--interval-ms", "3000"],
    );
    live.event("ready");
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"ERROR first\n")
        .unwrap();
    assert_eq!(live.event("match")["line"], 2);
    assert_eq!(live.finish("timeout", 3)["incomplete"], false);
}

#[test]
fn missing_inputs_are_errors_unless_wait_is_requested_and_unavailable_inputs_never_pass() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("missing");
    assert!(run(&path, &["--timeout-ms", "40"], 1).is_empty());
    let events = run(
        &path,
        &["--wait", "--idle-ms", "80", "--interval-ms", "25"],
        1,
    );
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["event"], "waiting");
    assert_eq!(events[1]["waiting"], true);
    assert!(events[1]["next_line"].is_null());
    assert!(run(tmp.path(), &["--wait", "--idle-ms", "80"], 1).is_empty());
}

#[test]
fn explicit_start_is_applied_on_first_read_even_after_waiting() {
    let tmp = tempfile::tempdir().unwrap();
    for (id, start) in [["--tail", "1"], ["--from-line", "3"], ["--tail", "0"]]
        .iter()
        .enumerate()
    {
        let path = tmp.path().join(format!("delayed-{id}.log"));
        let mut live = Live::open(
            &path,
            &["--wait", start[0], start[1], "--check", "--max", "1"],
        );
        live.event("waiting");
        let prepared = tmp.path().join("incoming.log");
        fs::write(&prepared, b"ERROR old\nERROR second\nERROR current").unwrap();
        fs::rename(prepared, &path).unwrap();
        assert_eq!(live.event("ready")["first_line"], 3);
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"\r\n")
            .unwrap();
        let hit = live.event("match");
        assert_eq!(hit["line"], 3);
        assert_eq!(hit["text"], "ERROR current");
        let totals = live.finish("max", 3);
        assert_eq!(totals["scanned"], 1);
        assert_eq!(totals["next_line"], 4);
    }
}

#[cfg(windows)]
#[test]
fn tail_skips_historical_errors_when_an_existing_file_is_temporarily_locked() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("locked.log");
    fs::write(&path, "ERROR earlier\nOK\nOK\n").unwrap();
    let guard = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    let mut live = Live::open(&path, &["--wait", "--tail", "1", "--check", "--max", "1"]);
    live.event("waiting");
    drop(guard);
    assert_eq!(live.event("ready")["first_line"], 3);
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"ERROR new\n")
        .unwrap();
    assert_eq!(live.event("match")["line"], 4);
    assert_eq!(live.finish("max", 3)["scanned"], 2);
}

#[test]
fn from_line_round_trips_an_unprocessed_range_and_resets_after_rotation() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("resume.log");
    fs::write(&path, "OK\nERROR old\nOK\nERROR future\n").unwrap();
    let out = run(&path, &["--once", "--max", "1"], 0);
    assert_eq!(out[2]["next_line"], 3);
    let next = out[2]["next_line"].to_string();
    let out = run(&path, &["--once", "--from-line", &next], 0);
    assert_eq!(out[0]["first_line"], 3);
    assert_eq!(out[1]["line"], 4);
    assert_eq!(out[2]["scanned"], 2);
    assert_eq!(out[2]["next_line"], 5);
    assert_eq!(out[2]["pending"], false);
    let mut live = Live::open(&path, &["--from-line", "6", "--max", "2"]);
    assert_eq!(live.event("ready")["first_line"], 6);
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"ERROR ignored\nERROR actual\n")
        .unwrap();
    assert_eq!(live.event("match")["line"], 6);
    fs::rename(&path, tmp.path().join("archived")).unwrap();
    live.event("waiting");
    let new = tmp.path().join("replacement");
    fs::write(&new, b"ERROR replacement\n").unwrap();
    fs::rename(new, &path).unwrap();
    let rotation = live.event("rotation");
    assert_eq!(rotation["first_line"], 1);
    assert_eq!(live.event("match")["line"], 1);
    let totals = live.finish("max", 0);
    assert_eq!(totals["generation"], 2);
    assert_eq!(totals["next_line"], 2);
    assert_eq!(totals["scanned"], 2);
}

#[test]
fn invalid_options_fail_before_opening_the_source() {
    let tmp = tempfile::tempdir().unwrap();
    let missing = tmp.path().join("not-opened.log");
    for options in [
        &["--once", "--wait"][..],
        &["--once", "--timeout-ms", "10"],
        &["--once", "--interval-ms", "40"],
        &["--once", "--idle-ms", "10"],
        &["--regex"],
        &["--word"],
        &["--ignore-case"],
        &["--pattern="],
        &["--pattern", "[", "--regex"],
        &["--min-level", "info"],
        &["--pattern", "x", "--min-level", "fatal"],
        &["--pattern", "a", "--pattern", "b"],
        &["--max", "0"],
        &["--tail", "-1"],
        &["--from-line", "0"],
        &["--from-line", "all"],
        &["--from-line", "1", "--tail", "2"],
        &["--from-line", "1", "--all"],
        &["--from-line", "1", "--from-line", "1"],
        &["--all", "--tail", "1"],
        &["--interval-ms", "1"],
        &["--interval-ms", "60001"],
        &["--idle-ms", "0"],
        &["--timeout-ms", "0"],
        &["--encoding", "unknown"],
        &["--all=false"],
        &["--out", "danger.txt"],
        &["--max"],
    ] {
        assert!(run(&missing, options, 2).is_empty());
    }
    let help = command(&missing, &["--help"]).output().unwrap();
    assert!(help.status.success());
    assert!(String::from_utf8(help.stdout)
        .unwrap()
        .contains("watch  [--encoding"));
}

#[test]
fn reports_each_interruption_and_resumes_an_original_file_without_replaying_it() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("moving.log");
    let aside = temp.path().join("paused.log");
    let mut stream = Live::open(&path, &["--wait", "--max", "2"]);
    stream.event("waiting");
    fs::write(&aside, b"ERROR first\n").unwrap();
    fs::rename(&aside, &path).unwrap();
    stream.event("ready");
    assert_eq!(stream.event("match")["line"], 1);
    for _ in 0..2 {
        fs::rename(&path, &aside).unwrap();
        assert_eq!(stream.event("waiting")["generation"], 1);
        fs::rename(&aside, &path).unwrap();
        assert_eq!(stream.event("resumed")["first_line"], 2);
    }
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"ERROR second\n")
        .unwrap();
    assert_eq!(stream.event("match")["line"], 2);
    assert_eq!(stream.finish("max", 0)["scanned"], 2);
}

#[test]
fn closing_a_pipe_is_a_terminal_output_error_even_with_wait_enabled() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("piped.log");
    fs::write(&path, b"start\n").unwrap();
    let mut child = command(
        &path,
        &["--wait", "--interval-ms", "25", "--timeout-ms", "2500"],
    )
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert!(line.contains("\"ready\""));
    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"ERROR\n")
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(!output.stderr.is_empty());
}

#[test]
fn a_delayed_bom_changes_the_initial_encoding_without_rotating_or_missing_line_one() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("partial-bom.log");
    for codec in [Utf8Bom, Utf16Le, Utf16Be] {
        let bytes = encode_all(codec, "ERROR\n").bytes;
        fs::write(&path, []).unwrap();
        let mut stream = Live::open(&path, &["--max", "1", "--pattern", "^ERROR$", "--regex"]);
        stream.event("ready");
        let mut writer = OpenOptions::new().append(true).open(&path).unwrap();
        writer.write_all(&bytes[..1]).unwrap();
        stream.event("first_write");
        writer.write_all(&bytes[1..]).unwrap();
        let correction = stream.event("encoding_changed");
        assert_eq!(correction["encoding"], codec.as_str());
        assert_eq!(correction["generation"], 1);
        assert_eq!(stream.event("match")["line"], 1);
        let totals = stream.finish("max", 0);
        assert_eq!(totals["scanned"], 1);
        assert_eq!(totals["invalid"], false);
    }
}
