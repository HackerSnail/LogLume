use super::*;
use lumelog_core::encoding::{encode_all, EncodingLabel};
use std::fs;

fn cancel() -> Arc<AtomicBool> {
    Arc::new(AtomicBool::new(false))
}

fn preview(docs: &AppDocs, id: u64, code: &str, sample: Sample) -> Result<Preview, String> {
    let doc = docs.get(id).unwrap();
    let d = doc.lock().unwrap();
    let req = Request {
        doc_id: id,
        revision: d.revision(),
        encoding: d.encoding().as_str().into(),
        code: code.into(),
        sample,
    };
    drop(d);
    run(docs, req, cancel())
}

#[test]
fn head_matches_export_with_state_skips_empty_strings_and_newlines() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("actual.txt");
    let target = dir.path().join("result.txt");
    fs::write(&source, "one\r\none\n二🚗\n\nlast\n").unwrap();
    let docs = AppDocs::default();
    let id = docs.insert(DocFile::open_deferred(&source, u64::MAX).unwrap());
    let code = r#"
        let last;
        const onLine = (s,c) => {
            console.log(c.lineNumber, c.index);
            if (last===s) return null;
            last=s;
            if (!s) return "";
            if (s==="last") return;
            return c.lineNumber+'|'+s+'\n'+c.path;
        }
    "#;
    let result = preview(&docs, id, code, Sample::Head { count: 200 }).unwrap();
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    assert_eq!(result.stats.scanned, 5);
    assert_eq!(result.stats.dropped, 2);
    assert_eq!(result.rows[2].input, "二🚗");
    assert_eq!(result.rows[3].output.as_deref(), Some(""));
    assert_eq!(result.console[4].text, "5 4");
    let stats = super::super::run_script(
        crate::input::DocLines::capture(docs.get(id).unwrap(), None, None).unwrap(),
        code,
        &target,
        || Ok(()),
        &mut |_| {},
        &mut |_| {},
        Arc::new(|| false),
    );
    assert_eq!(stats.written, result.stats.written);
    let lines: String = result
        .rows
        .iter()
        .filter_map(|r| r.output.as_ref())
        .map(|s| format!("{s}\n"))
        .collect();
    assert_eq!(fs::read_to_string(target).unwrap(), lines);
}

#[test]
fn sparse_utf16_selection_keeps_source_indices_and_skips_phantom_eof() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("filtered.txt");
    let docs = AppDocs::default();
    for label in [
        EncodingLabel::Utf16Le,
        EncodingLabel::Utf16Be,
        EncodingLabel::Utf8Bom,
    ] {
        fs::write(&source, encode_all(label, "first\r\n忽略\n三🚗\n\n").bytes).unwrap();
        let id = docs.insert(DocFile::open(&source, u64::MAX).unwrap());
        let out = preview(
            &docs,
            id,
            "function onLine(s,c){return c.index+':'+s}",
            Sample::Selection {
                indices: vec![0, 2, 3, 4],
            },
        )
        .unwrap();
        assert_eq!(out.rows.len(), 3);
        assert_eq!(out.rows[1].line, 3);
        assert_eq!(out.rows[1].output.as_deref(), Some("2:三🚗"));
        assert_eq!(out.rows[2].output.as_deref(), Some("3:"));
        assert!(preview(
            &docs,
            id,
            "const onLine=l=>l",
            Sample::Selection {
                indices: vec![2, 1]
            }
        )
        .is_err());
        docs.remove(id);
    }
}

#[test]
fn trial_reports_actual_failed_line_and_keeps_prior_rows() {
    let docs = AppDocs::default();
    let id = docs.insert(DocFile::draft("draft", u64::MAX).unwrap());
    let req = Sample::Editor {
        rows: vec![(11, "a".into()), (90, "🚗".into())],
    };
    let out=preview(&docs,id,"function onLine(s,c){if(c.lineNumber===90){console.warn('bad');throw Error('stop')}return s}",req).unwrap();
    assert_eq!(out.rows.len(), 1);
    assert_eq!(out.failed_line, Some(90));
    assert_eq!(out.console[0].text, "bad");
    assert!(out.stats.error.unwrap().contains("stop"));
    let bad = trial(
        "a".as_ref(),
        "function onLine(",
        vec![(1, "line".into())],
        cancel(),
    );
    assert!(bad.stats.error.is_some());
    assert!(bad.rows.is_empty() && bad.failed_line.is_none());
}

#[test]
fn never_scans_a_giant_record_outside_the_sample_or_truncates_one_inside() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("huge.txt");
    fs::write(&path, format!("ok\n{}\nrecovered\n", "x".repeat(BYTES + 1))).unwrap();
    let docs = AppDocs::default();
    let id = docs.insert(DocFile::open(&path, u64::MAX).unwrap());
    let code = "var onLine=l=>l";
    assert_eq!(
        preview(&docs, id, code, Sample::Head { count: 1 })
            .unwrap()
            .rows
            .len(),
        1
    );
    for sample in [
        Sample::Head { count: 2 },
        Sample::Selection { indices: vec![1] },
        Sample::Editor {
            rows: vec![(1, "x".repeat(BYTES))],
        },
    ] {
        assert!(preview(&docs, id, code, sample)
            .unwrap_err()
            .contains("2 MiB"));
    }
    assert_eq!(
        preview(&docs, id, code, Sample::Selection { indices: vec![2] })
            .unwrap()
            .rows[0]
            .input,
        "recovered"
    );
    let out = preview(
        &docs,
        id,
        "const onLine=s=>'x'.repeat(2097152)",
        Sample::Head { count: 1 },
    )
    .unwrap();
    assert!(out.stats.error.unwrap().contains("2 MiB"));
    assert_eq!(out.failed_line, Some(1));
    assert!(out.rows.is_empty());
    assert!(preview(&docs, id, code, Sample::Head { count: 201 }).is_err());
}

#[test]
fn a_stop_interrupts_top_level_code_without_claiming_a_script_failure() {
    let flag = cancel();
    let other = flag.clone();
    let thread = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(30));
        other.store(true, Ordering::Relaxed);
    });
    let result = trial("doc.log".as_ref(), "while(true){}", vec![], flag);
    thread.join().unwrap();
    assert!(result.stats.cancelled);
    assert!(result.stats.error.is_none());
    assert_eq!(result.stats.scanned, 0);
}
