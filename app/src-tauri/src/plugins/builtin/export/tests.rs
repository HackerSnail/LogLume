use super::super::Kind;
use super::*;
use lumelog_core::doc::DocFile;
use lumelog_core::encoding::{encode_all, EncodingLabel};
use std::fs;

struct Fixture {
    _dir: tempfile::TempDir,
    docs: AppDocs,
    id: u64,
    src: PathBuf,
    cfg: PathBuf,
    dest: PathBuf,
}

impl Fixture {
    fn new(text: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("输入.log");
        let cfg = dir.path().join("config.toml");
        let dest = dir.path().join("结果.csv");
        fs::write(&cfg, "config").unwrap();
        fs::write(&dest, "original").unwrap();
        fs::write(&src, encode_all(EncodingLabel::Utf16Le, text).bytes).unwrap();
        let docs = AppDocs::default();
        let id = docs.insert(DocFile::open_deferred(&src, u64::MAX).unwrap());
        Self {
            _dir: dir,
            docs,
            id,
            src,
            cfg,
            dest,
        }
    }

    fn request(&self) -> Request {
        let doc = self.docs.get(self.id).unwrap();
        let doc = doc.lock().unwrap();
        Request {
            doc_id: self.id,
            input: LineInput {
                revision: doc.revision(),
                encoding: doc.encoding().as_str().to_owned(),
                text: None,
            },
            options: Options {
                from: 1,
                builtin: Kind::Logfmt,
                prior: vec!["cached".into()],
                ..Default::default()
            },
            target: self.dest.clone(),
            format: Format::Csv,
            strict: false,
        }
    }

    fn prepare(&self, r: Request) -> Result<(Prepared, Pending), IpcError> {
        r.prepare(&self.docs, &self.cfg, 4, Arc::default(), |_| true)
    }

    fn unchanged(&self) {
        assert_eq!(fs::read(&self.dest).unwrap(), b"original");
        assert_eq!(fs::read(&self.cfg).unwrap(), b"config");
        assert_eq!(
            fs::read_dir(self.dest.parent().unwrap()).unwrap().count(),
            3
        );
    }
}

#[test]
fn deferred_utf16_range_replays_after_read_ahead_and_discovers_late_keys() {
    let fx = Fixture::new("ignore=0\r\na=壹\r\nbad\r\nb=二 a=3\r\nlast=4");
    let mut r = fx.request();
    r.options.from = 2;
    r.options.to = Some(4);
    let mut ticks = Vec::new();
    let (stats, pending) = r
        .prepare(&fx.docs, &fx.cfg, 7, Arc::default(), |p| {
            ticks.push((p.request_id, p.scanned, p.written, p.discovering));
            true
        })
        .unwrap();
    assert_eq!(
        ticks,
        [
            (7, 0, 0, true),
            (7, 4, 0, true),
            (7, 0, 0, false),
            (7, 4, 2, false)
        ]
    );
    assert_eq!((stats.rows, stats.columns, stats.malformed), (2, 2, 1));
    assert_eq!(stats.first_error.unwrap().0, 3);
    assert_eq!(fs::read(&fx.dest).unwrap(), b"original");
    assert!(!fx.docs.get(fx.id).unwrap().lock().unwrap().index_done());
    pending.publish(&fx.docs, &fx.cfg).unwrap();
    assert_eq!(
        fs::read_to_string(&fx.dest).unwrap(),
        "\u{feff}原始行号,a,b\r\n2,壹,\r\n4,3,二\r\n"
    );
}

#[test]
fn draft_replay_and_selected_regex_keep_large_cells_and_precision() {
    let mut fx = Fixture::new("disk=old");
    fx.id = fx.docs.insert(DocFile::draft("old", 1024).unwrap());
    let value = "功率".repeat(80_000);
    let mut r = fx.request();
    r.input.text = Some(format!(
        "other=1\ntag={value}\ntag=ok value=9007199254740993"
    ));
    r.options.contains = "tag=".into();
    r.format = Format::Tsv;
    let (_, pending) = fx.prepare(r).unwrap();
    pending.publish(&fx.docs, &fx.cfg).unwrap();
    assert_eq!(
        fs::read_to_string(&fx.dest).unwrap(),
        format!("\u{feff}原始行号\ttag\tvalue\r\n2\t{value}\t\r\n3\tok\t9007199254740993\r\n")
    );
    let mut r = fx.request();
    r.input.text = Some(format!("ECU07 {value}\necu08 0001"));
    r.options.builtin = Kind::Regex;
    r.options.ignore_case = true;
    r.options.pattern = Some(r"ECU(?<id>\d+) (?<code>.+)".into());
    r.options.keys = vec!["code".into(), "id".into()];
    let (stats, pending) = r
        .prepare(&fx.docs, &fx.cfg, 1, Arc::default(), |p| !p.discovering)
        .unwrap();
    assert_eq!((stats.rows, stats.columns), (2, 2));
    pending.publish(&fx.docs, &fx.cfg).unwrap();
    assert_eq!(
        fs::read_to_string(&fx.dest).unwrap(),
        format!("\u{feff}原始行号,code,id\r\n1,{value},07\r\n2,0001,08\r\n")
    );
}

#[test]
fn errors_only_retains_source_lines_or_just_the_reason_without_grid_truncation() {
    let bad = "未匹配".repeat(2000);
    let fx = Fixture::new(&format!("a=1\n\n{bad}\r\nb=2"));
    for include_text in [true, false] {
        let mut r = fx.request();
        r.format = Format::Jsonl;
        r.options.errors_only = true;
        if !include_text {
            r.options.keys = vec!["reason".into()];
        }
        let (stats, pending) = fx.prepare(r).unwrap();
        assert_eq!(
            (
                stats.scanned,
                stats.rows,
                stats.parsed,
                stats.blank,
                stats.malformed
            ),
            (4, 1, 2, 1, 1)
        );
        pending.publish(&fx.docs, &fx.cfg).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&fs::read(&fx.dest).unwrap()).unwrap();
        assert_eq!(json["line"], 3);
        assert!(json["fields"]["reason"].is_string());
        assert_eq!(
            json["fields"]["text"].as_str(),
            include_text.then_some(bad.as_str())
        );
    }
}

#[test]
fn invalid_or_empty_exports_never_publish_or_leave_partial_files() {
    let fx = Fixture::new("a=1\nbad\nb=2");
    let mut r = fx.request();
    r.strict = true;
    assert!(fx.prepare(r).err().unwrap().message.contains("第 2 行"));
    let mut r = fx.request();
    r.options.keys = vec!["missing".into()];
    assert!(fx.prepare(r).is_err());
    let mut r = fx.request();
    r.options.from = 8;
    assert!(fx.prepare(r).is_err());
    let mut r = fx.request();
    r.options.errors_only = true;
    r.options.contains = "a=".into();
    assert!(fx.prepare(r).is_err());
    let mut r = fx.request();
    r.options.errors_only = true;
    r.strict = true;
    assert!(fx.prepare(r).is_err());
    fx.unchanged();
}

#[test]
fn lost_progress_stop_between_passes_and_late_abort_discard_only_the_stage() {
    let fx = Fixture::new("a=1\nb=2");
    let flag = Arc::new(AtomicBool::new(false));
    let stopped = fx
        .request()
        .prepare(&fx.docs, &fx.cfg, 9, flag.clone(), |p| {
            if p.scanned == 2 {
                flag.store(true, Ordering::Relaxed);
            }
            true
        });
    assert_eq!(stopped.err().unwrap().code, "cancelled");
    let disconnected = fx
        .request()
        .prepare(&fx.docs, &fx.cfg, 10, Arc::default(), |p| p.written == 0);
    assert_eq!(disconnected.err().unwrap().code, "cancelled");
    let session = Session::default();
    session.start(11, Arc::default()).unwrap();
    session
        .stage(11, fx.prepare(fx.request()).unwrap().1)
        .unwrap();
    session.start(12, Arc::default()).unwrap();
    assert!(session
        .stage(11, fx.prepare(fx.request()).unwrap().1)
        .is_err());
    session
        .stage(12, fx.prepare(fx.request()).unwrap().1)
        .unwrap();
    assert!(session.take(11).is_err());
    drop(session.take(12).unwrap());
    assert!(session.take(12).is_err());
    fx.unchanged();
}

#[test]
fn active_files_hard_links_and_newly_opened_destinations_are_protected() {
    let fx = Fixture::new("a=1");
    for path in [&fx.src, &fx.cfg] {
        let alias = path.with_extension("alias");
        fs::hard_link(path, &alias).unwrap();
        let mut r = fx.request();
        r.target = alias.clone();
        assert!(fx.prepare(r).is_err());
        fs::remove_file(alias).unwrap();
    }
    let (_, pending) = fx.prepare(fx.request()).unwrap();
    fx.docs
        .insert(DocFile::open_deferred(&fx.dest, u64::MAX).unwrap());
    assert!(pending.publish(&fx.docs, &fx.cfg).is_err());
    fx.unchanged();
}

#[test]
fn source_and_destination_are_checked_again_after_the_last_progress_event() {
    let fx = Fixture::new("a=1");
    let (_, pending) = fx.prepare(fx.request()).unwrap();
    fs::write(&fx.dest, "new content").unwrap();
    assert_eq!(
        pending.publish(&fx.docs, &fx.cfg).unwrap_err().code,
        "conflict"
    );
    assert_eq!(fs::read(&fx.dest).unwrap(), b"new content");
    fs::write(&fx.dest, "original").unwrap();
    let (_, pending) = fx.prepare(fx.request()).unwrap();
    fs::write(&fx.src, "changed externally").unwrap();
    assert!(pending.publish(&fx.docs, &fx.cfg).is_err());
    fx.unchanged();
    let mut request = fx.request();
    request.input.text = Some("a=2".into());
    let (_, pending) = fx.prepare(request).unwrap();
    fx.docs.remove(fx.id);
    assert!(pending.publish(&fx.docs, &fx.cfg).is_err());
    fx.unchanged();
}
