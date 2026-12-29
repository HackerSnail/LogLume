use super::{
    git_checkout_branch, git_init, git_merge_state, git_stage_all_and_commit, git_stage_path,
    open_repo,
};
use std::{fs, path::Path};

fn merging() -> tempfile::TempDir {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    git_init(dir).unwrap();
    let repo = open_repo(dir).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    let put = |name: &str, what: &str| fs::write(dir.join(name), what).unwrap();
    let commit = |m: &str| git_stage_all_and_commit(dir, m, Some("Test"), Some("t@test")).unwrap();
    for name in ["a[1]", "a1", "staged", "auto", "drop", "partial"] {
        put(name, "base\n");
    }
    commit("base");
    let main = super::head_branch_name(&repo).unwrap();
    let base = repo.head().unwrap().peel_to_commit().unwrap();
    repo.branch("side", &base, false).unwrap();
    put("a[1]", "local\n");
    commit("local");
    git_checkout_branch(dir, "side", true).unwrap();
    for name in ["a[1]", "auto", "add", "partial"] {
        put(name, "incoming\n");
    }
    fs::remove_file(dir.join("drop")).unwrap();
    commit("incoming");
    git_checkout_branch(dir, &main, true).unwrap();
    let side = repo.find_reference("refs/heads/side").unwrap();
    let theirs = repo.reference_to_annotated_commit(&side).unwrap();
    repo.merge(&[&theirs], None, None).unwrap();
    assert!(git_merge_state(dir).unwrap());
    assert_eq!(super::git_conflicts(dir).unwrap().len(), 1);
    put("a1", "untouched\n");
    put("staged", "staged unrelated\n");
    git_stage_path(dir, "staged").unwrap();
    put("partial", "new work after staging\n");
    put("untracked", "never added\n");
    t
}

fn abort(dir: &Path) -> Result<(), String> {
    let plan = super::git_merge_abort_plan(dir, |_| Ok(()))?;
    super::git_merge_abort(dir, true, &plan.revision, |_| Ok(()))
}

#[test]
fn abort_restores_only_the_merge_and_preserves_unrelated_local_changes() {
    let t = merging();
    let dir = t.path();
    let repo = open_repo(dir).unwrap();
    let head = repo.head().unwrap().target().unwrap();
    let before = fs::read(dir.join("a[1]")).unwrap();
    fs::hard_link(dir.join("a[1]"), dir.join("keeper")).unwrap();
    abort(dir).unwrap();
    assert!(!git_merge_state(dir).unwrap());
    assert_eq!(repo.head().unwrap().target(), Some(head));
    assert_eq!(fs::read(dir.join("a1")).unwrap(), b"untouched\n");
    assert_eq!(fs::read(dir.join("a[1]")).unwrap(), b"local\n");
    assert_eq!(fs::read(dir.join("keeper")).unwrap(), before);
    assert_eq!(fs::read(dir.join("staged")).unwrap(), b"staged unrelated\n");
    assert_eq!(
        fs::read(dir.join("partial")).unwrap(),
        b"new work after staging\n"
    );
    assert_eq!(fs::read(dir.join("auto")).unwrap(), b"base\n");
    assert_eq!(fs::read(dir.join("drop")).unwrap(), b"base\n");
    assert!(!dir.join("add").exists());
    assert_eq!(fs::read(dir.join("untracked")).unwrap(), b"never added\n");
    let changes = super::git_status(dir).unwrap();
    assert_eq!((changes.conflicts, changes.staged), (0, 1));
    assert!(changes.rows.iter().any(|r| r.path == "staged" && r.staged));
}

#[test]
fn a_locked_index_never_leaves_half_restored_files() {
    let t = merging();
    let dir = t.path();
    let original = fs::read(dir.join("a[1]")).unwrap();
    fs::write(dir.join(".git/index.lock"), "busy").unwrap();
    assert!(abort(dir).is_err());
    assert_eq!(fs::read(dir.join("a[1]")).unwrap(), original);
    assert_eq!(fs::read(dir.join("auto")).unwrap(), b"incoming\n");
    assert_eq!(fs::read(dir.join("add")).unwrap(), b"incoming\n");
    assert!(!dir.join("drop").exists());
    assert!(git_merge_state(dir).unwrap());
}

#[test]
fn review_lists_all_effects_and_binds_confirmation_to_actual_disk_and_index() {
    let t = merging();
    let dir = t.path();
    let preview = || super::git_merge_abort_plan(dir, |_| Ok(())).unwrap();
    let before = preview();
    assert_eq!(before.restore, ["a[1]", "auto", "drop"]);
    assert_eq!(before.remove, ["add"]);
    assert_eq!(before.index_only, ["partial"]);
    assert_eq!(before.preserved, 3);
    let run = |yes, rev: &str| super::git_merge_abort(dir, yes, rev, |_| Ok(()));
    assert!(run(false, &before.revision)
        .unwrap_err()
        .starts_with("[git_unconfirmed]"));
    assert!(run(true, "").is_err());
    let file = dir.join("a[1]");
    let mut content = fs::read(&file).unwrap();
    let time = file.metadata().unwrap().modified().unwrap();
    content[1] = b'a';
    fs::write(&file, &content).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(time)
        .unwrap();
    assert!(run(true, &before.revision)
        .unwrap_err()
        .starts_with("[git_changed]"));
    let second = preview();
    fs::write(dir.join("another"), "staged\n").unwrap();
    git_stage_path(dir, "another").unwrap();
    assert!(run(true, &second.revision)
        .unwrap_err()
        .starts_with("[git_changed]"));
    assert_eq!(fs::read(file).unwrap(), content);
    assert!(git_merge_state(dir).unwrap());
}

#[test]
fn refuse_dirty_affected_tabs_but_ignore_unrelated_editors_and_recreated_files() {
    let t = merging();
    let dir = t.path();
    fs::write(dir.join("drop"), "recreated\n").unwrap();
    let guard = |path: &str| {
        if matches!(path, "drop" | "partial" | "a1") {
            Err("dirty".into())
        } else {
            Ok(())
        }
    };
    let plan = super::git_merge_abort_plan(dir, guard).unwrap();
    assert_eq!(plan.index_only, ["drop", "partial"]);
    let error = super::git_merge_abort(dir, true, &plan.revision, |path| {
        if path == "add" {
            Err("dirty".into())
        } else {
            Ok(())
        }
    })
    .unwrap_err();
    assert_eq!(error, "dirty");
    assert!(dir.join("add").exists());
    super::git_merge_abort(dir, true, &plan.revision, guard).unwrap();
    assert_eq!(fs::read(dir.join("drop")).unwrap(), b"recreated\n");
    assert_eq!(super::git_status(dir).unwrap().staged, 1);
}

#[test]
fn repositories_with_auto_stash_or_an_unsafe_target_do_not_lose_state() {
    let t = merging();
    let dir = t.path();
    let stash = dir.join(".git/MERGE_AUTOSTASH");
    fs::write(&stash, "existing").unwrap();
    assert!(abort(dir).unwrap_err().contains("自动储藏"));
    fs::remove_file(stash).unwrap();
    fs::remove_file(dir.join("auto")).unwrap();
    fs::create_dir(dir.join("auto")).unwrap();
    fs::write(dir.join("auto/keep"), "keep").unwrap();
    assert!(abort(dir).is_err());
    assert_eq!(fs::read(dir.join("auto/keep")).unwrap(), b"keep");
    assert!(git_merge_state(dir).unwrap());
}

#[cfg(windows)]
#[test]
fn locked_later_file_rolls_back_both_earlier_replacement_and_deletion() {
    use std::os::windows::fs::OpenOptionsExt;
    let t = merging();
    let dir = t.path();
    let before = super::git_status(dir).unwrap().revision;
    let original = fs::read(dir.join("a[1]")).unwrap();
    let _locked = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(dir.join("auto"))
        .unwrap();
    let error = abort(dir).unwrap_err();
    assert!(
        error.contains("保留原文件失败") && error.contains("auto"),
        "{error}"
    );
    assert_eq!(fs::read(dir.join("a[1]")).unwrap(), original);
    assert_eq!(fs::read(dir.join("add")).unwrap(), b"incoming\n");
    assert_eq!(super::git_status(dir).unwrap().revision, before);
    assert!(git_merge_state(dir).unwrap());
    assert!(!fs::read_dir(dir.join(".git")).unwrap().flatten().any(|e| e
        .file_name()
        .to_string_lossy()
        .starts_with("lumelog-merge-")));
}

#[test]
fn abort_rechecks_auto_stash_created_during_review() {
    let t = merging();
    let dir = t.path();
    let plan = super::git_merge_abort_plan(dir, |_| Ok(())).unwrap();
    let stash = dir.join(".git/MERGE_AUTOSTASH");
    let before = fs::read(dir.join("a[1]")).unwrap();
    let error = super::git_merge_abort(dir, true, &plan.revision, |_| {
        fs::write(&stash, "existing").unwrap();
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("自动储藏"));
    assert!(git_merge_state(dir).unwrap());
    assert_eq!(fs::read(stash).unwrap(), b"existing");
    assert_eq!(fs::read(dir.join("a[1]")).unwrap(), before);
}

#[test]
fn merge_without_pending_paths_clears_only_the_state() {
    let t = merging();
    let dir = t.path();
    let repo = open_repo(dir).unwrap();
    let mut index = repo.index().unwrap();
    let head = repo.head().unwrap().peel_to_tree().unwrap();
    index.read_tree(&head).unwrap();
    index.write().unwrap();
    let before = fs::read(dir.join("a[1]")).unwrap();
    let plan = super::git_merge_abort_plan(dir, |_| panic!("no file to check")).unwrap();
    assert!(plan.restore.is_empty() && plan.remove.is_empty() && plan.index_only.is_empty());
    abort(dir).unwrap();
    assert!(!git_merge_state(dir).unwrap());
    assert_eq!(fs::read(dir.join("a[1]")).unwrap(), before);
    assert!(dir.join("add").exists());
    assert!(!dir.join("drop").exists());
}
