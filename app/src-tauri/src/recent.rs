//! A 20-entry MRU and a separate, explicitly managed list of pinned paths.
//! Both are plain JSON arrays. Listing the catalog never touches any of the
//! target files, which may live on disconnected drives or network shares.

use crate::dto::IpcError;
use serde::Serialize;
use std::{
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

pub(crate) const RECENT_CAP: usize = 20;
const PIN_CAP: usize = 20;
// Doc open/save workers and explicit changes must not lose each other's writes.
static STORE: Mutex<()> = Mutex::new(());

pub(crate) fn recent_path(app: &tauri::AppHandle) -> Result<PathBuf, IpcError> {
    Ok(crate::commands::config_path(app)?.with_file_name("recent.json"))
}

fn pinned_path(store: &Path) -> PathBuf {
    store.with_file_name("pinned.json")
}

fn read_paths(path: &Path, cap: usize) -> io::Result<Vec<String>> {
    let data = match std::fs::read(path) {
        Ok(data) => data,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut list: Vec<String> = serde_json::from_slice(&data)?;
    let mut result: Vec<String> = Vec::new();
    for entry in list.drain(..) {
        if !entry.is_empty() && !result.iter().any(|p| Path::new(p) == Path::new(&entry)) {
            result.push(entry);
            if result.len() == cap {
                break;
            }
        }
    }
    Ok(result)
}

// A damaged MRU can be rebuilt with the next successful open. A damaged
// pinned list is never silently overwritten by an unrelated pin/unpin.
fn load_recent(store: &Path) -> Vec<String> {
    read_paths(store, RECENT_CAP).unwrap_or_default()
}

fn write_paths(path: &Path, list: &[String]) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(&serde_json::to_vec(list)?)?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

pub(crate) fn record_recent(store: &Path, opened: &str) -> io::Result<()> {
    let _guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = match read_paths(store, RECENT_CAP) {
        Ok(list) => list,
        Err(e) if e.kind() == io::ErrorKind::InvalidData => Vec::new(),
        Err(e) => return Err(e),
    };
    if list.first().is_some_and(|v| v == opened) {
        return Ok(());
    }
    list.retain(|p| Path::new(p) != Path::new(opened));
    list.insert(0, opened.to_string());
    list.truncate(RECENT_CAP);
    write_paths(store, &list)
}

fn clear_recent(store: &Path) -> io::Result<()> {
    let _guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
    write_paths(store, &[])
}

fn remove_recent(store: &Path, path: &str) -> io::Result<()> {
    let _guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = read_paths(store, RECENT_CAP)?;
    let before = list.len();
    list.retain(|p| Path::new(p) != Path::new(path));
    if list.len() != before {
        write_paths(store, &list)?;
    }
    Ok(())
}

fn set_pin(store: &Path, path: String, pinned: bool) -> io::Result<()> {
    let _guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let file = pinned_path(store);
    let mut list = read_paths(&file, PIN_CAP)?;
    if path.is_empty() || path.starts_with("untitled://") || path.contains('\0') {
        return Err(io::Error::other("只能固定磁盘文件"));
    }
    match list.iter().position(|p| Path::new(p) == Path::new(&path)) {
        Some(i) if !pinned => {
            list.remove(i);
        }
        None if pinned => {
            if list.len() >= PIN_CAP {
                return Err(io::Error::other(format!(
                    "最多固定 {PIN_CAP} 个文件，请先取消其他固定项"
                )));
            }
            list.insert(0, path);
        }
        _ => return Ok(()),
    }
    write_paths(&file, &list)
}

#[derive(Serialize, Debug, PartialEq)]
pub struct RecentEntry {
    path: String,
    pinned: bool,
    recent: bool,
}

fn catalog(store: &Path) -> Vec<RecentEntry> {
    let _guard = STORE.lock().unwrap_or_else(|e| e.into_inner());
    let mut recent = load_recent(store);
    let mut entries = Vec::new();
    for path in read_paths(&pinned_path(store), PIN_CAP).unwrap_or_default() {
        let before = recent.len();
        recent.retain(|p| Path::new(p) != Path::new(&path));
        entries.push(RecentEntry {
            path,
            pinned: true,
            recent: before != recent.len(),
        });
    }
    entries.extend(recent.into_iter().map(|path| RecentEntry {
        path,
        pinned: false,
        recent: true,
    }));
    entries
}

async fn with_store<T: Send + 'static>(
    app: tauri::AppHandle,
    op: impl FnOnce(&Path) -> io::Result<T> + Send + 'static,
) -> Result<T, IpcError> {
    let store = recent_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || op(&store))
        .await
        .map_err(|e| IpcError::new("io", format!("最近文件操作失败：{e}")))?
        .map_err(|e| IpcError::new("io", format!("最近文件操作失败：{e}")))
}

/// Keep the original API for integrations that need only existing paths.
#[tauri::command]
pub async fn recent_list(app: tauri::AppHandle) -> Result<Vec<String>, IpcError> {
    with_store(app, |store| {
        Ok(load_recent(store)
            .into_iter()
            .filter(|p| Path::new(p).is_file())
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn recent_catalog(app: tauri::AppHandle) -> Result<Vec<RecentEntry>, IpcError> {
    with_store(app, |store| Ok(catalog(store))).await
}

#[tauri::command]
pub async fn recent_clear(app: tauri::AppHandle) -> Result<(), IpcError> {
    with_store(app, clear_recent).await
}

#[tauri::command]
pub async fn recent_remove(app: tauri::AppHandle, path: String) -> Result<(), IpcError> {
    with_store(app, move |store| remove_recent(store, &path)).await
}

#[tauri::command]
pub async fn recent_pin(app: tauri::AppHandle, path: String, pinned: bool) -> Result<(), IpcError> {
    with_store(app, move |store| set_pin(store, path, pinned)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("lumelog-recent-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_and_corrupted_files_are_empty() {
        let dir = temp_dir("empty");
        assert!(load_recent(&dir.join("nope.json")).is_empty());
        let bad = dir.join("bad.json");
        std::fs::write(&bad, "{ not json").unwrap();
        assert!(load_recent(&bad).is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn record_dedups_to_front_and_caps() {
        let dir = temp_dir("dedup");
        let store = dir.join("recent.json");
        for i in 0..RECENT_CAP + 3 {
            record_recent(&store, &format!("f{i}.log")).unwrap();
        }
        let list = load_recent(&store);
        assert_eq!(list.len(), RECENT_CAP);
        assert_eq!(list[0], format!("f{}.log", RECENT_CAP + 2));
        assert!(!list.contains(&"f0.log".to_string()));

        // re-open an old entry: it moves to the front, no duplicate
        record_recent(&store, "f5.log").unwrap();
        let list = load_recent(&store);
        assert_eq!(list[0], "f5.log");
        assert_eq!(list.iter().filter(|p| *p == "f5.log").count(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn clear_then_record_roundtrip() {
        let dir = temp_dir("clear");
        let store = dir.join("recent.json");
        record_recent(&store, "a.log").unwrap();
        clear_recent(&store).unwrap();
        assert!(load_recent(&store).is_empty());
        record_recent(&store, "b.log").unwrap();
        assert_eq!(load_recent(&store), vec!["b.log".to_string()]);
        // atomic write leaves no tmp siblings behind
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pins_survive_eviction_and_clear_until_explicitly_unpinned() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("recent.json");
        let pinned = "offline/标定 控制器.log".to_string();
        record_recent(&store, &pinned).unwrap();
        set_pin(&store, pinned.clone(), true).unwrap();
        set_pin(&store, pinned.clone(), true).unwrap();
        assert_eq!(
            catalog(&store),
            vec![RecentEntry {
                path: pinned.clone(),
                pinned: true,
                recent: true
            }]
        );
        for n in 0..RECENT_CAP {
            record_recent(&store, &format!("data-{n}")).unwrap();
        }
        assert_eq!(catalog(&store).len(), RECENT_CAP + 1);
        assert!(!catalog(&store)[0].recent);
        clear_recent(&store).unwrap();
        assert_eq!(catalog(&store).len(), 1);
        set_pin(&store, pinned, false).unwrap();
        assert!(catalog(&store).is_empty());
    }

    #[test]
    fn removing_history_does_not_touch_files_or_pins() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("recent.json");
        let log = dir.path().join("keep.log");
        std::fs::write(&log, "unchanged").unwrap();
        let path = log.to_str().unwrap();
        record_recent(&store, "other").unwrap();
        record_recent(&store, path).unwrap();
        set_pin(&store, path.into(), true).unwrap();
        remove_recent(&store, path).unwrap();
        remove_recent(&store, path).unwrap();
        assert_eq!(load_recent(&store), vec!["other"]);
        assert_eq!(catalog(&store)[0].path, path);
        assert_eq!(std::fs::read_to_string(log).unwrap(), "unchanged");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    #[test]
    fn does_not_displace_pins_or_overwrite_corrupt_pinned_files() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("recent.json");
        assert!(set_pin(&store, "untitled://id/foo".into(), true).is_err());
        for i in 0..PIN_CAP {
            set_pin(&store, format!("p{i}"), true).unwrap();
        }
        assert!(set_pin(&store, "too many".into(), true).is_err());
        assert_eq!(catalog(&store).last().unwrap().path, "p0");
        let pin_file = pinned_path(&store);
        std::fs::write(&pin_file, "{ broken").unwrap();
        assert!(set_pin(&store, "new".into(), true).is_err());
        std::fs::write(&store, "[]xxx").unwrap();
        record_recent(&store, "new").unwrap();
        assert_eq!(catalog(&store).len(), 1);
        assert_eq!(std::fs::read_to_string(pin_file).unwrap(), "{ broken");
    }

    #[test]
    fn concurrent_opens_do_not_drop_entries_and_catalog_dedups_legacy_paths() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("recent.json");
        std::fs::write(&store, r#"["a","a","","b"]"#).unwrap();
        assert_eq!(load_recent(&store), vec!["a", "b"]);
        std::thread::scope(|scope| {
            for i in 0..12 {
                let store = &store;
                scope.spawn(move || record_recent(store, &format!("run-{i}")).unwrap());
            }
        });
        assert_eq!(catalog(&store).len(), 14);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn persisted_shape_is_a_plain_string_array() {
        let dir = temp_dir("shape");
        let store = dir.join("recent.json");
        record_recent(&store, "x.log").unwrap();
        let v: Vec<String> =
            serde_json::from_str(&std::fs::read_to_string(&store).unwrap()).unwrap();
        assert_eq!(v, vec!["x.log".to_string()]);
        std::fs::remove_dir_all(&dir).ok();
    }
}
