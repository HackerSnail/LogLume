use super::*;
use crate::doc::DocFile;
use crate::encoding::{encode_all, EncodingLabel::*};
use std::fs;
use std::io;

fn build(text: &str, options: Options) -> Result<Table, CoreError> {
    Table::build(Data::Editor(text.to_owned()), options, |_| {}, || false)
}

fn rows(table: &Table) -> Vec<(u64, Vec<String>)> {
    let mut result = Vec::new();
    table
        .visit(0..table.len(), |row| {
            result.push((row.line, row.cells.to_vec()));
            Ok(())
        })
        .unwrap();
    result
}

#[test]
fn auto_detects_record_widths_and_honors_quotes_and_optional_separator_directive() {
    assert_eq!(
        detect_delimiter("name\tnote\nabc\t\"a,b,c\"\nxyz\t\"1,2\"\n"),
        '\t'
    );
    assert_eq!(detect_delimiter("id;V;Hz\nA;0,2;4,5\nB;0,8;1,2"), ';');
    assert_eq!(detect_delimiter("id|X|Y\n1|\"a,b\"\r\n2|a|c\n"), '|');
    let table = build(
        "preamble\nsep=;\nid;V\nx;0,30\ny;1,02\n",
        Options {
            skip_lines: 1,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(table.summary().delimiter, ';');
    assert_eq!(table.summary().skipped, 2);
    assert_eq!(rows(&table)[0], (4, vec!["x".into(), "0,30".into()]));
    let custom = build(
        "甲、乙\n\"a、b\"、中",
        Options {
            delimiter: Some('、'),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(rows(&custom)[0].1, ["a、b", "中"]);
}

#[test]
fn quoted_crlf_and_wide_rows_keep_values_and_jump_to_first_physical_line() {
    let tail = (1..=80)
        .map(|i| i.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let text = format!(
        "id,note,数值\r\n001,\"速度,\r\n\"\"测试\"\" 🚗\",3.14\r\n002,正常,20\r\n003,{tail}\r\n"
    );
    let table = build(&text, Options::default()).unwrap();
    let s = table.summary();
    assert_eq!(
        (
            s.lines,
            s.records,
            s.columns,
            s.multiline,
            s.ragged,
            s.first_ragged
        ),
        (5, 3, 81, 1, 1, Some(5))
    );
    assert_eq!(s.header.as_ref().unwrap(), &["id", "note", "数值"]);
    let data = rows(&table);
    assert_eq!(
        data[0],
        (
            2,
            vec!["001".into(), "速度,\r\n\"测试\" 🚗".into(), "3.14".into()]
        )
    );
    assert_eq!(data[1].0, 4);
    assert_eq!(data[2].0, 5);
    assert_eq!(data[2].1[80], "80");
    let mut buf = Vec::new();
    table
        .write(
            0..3,
            &Output {
                bom: false,
                ..Default::default()
            },
            &mut buf,
            |_| {},
            || false,
        )
        .unwrap();
    assert_eq!(String::from_utf8(buf).unwrap(), text);
}

#[test]
fn quoted_blank_empty_trailing_and_unquoted_inch_marks_round_trip_distinctly() {
    let t = build(
        "abc\n\n\"\"\n \n1/2\" x\n\"a\n\nb\"\nquoted,\"\",\n",
        Options::default(),
    )
    .unwrap();
    let data = rows(&t);
    assert_eq!(
        data.iter().map(|r| r.0).collect::<Vec<_>>(),
        [3, 4, 5, 6, 9]
    );
    assert_eq!(data[0].1, [""]);
    assert_eq!(data[1].1, [" "]);
    assert_eq!(data[2].1, ["1/2\" x"]);
    assert_eq!(data[3].1, ["a\n\nb"]);
    assert_eq!(data[4].1, ["quoted", "", ""]);
    assert_eq!(t.summary().skipped, 1);
    let mut out = Vec::new();
    t.write(
        0..t.len(),
        &Output {
            bom: false,
            ..Output::default()
        },
        &mut out,
        |_| {},
        || false,
    )
    .unwrap();
    let reread = build(std::str::from_utf8(&out).unwrap(), Options::default()).unwrap();
    assert_eq!(
        rows(&reread).into_iter().map(|r| r.1).collect::<Vec<_>>(),
        data.into_iter().map(|r| r.1).collect::<Vec<_>>()
    );
}

#[test]
fn every_encoding_supports_unindexed_reads_reordered_pages_and_safe_tsv_output() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("测试.csv");
    let input = "ID,Value,Note\r\n甲,10,\"上\n下\"\r\n乙,2,\"a,b\"\r\n丙,2,\"a\"\"b\"\n丁,,\n";
    for enc in [Utf8, Utf8Bom, Utf16Le, Utf16Be, Gbk, Gb18030, Big5] {
        let encoded = encode_all(enc, input);
        assert_eq!(encoded.replace_count, 0, "{enc:?}");
        fs::write(&path, encoded.bytes).unwrap();
        let mut doc = DocFile::open_deferred(&path, u64::MAX).unwrap();
        doc.set_encoding(enc).unwrap();
        let t = Table::build(
            Data::File(doc.read_snapshot().unwrap()),
            Options {
                order: Some(Order {
                    column: 1,
                    descending: false,
                    mode: SortMode::Auto,
                }),
                ..Default::default()
            },
            |_| {},
            || false,
        )
        .unwrap();
        let data = rows(&t);
        assert_eq!(
            data.iter().map(|(n, _)| *n).collect::<Vec<_>>(),
            [4, 5, 2, 6]
        );
        assert_eq!(data[2].1[2], "上\n下");
        let mut out = Vec::new();
        let opt = Output {
            delimiter: '\t',
            line_numbers: true,
            columns: vec![2, 0],
            ..Default::default()
        };
        assert_eq!(t.write(0..3, &opt, &mut out, |_| {}, || false).unwrap(), 3);
        assert_eq!(String::from_utf8(out).unwrap(),
            "\u{feff}原始行号\tNote\tID\r\n4\ta,b\t乙\r\n5\t\"a\"\"b\"\t丙\r\n2\t\"上\n下\"\t甲\r\n", "{enc:?}");
        assert!(t.visit(1..5, |_| Ok(())).is_err());
    }
}

#[test]
fn invalid_records_conditions_and_output_columns_fail_explicitly() {
    for (input, detail) in [
        ("a,b\none,\"two\nthree\n", "第 2 行"),
        ("a,b\n\"x\"z,y\n", "结束引号后"),
        (&format!("a,b\n{}x", ",".repeat(MAX_COLUMNS)), "4096"),
    ] {
        let error = build(
            input,
            Options {
                delimiter: Some(','),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(error.to_string().contains(detail), "{error}");
    }
    for (column, comparison, value) in [
        (0, Comparison::Regex, "["),
        (1, Comparison::Greater, "NaN"),
        (2, Comparison::Contains, "x"),
        (1, Comparison::Equals, ""),
    ] {
        let opts = Options {
            conditions: vec![Condition {
                column: Some(column),
                comparison,
                value: value.into(),
                case_sensitive: true,
            }],
            ..Default::default()
        };
        assert!(matches!(
            build("a,b\n1,2", opts),
            Err(CoreError::InvalidPattern(_))
        ));
    }
    let t = build("a,b\n1,2", Options::default()).unwrap();
    let mut out = vec![];
    assert!(t
        .write(
            0..1,
            &Output {
                columns: vec![2],
                ..Default::default()
            },
            &mut out,
            |_| {},
            || false
        )
        .is_err());
    assert!(out.is_empty());
}

#[test]
fn all_conditions_and_stable_sort_work_across_missing_numeric_and_text_values() {
    use Comparison::*;
    let input = "id;value;note\nx;9007199254740993;Run\ny;9.007199254740992e15;run\nz;0;run\nw;01;run\nv;1;run\nu;2;idle\ns;n/a;Run\nq;;run\nt\n";
    let matching = |column, comparison, value: &str| Condition {
        column,
        comparison,
        value: value.to_owned(),
        case_sensitive: false,
    };
    let by = |mode, descending, conditions| {
        let table = build(
            input,
            Options {
                conditions,
                order: Some(Order {
                    mode,
                    descending,
                    column: 1,
                }),
                ..Default::default()
            },
        )
        .unwrap();
        rows(&table)
            .iter()
            .map(|(_, c)| c[0].clone())
            .collect::<Vec<_>>()
            .join("")
    };
    assert_eq!(by(SortMode::Auto, false, vec![]), "zwvuyxsqt");
    assert_eq!(by(SortMode::Auto, true, vec![]), "xyuwvzsqt");
    assert_eq!(by(SortMode::Text, false, vec![]), "zwvuyxsqt");
    assert_eq!(
        by(
            SortMode::Auto,
            true,
            vec![
                matching(Some(2), Regex, "^run$"),
                matching(Some(1), GreaterEqual, "1"),
                matching(Some(1), Less, "9007199254740993"),
                matching(None, Excludes, "v")
            ]
        ),
        "yw"
    );
    assert_eq!(
        by(
            SortMode::Auto,
            true,
            vec![matching(Some(1), NumberEqual, "1.0")]
        ),
        "wv"
    );
    assert_eq!(
        by(SortMode::Auto, true, vec![matching(Some(1), Empty, "")]),
        "qt"
    );
    assert_eq!(
        by(SortMode::Auto, true, vec![matching(None, NonEmpty, "")]),
        "xyuwvzsqt"
    );
}

#[test]
fn large_tables_include_last_record_and_report_cancellation_and_output_failure() {
    use std::cell::Cell;
    let text = format!("id,value\n{}tail,42", "sensor,2\n".repeat(500_000));
    let table = build(&text, Options::default()).unwrap();
    assert_eq!(table.len(), 500_001);
    let mut out = vec![];
    table
        .write(
            500_000..table.len(),
            &Output {
                header: false,
                bom: false,
                line_numbers: true,
                ..Default::default()
            },
            &mut out,
            |_| {},
            || false,
        )
        .unwrap();
    assert_eq!(out, b"500002,tail,42\r\n");
    let mut too_small = [0u8; 4];
    assert!(matches!(
        table.write(0..1, &Output::default(), &mut &mut too_small[..], |_|{}, ||false),
        Err(CoreError::Io(e)) if e.kind() == io::ErrorKind::WriteZero
    ));
    let stop = Cell::new(false);
    let err = table.write(
        0..table.len(),
        &Output::default(),
        &mut io::sink(),
        |n| stop.set(n >= 4096),
        || stop.get(),
    );
    assert!(matches!(err, Err(CoreError::Io(e)) if e.kind() == io::ErrorKind::Interrupted));
    stop.set(false);
    let cancelled = Table::build(
        Data::Editor(text),
        Options::default(),
        |p| stop.set(p.records >= 4096),
        || stop.get(),
    );
    assert!(matches!(cancelled, Err(CoreError::Io(e)) if e.kind() == io::ErrorKind::Interrupted));
}

#[test]
fn disk_changes_during_or_before_read_are_not_silently_exported() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("origin.csv");
    fs::write(&file, "a,b\ncat,1\ndog,2\n").unwrap();
    let doc = DocFile::open_deferred(&file, u64::MAX).unwrap();
    let table = Table::build(
        Data::File(doc.read_snapshot().unwrap()),
        Options::default(),
        |_| {},
        || false,
    )
    .unwrap();
    assert!(table
        .visit(0..1, |_| {
            fs::write(&file, "a,b\ncat,1\nfox,2\n")?;
            Ok(())
        })
        .is_err());
    assert!(table
        .visit(0..1, |_| panic!("must reject changes before callback"))
        .is_err());
    assert!(table
        .write(0..1, &Output::default(), &mut io::sink(), |_| {}, || false)
        .is_err());
}

#[test]
fn auto_detection_prefers_consistent_separators_over_decimal_commas_even_without_header() {
    for delim in [';', '\t', '|'] {
        assert_eq!(
            detect_delimiter(&format!("1,12{delim}3,14\n2,45{delim}4,67\n")),
            delim
        );
    }
    assert_eq!(detect_delimiter("1,2,3\n4,5,6\n"), ',');
}

proptest::proptest! {
    #![proptest_config(proptest::test_runner::Config::with_cases(60))]
    #[test]
    fn quoted_and_normalized_records_survive_export_and_reparse(
        source in proptest::collection::vec(
            proptest::collection::vec("[a-z0-3中🚗,;|\"\t\r\n ]{0,18}", 1..10), 1..12
        ),
        delim in proptest::sample::select(vec![',',';','\t','|','、']),
    ) {
        let input = source.iter().map(|row| {
            row.iter().map(|c| format!("\"{}\"", c.replace('"', "\"\""))).collect::<Vec<_>>().join(&delim.to_string())
        }).collect::<Vec<_>>().join("\r\n");
        let opts = Options { delimiter: Some(delim), header: false, ..Default::default() };
        let table = build(&input, opts.clone()).unwrap();
        let get = |t: &Table| rows(t).into_iter().map(|r|r.1).collect::<Vec<_>>();
        proptest::prop_assert_eq!(get(&table), &source[..]);
        let mut out = vec![];
        table.write(0..table.len(), &Output { delimiter: delim, bom:false, header:false, ..Default::default() }, &mut out, |_|{}, ||false).unwrap();
        let back = build(std::str::from_utf8(&out).unwrap(), opts).unwrap();
        proptest::prop_assert_eq!(get(&back), source);
    }
}

#[test]
fn sorted_rows_keep_their_line_and_data_across_read_batches_and_cancel_mid_sort() {
    use std::cell::Cell;
    use std::fmt::Write;
    let mut input = "value,tag\n".to_owned();
    let n = 70_001;
    for i in 0..n {
        writeln!(input, "{},tag-{i}", (i * 523) % n).unwrap();
    }
    let opts = Options {
        order: Some(Order {
            mode: SortMode::Auto,
            column: 0,
            descending: true,
        }),
        ..Default::default()
    };
    let t = build(&input, opts.clone()).unwrap();
    let mut previous = n;
    t.visit(0..t.len(), |row| {
        let value = row.cells[0].parse::<u64>().unwrap();
        assert_eq!(previous, value + 1);
        assert_eq!(value, ((row.line - 2) * 523) % n);
        assert_eq!(row.cells[1], format!("tag-{}", row.line - 2));
        previous = value;
        Ok(())
    })
    .unwrap();
    assert_eq!(previous, 0);
    let checks = Cell::new(None);
    let result = Table::build(
        Data::Editor(input),
        opts,
        |p| {
            if p.sorting {
                checks.set(Some(0));
            }
        },
        || {
            if let Some(n) = checks.get() {
                checks.set(Some(n + 1));
                return n >= 2;
            }
            false
        },
    );
    assert!(matches!(result, Err(CoreError::Io(e)) if e.kind() == io::ErrorKind::Interrupted));
}
