use super::{git_conflicts, git_init, git_resolve_conflict, git_stage_all_and_commit, open_repo};
use git2::{IndexEntry, IndexTime};
use std::fs;
use std::path::Path;

fn conflicted() -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    let dir = d.path();
    git_init(dir).unwrap();
    let repo = open_repo(dir).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    fs::create_dir(dir.join("工位")).unwrap();
    fs::write(dir.join("keep"), "initial\n").unwrap();
    git_stage_all_and_commit(dir, "base", Some("Test"), Some("test@local")).unwrap();
    fs::write(dir.join("keep"), "other staged work\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("keep")).unwrap();
    for name in [
        "工位/a[1].log",
        "工位/a1.log",
        "ours-deleted",
        "theirs-deleted",
        "both-added",
    ] {
        fs::write(dir.join(name), "my edits\n").unwrap();
        for (stage, data) in [(1, "base\n"), (2, "ours\n"), (3, "theirs\n")] {
            if matches!(
                (stage, name),
                (1, "both-added") | (2, "ours-deleted") | (3, "theirs-deleted")
            ) {
                continue;
            }
            index
                .add(&IndexEntry {
                    id: repo.blob(data.as_bytes()).unwrap(),
                    mode: 0o100644,
                    path: name.as_bytes().to_vec(),
                    flags: stage << 12,
                    flags_extended: 0,
                    ctime: IndexTime::new(0, 0),
                    mtime: IndexTime::new(0, 0),
                    file_size: 0,
                    dev: 0,
                    ino: 0,
                    uid: 0,
                    gid: 0,
                })
                .unwrap();
        }
    }
    index.write().unwrap();
    assert_eq!(git_conflicts(dir).unwrap().len(), 5);
    d
}

fn staged(dir: &Path, name: &str) -> Option<Vec<u8>> {
    let repo = open_repo(dir).unwrap();
    let item = repo.index().unwrap().get_path(Path::new(name), 0)?;
    let blob = repo.find_blob(item.id).unwrap();
    Some(blob.content().to_vec())
}

fn resolve(dir: &Path, name: &str, side: &str) -> Result<(), String> {
    let plan = super::git_conflict_plan(dir, name, side)?;
    git_resolve_conflict(dir, name, side, true, &plan.revision)
}

#[test]
fn conflict_checkout_is_literal_filtered_and_preserves_other_hard_links() {
    let d = conflicted();
    let dir = d.path();
    let name = "工位/a[1].log";
    fs::hard_link(dir.join(name), dir.join("other-link")).unwrap();
    fs::write(dir.join(".gitattributes"), "*.log text eol=crlf\n").unwrap();
    resolve(dir, name, "theirs").unwrap();
    assert_eq!(fs::read(dir.join("other-link")).unwrap(), b"my edits\n");
    assert_eq!(fs::read(dir.join(name)).unwrap(), b"theirs\r\n");
    assert_eq!(staged(dir, name).unwrap(), b"theirs\n");
    assert_eq!(staged(dir, "keep").unwrap(), b"other staged work\n");
    assert_eq!(fs::read(dir.join("工位/a1.log")).unwrap(), b"my edits\n");
    assert_eq!(git_conflicts(dir).unwrap().len(), 4);
}

#[test]
fn either_missing_side_resolves_as_deletion_even_with_no_disk_copy() {
    let d = conflicted();
    let dir = d.path();
    fs::remove_file(dir.join("theirs-deleted")).unwrap();
    for (name, side) in [("ours-deleted", "ours"), ("theirs-deleted", "theirs")] {
        resolve(dir, name, side).unwrap();
        assert!(!dir.join(name).exists());
        assert!(staged(dir, name).is_none());
    }
    assert_eq!(git_conflicts(dir).unwrap().len(), 3);
    resolve(dir, "both-added", "ours").unwrap();
    assert_eq!(staged(dir, "both-added").unwrap(), b"ours\n");
    assert_eq!(staged(dir, "keep").unwrap(), b"other staged work\n");
}

#[test]
fn locked_index_cannot_destroy_manual_edits_or_lose_conflict_stages() {
    let d = conflicted();
    let dir = d.path();
    fs::write(dir.join(".git/index.lock"), "busy").unwrap();
    assert!(resolve(dir, "both-added", "theirs").is_err());
    assert_eq!(fs::read(dir.join("both-added")).unwrap(), b"my edits\n");
    assert_eq!(git_conflicts(dir).unwrap().len(), 5);
}

#[test]
fn plans_distinguish_missing_versions_from_empty_files_and_expose_exact_stages() {
    let d = conflicted();
    let dir = d.path();
    let status = super::git_status(dir).unwrap();
    assert_eq!(status.conflicts, 5);
    let row = status
        .rows
        .iter()
        .find(|e| e.path == "ours-deleted")
        .unwrap();
    let sides = row.conflict.as_ref().unwrap();
    assert!(!sides.ours && sides.theirs && sides.base);
    let plan = super::git_conflict_plan(dir, "ours-deleted", "ours").unwrap();
    assert_eq!(plan.bytes, Some(9));
    assert_eq!(plan.target_id, None);
    assert_eq!(plan.target_bytes, None);
    assert_eq!(plan.index_revision, status.revision);
    let repo = open_repo(dir).unwrap();
    let mut index = repo.index().unwrap();
    let mut empty = index.get_path(Path::new("both-added"), 2).unwrap();
    empty.id = repo.blob(b"").unwrap();
    index.add(&empty).unwrap();
    index.write().unwrap();
    let plan = super::git_conflict_plan(dir, "both-added", "ours").unwrap();
    assert_eq!(plan.target_bytes, Some(0));
    assert!(plan.target_id.is_some());
    resolve(dir, "both-added", "ours").unwrap();
    assert_eq!(fs::read(dir.join("both-added")).unwrap(), b"");
}

#[test]
fn confirmation_is_bound_to_branch_index_disk_path_and_side() {
    let d = conflicted();
    let dir = d.path();
    let name = "工位/a[1].log";
    let file = dir.join(name);
    let plan = || {
        super::git_conflict_plan(dir, name, "ours")
            .unwrap()
            .revision
    };
    let token = plan();
    assert!(git_resolve_conflict(dir, name, "ours", false, &token)
        .unwrap_err()
        .starts_with("[git_unconfirmed]"));
    assert!(git_resolve_conflict(dir, name, "ours", true, "").is_err());
    assert!(git_resolve_conflict(dir, name, "theirs", true, &token).is_err());
    assert!(git_resolve_conflict(dir, "工位/a1.log", "ours", true, &token).is_err());
    assert!(super::git_conflict_plan(dir, "keep", "ours").is_err());
    assert!(super::git_conflict_plan(dir, name, "bad-side").is_err());
    let mtime = file.metadata().unwrap().modified().unwrap();
    fs::write(&file, "new text\n").unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    let denied = |token: &str| {
        let error = git_resolve_conflict(dir, name, "ours", true, token).unwrap_err();
        assert!(error.starts_with("[git_changed]"), "{error}");
    };
    denied(&token);
    let token = plan();
    fs::write(dir.join("keep"), "again\n").unwrap();
    super::git_stage_path(dir, "keep").unwrap();
    denied(&token);
    let token = plan();
    let repo = open_repo(dir).unwrap();
    let commit = repo.head().unwrap().peel_to_commit().unwrap();
    repo.branch("switch-here", &commit, false).unwrap();
    repo.set_head("refs/heads/switch-here").unwrap();
    denied(&token);
    assert_eq!(fs::read(file).unwrap(), b"new text\n");
    assert_eq!(staged(dir, "keep").unwrap(), b"again\n");
    assert_eq!(git_conflicts(dir).unwrap().len(), 5);
}

#[test]
fn refuse_non_conflicts_and_unsupported_directory_or_submodule_conflicts() {
    let d = conflicted();
    let dir = d.path();
    for name in [
        "keep",
        "../keep",
        "工位",
        "./工位/a1.log",
        ".git/config",
        "missing",
    ] {
        assert!(
            super::git_conflict_plan(dir, name, "ours").is_err(),
            "{name}"
        );
    }
    fs::remove_file(dir.join("both-added")).unwrap();
    fs::create_dir(dir.join("both-added")).unwrap();
    assert!(super::git_conflict_plan(dir, "both-added", "ours").is_err());
    let repo = open_repo(dir).unwrap();
    let mut index = repo.index().unwrap();
    let mut entry = index.get_path(Path::new("ours-deleted"), 3).unwrap();
    entry.mode = 0o160000;
    entry.id = repo.head().unwrap().target().unwrap();
    index.add(&entry).unwrap();
    index.write().unwrap();
    assert!(super::git_conflict_plan(dir, "ours-deleted", "ours").is_err());
    assert_eq!(git_conflicts(dir).unwrap().len(), 5);
}

#[cfg(windows)]
#[test]
fn locked_worktree_rolls_back_all_original_stages_on_replace_or_delete() {
    use std::os::windows::fs::OpenOptionsExt;
    let d = conflicted();
    let dir = d.path();
    for name in ["工位/a1.log", "ours-deleted", "both-added"] {
        let _lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(dir.join(name))
            .unwrap();
        let before = super::git_status(dir).unwrap().revision;
        let err = resolve(dir, name, "ours").unwrap_err();
        assert!(err.contains("已恢复原冲突"), "{err}");
        assert_eq!(super::git_status(dir).unwrap().revision, before);
        assert_eq!(fs::read(dir.join(name)).unwrap(), b"my edits\n");
        assert_eq!(git_conflicts(dir).unwrap().len(), 5);
    }
    resolve(dir, "ours-deleted", "theirs").unwrap();
    assert_eq!(staged(dir, "ours-deleted").unwrap(), b"theirs\n");
}

#[cfg(unix)]
#[test]
fn replace_leaf_symlinks_and_reject_linked_ancestors() {
    use std::os::unix::fs::symlink;
    let d = conflicted();
    let dir = d.path();
    let name = "both-added";
    fs::remove_file(dir.join(name)).unwrap();
    symlink("keep", dir.join(name)).unwrap();
    resolve(dir, name, "theirs").unwrap();
    assert_eq!(fs::read(dir.join("keep")).unwrap(), b"other staged work\n");
    assert_eq!(fs::read(dir.join(name)).unwrap(), b"theirs\n");
    fs::rename(dir.join("工位"), dir.join("real")).unwrap();
    symlink("real", dir.join("工位")).unwrap();
    assert!(resolve(dir, "工位/a1.log", "ours").is_err());
    assert_eq!(fs::read(dir.join("real/a1.log")).unwrap(), b"my edits\n");
}
