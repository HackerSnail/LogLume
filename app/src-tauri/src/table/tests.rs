use super::*;
use lumelog_core::doc::DocFile;
use lumelog_core::encoding::{encode_all, EncodingLabel};
use std::fs;

fn request(docs: &AppDocs, path: &Path) -> Request {
    let doc = DocFile::open_deferred(path, u64::MAX).unwrap();
    Request {
        revision: doc.revision(),
        encoding: doc.encoding().as_str().into(),
        text: None,
        doc_id: docs.insert(doc),
        conditions: vec![],
        header: true,
        delimiter: None,
        skip_lines: 0,
        order: None,
    }
}

fn build(docs: &AppDocs, req: Request) -> Session {
    let doc = docs.get(req.doc_id).unwrap();
    req.build(docs, &AtomicBool::new(false), |_, _| {
        assert!(
            doc.try_lock().is_ok(),
            "reading a table must not block the log"
        );
    })
    .unwrap()
}

fn selection(end: usize) -> Selection {
    Selection {
        session_id: 0,
        start: 0,
        end,
        columns: vec![],
        header: true,
        line_numbers: true,
        format: "tsv".into(),
    }
}

#[test]
fn sorted_pages_and_text_extraction_use_the_same_record_offsets_and_editor_data() {
    let dir = tempfile::tempdir().unwrap();
    let input = dir.path().join("data.csv");
    fs::write(&input, "old\ninput\n").unwrap();
    let docs = AppDocs::default();
    let mut req = request(&docs, &input);
    let note = format!("{}\n最后\n", "上🚗".repeat(400));
    req.text = Some(format!(
        "time,id,value,note\n12:10,3,19,\"{note}\"\n12:11,2,10,OK\n12:12,1,2,OK\n"
    ));
    req.order = Some(Sort {
        column: 2,
        descending: false,
        text: false,
    });
    req.conditions.push(Filter {
        column: Some(2),
        op: "ge".into(),
        value: "10".into(),
        case_sensitive: false,
    });
    let session = build(&docs, req);
    let summary = session.summary(7);
    assert!(summary.editor);
    assert_eq!(
        (
            summary.records,
            summary.matched,
            summary.columns,
            summary.multiline
        ),
        (3, 2, 4, 1)
    );
    let page = Window {
        session_id: 7,
        start: 0,
        end: 2,
        first_column: 2,
        end_column: 4,
    };
    let rows = session.page(&page).unwrap();
    assert_eq!(rows[0].line, 5);
    assert_eq!(rows[0].cells, ["10", "OK"]);
    assert_eq!(rows[1].clipped, [3]);
    assert!(rows[1].cells[1].ends_with('…'));
    assert!(rows[1].cells[1].len() <= MAX_CELL_PREVIEW + 3);
    let stop = AtomicBool::new(false);
    let cell = Selection {
        start: 1,
        columns: vec![3],
        format: "cell".into(),
        ..selection(2)
    };
    assert_eq!(
        session
            .output(&docs, cell, None, &stop, |_| {})
            .unwrap()
            .text
            .unwrap(),
        note
    );
    let pick = || Selection {
        columns: vec![1, 3],
        ..selection(2)
    };
    let text = session
        .output(&docs, pick(), None, &stop, |_| {})
        .unwrap()
        .text
        .unwrap();
    assert_eq!(
        text,
        format!("原始行号\tid\tnote\r\n5\t2\tOK\r\n2\t3\t\"{note}\"")
    );
    let file = dir.path().join("out.tsv");
    let result = session
        .output(&docs, pick(), Some(&file), &stop, |_| {})
        .unwrap();
    assert_eq!(result.written, 2);
    assert!(result.text.is_none());
    assert_eq!(
        fs::read_to_string(file).unwrap(),
        format!("\u{feff}{text}\r\n")
    );
    assert!(session
        .page(&Window {
            end_column: usize::MAX,
            ..page
        })
        .is_err());
    assert!(session
        .output(
            &docs,
            Selection {
                columns: vec![1, 1],
                ..selection(2)
            },
            None,
            &stop,
            |_| {}
        )
        .is_err());
}

#[test]
fn unindexed_disk_page_handles_late_columns_and_rejects_other_documents_and_changes() {
    let dir = tempfile::tempdir().unwrap();
    let docs = AppDocs::default();
    let path = dir.path().join("in.csv");
    let other = dir.path().join("other.txt");
    fs::write(&other, "previous").unwrap();
    let tail = (1..=81)
        .map(|i| i.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let bytes = encode_all(
        EncodingLabel::Utf16Le,
        &format!("id,说明\r\n01,\"上\r\n下\"\r\n{tail}\r\n"),
    )
    .bytes;
    fs::write(&path, &bytes).unwrap();
    let req = request(&docs, &path);
    let session = build(&docs, req);
    let summary = session.summary(3);
    assert_eq!(
        (summary.records, summary.first_ragged, summary.columns),
        (2, Some(4), 81)
    );
    let page = Window {
        session_id: 3,
        start: 0,
        end: 2,
        first_column: 79,
        end_column: 81,
    };
    let rows = session.page(&page).unwrap();
    assert_eq!(rows[0].cells, ["", ""]);
    assert_eq!(rows[1].cells, ["80", "81"]);
    let _ = request(&docs, &other);
    for file in [&path, &other] {
        assert!(session
            .output(
                &docs,
                selection(2),
                Some(file),
                &AtomicBool::new(false),
                |_| {}
            )
            .is_err());
    }
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(fs::read(&other).unwrap(), b"previous");
    fs::write(&path, "replacement").unwrap();
    assert!(session.page(&page).is_err());
}

#[test]
fn stopped_jobs_and_expired_sessions_never_publish_or_leak_tables() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.csv");
    fs::write(&path, format!("a,b\n{}", "A,1234\n".repeat(10_000))).unwrap();
    let dst = dir.path().join("result.csv");
    fs::write(&dst, "previous").unwrap();
    let docs = AppDocs::default();
    let sessions = Sessions::default();
    let stop = AtomicBool::new(true);
    assert!(request(&docs, &path)
        .build(&docs, &stop, |_, _| {})
        .is_err());
    stop.store(false, Ordering::Relaxed);
    let session = build(&docs, request(&docs, &path));
    let progress = |n| {
        if n >= 4096 {
            stop.store(true, Ordering::Relaxed);
        }
    };
    assert!(session
        .output(&docs, selection(10_000), Some(&dst), &stop, progress)
        .is_err());
    assert_eq!(fs::read(&dst).unwrap(), b"previous");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    let id = sessions.insert(&docs, session).unwrap().session_id;
    let old = sessions.get(id).unwrap();
    sessions.remove(id);
    assert!(sessions.get(id).is_err() && old.check(&docs).is_err());
    let req = request(&docs, &path);
    let owner = req.doc_id;
    let fresh = build(&docs, req);
    let id = sessions.insert(&docs, fresh).unwrap().session_id;
    let active = sessions.get(id).unwrap();
    assert!(active.check(&docs).is_ok());
    docs.remove(owner);
    sessions.remove_doc(owner);
    assert!(sessions.get(id).is_err() && active.check(&docs).is_err());
    let session = build(&docs, request(&docs, &path));
    docs.remove(session.doc_id);
    assert!(sessions.insert(&docs, session).is_err());
}

#[test]
fn clipboard_overflow_and_stale_revision_do_not_return_partial_results() {
    let mut clip = Clipboard(vec![0; MAX_TEXT - 1]);
    assert_eq!(
        clip.write_all(b"xx").unwrap_err().kind(),
        io::ErrorKind::FileTooLarge
    );
    assert_eq!(clip.0.len(), MAX_TEXT - 1);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("data.csv");
    let docs = AppDocs::default();
    fs::write(&path, "a,b\n1,2\n").unwrap();
    let mut req = request(&docs, &path);
    req.revision += 1;
    assert!(req
        .build(&docs, &AtomicBool::new(false), |_, _| {})
        .is_err());
    let session = build(&docs, request(&docs, &path));
    assert!(docs.replace(
        session.doc_id,
        session.revision,
        DocFile::open(&path, u64::MAX).unwrap()
    ));
    assert!(session.check(&docs).is_err());
}
