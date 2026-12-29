//! Abort only unmerged paths and staged paths changed by an incoming commit.
//! A repository-wide hard reset also wipes unrelated edits. Stage the
//! replacements away from the worktree, keeping originals until index.write.
use super::{
    conflict_stages, disk_revision, head_entry, index, literal_entry, open_repo, safe_rel,
    work_file, workdir, write,
};
use crate::gitinfo::{changes, clear_merge_state, git_status, merge};
use git2::{build::CheckoutBuilder, ErrorCode, Index, IndexEntry, Repository};
use std::collections::HashSet;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};

const CHANGED: &str = "[git_changed]合并、暂存区或待恢复文件已变化，请刷新后重新确认";

#[derive(Default, Debug, serde::Serialize)]
pub struct GitAbortPlan {
    pub revision: String,
    pub index_revision: String,
    pub restore: Vec<String>,
    pub remove: Vec<String>,
    pub index_only: Vec<String>,
    pub preserved: usize,
}

struct Item {
    path: PathBuf,
    target: Option<IndexEntry>,
    conflict: bool,
    index_only: bool,
    existed: bool,
    disk: u64,
}

fn reject_autostash(repo: &Repository) -> Result<(), String> {
    if repo
        .path()
        .join("MERGE_AUTOSTASH")
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Err("[git]本次合并含自动储藏的修改，请使用 Git 客户端中止并恢复储藏".into());
    }
    Ok(())
}

fn incoming(repo: &Repository) -> Result<HashSet<Vec<u8>>, String> {
    reject_autostash(repo)?;
    let ids = merge::sources(repo)?;
    if ids.is_empty() {
        return Err(CHANGED.into());
    }
    let head = repo
        .head()
        .and_then(|h| h.peel_to_commit())
        .map_err(|e| e.to_string())?;
    let mut names = HashSet::new();
    for id in ids {
        let source = repo
            .find_commit(id)
            .and_then(|c| c.tree())
            .map_err(|e| e.to_string())?;
        let base = match repo.merge_base(head.id(), id) {
            Ok(common) => Some(
                repo.find_commit(common)
                    .and_then(|c| c.tree())
                    .map_err(|e| e.to_string())?,
            ),
            Err(e) if e.code() == ErrorCode::NotFound => None,
            Err(e) => return Err(format!("[git]读取共同提交失败：{e}")),
        };
        let diff = repo
            .diff_tree_to_tree(base.as_ref(), Some(&source), None)
            .map_err(|e| e.to_string())?;
        for d in diff.deltas() {
            for entry in [d.old_file(), d.new_file()] {
                if let Some(path) = entry.path_bytes() {
                    names.insert(path.to_vec());
                }
            }
        }
    }
    Ok(names)
}

fn inspect(
    root: &Path,
    check: impl Fn(&str) -> Result<(), String>,
) -> Result<(GitAbortPlan, Vec<Item>), String> {
    let status = git_status(root)?;
    if status.merge.is_none() {
        return Err(CHANGED.into());
    }
    if status.total != status.rows.len() {
        return Err("[git]有未列出的路径，无法逐项核对，请在 Git 客户端中止合并".into());
    }
    let repo = open_repo(root)?;
    let index = index(&repo)?;
    if changes::revision(&repo, &index)? != status.revision {
        return Err(CHANGED.into());
    }
    let sources = incoming(&repo)?;
    let mut items = Vec::new();
    let mut plan = GitAbortPlan {
        index_revision: status.revision,
        ..Default::default()
    };
    let mut stamp = DefaultHasher::new();
    plan.index_revision.hash(&mut stamp);
    for row in status.rows {
        let conflict = row.conflict.is_some();
        if !(conflict || row.staged && sources.contains(row.path.as_bytes())) {
            plan.preserved += 1;
            continue;
        }
        let path = safe_rel(&row.path)?;
        let file = work_file(&repo, path)?;
        let target = head_entry(&repo, path)?;
        let existed = file.is_some();
        let staged = if conflict {
            conflict_stages(&index, path)?;
            true
        } else {
            literal_entry(&index, path)?.is_some()
        };
        // Restore the index, never a later edit or a file recreated after
        // a staged deletion (it can even be ignored by Git).
        let index_only = !conflict && (row.worktree.is_some() || (!staged && existed))
            || (!existed && target.is_none());
        let effect = if index_only {
            plan.index_only.push(row.path.clone());
            "index"
        } else if target.is_some() {
            plan.restore.push(row.path.clone());
            "restore"
        } else {
            plan.remove.push(row.path.clone());
            "remove"
        };
        let disk = if index_only {
            0
        } else {
            check(&row.path)?;
            disk_revision(&repo, path, file.as_ref())?
        };
        row.path.hash(&mut stamp);
        effect.hash(&mut stamp);
        disk.hash(&mut stamp);
        items.push(Item {
            path: path.into(),
            target,
            conflict,
            index_only,
            existed,
            disk,
        });
    }
    plan.revision = format!("{:016x}", stamp.finish());
    Ok((plan, items))
}

pub fn git_merge_abort_plan(
    root: &Path,
    check: impl Fn(&str) -> Result<(), String>,
) -> Result<GitAbortPlan, String> {
    Ok(inspect(root, check)?.0)
}

fn prepare(
    repo: &Repository,
    index: &mut Index,
    items: &[Item],
    dest: &Path,
) -> Result<(), String> {
    let affected = items
        .iter()
        .map(|i| i.path.as_os_str().as_encoded_bytes())
        .collect::<HashSet<_>>();
    let other_entries = |idx: &Index| {
        let mut signature = DefaultHasher::new();
        for e in idx.iter().filter(|e| !affected.contains(e.path.as_slice())) {
            e.path.hash(&mut signature);
            e.mode.hash(&mut signature);
            e.id.hash(&mut signature);
            e.flags.hash(&mut signature);
            e.flags_extended.hash(&mut signature);
        }
        signature.finish()
    };
    let before = other_entries(index);
    let mut selected = Index::new().map_err(|e| e.to_string())?;
    for item in items {
        let path = &item.path;
        if item.conflict {
            index
                .conflict_remove(path)
                .map_err(|e| format!("[git]清理冲突失败：{e}"))?;
        } else if item.target.is_none() {
            index.remove(path, 0).map_err(|e| e.to_string())?;
        }
        if let Some(entry) = &item.target {
            index
                .add(entry)
                .map_err(|e| format!("[git]恢复暂存条目失败：{e}"))?;
            if !item.index_only {
                selected.add(entry).map_err(|e| e.to_string())?;
            }
        }
    }
    if other_entries(index) != before {
        return Err("[git]还原会影响其他暂存文件，请在 Git 客户端核对".into());
    }
    if index.has_conflicts() {
        return Err("[git]还有无法安全退出的冲突，请刷新后核对".into());
    }
    if !selected.is_empty() {
        let mut opts = CheckoutBuilder::new();
        opts.force()
            .target_dir(dest)
            .update_index(false)
            .refresh(false);
        repo.checkout_index(Some(&mut selected), Some(&mut opts))
            .map_err(|e| format!("[git]准备 HEAD 版本失败：{e}"))?;
    }
    Ok(())
}

fn fresh(root: &Path, plan: &GitAbortPlan) -> Result<(), String> {
    let repo = open_repo(root)?;
    reject_autostash(&repo)?;
    if changes::revision(&repo, &index(&repo)?)? != plan.index_revision {
        return Err(CHANGED.into());
    }
    Ok(())
}

struct Saved<'a> {
    item: &'a Item,
    installed: Option<super::DiskStamp>,
}

fn swap<'a>(
    repo: &Repository,
    items: &'a [Item],
    prepared: &Path,
    originals: &Path,
    saved: &mut Vec<Saved<'a>>,
) -> Result<(), String> {
    let root = workdir(repo)?;
    for item in items.iter().filter(|i| !i.index_only) {
        let full = root.join(&item.path);
        let file = work_file(repo, &item.path)?;
        if disk_revision(repo, &item.path, file.as_ref())? != item.disk {
            return Err(CHANGED.into());
        }
        if item.existed {
            let copy = originals.join(&item.path);
            fs::create_dir_all(copy.parent().unwrap()).map_err(|e| e.to_string())?;
            fs::rename(&full, &copy)
                .map_err(|e| format!("[git]保留原文件失败（{}）：{e}", item.path.display()))?;
        }
        saved.push(Saved {
            item,
            installed: None,
        });
        if item.target.is_some() {
            let source = prepared.join(&item.path);
            let meta = source.symlink_metadata().map_err(|e| e.to_string())?;
            if !meta.is_file() && !meta.is_symlink() {
                return Err("[git]待恢复的文件类型不支持".into());
            }
            fs::create_dir_all(full.parent().unwrap()).map_err(|e| e.to_string())?;
            if work_file(repo, &item.path)?.is_some() {
                return Err(CHANGED.into());
            }
            fs::rename(&source, &full).map_err(|e| format!("[git]写入 HEAD 版本失败：{e}"))?;
            saved.last_mut().unwrap().installed = super::metadata_stamp(Some(&meta));
        }
    }
    Ok(())
}

fn undo(repo: &Repository, saved: &[Saved<'_>], originals: &Path) -> Result<(), String> {
    let root = workdir(repo)?;
    let mut failures = Vec::new();
    for entry in saved.iter().rev() {
        let path = &entry.item.path;
        let full = root.join(path);
        let restore = || -> Result<(), String> {
            if super::metadata_stamp(work_file(repo, path)?.as_ref()) != entry.installed {
                return Err("磁盘内容已另行修改".into());
            }
            if entry.item.existed {
                fs::rename(originals.join(path), full).map_err(|e| e.to_string())?;
            } else if entry.installed.is_some() {
                fs::remove_file(full).map_err(|e| e.to_string())?;
            }
            Ok(())
        };
        if let Err(e) = restore() {
            failures.push(format!("{}：{e}", path.display()));
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("，"))
    }
}

pub fn git_merge_abort(
    root: &Path,
    confirmed: bool,
    revision: &str,
    check: impl Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    if !confirmed || revision.is_empty() {
        return Err("[git_unconfirmed]请先核对中止合并的影响".into());
    }
    let (plan, items) = inspect(root, check)?;
    if plan.revision != revision {
        return Err(CHANGED.into());
    }
    let repo = open_repo(root)?;
    let mut index = index(&repo)?;
    if changes::revision(&repo, &index)? != plan.index_revision {
        return Err(CHANGED.into());
    }
    if repo
        .path()
        .join("index.lock")
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Err("[git]暂存区被占用，请稍后重试".into());
    }
    let backup = tempfile::Builder::new()
        .prefix("lumelog-merge-")
        .tempdir_in(repo.path())
        .map_err(|e| format!("[git]创建合并临时目录失败：{e}"))?;
    let prepared = backup.path().join("head");
    let originals = backup.path().join("original");
    fs::create_dir(&prepared).map_err(|e| e.to_string())?;
    prepare(&repo, &mut index, &items, &prepared)?;
    fresh(root, &plan)?;
    let mut saved = Vec::new();
    let attempt = swap(&repo, &items, &prepared, &originals, &mut saved)
        .and_then(|()| fresh(root, &plan))
        .and_then(|()| write(&mut index));
    if let Err(e) = attempt {
        if let Err(why) = undo(&repo, &saved, &originals) {
            let kept = backup.keep();
            return Err(format!(
                "[git]中止合并失败：{e}。部分文件未能回滚：{why}。备份位于 {}",
                kept.display()
            ));
        }
        return Err(e);
    }
    clear_merge_state(&repo);
    if repo.state() == git2::RepositoryState::Merge {
        return Err("[git]已还原文件和索引，但合并状态未清除，请核对仓库权限".into());
    }
    Ok(())
}
