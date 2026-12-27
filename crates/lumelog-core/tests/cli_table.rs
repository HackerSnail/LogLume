use lumelog_core::encoding::{encode_all, EncodingLabel};
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn table(input: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lumelog"))
        .args(["table", "--file"])
        .arg(input)
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn preview_and_export_use_the_same_reordered_columns_and_filtered_records() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("输入.txt");
    let output = dir.path().join("故障.TSV");
    let text = "仪器 03\r\nsep=;\r\nid;Value;note\r\nA;9007199254740992;Error:1\r\nB;9007199254740993;\"error:2\r\n温度高\"\r\nC;9007199254740994;正常\r\nD;9007199254740993;ERROR:4\r\n";
    fs::write(&input, encode_all(EncodingLabel::Utf16Be, text).bytes).unwrap();
    let run = table(
        &input,
        &[
            "--skip",
            "1",
            "--where",
            "2:ge:9007199254740992",
            "--where",
            "3:regex:^error:[0-9]",
            "--ignore-case",
            "--sort",
            "2",
            "--desc",
            "--head",
            "1",
            "--line-numbers",
            "--columns",
            "3,1",
            "--out",
            output.to_str().unwrap(),
        ],
    );
    assert!(
        run.status.success(),
        "{}",
        String::from_utf8_lossy(&run.stderr)
    );
    let data = String::from_utf8(run.stdout).unwrap();
    assert_eq!(data.lines().count(), 2);
    assert_eq!(
        data.lines().next().unwrap(),
        r#"{"line":5,"cells":["error:2\r\n温度高","B"]}"#
    );
    assert!(
        data.contains(r#""records":4,"matched":3,"columns":3,"lines":8,"skipped":2,"multiline":1"#),
        "{data}"
    );
    assert!(data.contains(r#""delimiter":";""#));
    assert!(data.contains(r#""header":["note","id"]"#));
    assert_eq!(fs::read_to_string(&output).unwrap(), "\u{feff}原始行号\tnote\tid\r\n5\t\"error:2\r\n温度高\"\tB\r\n8\tERROR:4\tD\r\n4\tError:1\tA\r\n");
}

#[test]
fn counts_only_and_headerless_gbk_custom_separator_preserve_the_first_record() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("设备.log");
    let output = dir.path().join("selected.txt");
    fs::write(
        &input,
        encode_all(EncodingLabel::Gbk, "1、上线\n10、\n2、上线\n5\n").bytes,
    )
    .unwrap();
    let mut flags = vec![
        "--delimiter",
        "、",
        "--no-header",
        "--encoding",
        "gbk",
        "--where",
        "2:empty",
    ];
    let res = table(&input, &flags);
    assert!(res.status.success());
    let stats = String::from_utf8(res.stdout).unwrap();
    assert_eq!(stats.lines().count(), 1);
    assert!(stats.contains(r#""records":4,"matched":2,"columns":2"#));
    assert!(stats.contains(r#""ragged":1,"first_ragged":4"#));
    assert!(stats.contains(r#""header":null"#));
    flags.extend([
        "--format",
        "tsv",
        "--no-bom",
        "--out",
        output.to_str().unwrap(),
        "--columns",
        "1,2",
    ]);
    assert!(table(&input, &flags).status.success());
    assert_eq!(fs::read(&output).unwrap(), b"10\t\r\n5\t\r\n");
    let res = table(
        &input,
        &[
            "--no-header",
            "--encoding",
            "gbk",
            "--delimiter",
            "、",
            "--head",
            "2",
            "--sort",
            "1",
            "--text-sort",
        ],
    );
    let rows = String::from_utf8(res.stdout).unwrap();
    assert_eq!(
        rows.lines().next().unwrap(),
        r#"{"line":1,"cells":["1","上线"]}"#
    );
    assert_eq!(
        rows.lines().nth(1).unwrap(),
        r#"{"line":2,"cells":["10",""]}"#
    );
}

#[test]
fn failed_exports_leave_the_input_other_files_and_links_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("in.csv");
    let output = dir.path().join("out.csv");
    let alias = dir.path().join("alias.csv");
    let original = "id,V\nx,8\ny,42\n";
    fs::write(&path, original).unwrap();
    fs::hard_link(&path, &alias).unwrap();
    fs::write(&output, b"previous").unwrap();
    for destination in [&path, &alias] {
        let res = table(
            &path,
            &["--out", destination.to_str().unwrap(), "--overwrite"],
        );
        assert_eq!(res.status.code(), Some(2));
        assert_eq!(fs::read_to_string(destination).unwrap(), original);
    }
    let out = output.to_str().unwrap();
    assert_eq!(table(&path, &["--out", out]).status.code(), Some(2));
    assert_eq!(
        table(&path, &["--out", out, "--overwrite", "--columns", "3"])
            .status
            .code(),
        Some(2)
    );
    assert_eq!(fs::read(&output).unwrap(), b"previous");
    fs::write(&path, "a,b\nbad,\"unterminated\n").unwrap();
    let res = table(&path, &["--out", out, "--overwrite"]);
    assert_eq!(res.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&res.stderr).contains("第 2 行"));
    assert_eq!(fs::read(&output).unwrap(), b"previous");
    fs::write(&path, original).unwrap();
    assert!(table(
        &path,
        &[
            "--out",
            out,
            "--overwrite",
            "--no-bom",
            "--where",
            "*:excludes:x"
        ]
    )
    .status
    .success());
    assert_eq!(fs::read(&output).unwrap(), b"id,V\r\ny,42\r\n");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
}

#[test]
fn invalid_or_ambiguous_arguments_exit_two() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("in.csv");
    fs::write(&path, "a,b\n1,2\n").unwrap();
    for args in [
        &["--desc"][..],
        &["--text-sort"],
        &["--columns", "1,1", "--head", "1"],
        &["--skip", "-1"],
        &["--no-bom"],
        &["--delimiter", "!!"],
        &["--delimiter", "\""],
        &["--head", "1", "--head", "2"],
        &["--where", "*:regex:["],
        &["--where", "2:ge:notANumber"],
        &["--where", "1:empty:x"],
        &["--where", "0:equals:x"],
        &["--where", "1:contains"],
        &["--where", "3:empty"],
        &["--where", "2:invalid:1"],
        &["--sort", "0"],
        &["--columns", "1"],
        &["--no-header=true"],
        &["--out="],
        &["--overwrite"],
        &["--format", "csv"],
        &["--line-numbers"],
        &["--sort", "3"],
    ] {
        let r = table(&path, args);
        assert_eq!(
            r.status.code(),
            Some(2),
            "{args:?} {}",
            String::from_utf8_lossy(&r.stderr)
        );
        assert!(r.stdout.is_empty());
    }
}
