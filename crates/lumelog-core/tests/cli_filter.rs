use lumelog_core::encoding::{encode_all, EncodingLabel::*};
use std::fs;
use std::path::Path;
use std::process::Command;

fn filter(file: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_lumelog"));
    cmd.args(["filter", "--file"]).arg(file);
    cmd
}

#[test]
fn contexts_are_unique_and_exclusions_stay_excluded_in_original_encoding() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("台架.log");
    let dst = dir.path().join("结果.log");
    let text = "skip\r\n暖机\nERROR 测试\r\nWARN DEBUG\n  ok\r\nwarning\n调试末行\r";
    let want = "暖机\nERROR 测试\r\n  ok\r\nwarning\n调试末行\r";
    for label in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030] {
        fs::write(&src, encode_all(label, text).bytes).unwrap();
        let out = filter(&src)
            .args([
                "--encoding",
                label.as_str(),
                "--include",
                "Error",
                "--include-regex",
                "warn(ing)?",
                "--any",
                "--ignore-case",
                "--exclude-regex",
                r"\bDEBUG\b",
                "--before",
                "1",
                "--after",
                "2",
                "--out",
            ])
            .arg(&dst)
            .args(["--overwrite"])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let summary = String::from_utf8(out.stdout).unwrap();
        assert!(
            summary.contains(r#""scanned":7,"matched":2,"selected":5"#),
            "{summary}"
        );
        assert_eq!(
            fs::read(&dst).unwrap(),
            encode_all(label, want).bytes,
            "{label:?}"
        );
    }
}

#[test]
fn clock_wrap_and_line_range_are_intersected_without_an_output_file() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("clock.log");
    fs::write(
        &src,
        "[23:59:59] stop\n23:59:59,975 stop\nno clock\n00:00:00.001 stop\n10:00:00 stop\n",
    )
    .unwrap();
    let out = filter(&src)
        .args([
            "--include=stop",
            "--time-format",
            "clock",
            "--since",
            "23:59:59",
            "--until",
            "00:00:00.002",
            "--from-line=2",
            "--keep-untimed",
            "--context",
            "3",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let summary = String::from_utf8(out.stdout).unwrap();
    assert!(
        summary.contains(r#""scanned":5,"matched":2,"selected":3"#),
        "{summary}"
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn validates_options_and_patterns_before_touching_a_destination() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("input.log");
    let dst = dir.path().join("previous.log");
    fs::write(&src, "abc\n").unwrap();
    fs::write(&dst, "previous").unwrap();
    let cases: &[&[&str]] = &[
        &[],
        &["--include"],
        &["--include="],
        &["--include", "x", "--context=10001"],
        &["--include", "x", "--context", "2", "--after=1"],
        &["--to-line", "0"],
        &["--from-line", "4", "--to-line", "3"],
        &["--from-line=4", "--from-line=2"],
        &["--include=x", "--keep-untimed"],
        &["--time-format", "minutes"],
    ];
    for args in cases {
        let out = filter(&src)
            .arg("--out")
            .arg(&dst)
            .arg("--overwrite")
            .args(*args)
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty());
    }
    for args in [
        &["--include-regex", "("],
        &["--since", "not-a-date"],
        &["--time-pattern", "missing"],
    ] {
        let out = filter(&src)
            .arg("--out")
            .arg(&dst)
            .arg("--overwrite")
            .args(args)
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(1));
        assert!(out.stdout.is_empty());
    }
    assert_eq!(fs::read_to_string(&dst).unwrap(), "previous");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn never_overwrites_an_input_alias_and_requires_opt_in_to_replace_other_files() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("input.log");
    let alias = dir.path().join("alias.log");
    let dst = dir.path().join("previous.log");
    fs::write(&src, "abc\nxyz").unwrap();
    fs::hard_link(&src, &alias).unwrap();
    fs::write(&dst, "keep").unwrap();
    for path in [&src, &alias] {
        let result = filter(&src)
            .args(["--include=abc", "--overwrite", "--out"])
            .arg(path)
            .output()
            .unwrap();
        assert!(!result.status.success());
        assert_eq!(fs::read(path).unwrap(), b"abc\nxyz");
    }
    let result = filter(&src)
        .args(["--include=abc", "--out"])
        .arg(&dst)
        .output()
        .unwrap();
    assert!(!result.status.success());
    assert_eq!(fs::read(&dst).unwrap(), b"keep");
    let result = filter(&src)
        .args(["--include=abc", "--overwrite", "--out"])
        .arg(&dst)
        .output()
        .unwrap();
    assert!(result.status.success());
    assert_eq!(fs::read(&dst).unwrap(), b"abc\n");
}
