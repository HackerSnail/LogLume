use super::*;
use lumelog_core::doc::DocFile;
use lumelog_core::encoding::{encode_all, EncodingLabel};
use serde_json::{json, Value};
use std::fs;
use tempfile::TempDir;

fn source(bytes: &[u8]) -> (TempDir, AppDocs, Value) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("source.log");
    fs::write(&path, bytes).unwrap();
    let doc = DocFile::open_deferred(&path, u64::MAX).unwrap();
    let docs = AppDocs::default();
    let req = json!({
        "revision": doc.revision(), "encoding": doc.encoding().as_str(),
        "docId": docs.insert(doc), "conditions": [], "matchAny": false, "caseSensitive": false,
        "before": 0, "after": 0,
    });
    (dir, docs, req)
}

fn inspect(docs: &AppDocs, req: Value, mode: &str) -> Result<(Summary, Vec<Row>), IpcError> {
    let mut rows = vec![];
    let mut seq = 0;
    let id = req["docId"].as_u64().unwrap();
    let doc = docs.get(id).unwrap();
    let s = scan(
        docs,
        serde_json::from_value(req).unwrap(),
        mode,
        Arc::default(),
        |_, _, _| {
            assert!(doc.try_lock().is_ok());
        },
        |b| {
            assert_eq!(b.sequence, seq);
            assert!(b.groups.len() <= BATCH);
            seq += 1;
            rows.extend(b.groups);
            Ok(())
        },
    )?;
    assert_eq!((s.batches, s.groups), (seq, rows.len()));
    Ok((s, rows))
}

#[test]
fn physical_lines_match_query_without_its_surrounding_context_or_outside_range() {
    let bytes = encode_all(
        EncodingLabel::Utf16Be,
        "00:00:00 FATAL A\n00:00:01 ERROR A seq=1\r\n告警 B\n00:00:03 ERROR A seq=2\nFATAL A",
    );
    let (_dir, docs, mut req) = source(&bytes.bytes);
    assert!(!docs
        .get(req["docId"].as_u64().unwrap())
        .unwrap()
        .lock()
        .unwrap()
        .index_done());
    req["conditions"] = json!([{"mode":"include", "kind":"literal", "text":" A"}]);
    req["before"] = json!(1);
    req["after"] = json!(1);
    req["lineFrom"] = json!(2);
    req["lineTo"] = json!(4);
    let (s, rows) = inspect(&docs, req.clone(), "fold").unwrap();
    assert_eq!(
        (
            s.scanned,
            s.considered,
            s.errors,
            s.warnings,
            s.fatal,
            s.groups
        ),
        (4, 2, 2, 0, 0, 1)
    );
    let row = serde_json::to_value(&rows[0]).unwrap();
    assert_eq!(row["level"], "error");
    assert_eq!(row["firstTime"], "00:00:01");
    assert_eq!(row["lastTime"], "00:00:03");
    assert_eq!(row["examples"], json!([2, 4]));
    assert_eq!(inspect(&docs, req.clone(), "message").unwrap().0.groups, 2);
    req["revision"] = json!(1234567);
    assert!(inspect(&docs, req, "exact").is_err());
}

#[test]
fn buffer_unicode_columns_batch_boundaries_limits_and_checked_delivery() {
    let (_dir, docs, mut req) = source(b"FATAL disk");
    let mut s = String::from("🚗 WARN 1\n");
    for i in 0..BATCH {
        s.push_str(&format!("错误 {i}\n"));
    }
    s.push_str(&format!("FATAL {}", "a".repeat(20_000)));
    req["text"] = json!(s);
    let (summary, rows) = inspect(&docs, req.clone(), "message").unwrap();
    assert_eq!((summary.batches, summary.groups), (2, BATCH + 1));
    assert_eq!(
        (summary.warnings, summary.errors, summary.fatal),
        (1, BATCH as u64, 1)
    );
    assert_eq!(summary.first_ungrouped, Some(BATCH as u64 + 2));
    assert_eq!(rows.last().unwrap().0.column, 4);
    let failed = scan(
        &docs,
        serde_json::from_value(req.clone()).unwrap(),
        "exact",
        Arc::default(),
        |_, _, _| {},
        |_| Err(worker_error("batch failed")),
    );
    assert!(failed.unwrap_err().message.contains("batch failed"));
    req["text"] = json!("");
    assert_eq!(inspect(&docs, req.clone(), "message").unwrap().0.scanned, 0);
    assert!(inspect(&docs, req, "unknown").is_err());
}

#[test]
fn abort_before_read_and_during_delivery_never_installs_partial_results() {
    let (_dir, docs, mut q) = source(b"ERROR file");
    q["text"] = json!((0..BATCH + 1)
        .map(|i| format!("ERROR {i}\n"))
        .collect::<String>());
    for at_start in [true, false] {
        let stop = Arc::new(AtomicBool::new(false));
        let s = scan(
            &docs,
            serde_json::from_value(q.clone()).unwrap(),
            "message",
            stop.clone(),
            |_, total, _| {
                assert_eq!(total, q["text"].as_str().unwrap().len() as u64);
                if at_start {
                    stop.store(true, Ordering::Relaxed);
                }
            },
            |_| {
                stop.store(true, Ordering::Relaxed);
                Ok(())
            },
        )
        .unwrap();
        assert!(s.cancelled);
        assert_eq!(s.batches, usize::from(!at_start));
        assert_eq!(s.scanned == 0, at_start);
    }
}

#[test]
fn export_in_ui_order_guards_spreadsheets_source_aliases_and_open_files() {
    let (dir, docs, q) = source(b"=1,2 ERROR\nWARN hi\nFATAL event");
    let id = q["docId"].as_u64().unwrap();
    let rev = q["revision"].as_u64().unwrap();
    let source = dir.path().join("source.log");
    let out = dir.path().join("out.csv");
    let alias = dir.path().join("alias.log");
    fs::hard_link(&source, &alias).unwrap();
    let (_, rows) = inspect(&docs, q, "message").unwrap();
    let mut filtered = serde_json::to_value(&rows).unwrap();
    filtered = json!([filtered[2], filtered[1]]);
    let export_to = |p: &Path| {
        export(
            &docs,
            id,
            rev,
            serde_json::from_value(filtered.clone()).unwrap(),
            p,
        )
    };
    assert!(export_to(&source).is_err());
    assert!(export_to(&alias).is_err());
    fs::write(&out, b"do not overwrite").unwrap();
    let other = docs.insert(DocFile::open_deferred(&out, u64::MAX).unwrap());
    assert!(export_to(&out).is_err());
    assert_eq!(fs::read(&out).unwrap(), b"do not overwrite");
    docs.remove(other);
    export_to(&out).unwrap();
    let csv = fs::read_to_string(&out).unwrap();
    assert!(csv.starts_with("\u{feff}level,"));
    assert!(
        csv.contains("\r\nwarn,1,2,2,,,WARN hi,false\r\nerror,1,1,1,,,\"'=1,2 ERROR\",false\r\n")
    );
    assert!(!csv.contains("FATAL"));
    filtered[0]["firstTime"] = json!("=formula");
    assert!(export(
        &docs,
        id,
        rev,
        serde_json::from_value(filtered).unwrap(),
        &out
    )
    .is_err());
    assert_eq!(fs::read_to_string(&out).unwrap(), csv);
}
