use super::*;
use crate::input::LineInput;
use lumelog_core::doc::DocFile;
use std::sync::Mutex;

fn input(text: &str) -> DocLines {
    let doc = DocFile::draft("initial", u64::MAX).unwrap();
    let input = LineInput {
        revision: doc.revision(),
        encoding: "UTF-8".into(),
        text: Some(text.into()),
    };
    DocLines::capture(Arc::new(Mutex::new(doc)), Some(input), None).unwrap()
}

fn auto() -> Options {
    Options {
        from: 1,
        ..Default::default()
    }
}

#[test]
fn fields_grow_in_order_without_reassigning_cells_from_earlier_frames() {
    let data = "id=123456789012345678901 name=台架\n".repeat(512)
        + r#"{"name":"电机","sensors":{"rpm":-1.23}}"#;
    let mut frames = vec![];
    let stats = auto().run(
        input(&data),
        &mut |frame| frames.push(frame),
        MAX_ROWS,
        MAX_TEXT,
    );
    assert!(stats.error.is_none());
    assert_eq!(stats.rows, 513);
    let Frame::Fields { columns, rows } = &frames[0] else {
        panic!()
    };
    assert_eq!(columns.len(), 2);
    assert_eq!(rows[0].cells, ["123456789012345678901", "台架"]);
    let Frame::Fields { columns, rows } = &frames[1] else {
        panic!()
    };
    assert_eq!(columns[2].key, "sensors.rpm");
    assert_eq!(rows[0].cells, ["", "电机", "-1.23"]);
    assert_eq!(stats.fields.unwrap().keys, ["id", "name", "sensors.rpm"]);
}

#[test]
fn malformed_only_and_original_line_range_are_consistent() {
    let text = "bad\n\nid=3\n{x\nINFO boot\nfail\nmore\n";
    let mut options = Options {
        from: 2,
        to: Some(6),
        ..auto()
    };
    let stats = options.run(input(text), &mut |_| {}, MAX_ROWS, MAX_TEXT);
    assert_eq!((stats.lines, stats.rows, stats.skipped), (6, 2, 3));
    let report = stats.fields.unwrap();
    assert_eq!((report.malformed, report.first_error), (2, Some(4)));
    options.errors_only = true;
    let mut output = vec![];
    let stats = options.run(
        input(text),
        &mut |frame| {
            let Frame::Fields { rows, columns } = frame else {
                panic!()
            };
            assert_eq!(columns[0].key, "reason");
            output.extend(rows);
        },
        MAX_ROWS,
        MAX_TEXT,
    );
    assert_eq!(stats.rows, 2);
    assert_eq!(output[0].line, 4);
    assert_eq!(output[1].cells[1], "fail");
    assert_eq!(stats.fields.unwrap().keys, report.keys);
}

#[test]
fn resume_points_to_first_omitted_match_including_sparse_records() {
    let text = "id=0\nid=1\nINFO omitted\nid=2\nid=3\n";
    for (rows, bytes) in [(2, MAX_TEXT), (MAX_ROWS, 2)] {
        let mut opts = Options {
            keys: vec!["missing".into(), "id".into()],
            contains: "id=".into(),
            ..auto()
        };
        let mut ids = vec![];
        let mut send = |frame| {
            let Frame::Fields { rows, .. } = frame else {
                panic!()
            };
            for row in rows {
                assert!(row.cells[0].is_empty());
                ids.push(row.cells[1].clone());
            }
        };
        let stats = opts.run(input(text), &mut send, rows, bytes);
        assert_eq!(stats.lines, 3);
        opts.from = stats.fields.unwrap().next_line.unwrap();
        assert_eq!(opts.from, 4);
        let stats = opts.run(input(text), &mut send, rows, bytes);
        assert!(stats.fields.unwrap().next_line.is_none());
        assert_eq!(ids, ["0", "1", "2", "3"]);
    }
}

#[test]
fn validates_options_and_keeps_oversized_results_explicit() {
    let data = (0..50).map(|n| format!("k{n}=v ")).collect::<String>();
    let stats = auto().run(
        input(&data),
        &mut |frame| {
            let Frame::Fields { columns, rows } = frame else {
                panic!()
            };
            assert_eq!(columns.len(), 32);
            assert_eq!(rows[0].cells.len(), 32);
        },
        MAX_ROWS,
        MAX_TEXT,
    );
    assert_eq!(stats.fields.unwrap().keys.len(), 50);
    let mut options = Options {
        keys: vec!["k45".into(), "k1".into()],
        ..auto()
    };
    let stats = options.run(
        input(&data),
        &mut |frame| {
            let Frame::Fields { columns, .. } = frame else {
                panic!()
            };
            assert_eq!(columns[0].key, "k45");
        },
        MAX_ROWS,
        MAX_TEXT,
    );
    assert_eq!(stats.rows, 1);
    for keys in [
        vec!["".into()],
        vec!["k".into(), "k".into()],
        (0..33).map(|n| n.to_string()).collect(),
    ] {
        options.keys = keys;
        let stats = options.run(input(&data), &mut |_| panic!(), MAX_ROWS, MAX_TEXT);
        assert!(stats.error.is_some());
    }
    let stats = auto().run(
        input(&format!("msg={}", "🚗".repeat(5000))),
        &mut |_| {},
        MAX_ROWS,
        MAX_TEXT,
    );
    assert_eq!(stats.truncated_cells, 1);
}

#[test]
fn next_page_keeps_column_order_without_leaking_omitted_fields() {
    let mut options = Options {
        prior: vec!["id".into(), "msg".into()],
        ..auto()
    };
    let text = "msg=ok id=3\nlate=1 id=4\n";
    let stats = options.run(
        input(text),
        &mut |frame| {
            let Frame::Fields { columns, rows } = frame else {
                panic!()
            };
            assert_eq!(columns.len(), 2);
            assert_eq!(rows[0].cells, ["3", "ok"]);
        },
        1,
        MAX_TEXT,
    );
    let report = stats.fields.unwrap();
    assert_eq!(report.keys, ["id", "msg"]);
    options.from = report.next_line.unwrap();
    let stats = options.run(
        input(text),
        &mut |frame| {
            let Frame::Fields { columns, rows } = frame else {
                panic!()
            };
            assert_eq!(columns[2].key, "late");
            assert_eq!(rows[0].cells, ["4", "", "1"]);
        },
        1,
        MAX_TEXT,
    );
    assert_eq!(stats.fields.unwrap().keys, ["id", "msg", "late"]);
}

#[test]
fn custom_regex_assigns_stable_columns_even_across_pages_and_mismatches() {
    let mut opts = Options {
        builtin: Kind::Regex,
        pattern: Some(r"^id=(?<id>\d+)(?: (?<msg>.*))?$".into()),
        ignore_case: true,
        ..auto()
    };
    let text = "ID=001\nignored\nid=002  value  \ninvalid\n";
    let mut out = vec![];
    let mut receive = |frame| {
        let Frame::Fields { rows, columns } = frame else {
            panic!()
        };
        assert_eq!(columns[0].key, "id");
        assert_eq!(columns[1].key, "msg");
        out.extend(rows);
    };
    let stats = opts.run(input(text), &mut receive, 1, MAX_TEXT);
    assert_eq!(stats.rows, 1);
    let report = stats.fields.unwrap();
    assert_eq!(report.keys, ["id", "msg"]);
    assert_eq!(report.first_error, Some(2));
    assert_eq!(report.next_line, Some(3));
    opts.from = 3;
    let next = opts.run(input(text), &mut receive, 1, MAX_TEXT);
    assert_eq!(next.rows, 1);
    assert_eq!(out[0].cells, ["001", ""]);
    assert_eq!(out[1].cells, ["002", " value  "]);
    opts.keys = vec!["msg".into(), "id".into()];
    opts.run(
        input(text),
        &mut |frame| {
            let Frame::Fields { rows, columns } = frame else {
                panic!()
            };
            assert_eq!(columns[0].key, "msg");
            assert_eq!(rows[0].cells, [" value  ", "002"]);
        },
        MAX_ROWS,
        MAX_TEXT,
    );
    opts.from = 1;
    opts.errors_only = true;
    let stats = opts.run(
        input(text),
        &mut |frame| {
            let Frame::Fields { rows, columns } = frame else {
                panic!()
            };
            assert_eq!(columns[0].key, "reason");
            assert_eq!(rows[0].line, 2);
            assert_eq!(rows[1].line, 4);
            assert_eq!(rows[1].cells[1], "invalid");
        },
        MAX_ROWS,
        MAX_TEXT,
    );
    assert_eq!(stats.rows, 2);
    assert_eq!(stats.fields.unwrap().keys, ["id", "msg"]);
}

#[test]
fn validates_custom_regex_requests_and_caps_visible_columns() {
    let text = "0123456789".repeat(4);
    let mut opts = Options {
        builtin: Kind::Regex,
        ..auto()
    };
    for pattern in [None, Some("a".into()), Some("(?<x>".into())] {
        opts.pattern = pattern;
        assert!(opts
            .run(input(&text), &mut |_| panic!(), MAX_ROWS, MAX_TEXT)
            .error
            .is_some());
    }
    opts.pattern = Some((0..40).map(|n| format!("(?<k{n}>.)")).collect());
    let stats = opts.run(
        input(&text),
        &mut |frame| {
            let Frame::Fields { rows, columns } = frame else {
                panic!()
            };
            assert_eq!(columns.len(), 32);
            assert_eq!(rows[0].cells.len(), 32);
        },
        MAX_ROWS,
        MAX_TEXT,
    );
    assert_eq!(stats.rows, 1);
    assert_eq!(stats.fields.unwrap().keys.len(), 40);
    opts.keys = vec!["absent".into()];
    assert!(opts
        .run(input(&text), &mut |_| panic!(), MAX_ROWS, MAX_TEXT)
        .error
        .is_some());
    opts.builtin = Kind::Auto;
    assert!(opts
        .run(input(&text), &mut |_| panic!(), MAX_ROWS, MAX_TEXT)
        .error
        .is_some());
}
