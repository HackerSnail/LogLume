//! A page reload replaces the JavaScript heap but keeps the Tauri process.
//! Move only that page's resources out of the registry. Never hold the
//! registry lock while watching directories, reading files or releasing jobs.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use lumelog_core::doc::DocFile;
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::dto::IpcError;
use crate::state::AppDocs;
use crate::watch::AppWatch;

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
pub enum Asset {
    Dbc(u64),
    Viewer(u64),
    Mf4(u64),
}

impl Asset {
    fn release(self, app: &AppHandle) -> bool {
        match self {
            Self::Dbc(id) => app.state::<AppDocs>().remove_dbc(id),
            Self::Mf4(id) => crate::mf4::close_session(&app.state(), id),
            Self::Viewer(id) => {
                return app
                    .state::<Arc<Mutex<crate::viewers::ViewerSessions>>>()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .close(id);
            }
        }
        true
    }
}

#[derive(Default)]
struct Page {
    generation: u64,
    // The path whose watch we own. It can differ from DocFile::path while
    // Save As is finishing or after an in-flight write outlives the page.
    documents: HashMap<u64, PathBuf>,
    assets: HashSet<Asset>,
}

#[derive(Default)]
pub struct Workspaces(Mutex<HashMap<String, Page>>);

pub struct Owner {
    label: String,
    generation: u64,
}

fn expired() -> IpcError {
    IpcError::new("io", "窗口已刷新，旧任务已结束")
}

impl Workspaces {
    fn pages(&self) -> std::sync::MutexGuard<'_, HashMap<String, Page>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn begin(&self, label: &str) -> (u64, Page) {
        let mut pages = self.pages();
        let page = pages.entry(label.to_owned()).or_default();
        let old = std::mem::take(page);
        page.generation = old.generation + 1;
        (page.generation, old)
    }

    fn update<T>(&self, owner: &Owner, edit: impl FnOnce(&mut Page) -> T) -> Result<T, IpcError> {
        self.pages()
            .get_mut(&owner.label)
            .filter(|p| p.generation == owner.generation)
            .map(edit)
            .ok_or_else(expired)
    }

    fn register(
        &self,
        owner: &Owner,
        docs: &AppDocs,
        watch: &AppWatch,
        doc: DocFile,
    ) -> Result<u64, IpcError> {
        let path = doc.path().to_path_buf();
        if !path.as_os_str().is_empty() {
            watch.watch_path(&path);
        }
        let result = self.update(owner, |page| {
            let id = docs.insert(doc);
            page.documents.insert(id, path.clone());
            id
        });
        if result.is_err() && !path.as_os_str().is_empty() {
            watch.unwatch_path(&path);
        }
        result
    }

    fn take_doc(&self, label: &str, id: u64) -> Option<PathBuf> {
        self.pages().get_mut(label)?.documents.remove(&id)
    }

    fn take_asset(&self, label: &str, asset: Asset) -> bool {
        self.pages()
            .get_mut(label)
            .is_some_and(|p| p.assets.remove(&asset))
    }

    /// Acquire the new watch before handing it to the page. A concurrent
    /// close either releases this new path or leaves us to roll it back.
    pub fn saved_as(&self, watch: &AppWatch, id: u64, path: &Path) {
        watch.watch_path(path);
        let old = self.pages().values_mut().find_map(|page| {
            page.documents
                .get_mut(&id)
                .map(|slot| std::mem::replace(slot, path.to_owned()))
        });
        let release = old.as_deref().unwrap_or(path);
        if !release.as_os_str().is_empty() {
            watch.unwatch_path(release);
        }
    }
}

impl Owner {
    pub fn new(window: &WebviewWindow, generation: u64) -> Result<Self, IpcError> {
        let owner = Self {
            label: window.label().to_owned(),
            generation,
        };
        window.state::<Workspaces>().update(&owner, |_| ())?;
        Ok(owner)
    }

    pub fn document(&self, app: &AppHandle, doc: DocFile) -> Result<u64, IpcError> {
        app.state::<Workspaces>()
            .register(self, &app.state(), &app.state(), doc)
    }

    pub fn close_document(&self, app: &AppHandle, id: u64) -> Result<(), IpcError> {
        close_document(app, &self.label, id)
    }

    pub fn asset(&self, app: &AppHandle, asset: Asset) -> Result<(), IpcError> {
        app.state::<Workspaces>()
            .update(self, |page| {
                page.assets.insert(asset);
            })
            .inspect_err(|_| {
                asset.release(app);
            })
    }
}

fn release_document(app: &AppHandle, id: u64, path: &Path) {
    app.state::<AppDocs>().remove(id);
    if !path.as_os_str().is_empty() {
        app.state::<AppWatch>().unwatch_path(path);
    }
    app.state::<crate::logfind::Sessions>().remove(id, None);
    app.state::<crate::table::Sessions>().remove_doc(id);
    app.state::<crate::compare::Sessions>().remove_doc(id);
    app.state::<crate::can_timing::Sessions>().remove_doc(id);
}

pub fn close_document(app: &AppHandle, label: &str, id: u64) -> Result<(), IpcError> {
    let path = app
        .state::<Workspaces>()
        .take_doc(label, id)
        .ok_or_else(|| IpcError::new("unknown_doc", format!("no document {id}")))?;
    release_document(app, id, &path);
    Ok(())
}

pub fn close_asset(window: &WebviewWindow, asset: Asset) -> bool {
    window
        .state::<Workspaces>()
        .take_asset(window.label(), asset)
        && asset.release(window.app_handle())
}

#[tauri::command]
pub async fn workspace_begin(window: WebviewWindow) -> Result<u64, IpcError> {
    let (generation, old) = window.state::<Workspaces>().begin(window.label());
    if !old.documents.is_empty() || !old.assets.is_empty() {
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            for (id, path) in old.documents {
                release_document(&app, id, &path);
            }
            for asset in old.assets {
                asset.release(&app);
            }
        })
        .await
        .map_err(|e| IpcError::new("io", format!("释放旧窗口资源失败：{e}")))?;
    }
    Ok(generation)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn begin(pages: &Workspaces, label: &str) -> Owner {
        Owner {
            label: label.to_owned(),
            generation: pages.begin(label).0,
        }
    }

    #[test]
    fn reload_collects_only_the_previous_page_and_keeps_asset_namespaces_separate() {
        let pages = Workspaces::default();
        let one = begin(&pages, "main");
        let two = begin(&pages, "another");
        for (owner, id) in [(&one, 1), (&two, 2)] {
            pages
                .update(owner, |page| {
                    page.documents.insert(id, "a.log".into());
                    page.assets
                        .extend([Asset::Dbc(id), Asset::Viewer(id), Asset::Mf4(id)]);
                })
                .unwrap();
        }
        assert!(!pages.take_asset("another", Asset::Viewer(1)));
        assert!(pages.take_doc("another", 1).is_none());
        assert!(pages.take_asset("main", Asset::Viewer(1)));
        assert!(!pages.take_asset("main", Asset::Viewer(1)));
        let (generation, old) = pages.begin("main");
        assert_ne!(generation, one.generation);
        assert_eq!(old.documents, HashMap::from([(1, "a.log".into())]));
        assert_eq!(old.assets, HashSet::from([Asset::Dbc(1), Asset::Mf4(1)]));
        assert!(pages
            .update(&one, |_| panic!("stale operation ran"))
            .is_err());
        assert!(pages.take_doc("main", 1).is_none());
        assert!(pages.take_doc("another", 2).is_some());
        assert_eq!(pages.update(&two, |p| p.assets.len()).unwrap(), 3);
        assert!(pages.begin("main").1.assets.is_empty());
    }

    #[test]
    fn late_file_and_draft_cannot_repopulate_the_registry_or_leak_watches() {
        let pages = Workspaces::default();
        let old = begin(&pages, "main");
        let docs = AppDocs::default();
        let watch = AppWatch::default();
        let file = tempfile::NamedTempFile::new().unwrap();
        let pending = DocFile::open_deferred(file.path(), 4096).unwrap();
        let next = begin(&pages, "main");
        assert!(pages.register(&old, &docs, &watch, pending).is_err());
        assert!(!watch.tracks(file.path()));
        assert!(pages
            .register(&old, &docs, &watch, DocFile::draft("old", 4096).unwrap())
            .is_err());
        assert!(docs.ids().is_empty());
        let id = pages
            .register(
                &next,
                &docs,
                &watch,
                DocFile::open(file.path(), 4096).unwrap(),
            )
            .unwrap();
        assert!(watch.tracks(file.path()));
        assert!(pages
            .register(
                &old,
                &docs,
                &watch,
                DocFile::open(file.path(), 4096).unwrap()
            )
            .is_err());
        assert_eq!(docs.ids(), vec![id]);
        assert!(watch.tracks(file.path()));
        watch.unwatch_path(&pages.take_doc("main", id).unwrap());
        assert!(!watch.tracks(file.path()));
    }

    #[test]
    fn draft_first_save_save_as_and_late_completion_after_reload_balance_watches() {
        let pages = Workspaces::default();
        let owner = begin(&pages, "main");
        let docs = AppDocs::default();
        let watch = AppWatch::default();
        let id = pages
            .register(&owner, &docs, &watch, DocFile::draft("new", 4096).unwrap())
            .unwrap();
        assert!(!watch.tracks(Path::new("")));
        pages.saved_as(&watch, id, Path::new("a.txt"));
        assert!(watch.tracks(Path::new("a.txt")));
        pages.saved_as(&watch, id, Path::new("b.txt"));
        assert!(!watch.tracks(Path::new("a.txt")));
        assert!(watch.tracks(Path::new("b.txt")));
        let (_, old) = pages.begin("main");
        pages.saved_as(&watch, id, Path::new("c.txt"));
        assert!(!watch.tracks(Path::new("c.txt")));
        assert_eq!(old.documents[&id], Path::new("b.txt"));
        watch.unwatch_path(&old.documents[&id]);
        assert!(!watch.tracks(Path::new("b.txt")));
    }

    #[test]
    fn normal_close_removes_ownership_before_the_next_reload() {
        let pages = Workspaces::default();
        let owner = begin(&pages, "main");
        let docs = AppDocs::default();
        let watch = AppWatch::default();
        for _ in 0..16 {
            let id = pages
                .register(&owner, &docs, &watch, DocFile::draft("test", 4096).unwrap())
                .unwrap();
            assert_eq!(pages.take_doc("main", id).unwrap(), Path::new(""));
            assert!(pages.take_doc("main", id).is_none());
            assert!(docs.remove(id));
        }
        assert!(pages.begin("main").1.documents.is_empty());
    }
}
