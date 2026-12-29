//! External-file watch bookkeeping (spec §4.4/A10, M3 子项目 B2): deciding
//! whether a disk change is real (vs. our own save), tracking parent-directory
//! watches, and the runtime watcher + 500 ms quiet-window debounce thread that
//! turns `notify` events into `ExternalEvent`s for the front end.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

use crate::state::{AppDocs, DocSnapshot};

/// What a watched path's on-disk state means for an open document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExternalKind {
    Changed,
    Removed,
}

/// `disk` is the current on-disk `(size, mtime)`; `snapshot` is the document's
/// recorded pair. Equal metadata still needs an identity and content check.
pub fn classify(
    disk: Option<(u64, SystemTime)>,
    snapshot: (u64, SystemTime),
) -> Option<ExternalKind> {
    match disk {
        None => Some(ExternalKind::Removed),
        Some(meta) if meta == snapshot => None,
        Some(_) => Some(ExternalKind::Changed),
    }
}

/// Parent-directory watch refcounts (one `notify` watch per directory) plus
/// tracked file paths with their own counts (the same file may be opened twice).
#[derive(Debug, Default)]
pub struct WatchRegistry {
    dirs: HashMap<PathBuf, u32>,
    paths: HashMap<PathBuf, u32>,
    events: HashMap<PathBuf, Vec<PathBuf>>,
}

impl WatchRegistry {
    /// Track `path`; returns the directory when it needs a NEW `notify` watch.
    pub fn watch(&mut self, path: &Path) -> Option<PathBuf> {
        let n = self.paths.entry(path.to_path_buf()).or_insert(0);
        *n += 1;
        if *n > 1 {
            return None; // same file already open: only bump its count
        }
        self.events
            .entry(event_key(path))
            .or_default()
            .push(path.to_owned());
        let dir = parent_dir(path);
        let d = self.dirs.entry(dir.clone()).or_insert(0);
        *d += 1;
        if *d == 1 {
            Some(dir)
        } else {
            None
        }
    }

    /// Stop tracking one reference to `path`; returns the directory whose count
    /// hit zero (stop watching it), if any.
    pub fn unwatch(&mut self, path: &Path) -> Option<PathBuf> {
        let dir = parent_dir(path);
        match self.paths.get_mut(path) {
            Some(n) if *n > 1 => {
                *n -= 1;
                return None;
            }
            Some(_) => {
                self.paths.remove(path);
            }
            None => return None,
        }
        let key = event_key(path);
        if let Some(paths) = self.events.get_mut(&key) {
            paths.retain(|p| p != path);
            if paths.is_empty() {
                self.events.remove(&key);
            }
        }
        match self.dirs.get_mut(&dir) {
            Some(n) if *n > 1 => {
                *n -= 1;
                None
            }
            Some(_) => {
                self.dirs.remove(&dir);
                Some(dir)
            }
            None => None,
        }
    }

    pub fn tracked(&self, path: &Path) -> bool {
        self.paths.contains_key(path)
    }

    fn event_paths(&self, path: &Path) -> &[PathBuf] {
        self.events
            .get(&event_key(path))
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// Directories currently watched (used to replay them into a new watcher).
    pub fn dirs(&self) -> Vec<PathBuf> {
        self.dirs.keys().cloned().collect()
    }
}

/// Events may arrive with an absolute or differently cased spelling. Keep
/// the spelling used by the open tab for the IPC notification, including
/// after removal when canonicalize would fail.
fn event_key(path: &Path) -> PathBuf {
    let path = std::path::absolute(path).unwrap_or_else(|_| path.to_owned());
    #[cfg(windows)]
    {
        let text = path.to_string_lossy().replace('/', "\\").to_lowercase();
        if let Some(unc) = text.strip_prefix(r"\\?\unc\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text))
    }
    #[cfg(not(windows))]
    path
}

/// Reading the source to verify a notification must not schedule another
/// verification on systems that report read-open or access-time events.
fn may_change_file(kind: notify::EventKind) -> bool {
    use notify::event::{AccessKind, AccessMode, MetadataKind, ModifyKind};
    use notify::EventKind::{Access, Modify};
    match kind {
        Access(AccessKind::Close(AccessMode::Write)) => true,
        Access(_) | Modify(ModifyKind::Metadata(MetadataKind::AccessTime)) => false,
        _ => true,
    }
}

#[derive(Default)]
struct Pending {
    // Absolute cap stops a continuously appended log from waiting forever.
    paths: HashMap<PathBuf, (Instant, Instant)>,
}

impl Pending {
    fn queue(&mut self, path: PathBuf, now: Instant) {
        let (limit, due) = self.paths.entry(path).or_insert((now + MAX_DELAY, now));
        *due = (*limit).min(now + DEBOUNCE);
    }

    fn earliest(&self) -> Option<Instant> {
        self.paths.values().map(|(_, due)| *due).min()
    }

    fn ready(&mut self, now: Instant) -> Vec<PathBuf> {
        let mut ready = Vec::new();
        self.paths.retain(|path, (_, due)| {
            if *due > now {
                true
            } else {
                ready.push(path.clone());
                false
            }
        });
        ready
    }
}

/// The directory to watch: the file's parent, falling back to `.` for a bare
/// relative filename (real documents always open with an absolute path).
fn parent_dir(path: &Path) -> PathBuf {
    match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    }
}

/// One external-change notification to the front end.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalEvent {
    pub doc_id: u64,
    pub revision: u64,
    pub path: String,
    pub kind: ExternalKind,
}

/// Subscription result: a non-`None` reason means watching degraded to
/// save-time-only checks (the app still works, the status bar says so).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchStatus {
    pub degraded: Option<String>,
}

/// Debounce window: emit only after this much quiet.
const DEBOUNCE: Duration = Duration::from_millis(500);
const MAX_DELAY: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Inner {
    registry: WatchRegistry,
    channel: Option<Channel<ExternalEvent>>,
    pending: Pending,
    degraded: Option<String>,
    stop: bool,
}

/// App-managed runtime: one directory watcher and one debounce thread per app.
/// The watcher lives behind its OWN mutex: `notify`'s `watch`/`unwatch` block
/// until the event thread acknowledges, and that thread runs our callback (which
/// locks `shared`) — so calling notify while holding `shared` could deadlock.
pub struct AppWatch {
    shared: Arc<(Mutex<Inner>, Condvar)>,
    watcher: Mutex<Option<RecommendedWatcher>>,
    started: AtomicBool,
}

impl Default for AppWatch {
    fn default() -> Self {
        Self {
            shared: Arc::new((Mutex::new(Inner::default()), Condvar::new())),
            watcher: Mutex::new(None),
            started: AtomicBool::new(false),
        }
    }
}

impl AppWatch {
    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.shared.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn set_degraded(&self, reason: String) {
        self.inner().degraded = Some(reason);
    }

    /// Bind the event channel, create the watcher (once), and start the debounce
    /// thread (once). A watcher that cannot be created degrades to save-time
    /// checks only — it never fails this call.
    pub fn start(&self, app: &AppHandle, channel: Channel<ExternalEvent>) -> WatchStatus {
        let dirs = {
            let mut inner = self.inner();
            inner.channel = Some(channel);
            inner.registry.dirs()
        };
        let mut fail: Option<String> = None;
        {
            let mut slot = self.watcher.lock().unwrap_or_else(|p| p.into_inner());
            if slot.is_none() {
                let shared = self.shared.clone();
                let handler = move |res: notify::Result<notify::Event>| {
                    let Ok(ev) = res else { return };
                    if !may_change_file(ev.kind) {
                        return;
                    }
                    let (lock, cv) = &*shared;
                    let mut g = lock.lock().unwrap_or_else(|p| p.into_inner());
                    let mut any = false;
                    let now = Instant::now();
                    let Inner {
                        registry, pending, ..
                    } = &mut *g;
                    for p in ev.paths {
                        for path in registry.event_paths(&p) {
                            pending.queue(path.clone(), now);
                            any = true;
                        }
                    }
                    drop(g);
                    if any {
                        cv.notify_all();
                    }
                };
                match RecommendedWatcher::new(handler, notify::Config::default()) {
                    Ok(mut w) => {
                        for dir in dirs {
                            if let Err(e) = w.watch(&dir, RecursiveMode::NonRecursive) {
                                fail = Some(format!("文件监听不可用：{e}"));
                            }
                        }
                        *slot = Some(w);
                    }
                    Err(e) => fail = Some(format!("文件监听不可用：{e}")),
                }
            }
        }
        if let Some(e) = fail {
            self.set_degraded(e);
        }
        if !self.started.swap(true, Ordering::SeqCst) {
            let app = app.clone();
            let shared = self.shared.clone();
            std::thread::spawn(move || debounce_loop(app, shared));
        }
        self.status()
    }

    /// Track `path` (a document opened). Safe before `start`: the registry keeps
    /// the directory and `start` replays it into the fresh watcher.
    pub fn watch_path(&self, path: &Path) {
        let dir = {
            let mut inner = self.inner();
            inner.registry.watch(path)
        };
        let Some(dir) = dir else { return };
        let mut fail: Option<String> = None;
        {
            let mut slot = self.watcher.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(w) = slot.as_mut() {
                if let Err(e) = w.watch(&dir, RecursiveMode::NonRecursive) {
                    fail = Some(format!("文件监听不可用：{e}"));
                }
            }
        }
        if let Some(e) = fail {
            self.set_degraded(e);
        }
    }

    /// Stop tracking one `path` reference; stops the directory watch once its
    /// last document is gone.
    pub fn unwatch_path(&self, path: &Path) {
        let dir = {
            let mut inner = self.inner();
            let dir = inner.registry.unwatch(path);
            if !inner.registry.tracked(path) {
                inner.pending.paths.remove(path);
            }
            dir
        };
        let Some(dir) = dir else { return };
        let mut slot = self.watcher.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(w) = slot.as_mut() {
            let _ = w.unwatch(&dir);
        }
    }

    /// Save-As moved a document: unwatch the old path, watch the new one.
    pub fn retarget(&self, old: &Path, new: &Path) {
        if old == new {
            return;
        }
        self.unwatch_path(old);
        self.watch_path(new);
    }

    /// Current degradation state (surfaced via `watch_status`).
    pub fn status(&self) -> WatchStatus {
        WatchStatus {
            degraded: self.inner().degraded.clone(),
        }
    }
}

fn check_snapshot(state: &AppDocs, mut snap: DocSnapshot) -> Option<ExternalEvent> {
    let kind = match classify(snap.disk, snap.loaded) {
        Some(kind) => kind,
        None => {
            if snap
                .source
                .as_mut()
                .is_some_and(|s| s.verify_indexed_contents().is_ok())
            {
                return None;
            }
            ExternalKind::Changed
        }
    };
    let arc = state.get(snap.id)?;
    let doc = arc.lock().unwrap_or_else(|p| p.into_inner());
    (doc.revision() == snap.revision).then(|| ExternalEvent {
        doc_id: snap.id,
        revision: snap.revision,
        path: doc.path().to_string_lossy().into_owned(),
        kind,
    })
}

// The same path can have several live handles with different revisions.
// A change against one of them says nothing about the others.
fn events_for_path<'a>(
    state: &'a AppDocs,
    path: &Path,
) -> impl Iterator<Item = ExternalEvent> + 'a {
    state
        .snapshot_for_path(path)
        .into_iter()
        .filter_map(|snapshot| check_snapshot(state, snapshot))
}

/// Each path has a separate deadline. An active log must not postpone
/// delivery of a quiet editor buffer's changes.
fn debounce_loop(app: AppHandle, shared: Arc<(Mutex<Inner>, Condvar)>) {
    let (lock, cv) = &*shared;
    loop {
        let (batch, channel) = {
            let mut inner = lock.lock().unwrap_or_else(|p| p.into_inner());
            loop {
                if inner.stop {
                    return;
                }
                let Some(due) = inner.pending.earliest() else {
                    inner = cv.wait(inner).unwrap_or_else(|p| p.into_inner());
                    continue;
                };
                let now = Instant::now();
                if now >= due {
                    break (inner.pending.ready(now), inner.channel.clone());
                }
                let (guard, _) = cv
                    .wait_timeout(inner, due.duration_since(now))
                    .unwrap_or_else(|p| p.into_inner());
                inner = guard;
            }
        };
        let Some(ch) = channel else { continue };
        let state = app.state::<AppDocs>();
        for path in batch {
            for event in events_for_path(&state, &path) {
                let _ = ch.send(event);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn t(secs: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(secs)
    }

    #[test]
    fn classify_equal_ignores() {
        assert_eq!(classify(Some((10, t(5))), (10, t(5))), None);
    }

    #[test]
    fn classify_size_or_mtime_changed() {
        assert_eq!(
            classify(Some((11, t(5))), (10, t(5))),
            Some(ExternalKind::Changed)
        );
        assert_eq!(
            classify(Some((10, t(6))), (10, t(5))),
            Some(ExternalKind::Changed)
        );
    }

    #[test]
    fn classify_missing_removed() {
        assert_eq!(classify(None, (10, t(5))), Some(ExternalKind::Removed));
    }

    #[test]
    fn events_for_one_log_cannot_keep_a_quiet_file_waiting() {
        let mut pending = Pending::default();
        let start = Instant::now();
        let quiet = PathBuf::from("note.txt");
        let busy = PathBuf::from("tail.log");
        pending.queue(quiet.clone(), start);
        pending.queue(busy.clone(), start);
        pending.queue(busy.clone(), start + Duration::from_millis(400));
        assert_eq!(pending.earliest(), Some(start + DEBOUNCE));
        assert!(pending.ready(start + Duration::from_millis(499)).is_empty());
        assert_eq!(pending.ready(start + DEBOUNCE), vec![quiet]);
        for ms in [800, 1200, 1600, 1900] {
            pending.queue(busy.clone(), start + Duration::from_millis(ms));
        }
        assert_eq!(pending.earliest(), Some(start + MAX_DELAY));
        assert_eq!(pending.ready(start + MAX_DELAY), vec![busy.clone()]);
        assert_eq!(pending.earliest(), None);
        pending.queue(busy, start + MAX_DELAY);
        assert_eq!(pending.earliest(), Some(start + MAX_DELAY + DEBOUNCE));
    }

    #[test]
    fn ignores_own_reads_and_maps_absolute_events_back_to_open_spelling() {
        use notify::event::{AccessKind, AccessMode, MetadataKind, ModifyKind};
        use notify::EventKind::{Access, Modify};
        assert!(!may_change_file(Access(AccessKind::Read)));
        assert!(!may_change_file(Access(AccessKind::Close(
            AccessMode::Read
        ))));
        assert!(!may_change_file(Modify(ModifyKind::Metadata(
            MetadataKind::AccessTime
        ))));
        assert!(may_change_file(Access(AccessKind::Close(
            AccessMode::Write
        ))));
        assert!(may_change_file(Modify(ModifyKind::Any)));
        let mut registry = WatchRegistry::default();
        let original = PathBuf::from("note-甲.txt");
        let absolute = std::path::absolute(&original).unwrap();
        registry.watch(&original);
        registry.watch(&original);
        registry.unwatch(&original);
        assert_eq!(
            registry.event_paths(&absolute),
            std::slice::from_ref(&original)
        );
        #[cfg(windows)]
        {
            let case = PathBuf::from(absolute.to_string_lossy().to_uppercase());
            assert_eq!(registry.event_paths(&case), std::slice::from_ref(&original));
            assert_eq!(
                event_key(Path::new(r"\\?\C:\Work\A.txt")),
                event_key(Path::new("c:/work/a.txt"))
            );
            assert_eq!(
                event_key(Path::new(r"\\?\UNC\Host\A.txt")),
                event_key(Path::new(r"\\host\a.txt"))
            );
        }
        registry.unwatch(&original);
        assert!(registry.event_paths(&absolute).is_empty());
    }

    #[test]
    fn rechecks_middle_bytes_on_notifications_with_restored_times_and_drops_stale_results() {
        use lumelog_core::doc::DocFile;
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.txt");
        let mut data = vec![b'a'; 400_000];
        fs::write(&path, &data).unwrap();
        let state = AppDocs::default();
        let doc = DocFile::open(&path, u64::MAX).unwrap();
        let time = doc.mtime();
        let rev = doc.revision();
        let id = state.insert(doc);
        let change = || events_for_path(&state, &path).next().map(|e| e.kind);
        assert_eq!(change(), None);
        let waiting = state.snapshot_for_path(&path).pop().unwrap();
        data[200_000] = b'b';
        fs::write(&path, &data).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(time)
            .unwrap();
        assert_eq!(change(), Some(ExternalKind::Changed));
        assert!(state.replace(id, rev, DocFile::open(&path, u64::MAX).unwrap()));
        assert_eq!(check_snapshot(&state, waiting), None);
        assert_eq!(change(), None);

        // A replacement with identical bytes still leaves the editor bound
        // to the wrong handle. A save would otherwise report a conflict.
        fs::rename(&path, dir.path().join("old")).unwrap();
        assert_eq!(change(), Some(ExternalKind::Removed));
        fs::write(&path, &data).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(time)
            .unwrap();
        assert_eq!(change(), Some(ExternalKind::Changed));
        let waiting = state.snapshot_for_path(&path).pop().unwrap();
        assert!(state.remove(id));
        assert_eq!(check_snapshot(&state, waiting), None);
        assert_eq!(change(), None);
    }

    #[test]
    fn a_stale_handle_cannot_request_reload_of_a_fresh_tab_at_the_same_path() {
        use lumelog_core::doc::DocFile;
        use std::fs;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("same.txt");
        let state = AppDocs::default();
        let open = || {
            let doc = DocFile::open(&path, u64::MAX).unwrap();
            let rev = doc.revision();
            (state.insert(doc), rev)
        };
        fs::write(&path, "old").unwrap();
        let (old, revision) = open();
        fs::write(&path, "just saved").unwrap();
        let (fresh, current) = open();
        let events = || events_for_path(&state, &path).collect::<Vec<_>>();
        assert_eq!(
            events(),
            [ExternalEvent {
                doc_id: old,
                revision,
                path: path.to_string_lossy().into_owned(),
                kind: ExternalKind::Changed,
            }]
        );
        fs::remove_file(&path).unwrap();
        let removed = events();
        assert_eq!(removed.len(), 2);
        assert!(removed.iter().all(|e| e.kind == ExternalKind::Removed));
        assert!(removed
            .iter()
            .any(|e| (e.doc_id, e.revision) == (fresh, current)));
        assert!(state.remove(old));
        fs::write(&path, "later version").unwrap();
        let changed = events();
        assert_eq!(changed.len(), 1);
        assert_eq!((changed[0].doc_id, changed[0].revision), (fresh, current));
        assert_eq!(changed[0].kind, ExternalKind::Changed);
    }

    #[test]
    fn queued_notifications_are_dropped_only_on_the_last_close() {
        let watch = AppWatch::default();
        let path = Path::new("a.txt");
        watch.watch_path(path);
        watch.watch_path(path);
        watch
            .inner()
            .pending
            .queue(path.to_path_buf(), Instant::now());
        watch.unwatch_path(path);
        assert!(watch.inner().pending.earliest().is_some());
        watch.unwatch_path(path);
        assert!(watch.inner().pending.earliest().is_none());
    }

    #[test]
    fn registry_same_dir_once() {
        let mut r = WatchRegistry::default();
        assert_eq!(
            r.watch(Path::new("/logs/a.log")),
            Some(PathBuf::from("/logs"))
        );
        assert_eq!(
            r.watch(Path::new("/logs/b.log")),
            None,
            "dir already watched"
        );
        assert!(r.tracked(Path::new("/logs/a.log")));
        assert!(!r.tracked(Path::new("/logs/c.log")));
    }

    #[test]
    fn registry_same_path_keeps_watch_until_last_close() {
        let mut r = WatchRegistry::default();
        let p = Path::new("/logs/a.log");
        assert_eq!(r.watch(p), Some(PathBuf::from("/logs")));
        assert_eq!(
            r.watch(p),
            None,
            "second open of the same file only bumps count"
        );
        assert_eq!(r.unwatch(p), None, "one reference left");
        assert!(r.tracked(p));
        assert_eq!(
            r.unwatch(p),
            Some(PathBuf::from("/logs")),
            "last reference stops the dir"
        );
        assert!(!r.tracked(p));
    }

    #[test]
    fn registry_unwatch_refcount() {
        let mut r = WatchRegistry::default();
        r.watch(Path::new("/logs/a.log"));
        r.watch(Path::new("/logs/b.log"));
        assert_eq!(
            r.unwatch(Path::new("/logs/a.log")),
            None,
            "one doc left in dir"
        );
        assert_eq!(
            r.unwatch(Path::new("/logs/b.log")),
            Some(PathBuf::from("/logs"))
        );
        assert_eq!(
            r.unwatch(Path::new("/logs/b.log")),
            None,
            "untracked is a no-op"
        );
    }

    #[test]
    fn registry_relative_filename_uses_dot() {
        let mut r = WatchRegistry::default();
        assert_eq!(r.watch(Path::new("a.log")), Some(PathBuf::from(".")));
    }

    #[test]
    fn external_event_serializes_lowercase_kind() {
        let e = ExternalEvent {
            doc_id: 3,
            revision: 8,
            path: "C:/logs/a.log".into(),
            kind: ExternalKind::Changed,
        };
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["docId"], 3);
        assert_eq!(v["revision"], 8);
        assert_eq!(v["path"], "C:/logs/a.log");
        assert_eq!(v["kind"], "changed");

        let r: ExternalEvent =
            serde_json::from_str(r#"{"docId":3,"revision":8,"path":"x","kind":"removed"}"#)
                .unwrap();
        assert_eq!(r.kind, ExternalKind::Removed);
    }

    #[test]
    fn watch_status_starts_not_degraded() {
        let w = AppWatch::default();
        assert_eq!(w.status().degraded, None);
    }
}
