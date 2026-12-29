//! Shared app state behind the IPC commands. `DocFile` is `Send`, so each open
//! document lives in an `Arc<Mutex<..>>` keyed by an id the front end passes
//! back on every call. In-flight searches register an cancel flag so
//! `search_cancel(request_id)` can stop a scan cooperatively.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use lumelog_can::dbc::{Database, MessageLines};
use lumelog_core::doc::{DocFile, ReadSnapshot};
use lumelog_core::encoding::EncodingLabel;

/// Cheap checks run under the document lock. Finish the optional content
/// comparison outside it, then discard a result superseded by a save or reload.
pub struct DocSnapshot {
    pub id: u64,
    pub revision: u64,
    pub loaded: (u64, std::time::SystemTime),
    pub disk: Option<(u64, std::time::SystemTime)>,
    pub source: Option<ReadSnapshot>,
}

pub struct DbcCatalog {
    pub path: std::path::PathBuf,
    pub database: Arc<Database>,
    pub lines: Vec<MessageLines>,
    pub checks: std::sync::OnceLock<Vec<lumelog_can::dbc::check::Issue>>,
}

struct Registered {
    live: Arc<Mutex<DocFile>>,
    // A replacement is provisional until its last IPC chunk reaches the
    // editor. Closing the tab drops both handles, even if the page vanishes.
    reload: Option<Reload>,
}

struct Reload {
    revision: u64,
    encoding: EncodingLabel,
    previous: Box<DocFile>,
}

#[derive(Default)]
pub struct AppDocs {
    docs: Mutex<HashMap<u64, Registered>>,
    next_doc_id: AtomicU64,
    cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>,
    next_req_id: AtomicU64,
    /// Imported DBC databases, keyed by an id the front end passes back on every
    /// `can_parse`/`can_decode_snippet` call.
    dbc: Mutex<HashMap<u64, Arc<DbcCatalog>>>,
    next_dbc_id: AtomicU64,
}

impl AppDocs {
    fn next_id(counter: &AtomicU64) -> u64 {
        counter.fetch_add(1, Ordering::Relaxed)
    }

    /// Register a freshly opened document, returning its id.
    pub fn insert(&self, doc: DocFile) -> u64 {
        let id = Self::next_id(&self.next_doc_id);
        self.docs
            .lock()
            .unwrap()
            .insert(id, Registered { live: Arc::new(Mutex::new(doc)), reload: None });
        id
    }

    pub fn get(&self, id: u64) -> Option<Arc<Mutex<DocFile>>> {
        self.docs.lock().unwrap().get(&id).map(|entry| entry.live.clone())
    }

    pub fn ids(&self) -> Vec<u64> {
        self.docs.lock().unwrap().keys().copied().collect()
    }

    /// Drop a document; returns whether the id was present. The last `Arc` goes
    /// away here, so the `DocFile` (file handle + line index + LRU cache) is
    /// released — repeated open/close no longer leaks documents.
    pub fn remove(&self, id: u64) -> bool {
        let removed = self.docs.lock().unwrap().remove(&id);
        removed.is_some()
    }

    /// The watch registry maps OS notifications back to the exact path we
    /// opened. Do not resolve every other open document on each event.
    pub fn snapshot_for_path(
        &self,
        path: &Path,
    ) -> Vec<DocSnapshot> {
        let docs: Vec<(u64, Arc<Mutex<DocFile>>)> = self
            .docs
            .lock()
            .unwrap()
            .iter()
            .map(|(id, entry)| (*id, entry.live.clone()))
            .collect();
        docs.into_iter()
            .filter_map(|(id, arc)| {
                let d = arc.lock().unwrap_or_else(|p| p.into_inner());
                if d.is_draft() || d.path() != path {
                    return None;
                }
                let disk = match std::fs::metadata(path) {
                    Ok(m) => Some((m.len(), m.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH))),
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
                    Err(_) => return None,
                };
                let loaded = d.disk_meta();
                let source = if disk == Some(loaded) {
                    d.read_snapshot().ok()
                } else {
                    None
                };
                Some(DocSnapshot { id, revision: d.revision(), loaded, disk, source })
            })
            .collect()
    }

    /// Existing readers keep the same Arc. Check the original encoding too:
    /// reinterpreting bytes can change the index without a new disk revision.
    pub fn begin_reload(&self, id: u64, expected: (u64, EncodingLabel), doc: DocFile) -> bool {
        let Some(arc) = self.get(id) else { return false };
        let mut current = arc.lock().unwrap_or_else(|p| p.into_inner());
        if (current.revision(), current.encoding()) != expected {
            return false;
        }
        // All document lookups release the registry before taking a doc lock.
        // Recheck membership here in case the tab closed while we were waiting.
        let mut map = self.docs.lock().unwrap();
        let Some(entry) = map.get_mut(&id) else { return false };
        if entry.reload.is_some() {
            return false;
        }
        entry.reload = Some(Reload {
            revision: doc.revision(),
            encoding: doc.encoding(),
            previous: Box::new(std::mem::replace(&mut *current, doc)),
        });
        true
    }

    /// An interrupted transfer or a new edit keeps the original save baseline.
    /// A stale/disconnected page must never roll back a newer save or reload.
    pub fn finish_reload(&self, id: u64, revision: u64, applied: bool) -> bool {
        let Some(arc) = self.get(id) else { return false };
        let mut current = arc.lock().unwrap_or_else(|p| p.into_inner());
        let pending = self.docs.lock().unwrap().get_mut(&id)
            .and_then(|entry| entry.reload.take_if(|r| r.revision == revision));
        let Some(pending) = pending else { return false };
        if current.revision() != revision || current.encoding() != pending.encoding {
            return false;
        }
        if !applied {
            *current = *pending.previous;
        }
        true
    }

    /// Model an already accepted reload in tests of dependent tools.
    #[cfg(test)]
    pub fn replace(&self, id: u64, expected_revision: u64, doc: DocFile) -> bool {
        let Some(arc) = self.get(id) else { return false };
        let encoding = arc.lock().unwrap().encoding();
        let revision = doc.revision();
        self.begin_reload(id, (expected_revision, encoding), doc)
            && self.finish_reload(id, revision, true)
    }

    /// Begin a search: mint a request id and its (shared) cancel flag.
    pub fn begin_search(&self) -> (u64, Arc<AtomicBool>) {
        let id = Self::next_id(&self.next_req_id);
        let flag = Arc::new(AtomicBool::new(false));
        self.cancels.lock().unwrap().insert(id, flag.clone());
        (id, flag)
    }

    /// Signal an in-flight search to stop. Returns whether the id was known.
    pub fn cancel(&self, id: u64) -> bool {
        if let Some(flag) = self.cancels.lock().unwrap().get(&id) {
            flag.store(true, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    /// Drop a finished search's cancel flag.
    pub fn end_search(&self, id: u64) {
        self.cancels.lock().unwrap().remove(&id);
    }

    /// Register a freshly imported DBC database, returning its id.
    pub fn insert_dbc(&self, database: Database, lines: Vec<MessageLines>, path: std::path::PathBuf) -> u64 {
        let id = Self::next_id(&self.next_dbc_id);
        let catalog = DbcCatalog { path, database: Arc::new(database), lines, checks: Default::default() };
        self.dbc.lock().unwrap().insert(id, Arc::new(catalog));
        id
    }

    pub fn get_dbc(&self, id: u64) -> Option<Arc<DbcCatalog>> {
        self.dbc.lock().unwrap().get(&id).cloned()
    }

    /// Existing jobs keep an Arc to the database they started with.
    pub fn remove_dbc(&self, id: u64) {
        self.dbc.lock().unwrap().remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dbc_store_roundtrip() {
        let s = AppDocs::default();
        let a = s.insert_dbc(Database::default(), vec![], Default::default());
        let b = s.insert_dbc(Database::default(), vec![], Default::default());
        assert_ne!(a, b, "each import mints a distinct id");
        let job = s.get_dbc(a).unwrap().database.clone();
        s.remove_dbc(a);
        assert!(s.get_dbc(a).is_none());
        assert_eq!(Arc::strong_count(&job), 1);
        assert!(s.get_dbc(b).is_some());
        assert!(s.get_dbc(9_999).is_none(), "unknown id misses");
    }

    #[test]
    fn snapshot_for_path_matches_open_docs() {
        let s = AppDocs::default();
        let mut f = tempfile::NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut f, b"one\ntwo\n").unwrap();
        let path = f.path().to_path_buf();
        let a = s.insert(DocFile::open(&path, 1 << 20).unwrap());
        let b = s.insert(DocFile::open(&path, 1 << 20).unwrap());
        let mut got: Vec<u64> = s
            .snapshot_for_path(&path)
            .into_iter()
            .map(|snap| snap.id)
            .collect();
        got.sort_unstable();
        let mut want = vec![a, b];
        want.sort_unstable();
        assert_eq!(got, want);
        assert!(s.snapshot_for_path(Path::new("C:/nope/x.log")).is_empty());
    }

    #[test]
    fn replace_swaps_in_place() {
        let s = AppDocs::default();
        let mut a = tempfile::NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut a, b"one\n").unwrap();
        let mut b = tempfile::NamedTempFile::new().unwrap();
        std::io::Write::write_all(&mut b, b"x\ny\nz").unwrap(); // no trailing \n -> 3 lines

        let id = s.insert(DocFile::open(a.path(), 1 << 20).unwrap());
        let fresh = DocFile::open(b.path(), 1 << 20).unwrap();
        let original = s.get(id).unwrap().lock().unwrap().revision();
        assert!(s.replace(id, original, fresh));
        assert!(!s.replace(id, original, DocFile::open(a.path(), 1024).unwrap()));
        let lines = s.get(id).unwrap().lock().unwrap().line_count();
        assert_eq!(lines, 3, "same id now serves the replacement doc");
        assert!(!s.replace(9_999, original, DocFile::open(b.path(), 1 << 20).unwrap()));
    }
}
