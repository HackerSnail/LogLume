//! The panel must never infer what will be committed from the visible page.
//! Count every change, including paths we cannot round-trip as UTF-8.
use super::{open_repo, GitConflictSides, GitFileStatus};
use git2::Status;
use serde::Serialize;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;

#[derive(serde::Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Selection {
    #[default]
    All,
    Staged,
}

#[derive(Default, Debug, Serialize)]
pub struct GitChanges {
    pub total: usize,
    pub staged: usize,
    pub conflicts: usize,
    pub untracked: usize,
    pub rows: Vec<GitFileStatus>,
    pub revision: String,
    pub all_revision: String,
    pub draft_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge: Option<super::merge::GitMergeInfo>,
}

pub(super) struct Snapshot {
    pub revision: String,
    pub draft_key: String,
    pub sources: Vec<git2::Oid>,
}

fn kind(s: Status, staged: bool) -> Option<&'static str> {
    let flags = if staged {
        [
            (Status::INDEX_NEW, "new"),
            (Status::INDEX_MODIFIED, "modified"),
            (Status::INDEX_DELETED, "deleted"),
            (Status::INDEX_RENAMED, "renamed"),
            (Status::INDEX_TYPECHANGE, "typechange"),
        ]
    } else {
        [
            (Status::WT_NEW, "untracked"),
            (Status::WT_MODIFIED, "modified"),
            (Status::WT_DELETED, "deleted"),
            (Status::WT_RENAMED, "renamed"),
            (Status::WT_TYPECHANGE, "typechange"),
        ]
    };
    flags
        .into_iter()
        .find_map(|(flag, label)| s.contains(flag).then_some(label))
}

// Compare the index entries that would actually be committed. Ignore stat
// cache updates and include the HEAD reference for branch switches.
pub(super) fn revision(repo: &git2::Repository, index: &git2::Index) -> Result<String, String> {
    Ok(snapshot(repo, index)?.revision)
}

pub(super) fn snapshot(repo: &git2::Repository, index: &git2::Index) -> Result<Snapshot, String> {
    let mut stamp = DefaultHasher::new();
    let sources = super::merge::sources(repo)?;
    repo.path().hash(&mut stamp);
    std::mem::discriminant(&repo.state()).hash(&mut stamp);
    sources.hash(&mut stamp);
    let head = repo.find_reference("HEAD").map_err(|e| e.to_string())?;
    head.symbolic_target_bytes().hash(&mut stamp);
    let head_oid = match repo.head() {
        Ok(h) => h.target(),
        Err(e) if e.code() == git2::ErrorCode::UnbornBranch => None,
        Err(e) => return Err(e.to_string()),
    };
    // Ordinary drafts follow the branch. A detached checkout or a merge
    // belongs to specific parent commits, even when the branch name matches.
    if !sources.is_empty() || head.symbolic_target_bytes().is_none() {
        head_oid.hash(&mut stamp);
    }
    let draft_key = format!("{:016x}", stamp.finish());
    head_oid.hash(&mut stamp);
    for entry in index.iter() {
        entry.path.hash(&mut stamp);
        entry.mode.hash(&mut stamp);
        entry.id.hash(&mut stamp);
        (entry.flags & 0x3000).hash(&mut stamp);
    }
    Ok(Snapshot {
        revision: format!("{:016x}", stamp.finish()),
        draft_key,
        sources,
    })
}

pub fn git_status(root: &Path) -> Result<GitChanges, String> {
    let repo = open_repo(root)?;
    let stages = repo.index().map_err(|e| e.to_string())?;
    let snapshot = snapshot(&repo, &stages)?;
    let mut out = GitChanges {
        revision: snapshot.revision,
        draft_key: snapshot.draft_key,
        merge: super::merge::describe(&repo, &snapshot.sources),
        ..GitChanges::default()
    };
    let mut opts = git2::StatusOptions::new();
    opts.recurse_untracked_dirs(true)
        .include_untracked(true)
        .include_ignored(false);
    let statuses = repo.statuses(Some(&mut opts)).map_err(|e| e.to_string())?;
    let mut all = DefaultHasher::new();
    out.revision.hash(&mut all);
    let mut path_bytes = 0;
    for entry in statuses.iter() {
        let status = entry.status();
        entry.path_bytes().hash(&mut all);
        status.bits().hash(&mut all);
        let conflict = status.contains(Status::CONFLICTED);
        let index = kind(status, true).filter(|_| !conflict);
        let worktree = kind(status, false).filter(|_| !conflict);
        out.total += 1;
        out.staged += usize::from(index.is_some());
        out.conflicts += usize::from(conflict);
        out.untracked += usize::from(worktree == Some("untracked"));
        let Some(path) = entry.path() else { continue };
        if out.rows.len() >= 100_000 || path_bytes + path.len() > 8 * 1024 * 1024 {
            continue;
        }
        path_bytes += path.len();
        let primary = if conflict {
            "conflicted"
        } else {
            index.or(worktree).unwrap_or("modified")
        };
        out.rows.push(GitFileStatus {
            path: path.into(),
            kind: primary.into(),
            staged: index.is_some(),
            worktree,
            conflict: conflict.then(|| {
                let path = Path::new(path);
                GitConflictSides {
                    ours: stages.get_path(path, 2).is_some(),
                    theirs: stages.get_path(path, 3).is_some(),
                    base: stages.get_path(path, 1).is_some(),
                }
            }),
        });
    }
    out.all_revision = format!("{:016x}", all.finish());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gitinfo::{
        git_commit_changes, git_diff_file, git_init, git_stage_all_and_commit, git_stage_path,
    };
    use std::fs;

    fn setup() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        git_init(d.path()).unwrap();
        d
    }

    fn commit(dir: &Path, scope: Selection, stamp: &str) -> Result<String, String> {
        git_commit_changes(dir, "bench", Some("Demo"), Some("t@t"), scope, Some(stamp))
    }

    fn committed(dir: &Path, path: &str) -> Option<Vec<u8>> {
        let repo = open_repo(dir).unwrap();
        let tree = repo.head().ok()?.peel_to_tree().ok()?;
        let entry = tree.get_path(Path::new(path)).ok()?;
        let blob = repo.find_blob(entry.id()).ok()?;
        Some(blob.content().to_vec())
    }

    #[test]
    fn staged_commit_includes_only_the_index_even_for_a_partially_staged_file() {
        let d = setup();
        let dir = d.path();
        fs::write(dir.join("a"), "old\n").unwrap();
        fs::write(dir.join("b"), "keep\n").unwrap();
        git_stage_all_and_commit(dir, "base", Some("test"), Some("t@t")).unwrap();
        fs::write(dir.join("a"), "staged\n").unwrap();
        git_stage_path(dir, "a").unwrap();
        fs::write(dir.join("a"), "worktree\n").unwrap();
        fs::remove_file(dir.join("b")).unwrap();
        fs::write(dir.join("extra"), "extra\n").unwrap();
        let before = git_status(dir).unwrap();
        assert_eq!((before.total, before.staged, before.untracked), (3, 1, 1));
        let a = before.rows.iter().find(|c| c.path == "a").unwrap();
        assert!(a.staged);
        assert_eq!(a.worktree, Some("modified"));
        let staged = git_diff_file(dir, "a", "INDEX").unwrap().patch;
        assert!(staged.contains("-old") && staged.contains("+staged"));
        let working = git_diff_file(dir, "a", "WORKTREE").unwrap().patch;
        assert!(working.contains("-staged") && working.contains("+worktree"));
        commit(dir, Selection::Staged, &before.revision).unwrap();
        assert_eq!(committed(dir, "a").unwrap(), b"staged\n");
        assert_eq!(committed(dir, "b").unwrap(), b"keep\n");
        assert_eq!(committed(dir, "extra"), None);
        assert_eq!(fs::read(dir.join("a")).unwrap(), b"worktree\n");
        let remaining = git_status(dir).unwrap();
        assert_eq!((remaining.total, remaining.staged), (3, 0));
        assert!(commit(dir, Selection::Staged, &remaining.revision).is_err());
        commit(dir, Selection::All, &remaining.all_revision).unwrap();
        assert_eq!(committed(dir, "a").unwrap(), b"worktree\n");
        assert_eq!(committed(dir, "b"), None);
        assert_eq!(committed(dir, "extra").unwrap(), b"extra\n");
    }

    #[test]
    fn handles_first_commit_staged_deletion_and_empty_index() {
        let d = setup();
        let dir = d.path();
        let empty = git_status(dir).unwrap();
        assert!(commit(dir, Selection::Staged, &empty.revision).is_err());
        fs::write(dir.join("new"), "first\n").unwrap();
        git_stage_path(dir, "new").unwrap();
        fs::write(dir.join("later"), "untracked\n").unwrap();
        let before = git_status(dir).unwrap();
        assert!(git_diff_file(dir, "new", "INDEX")
            .unwrap()
            .patch
            .contains("+first"));
        commit(dir, Selection::Staged, &before.revision).unwrap();
        assert_eq!(committed(dir, "later"), None);
        fs::remove_file(dir.join("new")).unwrap();
        git_stage_path(dir, "new").unwrap();
        let del = git_status(dir).unwrap();
        assert_eq!(del.staged, 1);
        assert!(git_diff_file(dir, "new", "INDEX")
            .unwrap()
            .patch
            .contains("-first"));
        commit(dir, Selection::Staged, &del.revision).unwrap();
        assert_eq!(committed(dir, "new"), None);
        assert_eq!(git_status(dir).unwrap().untracked, 1);
    }

    #[test]
    fn changed_index_or_branch_blocks_both_commit_scopes_before_any_staging() {
        let d = setup();
        let dir = d.path();
        fs::write(dir.join("f"), "1\n").unwrap();
        git_stage_path(dir, "f").unwrap();
        let snapshot = git_status(dir).unwrap();
        fs::write(dir.join("f"), "2\n").unwrap();
        git_stage_path(dir, "f").unwrap();
        fs::write(dir.join("other"), "3\n").unwrap();
        for scope in [Selection::All, Selection::Staged] {
            assert!(commit(dir, scope, &snapshot.revision)
                .unwrap_err()
                .contains("请刷新"));
        }
        let next = git_status(dir).unwrap();
        assert_eq!((next.staged, next.untracked), (1, 1));
        let repo = open_repo(dir).unwrap();
        assert!(repo.head().is_err());
        repo.set_head("refs/heads/bench-other").unwrap();
        assert!(commit(dir, Selection::Staged, &next.revision).is_err());
        assert!(repo.head().is_err());
    }

    #[test]
    fn new_untracked_paths_block_all_but_do_not_block_a_staged_commit() {
        let d = setup();
        let dir = d.path();
        fs::write(dir.join("chosen"), "ready").unwrap();
        git_stage_path(dir, "chosen").unwrap();
        let snapshot = git_status(dir).unwrap();
        fs::write(dir.join("late.log"), "not reviewed").unwrap();
        assert!(commit(dir, Selection::All, &snapshot.all_revision)
            .unwrap_err()
            .contains("请刷新"));
        assert_eq!(git_status(dir).unwrap().untracked, 1);
        commit(dir, Selection::Staged, &snapshot.revision).unwrap();
        assert_eq!(committed(dir, "late.log"), None);
    }

    #[test]
    fn counts_and_exposes_staged_files_after_the_old_thousand_row_cutoff() {
        let d = setup();
        let dir = d.path();
        for i in 0..1002 {
            fs::write(dir.join(format!("{i:04}.txt")), "t").unwrap();
        }
        git_stage_path(dir, "1001.txt").unwrap();
        let status = git_status(dir).unwrap();
        assert_eq!(
            (
                status.total,
                status.rows.len(),
                status.staged,
                status.untracked
            ),
            (1002, 1002, 1, 1001)
        );
        assert_eq!(
            status.rows.iter().find(|c| c.staged).unwrap().path,
            "1001.txt"
        );
    }
}
