use super::*;
use lumelog_core::doc::DocFile;
use lumelog_core::encoding::EncodingLabel;
use std::io::Write;
use tempfile::NamedTempFile;

fn prepare(docs: &AppDocs) -> (NamedTempFile, Request) {
    let mut file = NamedTempFile::new().unwrap();
    file.write_all("🚗 hit hit\r\n".repeat(500).as_bytes())
        .unwrap();
    let doc = DocFile::open_with_encoding(file.path(), u64::MAX, EncodingLabel::Utf8).unwrap();
    let revision = doc.revision();
    (
        file,
        Request {
            doc_id: docs.insert(doc),
            revision,
            encoding: "UTF-8".into(),
            pattern: "hit".into(),
            regex: false,
            case_sensitive: true,
            word: true,
            rows: None,
            start_line: 271,
            backwards: true,
        },
    )
}

#[test]
fn page_is_bound_to_the_job_tab_and_source_version() {
    let docs = AppDocs::default();
    let sessions = Sessions::default();
    let (_file, q) = prepare(&docs);
    let (_other, other) = prepare(&docs);
    let doc = q.doc_id;
    let (id, cancel) = docs.begin_search();
    sessions.reserve(&docs, doc, id, cancel.clone()).unwrap();
    let summary = sessions
        .scan(&docs, q, id, &cancel, |_, nearby| {
            if let Some(sample) = nearby {
                assert_eq!(sample.items[sample.initial].line, 270);
            }
            assert!(
                docs.get(doc).unwrap().try_lock().is_ok(),
                "must allow concurrent scrolling"
            );
        })
        .unwrap()
        .unwrap();
    assert_eq!((summary.matches, summary.initial), (1000, Some(539)));
    assert_eq!(summary.page.unwrap().first, 512);
    let page = sessions.page(&docs, doc, id, 999).unwrap();
    let last = page.items.last().unwrap();
    assert_eq!((last.line, last.column, last.length), (500, 8, 3));
    assert!(sessions.page(&docs, doc, id, 1000).is_err());
    assert!(sessions.page(&docs, other.doc_id, id, 1).is_err());
    assert!(sessions.page(&docs, doc, id + 1, 1).is_err());
    docs.get(doc)
        .unwrap()
        .lock()
        .unwrap()
        .set_encoding(EncodingLabel::Gbk)
        .unwrap();
    assert!(sessions.page(&docs, doc, id, 1).is_err());
    sessions.remove(doc, None);
    assert!(sessions.0.lock().unwrap().is_empty());
}

#[test]
fn replacing_or_closing_a_running_tab_prevents_stale_install_and_late_cleanup() {
    let docs = AppDocs::default();
    let sessions = Sessions::default();
    let (_file, q) = prepare(&docs);
    let doc = q.doc_id;
    let (old, flag) = docs.begin_search();
    sessions.reserve(&docs, doc, old, flag.clone()).unwrap();
    let (new, replacement) = docs.begin_search();
    let result = sessions
        .scan(&docs, q, old, &flag, |_, _| {
            sessions
                .reserve(&docs, doc, new, replacement.clone())
                .unwrap();
        })
        .unwrap();
    assert!(result.is_none() && flag.load(Ordering::Relaxed));
    sessions.remove(doc, Some(old));
    assert!(sessions.reserve(&docs, doc, old, flag).is_err());
    assert!(!replacement.load(Ordering::Relaxed));
    assert!(docs.remove(doc));
    sessions.remove(doc, None);
    assert!(replacement.load(Ordering::Relaxed));
    let (id, flag) = docs.begin_search();
    assert!(sessions.reserve(&docs, doc, id, flag).is_err());
}

#[test]
fn cancel_before_first_result_never_publishes_a_partial_page() {
    let docs = AppDocs::default();
    let sessions = Sessions::default();
    let (_file, mut q) = prepare(&docs);
    let doc = q.doc_id;
    let (id, flag) = docs.begin_search();
    sessions.reserve(&docs, doc, id, flag.clone()).unwrap();
    q.start_line = 1;
    let result = sessions
        .scan(&docs, q, id, &flag, |p, _| {
            assert_eq!(p.bytes, 0);
            docs.cancel(id);
        })
        .unwrap();
    assert!(result.is_none());
    assert!(sessions.page(&docs, doc, id, 0).is_err());
}
