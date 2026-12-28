use lumelog_core::encoding::{encode_all, EncodingLabel::*};
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn run(left: &Path, right: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lumelog"))
        .args(["diff", "--file"])
        .arg(left)
        .arg("--against")
        .arg(right)
        .args(args)
        .output()
        .unwrap()
}
fn rows(output: Output, code: i32) -> Vec<Value> {
    assert_eq!(
        output.status.code(),
        Some(code),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect()
}

#[test]
fn compares_different_encodings_and_exports_normalized_context() {
    let dir = tempfile::tempdir().unwrap();
    let left = dir.path().join("设备.log");
    let right = dir.path().join("new.log");
    let out = dir.path().join("改动.diff");
    for (a, b) in [(Gbk, Utf16Le), (Utf8Bom, Gb18030), (Utf16Be, Utf8)] {
        fs::write(&left, encode_all(a, "开机\r\n记录\r\n保护").bytes).unwrap();
        fs::write(&right, encode_all(b, "开机\n温度\n记录\n保护\n").bytes).unwrap();
        let result = rows(
            run(
                &left,
                &right,
                &[
                    "--encoding",
                    a.as_str(),
                    "--against-encoding",
                    b.as_str(),
                    "--head",
                    "1",
                    "--out",
                    out.to_str().unwrap(),
                    "--overwrite",
                    "--check",
                ],
            ),
            3,
        );
        assert_eq!(result.len(), 2);
        assert_eq!(
            result[0],
            serde_json::json!({"block":1,"left_line":2,"left_count":0,"right_line":2,"right_count":1})
        );
        assert_eq!(result[1]["blocks"], 2);
        assert_eq!(result[1]["modified"], 1);
        assert_eq!(result[1]["inserted"], 1);
        assert_eq!(result[1]["unchanged"], 2);
        assert_eq!(fs::read_to_string(&out).unwrap(),"--- a/设备.log\n+++ b/new.log\n@@ -1,3 +1,4 @@\n 开机\n+温度\n 记录\n-保护\n\\ No newline at end of file\n+保护\n");
    }
}

#[test]
fn independent_ranges_ignore_only_requested_changes_and_keep_line_numbers() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a");
    let b = dir.path().join("b");
    let out = dir.path().join("out");
    fs::write(&a, "head\n ECU  rpm\t12 \nwarn\nok\nold\n").unwrap();
    fs::write(&b, "x\ny\nz\necu rpm 12\nerror\nok\n").unwrap();
    let result = rows(
        run(
            &a,
            &b,
            &[
                "--left-range",
                "2:4",
                "--right-range",
                "4:",
                "--ignore-case",
                "--ignore-space",
                "--head",
                "9",
                "--out",
                out.to_str().unwrap(),
                "--context",
                "0",
            ],
        ),
        0,
    );
    assert_eq!(result.len(), 2);
    assert_eq!(result[0]["left_line"], 3);
    assert_eq!(result[0]["right_line"], 5);
    assert_eq!(result[1]["ignored"], 1);
    assert_eq!(result[1]["unchanged"], 2);
    assert_eq!(
        fs::read_to_string(&out).unwrap(),
        "--- a/a\n+++ b/b\n@@ -3 +5 @@\n-warn\n+error\n"
    );
    let same = rows(
        run(
            &a,
            &b,
            &[
                "--left-range",
                "2",
                "--right-range",
                "4",
                "--ignore-case",
                "--ignore-space",
                "--check",
            ],
        ),
        0,
    );
    assert_eq!(same[0]["different"], false);
    assert_eq!(same[0]["ignored"], 1);
    assert_eq!(run(&a, &b, &["--left-range", "6:"]).status.code(), Some(1));
}

#[test]
fn empty_and_identical_sources_are_distinct_from_one_blank_row() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a");
    let b = dir.path().join("b");
    let out = dir.path().join("out");
    fs::write(&a, "").unwrap();
    fs::write(&b, "\n").unwrap();
    let result = rows(
        run(&a, &b, &["--head", "1", "--out", out.to_str().unwrap()]),
        0,
    );
    assert_eq!(result[1]["inserted"], 1);
    assert_eq!(result[1]["left_lines"], 0);
    assert_eq!(result[1]["right_lines"], 1);
    assert_eq!(
        fs::read_to_string(&out).unwrap(),
        "--- a/a\n+++ b/b\n@@ -0,0 +1 @@\n+\n"
    );
    let result = rows(
        run(
            &b,
            &b,
            &["--check", "--out", out.to_str().unwrap(), "--overwrite"],
        ),
        0,
    );
    assert_eq!(result[0]["blocks"], 0);
    assert_eq!(fs::read(&out).unwrap(), b"");
}

#[test]
fn refuses_aliases_of_both_inputs_and_never_publishes_invalid_decoding() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a");
    let b = dir.path().join("b");
    let out = dir.path().join("out");
    fs::write(&a, "a\n").unwrap();
    fs::write(&b, "b\n").unwrap();
    for p in [&a, &b] {
        fs::hard_link(p, &out).unwrap();
        for dst in [p, &out] {
            let res = run(&a, &b, &["--out", dst.to_str().unwrap(), "--overwrite"]);
            assert_eq!(res.status.code(), Some(2));
            assert!(res.stdout.is_empty());
        }
        fs::remove_file(&out).unwrap();
    }
    assert_eq!(fs::read(&a).unwrap(), b"a\n");
    assert_eq!(fs::read(&b).unwrap(), b"b\n");
    fs::write(&out, "keep").unwrap();
    assert_eq!(
        run(&a, &b, &["--out", out.to_str().unwrap()]).status.code(),
        Some(2)
    );
    fs::write(&b, b"b\n\xff").unwrap();
    let invalid = run(
        &a,
        &b,
        &[
            "--out",
            out.to_str().unwrap(),
            "--overwrite",
            "--against-encoding",
            "utf-8",
        ],
    );
    assert_eq!(invalid.status.code(), Some(1));
    assert!(invalid.stdout.is_empty());
    assert_eq!(fs::read_to_string(&out).unwrap(), "keep");
    let selected = rows(
        run(
            &a,
            &b,
            &["--against-encoding", "utf-8", "--right-range", ":1"],
        ),
        0,
    );
    assert_eq!(selected[0]["modified"], 1);
}

#[test]
fn rejects_malformed_or_duplicate_arguments_before_output() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a");
    fs::write(&a, "a").unwrap();
    for args in [
        &["--head", "-1"][..],
        &["--left-range", "0"],
        &["--right-range", "6:5"],
        &["--left-range", ":"],
        &["--left-range", "x:"],
        &["--context", "1"],
        &["--overwrite"],
        &["--check=1"],
        &["--ignore-space", "--ignore-space"],
        &["--against-encoding", "unknown"],
        &["--against", "other"],
    ] {
        let result = run(&a, &a, args);
        assert_eq!(result.status.code(), Some(2), "{args:?}");
        assert!(result.stdout.is_empty());
    }
}
