//! Command line and single-instance handoff. The OS may deliver another
//! launch before a webview exists or while the page is being reloaded.
use std::collections::VecDeque;
use std::path::Path;
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Batch {
    id: u64,
    paths: Vec<String>,
}

#[derive(Default)]
struct Pending {
    next: u64,
    batches: VecDeque<Batch>,
}

#[derive(Default)]
pub struct Launches(Mutex<Pending>);

impl Launches {
    fn enqueue(&self, paths: Vec<String>) -> bool {
        if paths.is_empty() {
            return false;
        }
        let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        pending.next += 1;
        let id = pending.next;
        pending.batches.push_back(Batch { id, paths });
        true
    }

    // Reading is repeatable until the page has handled the files. A reload
    // starts at cursor zero, which replays only unacknowledged batches.
    fn after(&self, cursor: u64) -> Vec<Batch> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .batches
            .iter()
            .filter(|b| b.id > cursor)
            .cloned()
            .collect()
    }

    fn handled(&self, through: u64) {
        let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        while pending.batches.front().is_some_and(|b| b.id <= through) {
            pending.batches.pop_front();
        }
    }
}

/// Keep the spelling of symlinks and missing files. Relative names belong to
/// the launching process, never to a different instance's working directory.
fn resolve(cwd: &Path, arg: &str) -> Option<String> {
    #[cfg(windows)]
    let arg = match (Path::new(arg).components().next(), cwd.components().next()) {
        (Some(std::path::Component::Prefix(prefix)), Some(std::path::Component::Prefix(base)))
            if !Path::new(arg).has_root() =>
        {
            // Drive-relative paths need the directory on that drive. Only
            // the sending process's current drive is known to the receiver.
            if !matches!(prefix.kind(), std::path::Prefix::Disk(_)) || base.kind() != prefix.kind()
            {
                return None;
            }
            &arg[2..]
        }
        _ => arg,
    };
    let path = Path::new(arg);
    let full = if path.is_absolute() {
        path.to_owned()
    } else if cwd.is_absolute() {
        let joined = cwd.join(path);
        if !joined.is_absolute() {
            return None;
        }
        joined
    } else {
        return None;
    };
    // No filesystem I/O in the single-instance callback. Unlike canonicalize,
    // absolute also works when the file is missing or on a slow network drive.
    std::path::absolute(&full)
        .unwrap_or(full)
        .into_os_string()
        .into_string()
        .ok()
}

fn from_argv(argv: &[String], cwd: &Path) -> Vec<String> {
    let mut literal = false;
    let mut paths = Vec::new();
    for arg in argv.iter().skip(1) {
        if !literal && arg == "--" {
            literal = true;
        } else if !arg.is_empty() && (literal || !arg.starts_with('-')) {
            if let Some(path) = resolve(cwd, arg) {
                paths.push(path);
            }
        }
    }
    paths
}

pub fn collect() -> Launches {
    let launches = Launches::default();
    let cwd = std::env::current_dir().unwrap_or_default();
    let argv: Vec<_> = std::env::args_os()
        .map(|s| s.into_string().unwrap_or_default())
        .collect();
    launches.enqueue(from_argv(&argv, &cwd));
    launches
}

pub fn forward(app: &AppHandle, argv: Vec<String>, cwd: String) {
    if app
        .state::<Launches>()
        .enqueue(from_argv(&argv, Path::new(&cwd)))
    {
        // Only a wake-up. If the listener isn't ready, its initial read will
        // still find the same files. A late wake-up cannot reopen them.
        let _ = app.emit_to("main", "second-instance-open", ());
    }
    if let Some(window) = app.get_webview_window("main") {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
    }
}

#[tauri::command]
pub fn launch_args(state: State<'_, Launches>, after: Option<u64>) -> Vec<Batch> {
    state.after(after.unwrap_or(0))
}

#[tauri::command]
pub fn launch_handled(state: State<'_, Launches>, through: u64) {
    state.handled(through);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(cwd: &Path, input: &[&str]) -> Vec<String> {
        let argv = input.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        from_argv(&argv, cwd)
    }

    #[test]
    fn resolves_each_sender_in_its_own_directory_without_requiring_a_real_file() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("甲 号");
        let second = dir.path().join("乙");
        let absolute = first.join("原始.log");
        let input = [
            "app",
            "总线 1.log",
            absolute.to_str().unwrap(),
            "总线 1.log",
        ];
        for cwd in [&first, &second] {
            let local = cwd.join("总线 1.log").to_string_lossy().into_owned();
            assert_eq!(
                paths(cwd, &input),
                vec![local.clone(), absolute.to_str().unwrap().to_owned(), local]
            );
        }
    }

    #[test]
    fn ignores_program_flags_and_empty_strings_until_literal_separator() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path();
        let args = [
            "app", "", "-x", "a", "--flag", "--", "-车.log", "b c", "--", "",
        ];
        let got = paths(cwd, &args);
        let expected =
            ["a", "-车.log", "b c", "--"].map(|s| cwd.join(s).to_string_lossy().into_owned());
        assert_eq!(got, expected);
        assert!(paths(cwd, &["app"]).is_empty());
        assert!(paths(cwd, &["app", "--"]).is_empty());
    }

    #[test]
    fn an_unavailable_sender_directory_cannot_select_a_different_local_file() {
        let full = std::env::current_dir().unwrap().join("file.txt");
        let full = full.to_str().unwrap();
        assert_eq!(paths(Path::new(""), &["app", "file.txt", full]), vec![full]);
    }

    #[cfg(windows)]
    #[test]
    fn rooted_and_drive_relative_paths_use_the_sending_drive() {
        let cwd = Path::new(r"D:\work\试验");
        assert_eq!(
            paths(
                cwd,
                &[
                    "app",
                    r"\logs\first.log",
                    r"d:local.log",
                    r".\sub\..\a.log",
                    r"E:\other.log"
                ]
            ),
            vec![
                r"D:\logs\first.log",
                r"D:\work\试验\local.log",
                r"D:\work\试验\a.log",
                r"E:\other.log"
            ]
        );
    }

    #[test]
    fn a_lost_wakeup_or_reload_replays_only_unfinished_files_in_order() {
        let q = Launches::default();
        assert!(!q.enqueue(vec![]));
        assert!(q.enqueue(vec!["a".into(), "a".into()]));
        let initial = q.after(0);
        assert_eq!(
            initial,
            vec![Batch {
                id: 1,
                paths: vec!["a".into(), "a".into()]
            }]
        );
        assert!(q.enqueue(vec!["b".into()]));
        assert!(q.enqueue(vec!["c".into()]));
        let next = q.after(1);
        assert_eq!(next.len(), 2);
        assert_eq!(q.after(0), [initial, next.clone()].concat());
        q.handled(1);
        assert_eq!(q.after(0), next);
        q.handled(3);
        q.handled(1);
        assert!(q.after(0).is_empty());
        q.enqueue(vec!["d".into()]);
        assert_eq!(q.after(3)[0].id, 4);
    }

    #[test]
    fn an_ack_cannot_consume_a_newer_handoff() {
        let q = Launches::default();
        q.enqueue(vec!["a".into()]);
        let last = q.after(0)[0].id;
        q.enqueue(vec!["b".into()]);
        q.handled(last);
        q.handled(last);
        assert_eq!(q.after(0)[0].paths, ["b"]);
    }
}
