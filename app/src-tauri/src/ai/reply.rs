//! A saved answer is an export, including when a prior answer already exists.
use super::IpcError;
use crate::export_file::{reject_open_target, same_path, ExportFile};
use crate::state::AppDocs;
use std::io::Write;
use std::path::Path;

pub(super) const MAX_BYTES: usize = 2_000_000;

pub(super) fn save(docs: &AppDocs, config: &Path, path: &Path, text: &str) -> Result<(), IpcError> {
    if text.len() > MAX_BYTES {
        return Err(IpcError::new("too_large", "内容超过 2 MB，无法另存"));
    }
    if same_path(config, path) {
        return Err(IpcError::new(
            "invalid_argument",
            "不能用回复覆盖应用配置，请另选路径",
        ));
    }
    reject_open_target(docs, u64::MAX, path)?;
    let mut out = ExportFile::create(config, path)?;
    out.writer
        .write_all(text.as_bytes())
        .map_err(|e| IpcError::new("io", format!("保存回复失败（{e}）")))?;
    reject_open_target(docs, u64::MAX, path)?;
    out.finish(false)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_core::doc::DocFile;
    use std::fs;

    #[test]
    fn open_documents_settings_and_their_hard_links_are_protected() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let config = dir.path().join("config.toml");
        let log = dir.path().join("ecu.log");
        fs::write(&config, b"[ai]").unwrap();
        fs::write(&log, b"original").unwrap();
        let id = docs.insert(DocFile::open(&log, u64::MAX).unwrap());
        for source in [&config, &log] {
            let alias = source.with_extension("md");
            fs::hard_link(source, &alias).unwrap();
            for path in [source, &alias] {
                assert_eq!(
                    save(&docs, &config, path, "reply").unwrap_err().code,
                    "invalid_argument"
                );
            }
        }
        assert_eq!(fs::read(&log).unwrap(), b"original");
        assert_eq!(fs::read(&config).unwrap(), b"[ai]");
        docs.remove(id);
        save(&docs, &config, &log, "测试 ✅\r\n").unwrap();
        assert_eq!(fs::read_to_string(&log).unwrap(), "测试 ✅\r\n");
        assert_eq!(fs::read(log.with_extension("md")).unwrap(), b"original");
    }

    #[test]
    fn reply_limit_counts_utf8_bytes_and_leaves_no_partial() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let config = dir.path().join("config.toml");
        let file = dir.path().join("answer.md");
        let text = "🌙".repeat(MAX_BYTES / 4);
        save(&docs, &config, &file, &text).unwrap();
        assert_eq!(
            save(&docs, &config, &file, &(text + "!")).unwrap_err().code,
            "too_large"
        );
        assert_eq!(fs::metadata(file).unwrap().len(), MAX_BYTES as u64);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
