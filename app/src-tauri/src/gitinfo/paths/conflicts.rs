//! Resolve exactly one unmerged path. Never open the existing file for writing:
//! it may have other hard links, or itself be a symlink.
use super::{
    clean_entry, disk_revision, guard_file_slot, identity, index, install, literal_entry,
    metadata_stamp, open_repo, prepare, recheck, safe_rel, work_file, workdir, write, DiskStamp,
};
use git2::{Index, IndexConflict, IndexEntry, ObjectType, Repository};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;

const CHANGED: &str = "[git_changed]文件、分支或冲突版本已变化，请刷新后重新确认";

#[derive(Debug, serde::Serialize)]
pub struct GitConflictPlan {
    pub revision: String,
    pub index_revision: String,
    pub bytes: Option<u64>,
    pub target_bytes: Option<u64>,
    pub target_id: Option<String>,
}

struct Review {
    plan: GitConflictPlan,
    conflict: IndexConflict,
    target: Option<IndexEntry>,
    disk_stamp: Option<DiskStamp>,
}

pub(in crate::gitinfo) fn stages(index: &Index, path: &Path) -> Result<IndexConflict, String> {
    let entries = index.conflict_get(path).map_err(|e| match e.code() {
        git2::ErrorCode::NotFound => CHANGED.to_string(),
        _ => format!("[git]读取冲突版本失败：{e}"),
    })?;
    if index.get_path(path, 0).is_some() {
        return Err(CHANGED.into());
    }
    for entry in [&entries.ancestor, &entries.our, &entries.their]
        .into_iter()
        .flatten()
    {
        if entry.path != path.as_os_str().as_encoded_bytes() {
            return Err("[git]冲突文件名与暂存区不符，请刷新后重试".into());
        }
        if !matches!(entry.mode, 0o100644 | 0o100755 | 0o120000) {
            return Err("[git]不能按单个文件处理子模块或目录冲突".into());
        }
    }
    Ok(entries)
}

fn inspect(repo: &Repository, path: &Path, side: &str) -> Result<Review, String> {
    let index = index(repo)?;
    let conflict = stages(&index, path)?;
    let entry = match side {
        "ours" => &conflict.our,
        "theirs" => &conflict.their,
        "worktree" => &None,
        _ => return Err("[git]请选择本地、对方或已保存的手工合并结果".into()),
    };
    guard_file_slot(&index, path)?;
    let target = entry.as_ref().map(|e| clean_entry(path, e.id, e.mode));
    let target_bytes = match &target {
        None => None,
        Some(entry) => {
            let (size, kind) = repo
                .odb()
                .and_then(|db| db.read_header(entry.id))
                .map_err(|e| format!("[git]读取所选版本失败：{e}"))?;
            if kind != ObjectType::Blob {
                return Err("[git]所选版本不是单个文件".into());
            }
            Some(size as u64)
        }
    };
    let index_revision = super::super::changes::revision(repo, &index)?;
    let disk = work_file(repo, path)?;
    if side == "worktree" {
        if let Some(meta) = &disk {
            if meta.is_symlink() || !meta.is_file() {
                return Err("[git]手工合并结果必须是普通文件".into());
            }
            if let Some(line) = super::markers::first(repo, path)? {
                return Err(format!(
                    "[git_conflict]第 {line} 行仍有冲突标记，请打开文件并编辑保存"
                ));
            }
        }
    }
    let mut stamp = DefaultHasher::new();
    repo.path().hash(&mut stamp);
    path.hash(&mut stamp);
    side.hash(&mut stamp);
    index_revision.hash(&mut stamp);
    disk_revision(repo, path, disk.as_ref())?.hash(&mut stamp);
    let plan = GitConflictPlan {
        revision: format!("{:016x}", stamp.finish()),
        index_revision,
        bytes: disk.as_ref().map(std::fs::Metadata::len),
        target_bytes,
        target_id: target.as_ref().map(|entry| entry.id.to_string()),
    };
    Ok(Review {
        plan,
        conflict,
        target,
        disk_stamp: metadata_stamp(disk.as_ref()),
    })
}

pub fn git_conflict_plan(root: &Path, rel: &str, side: &str) -> Result<GitConflictPlan, String> {
    Ok(inspect(&open_repo(root)?, safe_rel(rel)?, side)?.plan)
}

fn restore_stages(index: &mut Index, path: &Path, state: &Review) -> Result<(), String> {
    index.read(true).map_err(|e| e.to_string())?;
    if identity(literal_entry(index, path)?.as_ref()) != identity(state.target.as_ref()) {
        return Err("此路径的暂存记录已被另行修改".into());
    }
    guard_file_slot(index, path)?;
    if state.target.is_some() {
        index.remove(path, 0).map_err(|e| e.to_string())?;
    }
    let c = &state.conflict;
    for entry in [&c.ancestor, &c.our, &c.their].into_iter().flatten() {
        index.add(entry).map_err(|e| e.to_string())?;
    }
    write(index)
}

pub fn git_resolve_conflict(
    root: &Path,
    rel: &str,
    side: &str,
    confirmed: bool,
    revision: &str,
) -> Result<(), String> {
    if !confirmed || revision.is_empty() {
        return Err("[git_unconfirmed]请先确认要保留的冲突版本".into());
    }
    let repo = open_repo(root)?;
    let path = safe_rel(rel)?;
    let state = inspect(&repo, path, side)?;
    if state.plan.revision != revision {
        return Err(CHANGED.into());
    }
    let prepared = state
        .target
        .as_ref()
        .map(|e| prepare(&repo, path, e))
        .transpose()?;
    let full = workdir(&repo)?.join(path);
    let mut index = recheck(
        &repo,
        path,
        &state.plan.index_revision,
        state.disk_stamp,
        CHANGED,
    )?;
    if side == "worktree" {
        // Keep the user's file (including line endings and hard links)
        // untouched. add_path applies Git's clean filters and records REUC.
        if state.plan.bytes.is_some() {
            index
                .add_path(path)
                .map_err(|e| format!("[git]暂存手工合并结果失败：{e}"))?;
        } else {
            index
                .remove_path(path)
                .map_err(|e| format!("[git]暂存手工删除失败：{e}"))?;
        }
        // add_path may have taken time. Use a separate repository so the
        // check sees the on-disk stages, not the in-memory resolved index.
        let fresh = open_repo(root)?;
        recheck(
            &fresh,
            path,
            &state.plan.index_revision,
            state.disk_stamp,
            CHANGED,
        )?;
        return write(&mut index);
    }
    // remove_path keeps the former conflict entries in Git's resolve-undo
    // extension. Add the chosen blob verbatim, without re-filtering it.
    index
        .remove_path(path)
        .map_err(|e| format!("[git]清理冲突记录失败：{e}"))?;
    if let Some(entry) = &state.target {
        index
            .add(entry)
            .map_err(|e| format!("[git]暂存所选版本失败：{e}"))?;
    }
    write(&mut index)?;
    if let Err(e) = install(prepared, &full, state.plan.bytes.is_some()) {
        restore_stages(&mut index, path, &state).map_err(|err| {
            format!("[git]更新磁盘文件失败：{e}，恢复冲突记录失败：{err}，请核对暂存区")
        })?;
        return Err(format!("[git]更新磁盘文件失败，已恢复原冲突：{e}"));
    }
    Ok(())
}
