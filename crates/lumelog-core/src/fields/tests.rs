use super::*;

fn pairs(fmt: Format, line: &str) -> Fields {
    fmt.parse(line).unwrap()
}

#[test]
fn raw_decimals_unicode_and_flattened_paths_are_lossless() {
    let fields = pairs(
        Format::Auto,
        r#" {"a.b":123456789012345678901234,"a":{"b":-1.2300e+030,"c":null},"msg":"电压\n\u26a1","a\\b":[1, 2],"flags":{},"ok":true} "#,
    );
    assert_eq!(
        fields,
        [
            (r"a\.b", "123456789012345678901234"),
            ("a.b", "-1.2300e+030"),
            ("a.c", "null"),
            ("msg", "电压\n⚡"),
            (r"a\\b", "[1, 2]"),
            ("flags", "{}"),
            ("ok", "true"),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
    );
}

#[test]
fn json_records_are_objects_with_distinct_bounded_paths() {
    for input in [
        "{}",
        "[]",
        "123",
        "null",
        r#"{"a":1,"a":2}"#,
        r#"{"a":{"b":1},"a":{"c":2}}"#,
        r#"{"key":1} trailing"#,
        r#"{"":1}"#,
        r#"{"k":"\uD800"}"#,
        r#"{"k":1,}"#,
        r#"{"a\nb":2}"#,
        r#"{"x":1}{"y":2}"#,
    ] {
        assert!(Format::Jsonl.parse(input).is_err(), "{input}");
    }
    let data = (0..=MAX_FIELDS)
        .map(|n| format!("\"k{n}\":0"))
        .collect::<Vec<_>>()
        .join(",");
    assert!(Format::Jsonl.parse(&format!("{{{data}}}")).is_err());
    let nested = format!("{}1{}", "{\"x\":".repeat(18), "}".repeat(18));
    let row = pairs(Format::Jsonl, &nested);
    assert_eq!(row[0].0.split('.').count(), 12);
    assert_eq!(row[0].1.matches("\"x\"").count(), 6);
}

#[test]
fn logfmt_handles_empty_fields_prefixes_embedded_equals_and_quotes() {
    let row = pairs(
        Format::Auto,
        r#"2026-12-03 10:55:06 [WARN] name="电机 \"A\"" code= note="" path=C:\logs\a id=foo=2 msg="起动\n完成""#,
    );
    assert_eq!(
        row,
        [
            ("@prefix", "2026-12-03 10:55:06 [WARN]"),
            ("name", "电机 \"A\""),
            ("code", ""),
            ("note", ""),
            ("path", r"C:\logs\a"),
            ("id", "foo=2"),
            ("msg", "起动\n完成"),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
    );
    assert_eq!(pairs(Format::Logfmt, "s=1\t运行=ok")[1].0, "运行");
    for input in [
        "bad",
        "ok=v bad",
        "key=\"bad",
        "key=\"v\"bad",
        "x=1 x=2",
        "=val",
        "prefix @prefix=1",
        "a=x\"y",
    ] {
        assert!(Format::Logfmt.parse(input).is_err(), "{input}");
    }
}

#[test]
fn text_logs_keep_the_original_label_and_message() {
    for (text, expected) in [
        (
            "[2026-12-27T01:02:03.123456Z] [Warn] [CAN] Lost: 3",
            ["2026-12-27T01:02:03.123456Z", "Warn", "CAN", "Lost: 3"],
        ),
        (
            "06:04:03,234 [ECU-2] ERROR 过温",
            ["06:04:03,234", "ERROR", "ECU-2", "过温"],
        ),
        ("警告：电机过载", ["", "警告", "", "电机过载"]),
        (
            "1700000000123 设备启动",
            ["1700000000123", "", "", "设备启动"],
        ),
        (
            "[INFO] config: C:\\a.txt",
            ["", "INFO", "", "config: C:\\a.txt"],
        ),
        (
            "INFO msg x=1 not a pair",
            ["", "INFO", "", "msg x=1 not a pair"],
        ),
    ] {
        let row = pairs(Format::Auto, text);
        assert_eq!(
            row.iter().map(|p| p.1.as_str()).collect::<Vec<_>>(),
            expected
        );
    }
    for s in [
        "",
        "informational",
        "false error",
        "errorCount",
        "17000000001234567890123",
        "maybe [WARN]",
    ] {
        assert!(Format::Text.parse(s).is_err(), "{s}");
    }
}
