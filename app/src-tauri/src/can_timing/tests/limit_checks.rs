use super::*;
use lumelog_can::dbc::parse_lenient_with_lines;

const DBC: &str = concat!(
    "BO_ 291 Drive: 8 ECU\n",
    " SG_ Tick : 0|8@1+ (1,0) [66|68] \"km,h\" Vector__XXX\n",
    " SG_ Wide : 0|64@1+ (1,0) [10|100] \"unit\" Vector__XXX\n",
    " SG_ Alias : 0|8@1- (1,0) [0|0] \"\" Vector__XXX\n",
    "BO_ 2147483939 DriveExt: 8 ECU\n",
    " SG_ Wide : 0|64@1+ (1,0) [10|100] \"unit\" Vector__XXX\n",
);

impl Fixture {
    fn catalog(&self) -> (u64, PathBuf) {
        let path = self.dir.path().join("signals.dbc");
        fs::write(&path, DBC).unwrap();
        let (result, lines) = parse_lenient_with_lines(DBC);
        let id = self.docs.insert_dbc(result.database, lines, path.clone());
        (id, path)
    }

    fn limits(&self, id: u64, mut params: Value, scope: Value, buffer: Option<&str>) -> Request {
        params["dbcId"] = json!(id);
        let mut request = self.input(scope, buffer);
        request["limits"] = params;
        serde_json::from_value(request).unwrap()
    }
}

fn query(q: Value) -> Query {
    serde_json::from_value(q).unwrap()
}

#[test]
fn signal_summary_distinguishes_short_frames_from_inactive_and_skipped_definitions() {
    let fx = Fixture::new();
    let (id, _) = fx.catalog();
    let s = fx
        .limits(id, json!({}), json!({"extended":false}), None)
        .build(&fx.docs, &mut job(1))
        .unwrap();
    let info = serde_json::to_value(&s.summary).unwrap();
    let stats = &info["limits"];
    assert_eq!(info["selected"], 5);
    assert_eq!(info["issues"], 2);
    assert_eq!(stats["definitions"], 2);
    assert_eq!(stats["ignoredBounds"], 1);
    assert_eq!(stats["readings"], 5);
    assert_eq!(stats["short"], 5);
    assert_eq!(stats["above"], 2);
    assert_eq!(stats["below"], 1);
    assert_eq!(stats["unknownSpan"], 1);
    for (sort, group) in [
        ("events", 0),
        ("key", 0),
        ("frames", 0),
        ("readings", 0),
        ("missing", 1),
        ("excluded", 0),
    ] {
        let Page::Signals { total, rows } = s
            .page(
                query(json!({"view":"signals","sort":sort})),
                0,
                1,
                &mut job(2),
            )
            .unwrap()
        else {
            panic!()
        };
        assert_eq!((total, rows[0].group), (2, group));
    }
    for (filter, total, group) in [
        ("all", 2, 0),
        ("missing", 1, 1),
        ("empty", 1, 1),
        ("excluded", 0, 0),
        ("above", 1, 0),
        ("below", 1, 0),
        ("events", 1, 0),
    ] {
        let Page::Signals { total: n, rows } = s
            .page(
                query(json!({"view":"signals","filter":filter})),
                0,
                2,
                &mut job(2),
            )
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(n, total);
        if total != 0 {
            assert_eq!(rows[0].group, group);
            assert_eq!(rows[0].field.declaration, group + 2);
        }
    }
    let Page::Signals { total, rows } = s
        .page(
            query(json!({"view":"signals","search":"CAN0 0x123 DRive #1 tic km,h"})),
            0,
            2,
            &mut job(2),
        )
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(total, 1);
    assert_eq!(rows[0].field.position, 1);
    assert_eq!(rows[0].maximum.as_ref().unwrap().line, 6);
    assert!(s
        .page(
            query(json!({"view":"signals","search":"x".repeat(257)})),
            0,
            1,
            &mut job(2)
        )
        .is_err());
    assert!(s
        .page(query(json!({"view":"runs","group":2})), 0, 1, &mut job(2))
        .is_err());
    assert!(s
        .page(query(json!({"view":"series"})), 0, 1, &mut job(2))
        .is_err());
    assert!(fx
        .session()
        .page(query(json!({"view":"signals"})), 0, 1, &mut job(2))
        .is_err());
}

#[test]
fn full_width_runs_spill_to_disk_and_recover_signed_times_and_sparse_pages() {
    let fx = Fixture::new();
    let (id, _) = fx.catalog();
    let text = format!(
        "{}{}",
        concat!(
            "(-0.000007) can4 00000123##1FFFFFFFFFFFFFFFF\n",
            "(0.000001) can4 00000123##10000000000000000\n",
        )
        .repeat(8193),
        concat!(
            "(9.123456) can4 00000123##1FFFFFFFFFFFFFFFF\n",
            "(9.000001) can4 00000123##1FFFFFFFFFFFFFFFF\n",
            "can4 00000123##10000000000000000\n",
        )
    );
    let s = fx
        .limits(id, json!({"signal":"Wide"}), json!({}), Some(&text))
        .build(&fx.docs, &mut job(1))
        .unwrap();
    assert_eq!(s.summary.issues, 16388);
    let page = |q: Value, offset| {
        let Page::Runs { total, rows } = s.page(query(q), offset, 2, &mut job(2)).unwrap() else {
            panic!()
        };
        (total, rows)
    };
    let (n, rows) = page(json!({"view":"runs"}), 0);
    assert_eq!(n, 16388);
    assert_eq!(rows[0].peak.raw, u64::MAX.to_string());
    assert_eq!(rows[0].start_us.as_deref(), Some("-7"));
    assert_eq!(rows[0].peak.us, rows[0].start_us);
    assert_eq!(rows[0].span_us.as_deref(), Some("0"));
    assert_eq!(rows[0].field.key.kind, "fd");
    assert!(rows[0].field.key.extended);
    assert_eq!(rows[1].direction, "below");
    let (n, rows) = page(
        json!({"view":"runs","group":0,"direction":"above","clock":"valid"}),
        8192,
    );
    assert_eq!((n, rows.len(), rows[0].first_line), (8193, 1, 16385));
    let q = json!({"view":"runs","clock":"unknown"});
    let mut cancel = job(3);
    cancel.notify = Box::new(|_| false);
    assert!(s.page(query(q.clone()), 0, 1, &mut cancel).is_err());
    let (n, rows) = page(q, 0);
    assert_eq!(
        (n, rows[0].first_line, rows[0].last_line, rows[0].frames),
        (2, 16387, 16388, 2)
    );
    assert_eq!(rows[0].clock, "reversal");
    assert_eq!(rows[0].end_us.as_deref(), Some("9000001"));
    assert_eq!(rows[1].clock, "missing_time");
    assert_eq!(rows[1].peak.us, None);
    assert_eq!(rows[1].first_line, 16389);
    assert!(rows.iter().all(|r| r.span_us.is_none()));
    for (filter, line) in [("missing", 16389), ("reversed", 16387)] {
        let (n, rows) = page(json!({"view":"runs","clock":filter}), 0);
        assert_eq!((n, rows[0].first_line), (1, line));
    }
    assert_eq!(fs::read_to_string(&fx.path).unwrap(), LOG);
}

#[test]
fn one_sided_override_uses_dirty_scope_and_exact_microsecond_criteria() {
    let fx = Fixture::new();
    let (id, _) = fx.catalog();
    let text = concat!(
        "(-1.0) can0 123#80\n",
        "(0.000001) can0 123#81\n",
        "(0.000008) can0 123#80\n",
        "(0.000016) can0 123#FF\n",
        "(0.000017) can0 123#FF\n"
    );
    let scope = json!({"idFrom":291,"idTo":291,"first":2,"last":4});
    let settings = json!({"position":3,"lower":0,"minFrames":2,"minSpanUs":"7","maxGapUs":"7"});
    let s = fx
        .limits(id, settings, scope.clone(), Some(text))
        .build(&fx.docs, &mut job(1))
        .unwrap();
    let stats = serde_json::to_value(s.summary.limits.as_ref().unwrap()).unwrap();
    assert_eq!(stats["excluded"], 1);
    assert_eq!(stats["splits"], 1);
    let Page::Runs { rows, total } = s
        .page(query(json!({"view":"runs"})), 0, 10, &mut job(2))
        .unwrap()
    else {
        panic!()
    };
    let r = &rows[0];
    assert_eq!(
        (total, r.first_line, r.last_line, r.peak.line),
        (1, 2, 3, 3)
    );
    assert_eq!(r.peak.raw, "-128");
    assert_eq!(r.span_us.as_deref(), Some("7"));
    assert_eq!(r.field.upper, None);
    for bad in [
        json!({"position":0}),
        json!({"minSpanUs":"-1"}),
        json!({"signal":"Tick","maxGapUs":"0.001"}),
        json!({"upper":1}),
        json!({"signal":"Wide","lower":10,"upper":1}),
        json!({"minFrames":0}),
    ] {
        assert_eq!(
            fx.limits(id, bad, scope.clone(), None)
                .build(&fx.docs, &mut job(3))
                .err()
                .unwrap()
                .code,
            "invalid_argument"
        );
    }
    let mut payload = fx.input(json!({}), None);
    payload["limits"] = json!({"dbcId":id});
    payload["maxUs"] = json!("10");
    let conflict: Request = serde_json::from_value(payload).unwrap();
    assert!(conflict.build(&fx.docs, &mut job(3)).is_err());
}

#[test]
fn staged_signal_csv_filters_and_rechecks_dbc_source_and_existing_targets() {
    let fx = Fixture::new();
    let (id, dbc) = fx.catalog();
    let s = fx
        .limits(id, json!({}), json!({"extended":false}), None)
        .build(&fx.docs, &mut job(1))
        .unwrap();
    let prepare = |n, path: &std::path::Path| {
        s.export(
            &fx.docs,
            &fx.cfg,
            path,
            query(json!({"view":"runs","direction":"above","clock":"reversed","group":0})),
            &mut job(n),
        )
    };
    let alias = fx.dir.path().join("alias.csv");
    fs::hard_link(&dbc, &alias).unwrap();
    assert!(prepare(2, &dbc).is_err());
    assert!(prepare(3, &alias).is_err());
    assert_eq!(prepare(4, &fx.target).unwrap().written, 1);
    fx.unchanged();
    s.finish(&fx.docs, &fx.cfg, 4, true).unwrap();
    let csv = fs::read_to_string(&fx.target).unwrap();
    assert_eq!(csv.lines().count(), 2);
    assert!(
        csv.contains("Drive,1,Tick,\"km,h\",66,68,1,,,above,5,6,6,2,70,70,2,1030000,1,1,,reversal")
    );
    let result = s
        .export(
            &fx.docs,
            &fx.cfg,
            &fx.target,
            query(json!({"view":"signals","search":"wide"})),
            &mut job(5),
        )
        .unwrap();
    assert_eq!(result.written, 1);
    s.finish(&fx.docs, &fx.cfg, 5, true).unwrap();
    let csv = fs::read_to_string(&fx.target).unwrap();
    assert_eq!(csv.lines().count(), 2);
    assert!(csv.contains("Drive,2,Wide,unit,10,100"));
    prepare(6, &fx.target).unwrap();
    fs::write(&fx.target, "changed").unwrap();
    assert!(s.finish(&fx.docs, &fx.cfg, 6, true).is_err());
    prepare(7, &fx.target).unwrap();
    fx.docs.remove_dbc(id);
    assert!(s.check(&fx.docs, &job(8)).is_err());
    assert!(s.finish(&fx.docs, &fx.cfg, 7, true).is_err());
    assert_eq!(fs::read_to_string(&fx.target).unwrap(), "changed");
    assert_eq!(fs::read_to_string(&dbc).unwrap(), DBC);
}
