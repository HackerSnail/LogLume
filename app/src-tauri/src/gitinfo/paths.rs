//! Single-file operations use literal names, including '[' and ']'.
//! A pathspec reset can silently unstage other files matching that pattern.
use super::{open_repo, safe_rel, workdir};
use git2::{
    build::CheckoutBuilder, ErrorCode, Index, IndexEntry, IndexTime, Oid, Repository, Status,
};
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};

mod abort;
mod conflicts;
mod markers;
pub use abort::{git_merge_abort, git_merge_abort_plan, GitAbortPlan};
pub(super) use conflicts::stages as conflict_stages;
pub use conflicts::{git_conflict_plan, git_resolve_conflict, GitConflictPlan};

fn index(repo: &Repository) -> Result<Index, String> {
    repo.index()
        .map_err(|e| format!("[git]读取暂存区失败：{e}"))
}

fn write(index: &mut Index) -> Result<(), String> {
    index
        .write()
        .map_err(|e| format!("[git]写入暂存区失败：{e}"))
}

fn directory_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions also redirect directory traversal.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

/// Inspect each component without following links. A leaf symlink is an
/// entry in its own right and can be replaced or removed without opening it.
pub(super) fn work_file(repo: &Repository, path: &Path) -> Result<Option<fs::Metadata>, String> {
    let mut full = workdir(repo)?;
    let mut components = path.components().peekable();
    while let Some(part) = components.next() {
        full.push(part);
        let meta = match full.symlink_metadata() {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("[git]读取文件信息失败：{e}")),
        };
        if components.peek().is_none() {
            if meta.is_file() || meta.is_symlink() {
                return Ok(Some(meta));
            }
            return Err("[git]仅支持单个文件".into());
        }
        if !meta.is_dir() || directory_link(&meta) {
            return Err("[git]不能通过目录链接或普通文件操作子路径".into());
        }
    }
    Err("[git]需要仓库内的文件路径".into())
}

pub fn git_worktree_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let repo = open_repo(root)?;
    let path = safe_rel(rel)?;
    work_file(&repo, path)?;
    Ok(workdir(&repo)?.join(path))
}

#[derive(Debug, serde::Serialize)]
pub struct GitWorkFile {
    pub absolute: String,
    pub marker_line: Option<u64>,
}

/// Opening a symlink in the editor could point outside the worktree.
pub fn git_worktree_file(root: &Path, rel: &str) -> Result<GitWorkFile, String> {
    let repo = open_repo(root)?;
    let path = safe_rel(rel)?;
    let disk = work_file(&repo, path)?.ok_or("[git]磁盘上没有此文件，请刷新或选择已有版本")?;
    if disk.is_symlink() || !disk.is_file() {
        return Err("[git]只能打开工作区内的普通文件".into());
    }
    let index = index(&repo)?;
    let conflict = (1..=3).any(|stage| index.get_path(path, stage).is_some());
    let marker_line = if conflict {
        conflict_stages(&index, path)?;
        markers::first(&repo, path)?
    } else {
        None
    };
    let absolute = workdir(&repo)?
        .join(path)
        .into_os_string()
        .into_string()
        .map_err(|_| "[git]文件路径无法无损转换为 UTF-8")?;
    Ok(GitWorkFile {
        absolute,
        marker_line,
    })
}

fn literal_entry(index: &Index, path: &Path) -> Result<Option<IndexEntry>, String> {
    if (1..=3).any(|stage| index.get_path(path, stage).is_some()) {
        return Err("[git_conflict]此文件有合并冲突，请先选择要保留的版本".into());
    }
    let entry = index.get_path(path, 0);
    if let Some(e) = &entry {
        if e.path != path.as_os_str().as_encoded_bytes() {
            return Err("[git]路径与暂存区大小写不一致，请刷新后重试".into());
        }
        if !matches!(e.mode, 0o100644 | 0o100755 | 0o120000) {
            return Err("[git]仅支持单个文件，不支持子模块".into());
        }
    }
    Ok(entry)
}

fn head_entry(repo: &Repository, path: &Path) -> Result<Option<IndexEntry>, String> {
    let tree = match repo.head() {
        Ok(head) => head
            .peel_to_tree()
            .map_err(|e| format!("[git]读取 HEAD 失败：{e}"))?,
        Err(e) if e.code() == ErrorCode::UnbornBranch => return Ok(None),
        Err(e) => return Err(format!("[git]读取 HEAD 失败：{e}")),
    };
    let file = match tree.get_path(path) {
        Ok(file) => file,
        Err(e) if e.code() == ErrorCode::NotFound => return Ok(None),
        Err(e) => return Err(format!("[git]读取 HEAD 文件失败：{e}")),
    };
    let mode = file.filemode() as u32;
    if !matches!(mode, 0o100644 | 0o100755 | 0o120000) {
        return Err("[git]不能对目录或子模块执行单文件操作".into());
    }
    Ok(Some(clean_entry(path, file.id(), mode)))
}

// Do not inherit stat data from the working copy or a conflict stage.
fn clean_entry(path: &Path, id: Oid, mode: u32) -> IndexEntry {
    IndexEntry {
        id,
        mode,
        path: path.as_os_str().as_encoded_bytes().to_vec(),
        ctime: IndexTime::new(0, 0),
        mtime: IndexTime::new(0, 0),
        dev: 0,
        ino: 0,
        uid: 0,
        gid: 0,
        file_size: 0,
        flags: 0,
        flags_extended: 0,
    }
}

fn identity(entry: Option<&IndexEntry>) -> Option<(Oid, u32)> {
    entry.map(|e| (e.id, e.mode))
}

fn guard_file_slot(index: &Index, path: &Path) -> Result<(), String> {
    let mut prefix = path.as_os_str().as_encoded_bytes().to_vec();
    prefix.push(b'/');
    if index.iter().any(|e| e.path.starts_with(&prefix))
        || path
            .ancestors()
            .skip(1)
            .take_while(|p| !p.as_os_str().is_empty())
            .any(|p| (0..=3).any(|stage| index.get_path(p, stage).is_some()))
    {
        return Err("[git]该文件与暂存区中的目录或父文件冲突，请分别处理".into());
    }
    Ok(())
}

fn replace_entry(
    index: &mut Index,
    path: &Path,
    target: Option<&IndexEntry>,
) -> Result<(), String> {
    match target {
        Some(item) => index.add(item),
        None => index.remove(path, 0),
    }
    .map_err(|e| format!("[git]更新暂存条目失败：{e}"))?;
    write(index)
}

pub fn git_stage_path(root: &Path, rel: &str) -> Result<(), String> {
    let repo = open_repo(root)?;
    let path = safe_rel(rel)?;
    let mut index = index(&repo)?;
    let old = literal_entry(&index, path)?;
    if work_file(&repo, path)?.is_some() {
        if old.is_none() {
            guard_file_slot(&index, path)?;
        }
        index
            .add_path(path)
            .map_err(|e| format!("[git]暂存失败：{e}"))?;
    } else {
        if old.is_none() {
            return Err("[git]文件已不存在，请刷新后重试".into());
        }
        index
            .remove(path, 0)
            .map_err(|e| format!("[git]暂存删除失败：{e}"))?;
    }
    write(&mut index)
}

pub fn git_unstage_path(root: &Path, rel: &str) -> Result<(), String> {
    let repo = open_repo(root)?;
    let path = safe_rel(rel)?;
    let mut index = index(&repo)?;
    let before = literal_entry(&index, path)?;
    let head = head_entry(&repo, path)?;
    if identity(before.as_ref()) == identity(head.as_ref()) {
        return Err("[git]该路径没有已暂存的改动".into());
    }
    if before.is_none() {
        guard_file_slot(&index, path)?;
    }
    replace_entry(&mut index, path, head.as_ref())
}

fn file_status(repo: &Repository, rel: &str) -> Result<Status, String> {
    let mut opts = git2::StatusOptions::new();
    opts.disable_pathspec_match(true)
        .pathspec(rel)
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(false);
    let entries = repo
        .statuses(Some(&mut opts))
        .map_err(|e| format!("[git]读取文件状态失败：{e}"))?;
    let status = entries
        .iter()
        .filter(|e| e.path_bytes() == rel.as_bytes())
        .fold(Status::empty(), |s, e| s | e.status());
    if status.is_empty() {
        return Err("[git]该文件没有可丢弃的改动".into());
    }
    Ok(status)
}

/// Materialize in an empty directory on the destination volume so checkout
/// applies attributes, executable bits and symlinks without touching any
/// existing file. Rename replaces only the selected hard-link entry.
struct Prepared {
    _dir: tempfile::TempDir,
    file: PathBuf,
}

fn prepare(repo: &Repository, path: &Path, target: &IndexEntry) -> Result<Prepared, String> {
    let full = workdir(repo)?.join(path);
    let parent = full.parent().ok_or("[git]文件缺少父目录")?;
    fs::create_dir_all(parent).map_err(|e| format!("[git]创建目录失败：{e}"))?;
    let dir = tempfile::tempdir_in(parent).map_err(|e| format!("[git]创建临时目录失败：{e}"))?;
    let mut single = Index::new().map_err(|e| e.to_string())?;
    single
        .add(target)
        .map_err(|e| format!("[git]准备文件版本失败：{e}"))?;
    let mut checkout = CheckoutBuilder::new();
    checkout
        .force()
        .disable_pathspec_match(true)
        .path(path)
        .target_dir(dir.path())
        .update_index(false)
        .refresh(false);
    repo.checkout_index(Some(&mut single), Some(&mut checkout))
        .map_err(|e| format!("[git]提取文件版本失败：{e}"))?;
    let file = dir.path().join(path);
    let meta = file
        .symlink_metadata()
        .map_err(|e| format!("[git]未能提取所选文件：{e}"))?;
    if !meta.is_file() && !meta.is_symlink() {
        return Err("[git]待还原的版本并非单个文件".into());
    }
    Ok(Prepared { _dir: dir, file })
}

#[derive(Debug, serde::Serialize)]
pub struct GitDiscardPlan {
    pub revision: String,
    pub staged: bool,
    pub worktree: bool,
    pub bytes: Option<u64>,
    pub effect: &'static str,
}

struct Review {
    plan: GitDiscardPlan,
    index_revision: String,
    disk_stamp: Option<DiskStamp>,
    before: Option<IndexEntry>,
    head: Option<IndexEntry>,
}

type DiskStamp = (u64, Option<std::time::SystemTime>, bool);

fn metadata_stamp(disk: Option<&fs::Metadata>) -> Option<DiskStamp> {
    disk.map(|meta| (meta.len(), meta.modified().ok(), meta.is_symlink()))
}

impl Review {
    fn target(&self, working_only: bool) -> Option<&IndexEntry> {
        if working_only {
            self.before.as_ref()
        } else {
            self.head.as_ref()
        }
    }
}

const CHANGED: &str = "[git_changed]文件、分支或暂存区已变化，未丢弃改动，请刷新后重新确认";

fn disk_revision(
    repo: &Repository,
    path: &Path,
    disk: Option<&fs::Metadata>,
) -> Result<u64, String> {
    const CHANGED: &str = "[git_changed]核对期间文件已变化，请刷新后重试";
    let mut stamp = DefaultHasher::new();
    let bytes = disk.map(fs::Metadata::len);
    bytes.hash(&mut stamp);
    if let Some(meta) = disk {
        let full = workdir(repo)?.join(path);
        meta.modified().ok().hash(&mut stamp);
        meta.permissions().readonly().hash(&mut stamp);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            meta.mode().hash(&mut stamp);
        }
        meta.is_symlink().hash(&mut stamp);
        if meta.is_symlink() {
            fs::read_link(&full)
                .map_err(|e| format!("[git]读取文件链接失败：{e}"))?
                .hash(&mut stamp);
        } else {
            let handle = same_file::Handle::from_path(&full)
                .map_err(|e| format!("[git]读取文件标识失败：{e}"))?;
            handle.hash(&mut stamp);
            Oid::hash_file(git2::ObjectType::Blob, &full)
                .map_err(|e| format!("[git]核对文件内容失败：{e}"))?
                .hash(&mut stamp);
            let after = work_file(repo, path)?.ok_or(CHANGED)?;
            if after.is_symlink()
                || after.len() != meta.len()
                || after.modified().ok() != meta.modified().ok()
                || same_file::Handle::from_path(&full).map_err(|_| CHANGED)? != handle
            {
                return Err(CHANGED.into());
            }
        }
    }
    Ok(stamp.finish())
}

/// A status code alone cannot tell two different edits apart. Compare the
/// actual bytes as well. Hashing does not write the unstaged data into Git.
fn inspect(repo: &Repository, rel: &str, working_only: bool) -> Result<Review, String> {
    let path = safe_rel(rel)?;
    let disk = work_file(repo, path)?;
    let status = file_status(repo, rel)?;
    let index = index(repo)?;
    let before = literal_entry(&index, path)?;
    let head = head_entry(repo, path)?;
    if head.is_none() && before.is_none() && !status.contains(Status::WT_NEW) {
        return Err("[git]没有可丢弃的文件版本，请刷新后重试".into());
    }
    if before.is_none() && head.is_some() {
        guard_file_slot(&index, path)?;
    }
    let staged = identity(before.as_ref()) != identity(head.as_ref());
    let worktree = status.intersects(
        Status::WT_NEW
            | Status::WT_DELETED
            | Status::WT_MODIFIED
            | Status::WT_TYPECHANGE
            | Status::WT_RENAMED,
    );
    if working_only && !(staged && worktree) {
        return Err("[git_changed]该文件已不是部分暂存状态，请刷新后重试".into());
    }
    let effect = if working_only && before.is_some() {
        "index"
    } else if !working_only && head.is_some() {
        "head"
    } else if disk.is_some() {
        "remove"
    } else {
        "unstage"
    };
    let mut stamp = DefaultHasher::new();
    repo.path().hash(&mut stamp);
    rel.hash(&mut stamp);
    working_only.hash(&mut stamp);
    effect.hash(&mut stamp);
    status.bits().hash(&mut stamp);
    let index_revision = super::changes::revision(repo, &index)?;
    index_revision.hash(&mut stamp);
    let bytes = disk.as_ref().map(fs::Metadata::len);
    disk_revision(repo, path, disk.as_ref())?.hash(&mut stamp);
    let plan = GitDiscardPlan {
        revision: format!("{:016x}", stamp.finish()),
        staged,
        worktree,
        bytes,
        effect,
    };
    Ok(Review {
        plan,
        index_revision,
        disk_stamp: metadata_stamp(disk.as_ref()),
        before,
        head,
    })
}

pub fn git_discard_plan(
    root: &Path,
    rel: &str,
    working_only: bool,
) -> Result<GitDiscardPlan, String> {
    Ok(inspect(&open_repo(root)?, rel, working_only)?.plan)
}

// Checkout can take time. Reopen the index to preserve concurrent updates,
// including unrelated files staged by another Git client.
fn recheck(
    repo: &Repository,
    path: &Path,
    index_revision: &str,
    disk_stamp: Option<DiskStamp>,
    changed: &str,
) -> Result<Index, String> {
    let mut index = index(repo)?;
    index
        .read(true)
        .map_err(|e| format!("[git]重读暂存区失败：{e}"))?;
    if super::changes::revision(repo, &index)? != index_revision
        || metadata_stamp(work_file(repo, path)?.as_ref()) != disk_stamp
    {
        return Err(changed.into());
    }
    Ok(index)
}

fn install(prepared: Option<Prepared>, full: &Path, exists: bool) -> std::io::Result<()> {
    if let Some(p) = prepared {
        fs::rename(&p.file, full)
    } else if exists {
        fs::remove_file(full)
    } else {
        Ok(())
    }
}

pub fn git_discard_path(
    root: &Path,
    rel: &str,
    confirmed: bool,
    working_only: bool,
    revision: &str,
) -> Result<(), String> {
    if !confirmed || revision.is_empty() {
        return Err("[git_unconfirmed]丢弃文件改动需要显式确认，已取消".into());
    }
    let repo = open_repo(root)?;
    let path = safe_rel(rel)?;
    let state = inspect(&repo, rel, working_only)?;
    if state.plan.revision != revision {
        return Err(CHANGED.into());
    }
    let prepared = state
        .target(working_only)
        .map(|e| prepare(&repo, path, e))
        .transpose()?;
    let full = workdir(&repo)?.join(path);
    let mut index = recheck(
        &repo,
        path,
        &state.index_revision,
        state.disk_stamp,
        CHANGED,
    )?;
    let Review {
        plan, before, head, ..
    } = state;
    let staged = plan.staged && !working_only;
    if staged {
        replace_entry(&mut index, path, head.as_ref())?;
    }
    let result = install(prepared, &full, plan.bytes.is_some());
    if let Err(e) = result {
        // A read-only or open destination may refuse replacement. Revert
        // only our own index entry and keep all unrelated entries intact.
        if staged {
            index
                .read(true)
                .map_err(|err| format!("[git]未能还原磁盘文件：{e}，重读暂存区失败：{err}"))?;
            if identity(literal_entry(&index, path)?.as_ref()) != identity(head.as_ref()) {
                return Err("[git]未能还原磁盘文件，暂存区已另行修改，请刷新".into());
            }
            replace_entry(&mut index, path, before.as_ref())?;
        }
        return Err(format!("[git]还原磁盘文件失败：{e}"));
    }
    Ok(())
}
