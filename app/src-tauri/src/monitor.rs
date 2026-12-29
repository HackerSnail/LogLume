//! Lightweight fallback for explicitly monitored logs. A writer can keep a
//! file open indefinitely without causing a directory change notification.

use crate::dto::IpcError;
use crate::state::AppDocs;
use serde::Serialize;
use std::io;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Current,
    Changed,
    Missing,
    Unavailable,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    doc_id: u64,
    revision: u64,
    status: Status,
}

fn classify(result: io::Result<bool>) -> Status {
    match result {
        Ok(false) => Status::Current,
        Ok(true) => Status::Changed,
        Err(err) if err.kind() == io::ErrorKind::NotFound => Status::Missing,
        Err(_) => Status::Unavailable,
    }
}

fn probes(state: &AppDocs, mut ids: Vec<u64>) -> Vec<Probe> {
    ids.sort_unstable();
    ids.dedup();
    ids.into_iter()
        .filter_map(|doc_id| {
            let arc = state.get(doc_id)?;
            let (revision, probe) = {
                // Skip a busy reader until the next tick. Never wait for an
                // indexer or hold up a chunk read while opening the path.
                let doc = arc.try_lock().ok()?;
                if doc.is_draft() || !doc.index_done() {
                    return None;
                }
                (doc.revision(), doc.tail_probe())
            };
            let status = classify(probe.and_then(|snapshot| snapshot.changed()));
            Some(Probe {
                doc_id,
                revision,
                status,
            })
        })
        .collect()
}

#[tauri::command]
pub async fn doc_monitor_probe(app: AppHandle, doc_ids: Vec<u64>) -> Result<Vec<Probe>, IpcError> {
    tauri::async_runtime::spawn_blocking(move || probes(&app.state::<AppDocs>(), doc_ids))
        .await
        .map_err(|e| IpcError::new("io", format!("检查监控文件失败：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_core::doc::DocFile;
    use std::fs;
    use std::io::Write;

    #[test]
    fn monitor_probe_skips_unknown_drafts_busy_and_unindexed_documents() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("batch.log");
        fs::write(&path, b"begin\n").unwrap();
        let docs = AppDocs::default();
        let id = docs.insert(DocFile::open(&path, 1024).unwrap());
        let draft = docs.insert(DocFile::draft("scratch", 1024).unwrap());
        let indexing = docs.insert(DocFile::open_deferred(&path, 1024).unwrap());
        let other = docs.insert(DocFile::open(&path, 1024).unwrap());
        let busy = docs.get(other).unwrap();
        let _guard = busy.lock().unwrap();
        let revision = docs.get(id).unwrap().lock().unwrap().revision();
        let ids = vec![draft, indexing, other, id, 555, id];
        assert_eq!(
            probes(&docs, ids.clone()),
            [Probe {
                doc_id: id,
                revision,
                status: Status::Current
            }]
        );
        let mut writer = fs::OpenOptions::new().append(true).open(&path).unwrap();
        writer.write_all(b"next").unwrap();
        writer.flush().unwrap();
        assert_eq!(
            probes(&docs, ids.clone()),
            [Probe {
                doc_id: id,
                revision,
                status: Status::Changed
            }]
        );
        assert_eq!(docs.get(id).unwrap().lock().unwrap().size(), 6);
        drop(writer);
        fs::rename(&path, dir.path().join("prev.log")).unwrap();
        assert_eq!(probes(&docs, ids.clone())[0].status, Status::Missing);
        fs::create_dir(&path).unwrap();
        assert_eq!(probes(&docs, ids.clone())[0].status, Status::Unavailable);
        docs.remove(id);
        assert!(probes(&docs, ids).is_empty());
    }

    #[test]
    fn monitor_probe_distinguishes_a_missing_path_from_access_failures() {
        assert_eq!(
            classify(Err(io::ErrorKind::NotFound.into())),
            Status::Missing
        );
        for kind in [
            io::ErrorKind::PermissionDenied,
            io::ErrorKind::TimedOut,
            io::ErrorKind::WouldBlock,
        ] {
            assert_eq!(classify(Err(kind.into())), Status::Unavailable);
        }
    }
}
