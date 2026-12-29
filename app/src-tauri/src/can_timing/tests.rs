mod limit_checks;

use super::rows::Sort;
use super::*;
use lumelog_can::timing::{Event, FrameKind, Issue};
use lumelog_core::doc::DocFile;
use serde_json::{json, Value};
use std::fs;
use tempfile::TempDir;

fn job(id: u64) -> Job<'static> {
    Job {
        id,
        cancel: Arc::default(),
        closed: None,
        last: None,
        notify: Box::new(|_| true),
    }
}

const LOG: &str = concat!(
    "(1.000000) can0 123#41\n",
    "unrelated\n",
    "(1.010000) can0 123#42\n",
    "(1.023000) can0 123#4445\n",
    "(1.030000) can0 123#45\n",
    "(0.000001) can0 123#46\n",
    "(0.000000) can1 00000123##142\n",
    "can1 00000123##143\n",
);

struct Fixture {
    dir: TempDir,
    docs: AppDocs,
    path: PathBuf,
    cfg: PathBuf,
    target: PathBuf,
    id: u64,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("台架.log");
        let cfg = dir.path().join("config.toml");
        let target = dir.path().join("report.csv");
        fs::write(&path, LOG).unwrap();
        fs::write(&target, "old").unwrap();
        let docs = AppDocs::default();
        let id = docs.insert(DocFile::open_deferred(&path, u64::MAX).unwrap());
        Self {
            dir,
            docs,
            path,
            cfg,
            target,
            id,
        }
    }

    fn request(&self, scope: Value, buffer: Option<&str>) -> Request {
        let mut request = self.input(scope, buffer);
        request["minUs"] = json!("9000");
        request["maxUs"] = json!("11000");
        serde_json::from_value(request).unwrap()
    }

    fn input(&self, scope: Value, buffer: Option<&str>) -> Value {
        let doc = self.docs.get(self.id).unwrap();
        let d = doc.lock().unwrap();
        json!({
            "source": {
                "kind": "document", "docId": self.id, "sourceKind": "candump",
                "input": { "revision": d.revision(), "encoding": d.encoding().as_str(), "text": buffer }
            },
            "scope": scope
        })
    }
    fn session(&self) -> Session {
        self.request(json!({}), None)
            .build(&self.docs, &mut job(1))
            .unwrap()
    }
    fn unchanged(&self) {
        assert_eq!(fs::read_to_string(&self.target).unwrap(), "old");
    }
}

#[test]
fn unindexed_source_sorts_groups_and_finds_both_ends_of_anomalies() {
    let fx = Fixture::new();
    let s = fx.session();
    assert!(!fx.docs.get(fx.id).unwrap().lock().unwrap().index_done());
    let t = &s.summary;
    assert_eq!(
        (t.decoded, t.selected, t.groups, t.intervals, t.issues),
        (7, 7, 2, 3, 4)
    );
    assert_eq!(
        (t.missing, t.reversals, t.too_long, t.too_short),
        (1, 1, 1, 1)
    );
    for sort in [
        Sort::Key,
        Sort::Issues,
        Sort::Frames,
        Sort::Shortest,
        Sort::Longest,
    ] {
        let Page::Series { total, rows } =
            s.page(Query::Series { sort }, 0, 2, &mut job(2)).unwrap()
        else {
            panic!()
        };
        assert_eq!(total, 2);
        assert_eq!(rows[0].group, 0);
        assert_eq!(rows[0].mean_us.as_deref(), Some("10000.000"));
        let long = rows[0].longest.as_ref().unwrap();
        assert_eq!(
            (long.previous_line, long.line, long.us.as_str()),
            (3, 4, "13000")
        );
        assert_eq!(rows[0].dlc_changes, 2);
        assert!(rows[1].key.extended);
        assert_eq!(rows[1].key.kind, "fd");
        assert!(rows[1].shortest.is_none());
    }
    let events = |group, issue: Option<&str>| Query::Events {
        group,
        issue: issue.map(str::to_owned),
    };
    let Page::Events { total, rows } = s.page(events(None, None), 2, 2, &mut job(2)).unwrap()
    else {
        panic!()
    };
    assert_eq!(total, 4);
    assert_eq!(rows[0].delta_us.as_deref(), Some("-1029999"));
    assert_eq!(rows[1].line, 8);
    assert_eq!(rows[1].previous_line, Some(7));
    assert!(rows[1].delta_us.is_none());
    let Page::Events { total, rows } = s
        .page(events(Some(0), Some("too_short")), 0, 1, &mut job(2))
        .unwrap()
    else {
        panic!()
    };
    assert_eq!((total, rows[0].line), (1, 5));
    assert!(s.page(events(Some(2), None), 0, 1, &mut job(2)).is_err());
    assert!(s
        .page(events(None, Some("other")), 0, 1, &mut job(2))
        .is_err());
    assert!(s
        .page(events(None, None), u64::MAX, 1, &mut job(2))
        .is_err());
    assert!(s.page(events(None, None), 0, 201, &mut job(2)).is_err());
}

#[test]
fn uses_dirty_editor_scope_and_rejects_inverted_limits_and_content_filters() {
    let fx = Fixture::new();
    let text = format!("first\n{LOG}can0 123#01\n");
    let request = fx.request(
        json!({
            "idFrom":291,"idTo":291,"channel":0,"extended":false,"frameKind":"classic",
            "first":4,"last":10
        }),
        Some(&text),
    );
    let s = request.build(&fx.docs, &mut job(1)).unwrap();
    assert_eq!(
        (s.summary.selected, s.summary.intervals, s.summary.missing),
        (5, 2, 1)
    );
    assert!(fx
        .request(json!({"first":2,"last":1}), None)
        .build(&fx.docs, &mut job(2))
        .is_err());
    let request: Request = serde_json::from_value(json!({
        "source": {"kind": "blf", "path": &fx.path},
        "scope": {}, "minUs": "18446744073709551615", "maxUs": "1"
    }))
    .unwrap();
    assert_eq!(
        request.build(&fx.docs, &mut job(3)).err().unwrap().code,
        "invalid_argument"
    );
    assert!(serde_json::from_value::<Request>(json!({
        "source":{"kind":"blf","path":"a.blf"},"scope":{"dataHex":"01"}
    }))
    .is_err());
}

#[test]
fn event_spool_seeks_over_empty_blocks_and_preserves_u64_magnitudes() {
    let mut collector = events::Collector::new();
    let key = SeriesKey {
        channel: 255,
        id: 0x1fff_ffff,
        extended: true,
        kind: FrameKind::Remote,
    };
    let count = 70_031;
    let make = |i: u64| Event {
        key: if i.is_multiple_of(7501) {
            key
        } else {
            SeriesKey {
                kind: FrameKind::Error,
                ..key
            }
        },
        line: i + 1,
        previous_line: (i > 0).then_some(i),
        issue: Issue::Reversal,
        delta_us: Some(-i128::from(u64::MAX)),
    };
    for i in 0..count {
        collector.push(make(i)).unwrap();
    }
    let mut events = collector.finish(count).unwrap();
    let (total, rows) = events
        .page(events::Filter::default(), count - 2, 5, &mut job(2))
        .unwrap();
    assert_eq!(total, count);
    assert_eq!(rows, [make(count - 2), make(count - 1)]);
    let filter = events::Filter {
        key: Some(key),
        issue: Some(Issue::Reversal),
    };
    let (total, rows) = events.page(filter, 0, 100, &mut job(3)).unwrap();
    assert_eq!(total, 10);
    assert_eq!(rows, (0..10).map(|i| make(i * 7501)).collect::<Vec<_>>());
    assert_eq!(
        events.page(filter, 8, 1, &mut job(4)).unwrap().1,
        [make(8 * 7501)]
    );
    let all = events::Filter {
        key: None,
        issue: Some(Issue::Reversal),
    };
    let (total, rows) = events.page(all, 1023, 2, &mut job(5)).unwrap();
    assert_eq!(total, count);
    assert_eq!(rows, [make(1023), make(1024)]);
    let none = events::Filter {
        key: None,
        issue: Some(Issue::TooLong),
    };
    let mut cancel = job(6);
    cancel.notify = Box::new(|_| false);
    assert!(events.page(none, 0, 5, &mut cancel).is_err());
    assert_eq!(events.page(none, 0, 5, &mut job(7)).unwrap(), (0, vec![]));
}

#[test]
fn export_obeys_report_filters_and_requires_a_live_acknowledgement() {
    let fx = Fixture::new();
    let s = fx.session();
    let query = || Query::Events {
        group: Some(0),
        issue: Some("too_long".into()),
    };
    let prepare = |id| {
        s.export(&fx.docs, &fx.cfg, &fx.target, query(), &mut job(id))
            .unwrap()
    };
    let first = prepare(2);
    assert_eq!(first.written, 1);
    fx.unchanged();
    s.finish(&fx.docs, &fx.cfg, first.id, false).unwrap();
    fx.unchanged();
    let second = prepare(3);
    assert!(s.finish(&fx.docs, &fx.cfg, first.id, true).is_err());
    fx.unchanged();
    s.finish(&fx.docs, &fx.cfg, second.id, true).unwrap();
    assert_eq!(
        fs::read_to_string(&fx.target).unwrap(),
        concat!(
            "channel,id,extended,kind,previous_line,line,delta_us,issue\n",
            "0,0x123,false,classic,3,4,13000,too_long\n"
        )
    );
    assert!(s.finish(&fx.docs, &fx.cfg, second.id, true).is_err());
}

#[test]
fn export_rechecks_sources_hard_links_and_late_target_edits() {
    let fx = Fixture::new();
    let s = fx.session();
    let prepare = |id, path: &std::path::Path| {
        s.export(
            &fx.docs,
            &fx.cfg,
            path,
            Query::Series { sort: Sort::Key },
            &mut job(id),
        )
    };
    let alias = fx.dir.path().join("alias.csv");
    fs::hard_link(&fx.path, &alias).unwrap();
    assert!(prepare(2, &alias).is_err());
    assert!(prepare(3, &fx.cfg).is_err());
    prepare(4, &fx.target).unwrap();
    fs::write(&fx.target, "edited while exporting").unwrap();
    assert!(s.finish(&fx.docs, &fx.cfg, 4, true).is_err());
    assert_eq!(
        fs::read_to_string(&fx.target).unwrap(),
        "edited while exporting"
    );
    fs::write(&fx.target, "old").unwrap();
    prepare(5, &fx.target).unwrap();
    let id = fx
        .docs
        .insert(DocFile::open_deferred(&fx.target, u64::MAX).unwrap());
    assert!(s.finish(&fx.docs, &fx.cfg, 5, true).is_err());
    fx.docs.remove(id);
    fx.unchanged();
    prepare(6, &fx.target).unwrap();
    fs::write(&fx.path, "swapped source").unwrap();
    assert!(s.finish(&fx.docs, &fx.cfg, 6, true).is_err());
    assert!(s.check(&fx.docs, &job(7)).is_err());
    fx.unchanged();
}

#[test]
fn supersession_close_and_cancel_cannot_resurrect_an_old_report() {
    let fx = Fixture::new();
    let sessions = Sessions::default();
    let mut first = job(1);
    sessions
        .begin(1, Some(fx.id), first.cancel.clone())
        .unwrap();
    let s = fx
        .request(json!({}), None)
        .build(&fx.docs, &mut first)
        .unwrap();
    let mut next = job(2);
    sessions.begin(2, Some(fx.id), next.cancel.clone()).unwrap();
    assert!(sessions.insert(s).is_err());
    assert!(first.check().is_err());
    sessions.remove(|s| s.id == 1);
    sessions
        .insert(
            fx.request(json!({}), None)
                .build(&fx.docs, &mut next)
                .unwrap(),
        )
        .unwrap();
    let live = sessions.get(2).unwrap();
    sessions.remove_doc(fx.id);
    assert!(sessions.get(2).is_err());
    assert!(live.check(&fx.docs, &job(3)).is_err());
    assert!(fx
        .request(json!({}), None)
        .build(&fx.docs, &mut next)
        .is_err());
}
