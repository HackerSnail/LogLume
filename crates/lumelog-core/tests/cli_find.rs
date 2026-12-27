use lumelog_core::encoding::{encode_all, EncodingLabel};
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn find(dir: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lumelog"))
        .args(["find", "--dir"])
        .arg(dir)
        .args(args)
        .output()
        .unwrap()
}

fn ok(dir: &Path, args: &[&str]) -> String {
    let res = find(dir, args);
    assert!(
        res.status.success(),
        "{}",
        String::from_utf8_lossy(&res.stderr)
    );
    String::from_utf8(res.stdout).unwrap()
}

#[test]
fn json_lines_keep_both_paths_original_columns_escaped_text_and_first_match_per_line() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let child = dir.join("ECU 日志");
    fs::create_dir(&child).unwrap();
    let path = child.join("A.LOG");
    fs::write(
        &path,
        encode_all(
            EncodingLabel::Utf16Le,
            "上电\r\n🚗\t\"Fault\"\\fault\nFaulted\n",
        )
        .bytes,
    )
    .unwrap();
    fs::write(child.join("backup.LOG"), "Fault").unwrap();
    fs::write(dir.join("root.txt"), "FAULT!").unwrap();
    fs::write(dir.join("skip.txt"), "FAULT!").unwrap();
    let output = ok(
        dir,
        &[
            "--pattern",
            "fault",
            "--word",
            "--ignore-case",
            "--include",
            "*.LOG",
            "--include",
            "root.txt; *.asc",
            "--exclude",
            "backup.*",
        ],
    );
    let lines: Vec<_> = output.lines().collect();
    assert_eq!(lines.len(), 3);
    assert!(lines[0].starts_with(r#"{"path":"root.txt","#));
    assert!(lines[1].starts_with(r#"{"path":"ECU 日志/A.LOG","#));
    assert!(lines[1].contains(&path.to_string_lossy().replace('\\', "\\\\")));
    assert!(lines[1].ends_with(r#""line":2,"column":5,"length":5,"encoding":"UTF-16 LE","text":"🚗\t\"Fault\"\\fault","mark":[4,9]}"#), "{}",lines[1]);
    assert!(lines[2].contains(r#""files":2,"matched_files":2,"hits":2"#));
    assert!(lines[2].contains(r#""truncated":false"#));
}

#[test]
fn reports_caps_binary_files_and_size_limits_and_scans_hidden_directories_on_request() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    fs::create_dir(dir.join(".hidden")).unwrap();
    fs::write(dir.join(".hidden/raw.log"), "value=4").unwrap();
    fs::write(dir.join("b.log"), "value=1\nvalue=2\nvalue=3").unwrap();
    fs::write(dir.join("binary"), b"PK\x03\x04value=5").unwrap();
    fs::File::create(dir.join("big"))
        .unwrap()
        .set_len(1048577)
        .unwrap();
    let mut args = vec![
        "--pattern",
        r"value=\d+$",
        "--regex",
        "--max-mib",
        "1",
        "--max",
        "0",
    ];
    let s = ok(dir, &args);
    assert_eq!(s.lines().count(), 1);
    assert!(
        s.contains(r#""hits":3"#) && s.contains(r#""skipped":2,"binary":1,"oversized":1"#),
        "{s}"
    );
    args.push("--hidden-dirs");
    assert!(ok(dir, &args).contains(r#""hits":4"#));
    args.push("--no-recursive");
    assert!(ok(dir, &args).contains(r#""hits":3"#));
    args[6] = "2";
    let s = ok(dir, &args);
    assert_eq!(s.lines().count(), 3);
    assert!(s.contains(r#""hits":2"#) && s.contains(r#""truncated":true"#));
}

#[test]
fn explicit_encoding_and_leading_dash_are_accepted() {
    let tmp = tempfile::tempdir().unwrap();
    fs::write(
        tmp.path().join("legacy"),
        encode_all(EncodingLabel::Gbk, "-温度高\n").bytes,
    )
    .unwrap();
    let s = ok(tmp.path(), &["--pattern=-温度", "--encoding", "cp936"]);
    assert!(s.contains(r#""encoding":"GBK","text":"-温度高","mark":[0,3]"#));
}

#[test]
fn usage_errors_fail_before_scanning_and_invalid_directories_are_engine_errors() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    for args in [
        vec!["--word"],
        vec!["--pattern="],
        vec!["--pattern", "a", "--max", "-3"],
        vec!["--pattern", "a", "--include=;"],
        vec!["--pattern", "a", "--exclude", "../parent"],
        vec!["--pattern", "a", "--max-mib", "0"],
        vec!["--pattern", "a", "--max-mib", "18446744073709551615"],
        vec!["--pattern", "a", "--pattern", "b"],
        vec!["--pattern", "a", "--encoding", "xyz"],
        vec!["--pattern", "a", "--hidden-dirs=false"],
        vec!["--pattern", "(", "--regex"],
        vec!["--pattern", "a", "--file", "path"],
    ] {
        let out = find(dir, &args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty());
    }
    let help = ok(dir, &["--help"]);
    assert!(help.contains("find --dir") && help.contains("--max-mib"));
    let bad = find(&dir.join("absent"), &["--pattern", "x"]);
    assert_eq!(bad.status.code(), Some(1));
    assert!(bad.stdout.is_empty());
}
