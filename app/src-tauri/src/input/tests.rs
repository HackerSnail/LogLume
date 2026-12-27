use super::*;
use lumelog_core::encoding::encode_all;
use std::io::Write;
use tempfile::NamedTempFile;

fn prepare(bytes: &[u8]) -> (NamedTempFile, Arc<Mutex<DocFile>>) {
    let mut file = NamedTempFile::new().unwrap();
    file.write_all(bytes).unwrap();
    let doc = DocFile::open_deferred(file.path(), u64::MAX).unwrap();
    (file, Arc::new(Mutex::new(doc)))
}

fn input(doc: &Mutex<DocFile>, buffer: Option<&str>) -> LineInput {
    let doc = doc.lock().unwrap();
    LineInput {
        revision: doc.revision(),
        encoding: doc.encoding().as_str().into(),
        text: buffer.map(str::to_owned),
    }
}

#[test]
fn read_a_complete_unindexed_file_and_keep_blank_rows_but_no_phantom_record() {
    for label in [
        EncodingLabel::Utf8Bom,
        EncodingLabel::Utf16Le,
        EncodingLabel::Utf16Be,
    ] {
        let bytes = encode_all(label, &format!("头🚗\r\n\n{}\n末\n", "a".repeat(300_000)));
        let (_file, doc) = prepare(&bytes.bytes);
        let mut lines = DocLines::capture(doc.clone(), Some(input(&doc, None)), None).unwrap();
        assert!(!doc.try_lock().unwrap().index_done());
        assert_eq!(lines.next(), Some((1, "头🚗".into())));
        assert_eq!(lines.next(), Some((2, String::new())));
        assert_eq!(lines.next().unwrap().1.len(), 300_000);
        assert_eq!(lines.next(), Some((4, "末".into())));
        assert_eq!(lines.next(), None);
        lines.finish().unwrap();
    }
}

#[test]
fn dirty_and_draft_inputs_use_the_editor_even_for_an_empty_document() {
    let (_file, doc) = prepare(b"disk only\n");
    let draft = Arc::new(Mutex::new(DocFile::draft("original", u64::MAX).unwrap()));
    assert!(DocLines::capture(draft.clone(), None, None).is_err());
    for d in [doc, draft] {
        let mut lines =
            DocLines::capture(d.clone(), Some(input(&d, Some("新\n🚗"))), None).unwrap();
        assert_eq!(
            lines.by_ref().collect::<Vec<_>>(),
            vec![(1, "新".to_owned()), (2, "🚗".to_owned())]
        );
        lines.finish().unwrap();
        let mut empty = DocLines::capture(d.clone(), Some(input(&d, Some(""))), None).unwrap();
        assert!(empty.next().is_none());
        empty.finish().unwrap();
    }
}

#[test]
fn failures_and_source_changes_cannot_publish_partial_input() {
    let (mut file, doc) = prepare(&b"row\n".repeat(80_000));
    let mut q = input(&doc, None);
    q.revision += 1;
    assert!(DocLines::capture(doc.clone(), Some(q), None).is_err());
    let mut lines = DocLines::capture(doc.clone(), None, None).unwrap();
    lines.next().unwrap();
    file.as_file().set_len(1).unwrap();
    assert!(lines.by_ref().count() < 79_999);
    assert!(lines.finish().is_err());
    assert!(DocLines::capture(doc.clone(), None, None).is_err());
    let mut editor = DocLines::capture(doc.clone(), Some(input(&doc, Some("new"))), None).unwrap();
    assert_eq!(editor.next().unwrap().1, "new");
    file.write_all(b"changed").unwrap();
    doc.lock()
        .unwrap()
        .set_encoding(EncodingLabel::Gbk)
        .unwrap();
    assert!(editor.finish().is_err());
}

#[test]
fn cancellation_is_observed_even_when_no_row_decodes_as_a_frame() {
    let (_file, doc) = prepare(&b"garbage\n".repeat(40_000));
    let cancel = Arc::new(AtomicBool::new(false));
    let mut lines = DocLines::capture(doc, None, Some(cancel.clone())).unwrap();
    assert_eq!(lines.next().unwrap().0, 1);
    cancel.store(true, Ordering::Relaxed);
    assert!(lines.next().is_none());
    lines.finish().unwrap();
}
