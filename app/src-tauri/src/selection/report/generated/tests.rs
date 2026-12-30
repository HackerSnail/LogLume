use super::*;
use lumelog_core::doc::DocFile;
use std::fs;

fn req(path: &Path, doc_id: Option<u64>) -> Request {
    Request {
        target_path: path.to_string_lossy().into_owned(),
        doc_id,
    }
}

#[test]
fn writes_long_outputs_and_echoes_utf8_offsets_before_publishing() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("out");
    let block = "速🚙".repeat(65536);
    let replies = Replies::default();
    for n in [0, 40] {
        fs::write(&out, "before").unwrap();
        let mut sent = 0;
        assert!(run(
            req(&out, None),
            &AppDocs::default(),
            &dir.path().join("cfg"),
            &replies,
            5,
            &AtomicBool::new(false),
            |p| {
                assert_eq!(p.bytes, sent * block.len() as u64);
                assert_eq!(fs::read(&out).unwrap(), b"before");
                let value = if p.phase == "commit" {
                    assert_eq!(p.serial, n + 2);
                    String::new()
                } else if p.serial <= n {
                    sent += 1;
                    block.clone()
                } else {
                    String::new()
                };
                replies.respond(5, p.serial, Some(value))
            }
        )
        .unwrap());
        assert_eq!(fs::read_to_string(&out).unwrap(), block.repeat(n as usize));
        assert!(replies.0.lock().unwrap().is_empty());
    }
}

#[test]
fn no_publication_on_lost_producer_invalid_chunks_or_late_changes() {
    for mode in [
        "cancel", "deny", "lost", "oversize", "invalid", "closed", "opened", "rewrite",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out");
        fs::write(&out, "old").unwrap();
        let docs = AppDocs::default();
        let id = docs.insert(DocFile::draft("", u64::MAX).unwrap());
        let replies = Replies::default();
        let cancel = AtomicBool::new(false);
        let result = run(
            req(&out, Some(id)),
            &docs,
            &dir.path().join("cfg"),
            &replies,
            4,
            &cancel,
            |p| {
                if p.serial == 1 {
                    return replies.respond(4, p.serial, Some("first".into()));
                }
                if p.phase == "pull" {
                    return match mode {
                        "lost" => false,
                        "oversize" => {
                            replies.respond(4, p.serial, Some("x".repeat(1024 * 1024 + 1)))
                        }
                        _ => replies.respond(4, p.serial, Some(String::new())),
                    };
                }
                match mode {
                    "cancel" => cancel.store(true, Ordering::Relaxed),
                    "deny" => return replies.respond(4, p.serial, None),
                    "invalid" => return replies.respond(4, p.serial, Some("late".into())),
                    "closed" => {
                        docs.remove(id);
                    }
                    "opened" => {
                        docs.insert(DocFile::open(&out, u64::MAX).unwrap());
                    }
                    "rewrite" => fs::write(&out, "external").unwrap(),
                    _ => unreachable!(),
                }
                replies.respond(4, p.serial, Some(String::new()))
            },
        );
        assert!(!matches!(result, Ok(true)), "{mode}");
        assert_eq!(
            fs::read_to_string(&out).unwrap(),
            if mode == "rewrite" { "external" } else { "old" }
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(replies.0.lock().unwrap().is_empty());
    }
}

#[test]
fn refuses_open_files_settings_and_hard_links_before_asking_for_data() {
    let dir = tempfile::tempdir().unwrap();
    let docs = AppDocs::default();
    let config = dir.path().join("config");
    let file = dir.path().join("file");
    let alias = dir.path().join("alias");
    fs::write(&config, "config").unwrap();
    fs::write(&file, "source").unwrap();
    fs::hard_link(&file, &alias).unwrap();
    let id = docs.insert(DocFile::open(&file, u64::MAX).unwrap());
    for target in [&config, &file, &alias] {
        assert!(run(
            req(target, Some(id)),
            &docs,
            &config,
            &Replies::default(),
            8,
            &AtomicBool::new(false),
            |_| panic!()
        )
        .is_err());
    }
    assert_eq!(fs::read_to_string(&file).unwrap(), "source");
    assert_eq!(fs::read_to_string(&config).unwrap(), "config");
}
