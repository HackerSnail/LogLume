use lumelog_core::encoding::{encode_all, EncodingLabel::*};
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn run(file: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lumelog"))
        .args(["issues", "--file"])
        .arg(file)
        .args(args)
        .output()
        .unwrap()
}
fn ok(file: &Path, args: &[&str]) -> String {
    let output = run(file, args);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn groups_in_all_source_encodings_and_emits_a_separate_checked_report() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("台架.log");
    let out = tmp.path().join("report.csv");
    let text="01:00:00 WARN 故障, \"电机\"\r\n01:00:01 fatal reset\nINFO ok\n01:00:03 WARN 故障, \"电机\"";
    for enc in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030] {
        let bytes = encode_all(enc, text).bytes;
        fs::write(&src, &bytes).unwrap();
        let result = ok(
            &src,
            &[
                "--encoding",
                enc.as_str(),
                "--top",
                "1",
                "--out",
                out.to_str().unwrap(),
                "--overwrite",
            ],
        );
        assert_eq!(result.lines().count(), 2);
        assert!(
            result.contains(r#""level":"warn","count":2,"first_line":1,"last_line":4"#),
            "{result}"
        );
        assert!(result.contains(r#""examples":[1,4],"sample":"01:00:00 WARN 故障, \"电机\"""#));
        assert!(result
            .contains(r#""matched":3,"warnings":2,"errors":0,"fatal":1,"tracked":2,"listed":1"#));
        let csv = fs::read_to_string(&out).unwrap();
        assert!(csv.starts_with("\u{feff}level,count"));
        assert!(
            csv.ends_with(
                "warn,2,1,4,01:00:00,01:00:03,\"01:00:00 WARN 故障, \"\"电机\"\"\",false\r\n"
            ),
            "{csv}"
        );
        assert_eq!(fs::read(&src).unwrap(), bytes);
    }
}

#[test]
fn intersects_time_line_level_and_regular_expression_filters() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("mixed.log");
    fs::write(&src,"23:59:59 ERROR bus1\n23:59:59 WARN bus1\n00:00:00 error bus1\n08:00:00 FATAL bus1\n00:00:00 FATAL bus2\n00:00:00 FATAL bus3\n00:00:00 FATAL bus1\n").unwrap();
    let result = ok(
        &src,
        &[
            "--include-regex",
            "BUS[12]",
            "--ignore-case",
            "--exclude",
            "bus2",
            "--time-format",
            "clock",
            "--since",
            "23:59:59",
            "--until",
            "00:02:00",
            "--from-line",
            "2",
            "--to-line",
            "6",
            "--min-level",
            "error",
            "--top",
            "0",
        ],
    );
    assert_eq!(result.lines().count(), 1);
    assert!(
        result.contains(
            r#""scanned":6,"considered":2,"matched":1,"warnings":0,"errors":1,"fatal":0"#
        ),
        "{result}"
    );
    assert!(result.contains(r#""count_only":true"#));
}

#[test]
fn invalid_bytes_and_untracked_keys_are_disclosed_without_losing_later_hits() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("long.log");
    let mut bytes = b"\xff ERROR first\n".to_vec();
    bytes.extend_from_slice(
        format!("{} ERROR 2\n正常\n🚗 FATAL stop\n", "x".repeat(300000)).as_bytes(),
    );
    fs::write(&src, bytes).unwrap();
    let output = ok(&src, &["--encoding", "utf-8"]);
    assert!(output.contains(r#""matched":3"#));
    assert!(output.contains(r#""ungrouped":1,"first_ungrouped":2,"invalid_lines":1"#));
    assert!(output.contains(r#""column":4,"length":5"#));
    fs::write(&src, "").unwrap();
    assert!(ok(&src, &[]).starts_with(r#"{"scanned":0,"considered":0,"matched":0,"#));
}

#[test]
fn rejects_bad_arguments_and_preserves_existing_files_even_through_a_hard_link() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("errors.log");
    let existing = tmp.path().join("out.csv");
    let alias = tmp.path().join("alias.tmp");
    fs::write(&src, "ERROR fault").unwrap();
    fs::write(&existing, "old").unwrap();
    fs::hard_link(&src, &alias).unwrap();
    for args in [
        vec!["--min-level", "debug"],
        vec!["--group=broken"],
        vec!["--top=-1"],
        vec!["--top", "20001"],
        vec!["--top", "1", "--top", "2"],
        vec!["--include-regex", "("],
        vec!["--from-line=0"],
        vec![
            "--top=0",
            "--out",
            existing.to_str().unwrap(),
            "--overwrite",
        ],
        vec!["--overwrite"],
        vec!["--out", existing.to_str().unwrap()],
        vec!["--out", alias.to_str().unwrap(), "--overwrite"],
        vec!["--out", src.to_str().unwrap(), "--overwrite"],
    ] {
        let result = run(&src, &args);
        assert_eq!(result.status.code(), Some(2), "{args:?}");
        assert!(result.stdout.is_empty());
    }
    assert!(ok(&src, &["--help"]).contains("--min-level warn|error|fatal"));
    assert_eq!(fs::read_to_string(&src).unwrap(), "ERROR fault");
    assert_eq!(fs::read_to_string(&existing).unwrap(), "old");
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 3);
}
