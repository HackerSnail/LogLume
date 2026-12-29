use super::{
    git_discard_plan, git_init, git_stage_all_and_commit, git_stage_path, git_status,
    git_unstage_path, open_repo,
};
use std::fs;
use std::path::Path;

fn git_discard_path(dir: &Path, path: &str, confirmed: bool) -> Result<(), String> {
    let plan = git_discard_plan(dir, path, false)?;
    super::git_discard_path(dir, path, confirmed, false, &plan.revision)
}

fn repository(names: &[&str]) -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    let dir = d.path();
    git_init(dir).unwrap();
    let repo = open_repo(dir).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", false)
        .unwrap();
    for name in names {
        let file = dir.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, "base\n").unwrap();
    }
    if !names.is_empty() {
        git_stage_all_and_commit(dir, "initial", Some("Test"), Some("test@local")).unwrap();
    }
    d
}

fn staged(dir: &Path, name: &str) -> Option<Vec<u8>> {
    let repo = open_repo(dir).unwrap();
    let index = repo.index().unwrap();
    let item = index.get_path(Path::new(name), 0)?;
    let blob = repo.find_blob(item.id).unwrap();
    Some(blob.content().to_vec())
}

#[test]
fn unstage_only_the_named_file_even_if_its_name_is_a_pattern() {
    let name = "工位/run[1].log";
    let other = "工位/run1.log";
    let d = repository(&[name, other]);
    let dir = d.path();
    for n in [name, other] {
        fs::write(dir.join(n), "staged\n").unwrap();
        git_stage_path(dir, n).unwrap();
    }
    fs::write(dir.join(name), "working\n").unwrap();
    git_unstage_path(dir, name).unwrap();
    assert_eq!(staged(dir, name).unwrap(), b"base\n");
    assert_eq!(staged(dir, other).unwrap(), b"staged\n");
    assert_eq!(fs::read(dir.join(name)).unwrap(), b"working\n");
}

#[test]
fn discard_recreated_path_restores_head_instead_of_deleting_the_replacement() {
    let name = "a.log";
    let d = repository(&[name]);
    let dir = d.path();
    fs::remove_file(dir.join(name)).unwrap();
    git_stage_path(dir, name).unwrap();
    fs::write(dir.join(name), "recreated\n").unwrap();
    let before = git_status(dir).unwrap();
    assert_eq!(before.rows[0].kind, "deleted");
    assert_eq!(before.rows[0].worktree, Some("untracked"));
    git_discard_path(dir, name, true).unwrap();
    assert_eq!(fs::read(dir.join(name)).unwrap(), b"base\n");
    assert_eq!(staged(dir, name).unwrap(), b"base\n");
    assert_eq!(git_status(dir).unwrap().total, 0);
}

#[test]
fn restore_replaces_only_one_directory_entry_and_respects_eol_filters() {
    let name = "data/a.log";
    let d = repository(&[name]);
    let dir = d.path();
    fs::write(dir.join(".gitattributes"), "*.log text eol=crlf\n").unwrap();
    fs::write(dir.join(name), "local\n").unwrap();
    fs::hard_link(dir.join(name), dir.join("keeper")).unwrap();
    git_discard_path(dir, name, true).unwrap();
    assert_eq!(fs::read(dir.join("keeper")).unwrap(), b"local\n");
    assert_eq!(fs::read(dir.join(name)).unwrap(), b"base\r\n");
    assert_eq!(staged(dir, name).unwrap(), b"base\n");
}

#[test]
fn unstage_cannot_reset_a_folder_of_staged_files() {
    let d = repository(&["data/a", "data/b"]);
    let dir = d.path();
    for name in ["data/a", "data/b"] {
        fs::write(dir.join(name), "next\n").unwrap();
        git_stage_path(dir, name).unwrap();
    }
    assert!(git_unstage_path(dir, "data").is_err());
    assert_eq!(git_status(dir).unwrap().staged, 2);
}

#[test]
fn unstage_in_an_unborn_repository_and_discard_after_worktree_removal() {
    let d = repository(&[]);
    let dir = d.path();
    fs::write(dir.join("new"), "to keep\n").unwrap();
    git_stage_path(dir, "new").unwrap();
    git_unstage_path(dir, "new").unwrap();
    assert_eq!(fs::read(dir.join("new")).unwrap(), b"to keep\n");
    assert!(staged(dir, "new").is_none());
    git_stage_path(dir, "new").unwrap();
    fs::remove_file(dir.join("new")).unwrap();
    git_discard_path(dir, "new", true).unwrap();
    assert_eq!(git_status(dir).unwrap().total, 0);
}

#[test]
fn locked_index_does_not_erase_new_or_modified_files() {
    for tracked in [false, true] {
        let d = repository(if tracked { &["item"] } else { &[] });
        let dir = d.path();
        fs::write(dir.join("item"), "staged version").unwrap();
        git_stage_path(dir, "item").unwrap();
        fs::write(dir.join("item"), "later").unwrap();
        let lock = dir.join(".git/index.lock");
        fs::write(&lock, "locked").unwrap();
        assert!(git_discard_path(dir, "item", true).is_err());
        assert_eq!(fs::read(&lock).unwrap(), b"locked");
        fs::remove_file(lock).unwrap();
        assert_eq!(fs::read(dir.join("item")).unwrap(), b"later");
        assert_eq!(staged(dir, "item").unwrap(), b"staged version");
        assert_eq!(fs::read_dir(dir).unwrap().count(), 2);
    }
}

#[cfg(windows)]
#[test]
fn failed_disk_replacement_restores_only_the_previous_index_entry() {
    use std::os::windows::fs::OpenOptionsExt;
    let d = repository(&["locked", "other"]);
    let dir = d.path();
    for name in ["locked", "other"] {
        fs::write(dir.join(name), "staged").unwrap();
        git_stage_path(dir, name).unwrap();
        fs::write(dir.join(name), "working").unwrap();
    }
    let _guard = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(dir.join("locked"))
        .unwrap();
    let err = git_discard_path(dir, "locked", true).unwrap_err();
    assert!(err.contains("还原磁盘文件失败"), "{err}");
    for name in ["locked", "other"] {
        assert_eq!(staged(dir, name).unwrap(), b"staged");
        assert_eq!(fs::read(dir.join(name)).unwrap(), b"working");
    }
}

#[test]
fn discard_only_the_literal_file_and_recreate_missing_parents() {
    let d = repository(&["data/[1]", "data/1", "files/nested/one"]);
    let dir = d.path();
    for name in ["data/[1]", "data/1"] {
        fs::write(dir.join(name), "other").unwrap();
        git_stage_path(dir, name).unwrap();
        fs::write(dir.join(name), "working").unwrap();
    }
    git_discard_path(dir, "data/[1]", true).unwrap();
    assert_eq!(staged(dir, "data/[1]").unwrap(), b"base\n");
    assert_eq!(fs::read(dir.join("data/[1]")).unwrap(), b"base\n");
    assert_eq!(staged(dir, "data/1").unwrap(), b"other");
    assert_eq!(fs::read(dir.join("data/1")).unwrap(), b"working");
    fs::remove_file(dir.join("files/nested/one")).unwrap();
    fs::remove_dir(dir.join("files/nested")).unwrap();
    git_discard_path(dir, "files/nested/one", true).unwrap();
    assert_eq!(fs::read(dir.join("files/nested/one")).unwrap(), b"base\n");
}

#[test]
fn do_not_replace_directories_or_overwrite_descendant_entries() {
    let d = repository(&["file"]);
    let dir = d.path();
    fs::remove_file(dir.join("file")).unwrap();
    git_stage_path(dir, "file").unwrap();
    fs::create_dir(dir.join("file")).unwrap();
    fs::write(dir.join("file/nested"), "keep").unwrap();
    git_stage_path(dir, "file/nested").unwrap();
    assert!(git_unstage_path(dir, "file").is_err());
    assert!(git_discard_path(dir, "file", true).is_err());
    assert!(git_stage_path(dir, "file").is_err());
    assert_eq!(staged(dir, "file/nested").unwrap(), b"keep");
    assert_eq!(fs::read(dir.join("file/nested")).unwrap(), b"keep");
    assert!(staged(dir, "file").is_none());
}

#[test]
fn ignore_clean_ignored_and_non_file_selections() {
    let d = repository(&["one"]);
    let dir = d.path();
    fs::write(dir.join(".gitignore"), "private.log\n").unwrap();
    fs::write(dir.join("private.log"), "private").unwrap();
    for name in [
        "one",
        "private.log",
        ".",
        "one/",
        "folder//x",
        "a\0b",
        "",
        ".git/HEAD",
    ] {
        assert!(git_discard_path(dir, name, true).is_err(), "{name:?}");
    }
    assert_eq!(fs::read(dir.join("one")).unwrap(), b"base\n");
    assert_eq!(fs::read(dir.join("private.log")).unwrap(), b"private");
}

#[cfg(unix)]
#[test]
fn restore_symlinks_as_links_and_never_follow_linked_parents() {
    use std::os::unix::fs::symlink;
    let d = repository(&["original", "parent/f"]);
    let dir = d.path();
    fs::write(dir.join("neighbor"), "untouched").unwrap();
    symlink("original", dir.join("link")).unwrap();
    git_stage_all_and_commit(dir, "linked", Some("Test"), Some("test@local")).unwrap();
    fs::remove_file(dir.join("link")).unwrap();
    symlink("neighbor", dir.join("link")).unwrap();
    git_discard_path(dir, "link", true).unwrap();
    assert_eq!(
        fs::read_link(dir.join("link")).unwrap(),
        Path::new("original")
    );
    fs::remove_file(dir.join("original")).unwrap();
    symlink("neighbor", dir.join("original")).unwrap();
    git_discard_path(dir, "original", true).unwrap();
    assert!(!dir.join("original").is_symlink());
    assert_eq!(fs::read(dir.join("neighbor")).unwrap(), b"untouched");
    fs::rename(dir.join("parent"), dir.join("moved")).unwrap();
    symlink("moved", dir.join("parent")).unwrap();
    fs::write(dir.join("moved/f"), "keep").unwrap();
    assert!(git_discard_path(dir, "parent/f", true).is_err());
    assert!(git_stage_path(dir, "parent/f").is_err());
    assert_eq!(fs::read(dir.join("moved/f")).unwrap(), b"keep");
}

#[test]
fn discard_worktree_keeps_the_staged_version_for_new_and_tracked_files() {
    let d = repository(&["old", "unrelated"]);
    let dir = d.path();
    for name in ["old", "new", "unrelated"] {
        fs::write(dir.join(name), "staged").unwrap();
        git_stage_path(dir, name).unwrap();
        fs::write(dir.join(name), "later").unwrap();
    }
    fs::remove_file(dir.join("new")).unwrap();
    let revision = git_status(dir).unwrap().revision;
    for name in ["old", "new"] {
        let plan = git_discard_plan(dir, name, true).unwrap();
        assert!(plan.staged && plan.worktree);
        assert_eq!(plan.effect, "index");
        assert_eq!(plan.bytes, (name == "old").then_some(5));
        super::git_discard_path(dir, name, true, true, &plan.revision).unwrap();
        assert_eq!(staged(dir, name).unwrap(), b"staged");
        assert_eq!(fs::read(dir.join(name)).unwrap(), b"staged");
        assert_eq!(git_status(dir).unwrap().revision, revision);
        assert!(git_discard_plan(dir, name, true).is_err());
    }
    assert_eq!(staged(dir, "unrelated").unwrap(), b"staged");
    assert_eq!(fs::read(dir.join("unrelated")).unwrap(), b"later");
}

#[test]
fn staged_deletion_and_recreation_have_two_distinct_restore_targets() {
    let d = repository(&["old"]);
    let dir = d.path();
    fs::remove_file(dir.join("old")).unwrap();
    git_stage_path(dir, "old").unwrap();
    fs::write(dir.join("old"), "recreated").unwrap();
    let partial = git_discard_plan(dir, "old", true).unwrap();
    let full = git_discard_plan(dir, "old", false).unwrap();
    assert_eq!(partial.effect, "remove");
    assert_eq!(full.effect, "head");
    assert!(super::git_discard_path(dir, "old", true, true, &full.revision).is_err());
    assert!(super::git_discard_path(dir, "old", false, false, &full.revision).is_err());
    assert!(super::git_discard_path(dir, "old", true, false, "").is_err());
    assert_eq!(fs::read(dir.join("old")).unwrap(), b"recreated");
    super::git_discard_path(dir, "old", true, true, &partial.revision).unwrap();
    assert!(!dir.join("old").exists());
    assert_eq!(git_status(dir).unwrap().staged, 1);
    assert!(staged(dir, "old").is_none());
    assert!(super::git_discard_path(dir, "old", true, false, &full.revision).is_err());
    git_discard_path(dir, "old", true).unwrap();
    assert_eq!(fs::read(dir.join("old")).unwrap(), b"base\n");
}

#[test]
fn review_rejects_same_size_working_changes_even_if_mtime_is_preserved() {
    let d = repository(&["old"]);
    let dir = d.path();
    for name in ["old", "untracked"] {
        let path = dir.join(name);
        let mut data = vec![0; 512 * 1024];
        fs::write(&path, &data).unwrap();
        let mtime = fs::metadata(&path).unwrap().modified().unwrap();
        let plan = git_discard_plan(dir, name, false).unwrap();
        data[250_000] = 1;
        fs::write(&path, &data).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        let err = super::git_discard_path(dir, name, true, false, &plan.revision).unwrap_err();
        assert!(err.contains("已变化"), "{err}");
        assert_eq!(fs::read(&path).unwrap(), data);
    }
}

#[test]
fn review_tracks_the_selected_path_and_unrelated_staged_changes() {
    let d = repository(&["a", "b"]);
    let dir = d.path();
    for name in ["a", "b"] {
        fs::write(dir.join(name), "next").unwrap();
    }
    let plan = git_discard_plan(dir, "a", false).unwrap();
    assert!(super::git_discard_path(dir, "b", true, false, &plan.revision).is_err());
    git_stage_path(dir, "b").unwrap();
    assert!(super::git_discard_path(dir, "a", true, false, &plan.revision).is_err());
    assert_eq!(fs::read(dir.join("a")).unwrap(), b"next");
    assert_eq!(staged(dir, "b").unwrap(), b"next");
}
