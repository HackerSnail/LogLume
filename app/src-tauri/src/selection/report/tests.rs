use super::*;
use lumelog_core::doc::DocFile;
use std::fs;

fn editor(docs: &AppDocs, units: u64, rows: u32) -> Section {
    let doc = DocFile::draft("", u64::MAX).unwrap();
    let revision = doc.revision();
    Section {
        selection: SelectionRequest {
            doc_id: docs.insert(doc),
            revision,
            encoding: "UTF-8".into(),
            prefix: None,
            ranges: vec![[0, rows - 1]],
        },
        editor_units: Some(units),
        title: String::new(),
    }
}

fn disk(docs: &AppDocs, path: &Path, ranges: Vec<[u32; 2]>) -> Section {
    let doc = DocFile::open(path, u64::MAX).unwrap();
    let revision = doc.revision();
    let encoding = doc.encoding().as_str().to_owned();
    let prefix = Some(doc.record_prefix());
    Section {
        selection: SelectionRequest {
            doc_id: docs.insert(doc),
            revision,
            encoding,
            prefix,
            ranges,
        },
        editor_units: None,
        title: String::new(),
    }
}

fn request(target: &Path, sections: Vec<Section>) -> Request {
    Request {
        sections,
        target_path: target.to_string_lossy().into_owned(),
        numbered: false,
    }
}

#[test]
fn mixed_output_includes_only_confirmed_editor_chunks_and_original_disk_prefix() {
    use lumelog_core::encoding::{encode_all, EncodingLabel::Utf16Le};
    let dir = tempfile::tempdir().unwrap();
    let from = dir.path().join("原.log");
    let out = dir.path().join("report.log");
    fs::write(&from, encode_all(Utf16Le, "甲\r\nskip\n未完").bytes).unwrap();
    let docs = AppDocs::default();
    let mut a = disk(&docs, &from, vec![[0, 0], [2, 2]]);
    a.title = "original".into();
    fs::OpenOptions::new()
        .append(true)
        .open(&from)
        .unwrap()
        .write_all(&encode_all(Utf16Le, "补充\n下一行").bytes[2..])
        .unwrap();
    docs.get(a.selection.doc_id)
        .unwrap()
        .lock()
        .unwrap()
        .try_append()
        .unwrap();
    let mut b = editor(&docs, "1\t刚编辑\n2\t🚗".encode_utf16().count() as u64, 2);
    b.title = "draft".into();
    let mut req = request(&out, vec![a, b]);
    req.numbered = true;
    let replies = Replies::default();
    let mut chunks = ["1\t刚编辑\n", "2\t🚗", ""].into_iter();
    let mut order = Vec::new();
    let result = run(
        req,
        &docs,
        &dir.path().join("config"),
        &replies,
        11,
        &AtomicBool::new(false),
        |p| {
            order.push(p.phase);
            if p.serial != 0 {
                assert!(!replies.respond(12, p.serial, None));
                assert!(!replies.respond(11, p.serial + 1, None));
                let text = if p.phase == "pull" {
                    chunks.next().unwrap()
                } else {
                    ""
                };
                assert!(replies.respond(11, p.serial, Some(text.into())));
                assert!(!replies.respond(11, p.serial, None));
            }
            true
        },
    )
    .unwrap();
    assert!(result);
    assert_eq!(order.last(), Some(&"commit"));
    assert!(order.contains(&"verify"));
    assert_eq!(
        fs::read_to_string(out).unwrap(),
        "=== original ===\n1\t甲\n3\t未完\n\n=== draft ===\n1\t刚编辑\n2\t🚗"
    );
    assert!(replies.0.lock().unwrap().is_empty());
}

#[test]
fn cancelled_missing_or_malformed_chunks_cannot_publish_or_leak_a_stage() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("existing.log");
    let docs = AppDocs::default();
    let replies = Replies::default();
    for kind in [
        "cancel",
        "deny",
        "closed",
        "incomplete",
        "lines",
        "too_long",
        "late",
        "no_commit",
    ] {
        fs::write(&out, "original").unwrap();
        let cancel = AtomicBool::new(false);
        let group = editor(&docs, 6, 1);
        let req = request(&out, vec![group]);
        let result = run(
            req,
            &docs,
            &dir.path().join("config"),
            &replies,
            4,
            &cancel,
            |p| {
                let text = match (kind, p.serial) {
                    ("cancel", _) => {
                        cancel.store(true, Ordering::Relaxed);
                        return true;
                    }
                    ("closed", _) => return false,
                    ("deny", _) | ("no_commit", 3) => None,
                    ("incomplete", 1) => Some("short".to_owned()),
                    ("too_long", 1) => Some("a".repeat(1024 * 1024 + 1)),
                    ("lines", 1) => Some("aa\nbbb".to_owned()),
                    ("late", 3) => {
                        cancel.store(true, Ordering::Relaxed);
                        Some(String::new())
                    }
                    (_, 1) => Some("sample".to_owned()),
                    _ => Some(String::new()),
                };
                replies.respond(p.request_id, p.serial, text)
            },
        );
        assert!(!matches!(result, Ok(true)), "{kind}");
        assert_eq!(fs::read_to_string(&out).unwrap(), "original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(replies.0.lock().unwrap().is_empty());
    }
}

#[test]
fn rejects_duplicate_documents_invalid_ranges_and_open_or_config_aliases() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("file");
    let config = dir.path().join("config");
    let alias = dir.path().join("alias");
    let out = dir.path().join("out");
    fs::write(&file, "DTC").unwrap();
    fs::write(&config, "config").unwrap();
    fs::hard_link(&file, &alias).unwrap();
    let docs = AppDocs::default();
    let check = |req| {
        assert!(run(
            req,
            &docs,
            &config,
            &Replies::default(),
            1,
            &AtomicBool::new(false),
            |_| panic!()
        )
        .is_err());
    };
    let a = disk(&docs, &file, vec![[0, 0]]);
    let mut b = editor(&docs, 0, 1);
    b.selection.doc_id = a.selection.doc_id;
    b.selection.revision = a.selection.revision;
    check(request(&out, vec![a, b]));
    check(request(&out, vec![disk(&docs, &file, vec![[1, 0]])]));
    check(request(
        &out,
        vec![disk(&docs, &file, vec![[0, 1], [1, 2]])],
    ));
    for target in [&file, &alias, &config] {
        check(request(target, vec![editor(&docs, 0, 1)]));
    }
    assert!(!out.exists());
    assert_eq!(fs::read_to_string(&file).unwrap(), "DTC");
    assert_eq!(fs::read_to_string(&config).unwrap(), "config");
}

#[test]
fn target_or_source_changed_during_acknowledgement_is_not_overwritten() {
    for mode in ["target", "source", "closed", "opened"] {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("old");
        let from = dir.path().join("from");
        fs::write(&out, "old").unwrap();
        fs::write(&from, "source").unwrap();
        let docs = AppDocs::default();
        let part = disk(&docs, &from, vec![[0, 0]]);
        let id = part.selection.doc_id;
        let req = request(&out, vec![part]);
        let replies = Replies::default();
        let res = run(
            req,
            &docs,
            &dir.path().join("config"),
            &replies,
            5,
            &AtomicBool::new(false),
            |p| {
                if p.phase == "commit" {
                    match mode {
                        "target" => fs::write(&out, "external").unwrap(),
                        "source" => fs::write(&from, "rewritten").unwrap(),
                        "closed" => {
                            docs.remove(id);
                        }
                        _ => {
                            disk(&docs, &out, vec![[0, 0]]);
                        }
                    }
                    return replies.respond(5, p.serial, Some(String::new()));
                }
                true
            },
        );
        assert!(res.is_err(), "{mode}");
        assert_eq!(
            fs::read_to_string(&out).unwrap(),
            if mode == "target" { "external" } else { "old" }
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
