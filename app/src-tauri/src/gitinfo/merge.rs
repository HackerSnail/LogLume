//! Keep the merge description, parent list and staged tree tied to one
//! repository snapshot. The configured remote may not be the merge source.
use super::{changes, clear_merge_state, open_repo, repo_config_identity, resolve_identity};
use git2::{Oid, Repository, RepositoryState, Signature};
use std::io::Read;
use std::path::Path;

#[derive(Debug, serde::Serialize)]
pub struct GitMergeInfo {
    pub subject: String,
    pub incoming: Vec<String>,
}

fn read_control(repo: &Repository, name: &str, max: u64) -> Result<String, String> {
    let path = repo.path().join(name);
    let meta = path
        .symlink_metadata()
        .map_err(|e| format!("[git]读取 {name} 失败：{e}"))?;
    if !meta.is_file() || meta.len() > max {
        return Err(format!("[git]{name} 不是普通文件或超出大小限制"));
    }
    let mut text = String::new();
    std::fs::File::open(&path)
        .and_then(|f| f.take(max + 1).read_to_string(&mut text))
        .map_err(|e| format!("[git]读取 {name} 失败：{e}"))?;
    if text.len() as u64 > max {
        return Err(format!("[git]{name} 超出大小限制"));
    }
    Ok(text)
}

pub(super) fn sources(repo: &Repository) -> Result<Vec<Oid>, String> {
    if repo.state() != RepositoryState::Merge {
        return Ok(Vec::new());
    }
    let data = read_control(repo, "MERGE_HEAD", 8192)?;
    let mut ids = Vec::new();
    for line in data.lines() {
        if line.len() != 40 {
            return Err("[git]MERGE_HEAD 中的合并来源无效".into());
        }
        let id = Oid::from_str(line).map_err(|e| format!("[git]MERGE_HEAD 无效：{e}"))?;
        if id.is_zero() || ids.contains(&id) {
            return Err("[git]合并来源无效或重复".into());
        }
        ids.push(id);
    }
    if ids.is_empty() {
        return Err("[git]合并来源缺失，请先检查 MERGE_HEAD".into());
    }
    Ok(ids)
}

pub(super) fn describe(repo: &Repository, sources: &[Oid]) -> Option<GitMergeInfo> {
    let first = sources.first()?;
    let incoming = sources.iter().map(ToString::to_string).collect::<Vec<_>>();
    // MERGE_MSG may list thousands of conflicts. Use the title alone and
    // never put a partial file list or a comment into the new commit.
    let subject = read_control(repo, "MERGE_MSG", 256 * 1024)
        .ok()
        .and_then(|msg| {
            msg.lines()
                .map(str::trim)
                .find(|s| !s.is_empty() && !s.starts_with('#'))
                .filter(|s| s.len() <= 4096 && !s.contains('\0'))
                .map(str::to_owned)
        })
        .unwrap_or_else(|| {
            if sources.len() == 1 {
                format!("Merge {}", &first.to_string()[..8])
            } else {
                format!("Merge {} commits", sources.len())
            }
        });
    Some(GitMergeInfo { subject, incoming })
}

const CHANGED: &str = "[git_changed]分支、合并来源或暂存内容已变化，请刷新并核对后再提交";

pub fn git_merge_commit(root: &Path, message: &str, revision: &str) -> Result<String, String> {
    let repo = open_repo(root)?;
    let message = message.trim();
    if message.is_empty() {
        return Err("[git]提交信息不能为空".into());
    }
    let mut index = repo
        .index()
        .map_err(|e| format!("[git]读取索引失败：{e}"))?;
    let snapshot = changes::snapshot(&repo, &index)?;
    if snapshot.sources.is_empty() || snapshot.revision != revision {
        return Err(CHANGED.into());
    }
    if index.has_conflicts() {
        return Err(format!(
            "[git_conflict]仍有 {} 处冲突未解决，不能提交合并",
            super::collect_conflicts(&index).len()
        ));
    }
    let head = repo
        .head()
        .and_then(|h| h.peel_to_commit())
        .map_err(|e| format!("[git]读取 HEAD 失败：{e}"))?;
    let mut parents = vec![head];
    for oid in snapshot.sources {
        if parents[0].id() == oid {
            return Err("[git]合并来源不能是当前 HEAD".into());
        }
        parents.push(
            repo.find_commit(oid)
                .map_err(|e| format!("[git]读取被合并提交失败：{e}"))?,
        );
    }
    let (name, email) =
        resolve_identity(None, repo_config_identity(&repo).map(|i| (i.name, i.email)))
            .map_err(|e| format!("[git_identity]{e}"))?;
    let sig = Signature::now(&name, &email).map_err(|e| format!("[git]身份无效：{e}"))?;
    let tree_oid = index
        .write_tree()
        .map_err(|e| format!("[git]写入合并树失败：{e}"))?;
    let tree = repo
        .find_tree(tree_oid)
        .map_err(|e| format!("[git]读取合并树失败：{e}"))?;
    // write_tree only needs to persist the tree objects. Do not write an
    // older in-memory index over concurrent changes from a different client.
    index
        .read(true)
        .map_err(|e| format!("[git]复核暂存区失败：{e}"))?;
    if changes::revision(&repo, &index)? != revision {
        return Err(CHANGED.into());
    }
    let refs = parents.iter().collect::<Vec<_>>();
    let id = repo
        .commit(Some("HEAD"), &sig, &sig, message, &tree, &refs)
        .map_err(|e| format!("[git]提交合并失败：{e}"))?;
    clear_merge_state(&repo);
    Ok(repo
        .find_commit(id)
        .ok()
        .and_then(|c| c.as_object().short_id().ok())
        .and_then(|b| b.as_str().map(String::from))
        .unwrap_or_else(|| id.to_string()))
}

#[cfg(test)]
mod tests {
    use super::super::{git_stage_all_and_commit, git_stage_path, git_status};
    use super::*;
    use std::fs;

    fn fixture() -> (tempfile::TempDir, Vec<Oid>) {
        let t = tempfile::tempdir().unwrap();
        let root = t.path();
        let repo = Repository::init(root).unwrap();
        let mut cfg = repo.config().unwrap();
        cfg.set_str("user.name", "Fixture").unwrap();
        cfg.set_str("user.email", "fixture@test").unwrap();
        cfg.set_bool("core.autocrlf", false).unwrap();
        let mut ids = Vec::new();
        for text in ["one", "two", "three"] {
            fs::write(root.join("a"), text).unwrap();
            git_stage_all_and_commit(root, text, None, None).unwrap();
            ids.push(repo.head().unwrap().target().unwrap());
        }
        (t, ids)
    }

    #[test]
    fn drafts_follow_branches_and_specific_merge_parents_not_file_edits() {
        let (temp, ids) = fixture();
        let dir = temp.path();
        let repo = Repository::open(dir).unwrap();
        let status = || git_status(dir).unwrap();
        let normal = status().draft_key;
        let original = repo.head().unwrap().name().unwrap().to_string();
        repo.branch("other", &repo.find_commit(ids[2]).unwrap(), false)
            .unwrap();
        repo.set_head("refs/heads/other").unwrap();
        assert_ne!(status().draft_key, normal);
        repo.set_head_detached(ids[2]).unwrap();
        let detached = status().draft_key;
        repo.set_head_detached(ids[1]).unwrap();
        assert_ne!(status().draft_key, detached);
        repo.set_head(&original).unwrap();
        assert_eq!(status().draft_key, normal);
        let source = repo.path().join("MERGE_HEAD");
        let message = repo.path().join("MERGE_MSG");
        fs::write(&source, format!("{}\n", ids[0])).unwrap();
        fs::write(&message, "Merge branch 'topic'\n\n# Conflicts:\n#\ta\n").unwrap();
        let before = status();
        assert_ne!(before.draft_key, normal);
        assert_eq!(before.merge.unwrap().subject, "Merge branch 'topic'");
        fs::write(dir.join("a"), "staged").unwrap();
        git_stage_path(dir, "a").unwrap();
        assert_eq!(status().draft_key, before.draft_key);
        assert!(git_merge_commit(dir, "stale", &before.revision)
            .unwrap_err()
            .starts_with("[git_changed]"));
        let changed = status();
        fs::write(&source, format!("{}\n", ids[1])).unwrap();
        fs::write(&message, "# Conflicts:\n").unwrap();
        let after = status();
        assert_ne!(after.draft_key, before.draft_key);
        assert_eq!(
            after.merge.unwrap().subject,
            format!("Merge {}", &ids[1].to_string()[..8])
        );
        assert!(git_merge_commit(dir, "stale", &changed.revision)
            .unwrap_err()
            .starts_with("[git_changed]"));
        assert_eq!(repo.head().unwrap().target(), Some(ids[2]));
        assert!(source.is_file());
    }

    #[test]
    fn commit_keeps_all_incoming_parents_in_order_and_only_the_reviewed_index() {
        let (temp, ids) = fixture();
        let dir = temp.path();
        let repo = Repository::open(dir).unwrap();
        fs::write(
            repo.path().join("MERGE_HEAD"),
            format!("{}\n{}\n", ids[1], ids[0]),
        )
        .unwrap();
        fs::write(dir.join("a"), "staged").unwrap();
        git_stage_path(dir, "a").unwrap();
        let status = git_status(dir).unwrap();
        assert_eq!(
            status.merge.unwrap().incoming,
            [ids[1].to_string(), ids[0].to_string()]
        );
        fs::write(dir.join("a"), "later").unwrap();
        fs::write(dir.join("other"), "keep").unwrap();
        git_merge_commit(dir, "合并\n\n说明", &status.revision).unwrap();
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        assert_eq!(
            head.parent_ids().collect::<Vec<_>>(),
            [ids[2], ids[1], ids[0]]
        );
        assert_eq!(head.message(), Some("合并\n\n说明"));
        let item = head.tree().unwrap().get_path(Path::new("a")).unwrap().id();
        assert_eq!(repo.find_blob(item).unwrap().content(), b"staged");
        assert_eq!(fs::read(dir.join("a")).unwrap(), b"later");
        assert_eq!(fs::read(dir.join("other")).unwrap(), b"keep");
        assert!(git_status(dir).unwrap().merge.is_none());
    }
}
