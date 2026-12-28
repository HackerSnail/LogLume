use lumelog_core::encoding::{encode_all, EncodingLabel::*};
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn run(file: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lumelog"))
        .args(["fields", "--file"])
        .arg(file)
        .args(args)
        .output()
        .unwrap()
}
fn ok(file: &Path, args: &[&str]) -> Vec<Value> {
    let result = run(file, args);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

#[test]
fn preserves_nested_values_and_sparse_late_keys_in_multiple_encodings() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("结构.jsonl");
    let target = tmp.path().join("report.csv");
    let text="{\"id\":900719925474099312345,\"ecu\":{\"rpm\":-10.200},\"msg\":\"中,文\\n换行\"}\r\n\nbad\n{\"msg\":\"=1+1\",\"late\":true}";
    for enc in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030] {
        let data = encode_all(enc, text).bytes;
        fs::write(&src, &data).unwrap();
        let out = ok(
            &src,
            &[
                "--input",
                "jsonl",
                "--encoding",
                enc.as_str(),
                "--head",
                "1",
                "--out",
                target.to_str().unwrap(),
                "--overwrite",
            ],
        );
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["fields"]["id"], "900719925474099312345");
        assert_eq!(out[0]["fields"]["ecu.rpm"], "-10.200");
        assert_eq!(
            out[1]["keys"],
            serde_json::json!(["id", "ecu.rpm", "msg", "late"])
        );
        assert_eq!(out[1]["blank"], 1);
        assert_eq!(out[1]["parsed"], 2);
        assert_eq!(out[1]["first_error"]["line"], 3);
        assert_eq!(fs::read_to_string(&target).unwrap(),"\u{feff}原始行号,id,ecu.rpm,msg,late\r\n1,900719925474099312345,-10.200,\"中,文\n换行\",\r\n4,,,'=1+1,true\r\n");
        assert_eq!(fs::read(&src).unwrap(), data);
    }
}

#[test]
fn selected_columns_follow_the_requested_order_and_source_filters() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("mixed.log");
    let target = tmp.path().join("report.tsv");
    fs::write(&src,"01:01:00 INFO boot\n01:02:00 level=WARN rpm=12 msg=\"电机 台架\"\n01:02:30 level=WARN rpm=-4\n01:03:00 level=WARN rpm=9\n").unwrap();
    let report = ok(
        &src,
        &[
            "--input",
            "logfmt",
            "--from-line",
            "2",
            "--time-format",
            "clock",
            "--until",
            "01:02:30",
            "--include",
            "warn",
            "--ignore-case",
            "--field",
            "msg",
            "--field",
            "rpm",
            "--out",
            target.to_str().unwrap(),
        ],
    );
    assert_eq!(report[0]["parsed"], 2);
    assert_eq!(report[0]["malformed"], 0);
    assert_eq!(
        fs::read_to_string(&target).unwrap(),
        "\u{feff}原始行号\tmsg\trpm\r\n2\t电机 台架\t12\r\n3\t\t-4\r\n"
    );
}

#[test]
fn jsonl_stream_has_no_summary_and_preserves_values_beyond_the_grid_limit() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("mixed.log");
    let target = tmp.path().join("report.ndjson");
    let text = "温度".repeat(3000);
    fs::write(
        &src,
        format!("INFO [ECU] {text}\nx=1 msg=\"=test\"\n{{\"id\":3}}\n"),
    )
    .unwrap();
    let report = ok(
        &src,
        &[
            "--out",
            target.to_str().unwrap(),
            "--field",
            "msg",
            "--field",
            "message",
            "--head",
            "0",
        ],
    );
    assert_eq!(report.len(), 1);
    assert_eq!(report[0]["parsed"], 3);
    let data = fs::read_to_string(&target).unwrap();
    let rows: Vec<Value> = data
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["fields"]["message"], text);
    assert_eq!(rows[1]["fields"]["msg"], "=test");
    assert_eq!(rows[2], serde_json::json!({"line":3,"fields":{}}));
}

#[test]
fn strict_mode_and_missing_fields_never_publish_partial_or_empty_reports() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("events.log");
    let target = tmp.path().join("report.jsonl");
    fs::write(&src, b"x=1\nx=2\nbad private-data\nx=\xff\n").unwrap();
    fs::write(&target, "original").unwrap();
    let stats = ok(&src, &["--encoding", "utf8"]);
    assert_eq!(stats[0]["malformed"], 2);
    assert_eq!(stats[0]["invalid_lines"], 1);
    for options in [
        vec!["--strict"],
        vec!["--field", "missing"],
        vec!["--include", "none"],
        vec!["--input", "jsonl"],
    ] {
        let mut args = vec![
            "--out",
            target.to_str().unwrap(),
            "--overwrite",
            "--encoding",
            "utf8",
        ];
        args.extend(options);
        let result = run(&src, &args);
        assert_eq!(result.status.code(), Some(1), "{args:?}");
        assert!(!String::from_utf8_lossy(&result.stderr).contains("private-data"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "original");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
    }
}

#[test]
fn rejects_unknown_flags_bad_fields_and_source_aliases() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("events.log");
    let link = tmp.path().join("alias");
    fs::write(&src, "x=1").unwrap();
    fs::hard_link(&src, &link).unwrap();
    for args in [
        vec!["--input", "bad"],
        vec!["--field", "a", "--field", "a"],
        vec!["--field="],
        vec!["--strict=0"],
        vec!["--head", "-1"],
        vec!["--format", "csv"],
        vec!["--out", "out", "--format", "xlsx"],
        vec!["--overwrite"],
        vec!["--out", link.to_str().unwrap(), "--overwrite"],
        vec!["--out", src.to_str().unwrap(), "--overwrite"],
        vec!["--input", "text", "--input", "auto"],
        vec!["--no-such-option"],
    ] {
        assert_eq!(run(&src, &args).status.code(), Some(2), "{args:?}");
    }
    assert_eq!(fs::read_to_string(&src).unwrap(), "x=1");
    assert!(String::from_utf8(run(&src, &["--help"]).stdout)
        .unwrap()
        .contains("--input auto|jsonl|logfmt|text"));
}

#[test]
fn wide_logs_need_explicit_csv_columns_but_jsonl_keeps_every_key() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("sparse.log");
    let target = tmp.path().join("wide.csv");
    let text: String = (0..300).map(|i| format!("k{i}=ok\n")).collect();
    fs::write(&src, text).unwrap();
    let path = target.to_str().unwrap();
    assert_eq!(run(&src, &["--out", path]).status.code(), Some(1));
    assert!(!target.exists());
    let report = ok(&src, &["--out", path, "--format", "jsonl"]);
    assert_eq!(report[0]["more_keys"], true);
    assert_eq!(report[0]["keys"].as_array().unwrap().len(), 256);
    assert!(fs::read_to_string(&target)
        .unwrap()
        .ends_with("{\"line\":300,\"fields\":{\"k299\":\"ok\"}}\n"));
    let report = ok(&src, &["--field", "k299", "--out", path, "--overwrite"]);
    assert_eq!(report[0]["more_keys"], false);
    assert!(fs::read_to_string(&target).unwrap().ends_with("300,ok\r\n"));
}

#[test]
fn regex_first_match_declares_stable_columns_and_keeps_raw_values() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("诊断.log");
    let out = tmp.path().join("设备.tsv");
    let text = "header\r\n\r\n  Ecu%0038(电机)  ECU%9\r\n  ECU%007\r\nother\r\n  ECU%4(=B2)\r\n";
    let pattern = r"^  ECU%(?<id>[0-9]+)(?:\((?<名称>[^)]+)\))?";
    for encoding in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030] {
        let bytes = encode_all(encoding, text).bytes;
        fs::write(&src, &bytes).unwrap();
        let lines = ok(
            &src,
            &[
                "--pattern",
                pattern,
                "--ignore-case",
                "--encoding",
                encoding.as_str(),
                "--head",
                "2",
                "--from-line",
                "2",
                "--out",
                out.to_str().unwrap(),
                "--overwrite",
            ],
        );
        assert_eq!(lines.len(), 3);
        assert_eq!(
            lines[0],
            serde_json::json!({"line":3,"fields":{"id":"0038","名称":"电机"}})
        );
        assert_eq!(
            lines[1],
            serde_json::json!({"line":4,"fields":{"id":"007","名称":""}})
        );
        assert_eq!(lines[2]["keys"], serde_json::json!(["id", "名称"]));
        assert_eq!(lines[2]["parsed"], 3);
        assert_eq!(lines[2]["blank"], 1);
        assert_eq!(lines[2]["malformed"], 1);
        assert_eq!(lines[2]["first_error"]["line"], 5);
        assert_eq!(
            fs::read_to_string(&out).unwrap(),
            "\u{feff}原始行号\tid\t名称\r\n3\t0038\t电机\r\n4\t007\t\r\n6\t4\t'=B2\r\n"
        );
        assert_eq!(fs::read(&src).unwrap(), bytes);
    }
}

#[test]
fn regex_filters_before_parsing_and_reorders_without_rounding() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("raw.log");
    let out = tmp.path().join("data.jsonl");
    fs::write(
        &src,
        "irrelevant\n01:02:03 ECU/90071992547409931234:-0.00040 ECU/1:2\n01:02:04 ecu/9:0\n",
    )
    .unwrap();
    let stats = ok(
        &src,
        &[
            "--input",
            "regex",
            "--pattern",
            r"ECU/(?<seq>[0-9]+):(?<v>[-0-9.]+)",
            "--field",
            "v",
            "--field",
            "seq",
            "--strict",
            "--time-format",
            "clock",
            "--since",
            "01:02:03",
            "--include",
            "ECU/",
            "--out",
            out.to_str().unwrap(),
        ],
    );
    assert_eq!(stats[0]["keys"], serde_json::json!(["v", "seq"]));
    assert_eq!(stats[0]["parsed"], 1);
    assert_eq!(
        fs::read_to_string(out).unwrap(),
        "{\"line\":2,\"fields\":{\"v\":\"-0.00040\",\"seq\":\"90071992547409931234\"}}\n"
    );
    let none = ok(&src, &["--pattern", "(?<id>missing)"]);
    assert_eq!(none[0]["keys"], serde_json::json!(["id"]));
    assert_eq!(none[0]["malformed"], 3);
}

#[test]
fn regex_diagnostics_protect_existing_files_and_leave_no_stages() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("sample.log");
    let target = tmp.path().join("report.csv");
    fs::write(&src, "number=12\nprivate-line\n").unwrap();
    fs::write(&target, "keep me").unwrap();
    let pat = r"number=(?<id>[0-9]+)";
    for (code, extras) in [
        (2, vec!["--input", "regex"]),
        (2, vec!["--input", "jsonl", "--pattern", pat]),
        (2, vec!["--input", "auto", "--pattern", pat]),
        (2, vec!["--pattern", "(abc)"]),
        (2, vec!["--pattern", "(?<id>"]),
        (2, vec!["--pattern", pat, "--field", "missing"]),
        (2, vec!["--pattern", pat, "--pattern", pat]),
        (1, vec!["--pattern", pat, "--strict"]),
        (1, vec!["--pattern", "(?<zero>^)"]),
        (1, vec!["--pattern", "(?<none>missing)"]),
    ] {
        let mut args = vec!["--out", target.to_str().unwrap(), "--overwrite"];
        args.extend(extras);
        let result = run(&src, &args);
        assert_eq!(result.status.code(), Some(code), "{args:?}");
        assert!(!String::from_utf8_lossy(&result.stderr).contains("private-line"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "keep me");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
    }
}

#[test]
fn errors_only_keeps_exact_decoded_text_reasons_and_original_line_numbers() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("log.txt");
    let target = tmp.path().join("bad.tsv");
    let body = format!(
        "filtered\nid=1\n\n  =B2\nid=0004\n{}\n",
        "温度".repeat(3000)
    );
    let mut bytes = body.into_bytes();
    bytes.extend_from_slice(b"bad:\xff\n");
    fs::write(&src, bytes).unwrap();
    let output = ok(
        &src,
        &[
            "--encoding",
            "utf8",
            "--errors-only",
            "--pattern",
            r"^id=(?<id>\d+)$",
            "--from-line",
            "2",
            "--head",
            "2",
            "--out",
            target.to_str().unwrap(),
        ],
    );
    assert_eq!(output.len(), 3);
    assert_eq!(output[0]["line"], 4);
    assert_eq!(output[0]["fields"]["text"], "  =B2");
    assert_eq!(output[1]["fields"]["text"], "温度".repeat(3000));
    assert_eq!(output[2]["keys"], serde_json::json!(["reason", "text"]));
    assert_eq!(output[2]["malformed"], 3);
    assert_eq!(output[2]["rows"], 3);
    assert_eq!(output[2]["parsed"], 2);
    assert_eq!(output[2]["blank"], 1);
    assert_eq!(output[2]["invalid_lines"], 1);
    let data = fs::read_to_string(target).unwrap();
    assert!(
        data.starts_with("\u{feff}原始行号\treason\ttext\r\n4\t未匹配正则表达式\t'  =B2\r\n6\t")
    );
    assert!(data.ends_with("7\t记录包含无效编码\tbad:�\r\n"));
}

#[test]
fn errors_only_rejects_conflicts_and_protects_existing_outputs_when_no_lines_qualify() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("log.txt");
    let target = tmp.path().join("bad.jsonl");
    fs::write(&src, "id=0001\nlost\n").unwrap();
    fs::write(&target, "old").unwrap();
    let base = [
        "--errors-only",
        "--out",
        target.to_str().unwrap(),
        "--overwrite",
    ];
    for (code, extra) in [
        (2, vec!["--strict"]),
        (2, vec!["--field", "id"]),
        (1, vec!["--to-line", "1"]),
        (1, vec!["--exclude", "lost"]),
    ] {
        let mut args = base.to_vec();
        args.extend(extra);
        assert_eq!(run(&src, &args).status.code(), Some(code));
        assert_eq!(fs::read_to_string(&target).unwrap(), "old");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
    }
    let mut args = base.to_vec();
    args.extend(["--field", "text"]);
    let result = ok(&src, &args);
    assert_eq!(result[0]["rows"], 1);
    assert_eq!(
        fs::read_to_string(&target).unwrap(),
        "{\"line\":2,\"fields\":{\"text\":\"lost\"}}\n"
    );
}
