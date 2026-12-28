use super::*;
use std::fs;
use tempfile::TempDir;

struct Fixture {
    _dir: TempDir,
    docs: AppDocs,
    id: u64,
    rev: u64,
    cfg: PathBuf,
    dest: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let cfg = dir.path().join("config.toml");
        let dest = dir.path().join("results");
        fs::write(&cfg, "settings").unwrap();
        fs::write(&dest, "original").unwrap();
        let doc = DocFile::draft("abc\ndef", 1024).unwrap();
        let rev = doc.revision();
        let id = docs.insert(doc);
        Self {
            _dir: dir,
            docs,
            id,
            rev,
            cfg,
            dest,
        }
    }
    fn req(&self, format: Format) -> Request {
        Request {
            source: Source::Document {
                doc_id: self.id,
                revision: self.rev,
            },
            trace: false,
            count: 2,
            format,
            target: self.dest.clone(),
            columns: vec![
                ParserColumnJson {
                    key: "line".into(),
                    label: "=序号".into(),
                },
                ParserColumnJson {
                    key: "detail".into(),
                    label: "说明".into(),
                },
            ],
        }
    }
    fn begin(&self, format: Format) -> Export {
        Export::begin(&self.docs, &self.cfg, self.req(format)).unwrap()
    }
    fn unchanged(&self) {
        assert_eq!(fs::read(&self.dest).unwrap(), b"original");
        assert_eq!(
            fs::read_dir(self.dest.parent().unwrap()).unwrap().count(),
            2
        );
    }
}

fn rows() -> Vec<ParserRowJson> {
    vec![
        ParserRowJson {
            line: 8,
            cells: vec!["-2.75e+2".into(), "a\tb,\"c\"\r\n二".into()],
        },
        ParserRowJson {
            line: 2,
            cells: vec!["9007199254740993".into(), " =sum(1)".into()],
        },
    ]
}

#[test]
fn delimited_outputs_keep_order_quote_newlines_and_disarm_formulas() {
    let fx = Fixture::new();
    for (format, sep) in [(Format::Csv, ','), (Format::Tsv, '\t')] {
        let mut export = fx.begin(format);
        let mut records = rows();
        let last = records.pop().unwrap();
        assert_eq!(export.push(0, records).unwrap(), 1);
        assert_eq!(export.push(1, vec![last]).unwrap(), 2);
        assert_eq!(export.finish(&fx.docs, &fx.cfg).unwrap(), 2);
        assert_eq!(fs::read_to_string(&fx.dest).unwrap(),format!(
            "\u{feff}原始行号{sep}'=序号{sep}说明\r\n8{sep}-2.75e+2{sep}\"a\tb,\"\"c\"\"\r\n二\"\r\n2{sep}9007199254740993{sep}' =sum(1)\r\n"
        ));
    }
}

#[test]
fn jsonl_preserves_original_untrusted_strings_and_requires_distinct_keys() {
    let fx = Fixture::new();
    let mut request = fx.req(Format::Jsonl);
    request.columns[1].key = "line".into();
    assert!(Export::begin(&fx.docs, &fx.cfg, request).is_err());
    let mut export = fx.begin(Format::Jsonl);
    export.push(0, rows()).unwrap();
    export.finish(&fx.docs, &fx.cfg).unwrap();
    let text = fs::read_to_string(&fx.dest).unwrap();
    let json: Vec<serde_json::Value> = text
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(json.len(), 2);
    assert_eq!(json[0]["line"], 8);
    assert_eq!(json[0]["fields"]["line"], "-2.75e+2");
    assert_eq!(json[0]["fields"]["detail"], rows()[0].cells[1]);
    assert_eq!(json[1]["fields"]["detail"], " =sum(1)");
}

#[test]
fn failed_batch_cancellation_and_incomplete_finish_drop_only_the_stage() {
    let fx = Fixture::new();
    let sessions = Session::default();
    for (offset, batch) in [
        (1, rows()),
        (0, vec![]),
        (0, vec![rows()[0].clone(); 3]),
        (
            0,
            vec![ParserRowJson {
                line: 1,
                cells: vec![],
            }],
        ),
        (
            0,
            vec![ParserRowJson {
                line: 0,
                cells: vec!["".into(), "".into()],
            }],
        ),
    ] {
        let id = sessions.start(fx.begin(Format::Csv)).unwrap();
        assert!(sessions.push(id, offset, batch).is_err());
        assert!(sessions.take(id).is_err());
        fx.unchanged();
    }
    let id = sessions.start(fx.begin(Format::Csv)).unwrap();
    let next = sessions.start(fx.begin(Format::Csv)).unwrap();
    assert!(sessions.take(id).is_err());
    sessions.push(next, 0, rows()).unwrap();
    drop(sessions.take(next).unwrap());
    fx.unchanged();
    let mut job = fx.begin(Format::Csv);
    job.push(0, vec![rows().remove(0)]).unwrap();
    assert!(job.finish(&fx.docs, &fx.cfg).is_err());
    fx.unchanged();
}

#[test]
fn checks_open_aliases_config_revision_and_concurrent_edits_on_commit() {
    let fx = Fixture::new();
    let alias = fx.dest.with_extension("alias");
    fs::hard_link(&fx.cfg, &alias).unwrap();
    let mut request = fx.req(Format::Csv);
    request.target = alias.clone();
    assert!(Export::begin(&fx.docs, &fx.cfg, request).is_err());
    fs::remove_file(&alias).unwrap();
    let mut job = fx.begin(Format::Csv);
    job.push(0, rows()).unwrap();
    fs::hard_link(&fx.dest, &alias).unwrap();
    let other = fx.docs.insert(DocFile::open(&alias, 1024).unwrap());
    assert!(job.finish(&fx.docs, &fx.cfg).is_err());
    fx.docs.remove(other);
    fs::remove_file(&alias).unwrap();
    fx.unchanged();
    let mut job = fx.begin(Format::Csv);
    job.push(0, rows()).unwrap();
    fs::write(&fx.dest, "changed").unwrap();
    assert_eq!(job.finish(&fx.docs, &fx.cfg).unwrap_err().code, "conflict");
    assert_eq!(fs::read(&fx.dest).unwrap(), b"changed");
    let mut job = fx.begin(Format::Csv);
    job.push(0, rows()).unwrap();
    assert!(fx
        .docs
        .replace(fx.id, fx.rev, DocFile::draft("later", 1024).unwrap()));
    assert!(job.finish(&fx.docs, &fx.cfg).is_err());
    assert_eq!(fs::read(&fx.dest).unwrap(), b"changed");
}

#[test]
fn blf_chart_checks_aliases_source_rotation_and_uses_frame_headers() {
    let fx = Fixture::new();
    let path = fx.dest.with_extension("blf");
    fs::write(&path, b"source").unwrap();
    let trace = || {
        let mut req = fx.req(Format::Tsv);
        req.trace = true;
        req.source = Source::Blf { path: path.clone() };
        req
    };
    let mut same = trace();
    same.target = path.clone();
    assert!(Export::begin(&fx.docs, &fx.cfg, same).is_err());
    let mut alias = trace();
    alias.target = path.with_extension("alias");
    fs::hard_link(&path, &alias.target).unwrap();
    assert!(Export::begin(&fx.docs, &fx.cfg, alias).is_err());
    let mut writer = Export::begin(&fx.docs, &fx.cfg, trace()).unwrap();
    writer.push(0, rows()).unwrap();
    fs::write(&path, b"new contents").unwrap();
    assert!(writer.finish(&fx.docs, &fx.cfg).is_err());
    assert_eq!(fs::read(&fx.dest).unwrap(), b"original");
    let mut writer = Export::begin(&fx.docs, &fx.cfg, trace()).unwrap();
    writer.push(0, rows()).unwrap();
    writer.finish(&fx.docs, &fx.cfg).unwrap();
    let result = fs::read_to_string(&fx.dest).unwrap();
    assert!(result.starts_with("\u{feff}原始帧号\t'=序号\t说明\r\n8\t-2.75e+2\t"));
    assert_eq!(fs::read(&path).unwrap(), b"new contents");
}

#[test]
fn newer_chart_export_does_not_supersede_a_plugin_export() {
    let fx = Fixture::new();
    let sessions = Session::default();
    let parser = sessions.start(fx.begin(Format::Csv)).unwrap();
    let chart = || {
        let mut req = fx.req(Format::Csv);
        req.trace = true;
        req.target = fx.dest.with_extension("chart.csv");
        Export::begin(&fx.docs, &fx.cfg, req).unwrap()
    };
    let old = sessions.start(chart()).unwrap();
    let current = sessions.start(chart()).unwrap();
    assert!(sessions.take(old).is_err());
    assert!(sessions.push(current, 1, rows()).is_err());
    assert!(sessions.take(current).is_err());
    assert_eq!(sessions.push(parser, 0, rows()).unwrap(), 2);
    assert_eq!(
        sessions
            .take(parser)
            .unwrap()
            .finish(&fx.docs, &fx.cfg)
            .unwrap(),
        2
    );
    assert!(!fx.dest.with_extension("chart.csv").exists());
}

#[test]
fn desktop_export_sources_have_unambiguous_identity() {
    let from_ui = |source: serde_json::Value| {
        serde_json::from_value::<Request>(serde_json::json!({
            "source": source, "format": "csv", "count": 9,
            "target": "x.csv", "columns": [{"key":"value","label":"值"}]
        }))
    };
    let doc = from_ui(serde_json::json!({"kind":"document","docId":1,"revision":5})).unwrap();
    assert!(matches!(
        doc.source,
        Source::Document {
            doc_id: 1,
            revision: 5
        }
    ));
    assert!(!doc.trace);
    assert!(from_ui(serde_json::json!({"kind":"document","docId":1})).is_err());
    let blf = from_ui(serde_json::json!({"kind":"blf","path":"x.blf"})).unwrap();
    assert!(matches!(blf.source, Source::Blf { .. }));
}
