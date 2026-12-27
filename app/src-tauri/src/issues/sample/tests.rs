use super::*;
use lumelog_core::doc::DocFile;
use lumelog_core::encoding::{encode_all, EncodingLabel};
use std::io::Write;
use tempfile::NamedTempFile;

fn source(text: &str) -> (NamedTempFile, AppDocs, u64, LineInput) {
    let mut file = NamedTempFile::new().unwrap();
    file.write_all(&encode_all(EncodingLabel::Utf16Le, text).bytes)
        .unwrap();
    let doc = DocFile::open_deferred(file.path(), u64::MAX).unwrap();
    let req = LineInput {
        revision: doc.revision(),
        encoding: doc.encoding().as_str().into(),
        text: None,
    };
    let docs = AppDocs::default();
    let id = docs.insert(doc);
    (file, docs, id, req)
}

#[test]
fn scans_dirty_editor_even_before_indexing_and_keeps_unicode_error_inside_a_long_line() {
    let (_file, docs, id, mut req) = source("old FATAL");
    req.text = Some(format!(
        "\nINFO timeout=3000\nno error\n{}设备错误 0x7DF\nWARN WARN",
        "🚗".repeat(30_000)
    ));
    let doc = docs.get(id).unwrap();
    let s = read(&docs, id, req, Arc::default(), |_, _, _| {
        assert!(doc.try_lock().is_ok())
    })
    .unwrap();
    assert_eq!((s.scanned, s.hit_count, s.lines.len()), (5, 2, 2));
    assert_eq!(s.lines[0].line, 4);
    assert!(s.lines[0].text.ends_with("设备错误 0x7DF"));
    assert!(s.lines[0].clipped && !s.truncated);
    assert!(s.lines[0].text.len() < 800);
    assert_eq!(s.lines[1].text, "WARN WARN");
}

#[test]
fn stops_at_first_extra_match_and_reports_an_exact_limit_correctly() {
    for extra in [0, 1, 1000] {
        let (_file, docs, id, req) = source(&format!("ok\n{}ok", "故障\n".repeat(LIMIT + extra)));
        let s = read(&docs, id, req, Arc::default(), |_, _, _| {}).unwrap();
        assert_eq!(s.lines.len(), LIMIT);
        assert_eq!(s.scanned, 202);
        assert_eq!(s.lines[0].line, 2);
        assert_eq!(s.truncated, extra > 0);
        assert_eq!(s.hit_count, LIMIT as u64 + u64::from(extra > 0));
    }
}

#[test]
fn no_partial_sample_on_stop_or_a_racing_source_change() {
    let (file, docs, id, req) = source("ERROR new");
    let stop = Arc::new(AtomicBool::new(false));
    let s = read(&docs, id, req, stop.clone(), |_, _, c| {
        if c.scanned > 0 {
            stop.store(true, Ordering::Relaxed);
        }
    })
    .unwrap();
    assert!(s.cancelled && s.lines.is_empty());
    let d = docs.get(id).unwrap();
    let mut doc = d.lock().unwrap();
    doc.set_encoding(EncodingLabel::Utf16Le).unwrap();
    let input = LineInput {
        revision: doc.revision(),
        encoding: doc.encoding().as_str().into(),
        text: None,
    };
    drop(doc);
    let result = read(&docs, id, input, Arc::default(), |_, _, c| {
        if c.scanned > 0 {
            file.as_file().set_len(0).unwrap();
        }
    });
    assert!(result.is_err());
}
