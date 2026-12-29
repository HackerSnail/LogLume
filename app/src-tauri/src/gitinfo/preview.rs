//! Bound both sides before libgit2 generates a patch. The inspector can sit
//! next to multi-gigabyte logs, including untracked files in a new repo.
use super::{open_repo, paths::work_file, safe_rel};
use git2::{Diff, DiffFormat, DiffLineType, DiffOptions, ErrorCode, ObjectType, Repository, Tree};
use serde::Serialize;
use std::path::Path;

const INPUT_LIMIT: u64 = 4 * 1024 * 1024;
const PATCH_LIMIT: usize = 512 * 1024;
const LINE_LIMIT: usize = 4_000;
const LONG_LINE: usize = 32 * 1024;

#[derive(Debug, Serialize)]
pub struct GitDiffPreview {
    pub patch: String,
    pub notice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index_revision: Option<String>,
}

fn omitted(reason: &str) -> GitDiffPreview {
    GitDiffPreview {
        patch: String::new(),
        notice: Some(reason.to_string()),
        index_revision: None,
    }
}

fn oversized() -> GitDiffPreview {
    omitted("文件版本超过 4 MiB，已跳过整份差异。可在编辑器中打开日志查看。")
}

fn tree_size(repo: &Repository, tree: Option<&Tree<'_>>, path: &Path) -> Result<u64, String> {
    let Some(tree) = tree else { return Ok(0) };
    let entry = match tree.get_path(path) {
        Ok(e) => e,
        Err(e) if e.code() == ErrorCode::NotFound => return Ok(0),
        Err(e) => return Err(e.to_string()),
    };
    if entry.kind() != Some(ObjectType::Blob) {
        return Err("仅支持单个文件的差异预览".into());
    }
    blob_size(repo, entry.id())
}

fn blob_size(repo: &Repository, id: git2::Oid) -> Result<u64, String> {
    repo.odb()
        .and_then(|db| db.read_header(id))
        .map(|(size, _)| size as u64)
        .map_err(|e| e.to_string())
}

pub fn git_diff_file(root: &Path, rel: &str, against: &str) -> Result<GitDiffPreview, String> {
    let repo = open_repo(root)?;
    let path = safe_rel(rel)?;
    if against.starts_with("CONFLICT_") {
        return conflict_diff(&repo, path, rel, against);
    }
    let mut opts = DiffOptions::new();
    opts.disable_pathspec_match(true)
        .pathspec(rel)
        .ignore_submodules(true)
        .max_size(INPUT_LIMIT as i64);

    let staged = against == "INDEX";
    let unstaged = against == "WORKTREE";
    let diff =
        if staged || unstaged || against.eq_ignore_ascii_case("head") || against.is_empty() {
            if !staged && work_file(&repo, path)?.is_some_and(|meta| meta.len() > INPUT_LIMIT) {
                return Ok(oversized());
            }
            let head = match repo.head() {
                Ok(h) => Some(h.peel_to_tree().map_err(|e| e.to_string())?),
                Err(e) if e.code() == ErrorCode::UnbornBranch => None,
                Err(e) => return Err(e.to_string()),
            };
            if !unstaged && tree_size(&repo, head.as_ref(), path)? > INPUT_LIMIT {
                return Ok(oversized());
            }
            let index = repo.index().map_err(|e| e.to_string())?;
            if let Some(entry) = index.get_path(path, 0) {
                if !entry.id.is_zero() && blob_size(&repo, entry.id)? > INPUT_LIMIT {
                    return Ok(oversized());
                }
            }
            opts.show_untracked_content(true)
                .include_untracked(true)
                .recurse_untracked_dirs(true);
            if staged {
                repo.diff_tree_to_index(head.as_ref(), Some(&index), Some(&mut opts))
            } else if unstaged {
                repo.diff_index_to_workdir(Some(&index), Some(&mut opts))
            } else {
                repo.diff_tree_to_workdir_with_index(head.as_ref(), Some(&mut opts))
            }
        } else {
            let oid = git2::Oid::from_str(against).map_err(|e| e.to_string())?;
            let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
            let tree = commit.tree().map_err(|e| e.to_string())?;
            let parent = if commit.parent_count() == 0 {
                None
            } else {
                Some(
                    commit
                        .parent(0)
                        .and_then(|c| c.tree())
                        .map_err(|e| e.to_string())?,
                )
            };
            if tree_size(&repo, Some(&tree), path)? > INPUT_LIMIT
                || tree_size(&repo, parent.as_ref(), path)? > INPUT_LIMIT
            {
                return Ok(oversized());
            }
            repo.diff_tree_to_tree(parent.as_ref(), Some(&tree), Some(&mut opts))
        }
        .map_err(|e| e.to_string())?;
    render(&diff)
}

#[derive(Default)]
struct Preview {
    patch: String,
    lines: usize,
    lossy: bool,
    stop: Option<&'static str>,
}

impl Preview {
    fn push(&mut self, prefix: Option<char>, bytes: &[u8]) -> bool {
        if self.stop.is_some() {
            return false;
        }
        if bytes.len() > LONG_LINE {
            self.stop = Some("遇到超过 32 KiB 的长行，仅显示之前的差异。");
            return false;
        }
        let content = String::from_utf8_lossy(bytes);
        let newlines = bytes.iter().filter(|&&b| b == b'\n').count();
        if self.patch.len() + content.len() + usize::from(prefix.is_some()) > PATCH_LIMIT
            || self.lines + newlines > LINE_LIMIT
        {
            self.stop = Some("差异较长，预览已截断（最多 4000 行或 512 KiB）。");
            return false;
        }
        self.lines += newlines;
        self.lossy |= matches!(content, std::borrow::Cow::Owned(_));
        if let Some(prefix) = prefix {
            self.patch.push(prefix);
        }
        self.patch.push_str(&content);
        true
    }

    fn line(&mut self, line: git2::DiffLine<'_>) -> bool {
        use DiffLineType::*;
        let kind = line.origin_value();
        if kind == Binary {
            self.stop = Some("二进制文件有变动，已省略内容。");
            return false;
        }
        self.push(
            matches!(kind, Context | Addition | Deletion).then(|| line.origin()),
            line.content(),
        )
    }

    fn finish(self, result: Result<(), git2::Error>) -> Result<GitDiffPreview, String> {
        if self.stop.is_none() {
            result.map_err(|e| e.to_string())?;
        }
        let mut notes = Vec::new();
        if let Some(reason) = self.stop {
            notes.push(reason);
        }
        if self.lossy {
            notes.push("部分内容不是 UTF-8，已用替换字符显示。");
        }
        Ok(GitDiffPreview {
            patch: self.patch,
            notice: (!notes.is_empty()).then(|| notes.join(" ")),
            index_revision: None,
        })
    }
}

fn render(diff: &Diff<'_>) -> Result<GitDiffPreview, String> {
    let mut preview = Preview::default();
    let result = diff.print(DiffFormat::Patch, |_, _, line| preview.line(line));
    preview.finish(result)
}

type Side<'a> = (&'static str, Option<&'a git2::IndexEntry>);

fn conflict_diff(
    repo: &Repository,
    path: &Path,
    rel: &str,
    against: &str,
) -> Result<GitDiffPreview, String> {
    let index = repo.index().map_err(|e| e.to_string())?;
    let stages = super::paths::conflict_stages(&index, path)?;
    let base = ("base", stages.ancestor.as_ref());
    let ours = ("ours", stages.our.as_ref());
    let theirs = ("theirs", stages.their.as_ref());
    let (old, new) = match against {
        "CONFLICT_SIDES" => (ours, theirs),
        "CONFLICT_OURS" => (base, ours),
        "CONFLICT_THEIRS" => (base, theirs),
        _ => return Err("[git]未知的冲突对比范围".into()),
    };
    let mut result = compare_stages(repo, rel, old, new)?;
    result.index_revision = Some(super::changes::revision(repo, &index)?);
    Ok(result)
}

// Compare index blobs directly, never the file containing conflict markers.
// A missing stage denotes absence, not a zero-length blob.
fn compare_stages(
    repo: &Repository,
    rel: &str,
    old: Side<'_>,
    new: Side<'_>,
) -> Result<GitDiffPreview, String> {
    let key = |side: Side<'_>| side.1.map(|e| (e.id, e.mode));
    if key(old) == key(new) {
        return Ok(omitted(if old.1.is_some() {
            "两个版本的内容和文件模式相同。"
        } else {
            "这两个版本均无此文件。"
        }));
    }
    for entry in [old.1, new.1].into_iter().flatten() {
        if blob_size(repo, entry.id)? > INPUT_LIMIT {
            return Ok(oversized());
        }
    }
    let read = |side: Side<'_>| {
        side.1
            .map(|e| repo.find_blob(e.id))
            .transpose()
            .map_err(|e| e.to_string())
    };
    let left = read(old)?;
    let right = read(new)?;
    let mut preview = Preview::default();
    let mode = |s: Side<'_>| s.1.map(|e| e.mode);
    let modes = match (mode(old), mode(new)) {
        (Some(a), Some(b)) if a != b => format!("old mode {a:o}\nnew mode {b:o}\n"),
        (None, Some(b)) => format!("new file mode {b:o}\n"),
        (Some(a), None) => format!("deleted file mode {a:o}\n"),
        _ => String::new(),
    };
    let label = |(name, entry): Side<'_>| match entry {
        None => "/dev/null".to_owned(),
        Some(_)
            if rel
                .chars()
                .any(|c| c.is_control() || matches!(c, '\\' | '"')) =>
        {
            let full = format!("{name}/{rel}");
            format!("{full:?}")
        }
        Some(_) => format!("{name}/{rel}"),
    };
    let header = format!("{modes}--- {}\n+++ {}\n", label(old), label(new));
    if !preview.push(None, header.as_bytes()) {
        return preview.finish(Ok(()));
    }
    let mut last = None;
    let mut binary = false;
    let result = repo.diff_blobs(
        left.as_ref(),
        Some(rel),
        right.as_ref(),
        Some(rel),
        None,
        None,
        Some(&mut |_, _| {
            binary = true;
            true
        }),
        None,
        Some(&mut |_, hunk, line| {
            if let Some(h) = hunk {
                let location = (h.old_start(), h.new_start());
                if last != Some(location) {
                    last = Some(location);
                    if !preview.push(None, h.header()) {
                        return false;
                    }
                }
            }
            preview.line(line)
        }),
    );
    if binary {
        preview.stop = Some("二进制文件有变动，已省略内容。");
    }
    preview.finish(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gitinfo::{git_init, git_log, git_stage_all_and_commit, git_stage_path};
    use std::fs;

    fn init() -> tempfile::TempDir {
        let tmp = tempfile::tempdir().unwrap();
        git_init(tmp.path()).unwrap();
        tmp
    }

    fn commit(dir: &Path) -> String {
        git_stage_all_and_commit(dir, "preview", Some("测试"), Some("t@t")).unwrap();
        git_log(dir, 1).unwrap()[0].id.clone()
    }

    #[test]
    fn previews_only_the_literal_path_in_unborn_worktree_and_history() {
        let repo = init();
        let dir = repo.path();
        fs::create_dir(dir.join("资料")).unwrap();
        let name = "资料/[ab].txt";
        let path = dir.join(name);
        fs::write(&path, "第一行\n下一行").unwrap();
        fs::write(dir.join("资料/a.txt"), "unrelated\n").unwrap();
        let preview = git_diff_file(dir, name, "HEAD").unwrap();
        assert!(preview.patch.contains("+第一行\n+下一行"), "{preview:?}");
        assert!(!preview.patch.contains("unrelated"));
        assert!(preview.notice.is_none());
        let first = commit(dir);
        fs::write(&path, "第二版\n").unwrap();
        let second = commit(dir);
        fs::remove_file(&path).unwrap();
        let now = git_diff_file(dir, name, "HEAD").unwrap();
        assert!(now.patch.contains("-第二版"));
        let prev = git_diff_file(dir, name, &second).unwrap();
        assert!(prev.patch.contains("-第一行"));
        assert!(prev.patch.contains("+第二版"));
        assert!(!prev.patch.contains("unrelated"));
        let added = git_diff_file(dir, name, &first).unwrap();
        assert!(added.patch.contains("+第一行"));
        assert!(!added.patch.contains("第二版"));
        let deleted = commit(dir);
        assert!(git_diff_file(dir, name, &deleted)
            .unwrap()
            .patch
            .contains("-第二版"));
    }

    #[test]
    fn skips_large_logs_and_caps_the_output_before_ipc() {
        let repo = init();
        let dir = repo.path();
        let path = dir.join("big.log");
        fs::File::create(&path)
            .unwrap()
            .set_len(5 * 1024 * 1024 * 1024)
            .unwrap();
        let read = || git_diff_file(dir, "big.log", "HEAD").unwrap();
        let huge = read();
        assert!(huge.patch.is_empty());
        assert!(huge.notice.unwrap().contains("4 MiB"));
        fs::write(&path, "line\n".repeat(5500)).unwrap();
        let dense = read();
        assert!(dense.patch.contains("+line"));
        assert!(dense.patch.lines().count() <= LINE_LIMIT);
        assert!(dense.notice.unwrap().contains("截断"));
        fs::write(&path, ("z".repeat(220) + "\n").repeat(3800)).unwrap();
        let long = read();
        assert!(long.patch.len() <= PATCH_LIMIT);
        assert!(long.notice.unwrap().contains("截断"));
        fs::write(&path, "x".repeat(LONG_LINE + 1)).unwrap();
        assert!(read().notice.unwrap().contains("长行"));
    }

    #[test]
    fn refuses_large_index_and_history_even_after_the_file_shrinks() {
        let repo = init();
        let dir = repo.path();
        let path = dir.join("file");
        fs::write(&path, vec![b'x'; INPUT_LIMIT as usize + 1]).unwrap();
        git_stage_path(dir, "file").unwrap();
        fs::write(&path, "short").unwrap();
        assert!(git_diff_file(dir, "file", "HEAD")
            .unwrap()
            .notice
            .unwrap()
            .contains("4 MiB"));
        fs::write(&path, vec![b'x'; INPUT_LIMIT as usize + 1]).unwrap();
        let large = commit(dir);
        fs::write(&path, "short").unwrap();
        assert!(git_diff_file(dir, "file", "HEAD").unwrap().patch.is_empty());
        let small = commit(dir);
        for rev in [large, small] {
            let p = git_diff_file(dir, "file", &rev).unwrap();
            assert!(p.patch.is_empty());
            assert!(p.notice.unwrap().contains("4 MiB"));
        }
    }

    #[test]
    fn never_invents_empty_lines_for_binary_or_non_utf8_data() {
        let repo = init();
        let dir = repo.path();
        fs::write(dir.join("payload"), b"abc\0def").unwrap();
        let p = git_diff_file(dir, "payload", "HEAD").unwrap();
        assert!(p.notice.unwrap().contains("二进制"));
        assert!(!p.patch.contains('\0'));
        fs::write(dir.join("text"), b"label \xff abc\n").unwrap();
        let p = git_diff_file(dir, "text", "HEAD").unwrap();
        assert!(p.patch.contains("+label \u{fffd} abc"));
        assert!(p.notice.unwrap().contains("UTF-8"));
    }

    #[test]
    fn accepts_only_one_repo_relative_file() {
        let repo = init();
        let dir = repo.path();
        for name in [
            "",
            ".",
            "..",
            "../out",
            "/etc/file",
            ".git/config",
            "sub/../out",
            "a\0b",
            "dir/",
        ] {
            assert!(git_diff_file(dir, name, "HEAD").is_err(), "{name:?}");
        }
    }
}
