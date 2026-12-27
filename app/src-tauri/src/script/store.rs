//! Script files are small enough for a full byte comparison on each update.
//! A missing version always means create-only. Never infer it from the list.
use super::MAX_SCRIPT_BYTES;
use crate::dto::IpcError;
use lumelog_core::doc::OutputTarget;
use lumelog_core::encoding::{decode_all, detect, encode_all, EncodingLabel};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use tauri::AppHandle;

static MUTATION: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptEntry {
    pub name: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

/// `[A-Za-z0-9_-]{1,64}.js` — no separators, no traversal, no empty stem.
pub(crate) fn validate_name(name: &str) -> Result<(), IpcError> {
    let stem = name
        .strip_suffix(".js")
        .ok_or_else(|| IpcError::new("invalid_argument", "脚本名必须以 .js 结尾"))?;
    if stem.is_empty() || stem.len() > 64 {
        return Err(IpcError::new(
            "invalid_argument",
            "脚本名主体需 1–64 个字符",
        ));
    }
    if !stem
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(IpcError::new(
            "invalid_argument",
            "脚本名仅允许字母、数字、下划线与连字符",
        ));
    }
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && matches!(&upper[..3], "COM" | "LPT")
            && matches!(upper.as_bytes()[3], b'1'..=b'9'))
    {
        return Err(IpcError::new("invalid_argument", "请避开系统保留的设备名"));
    }
    Ok(())
}

pub(crate) fn scripts_dir(app: &AppHandle) -> Result<PathBuf, IpcError> {
    let config = crate::commands::config_path(app)?;
    Ok(config
        .parent()
        .map(|p| p.join("scripts"))
        .unwrap_or_else(|| PathBuf::from("scripts")))
}

pub(crate) fn list_scripts_in(dir: &Path) -> Result<Vec<ScriptEntry>, IpcError> {
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(IpcError::new("io", format!("read scripts dir: {e}"))),
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if validate_name(name).is_err() {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue, // raced with a delete: skip
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(ScriptEntry {
            name: name.to_string(),
            size_bytes: meta.len(),
            modified_ms,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

#[derive(Debug, Serialize)]
pub struct ScriptSource {
    pub text: String,
    pub version: String,
    pub encoding: &'static str,
}

fn version(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn check_script_size(size: usize) -> Result<(), IpcError> {
    if size as u64 > MAX_SCRIPT_BYTES {
        Err(IpcError::new("invalid_argument", "脚本过大（超过 1 MiB）"))
    } else {
        Ok(())
    }
}

fn io_error(e: io::Error) -> IpcError {
    IpcError::new("io", format!("无法访问脚本文件：{e}"))
}

fn changed() -> IpcError {
    IpcError::new(
        "conflict",
        "脚本已在外部更改或移除，请重新加载或另存为新脚本",
    )
}

fn read_bytes(path: &Path) -> Result<Vec<u8>, IpcError> {
    let meta = path.symlink_metadata().map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            changed()
        } else {
            io_error(e)
        }
    })?;
    if !meta.is_file() {
        return Err(IpcError::new("invalid_argument", "脚本必须是普通文件"));
    }
    check_script_size(meta.len().try_into().unwrap_or(usize::MAX))?;
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(io_error)?
        .take(MAX_SCRIPT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    check_script_size(bytes.len())?;
    Ok(bytes)
}

pub(crate) fn read_script_in(dir: &Path, name: &str) -> Result<ScriptSource, IpcError> {
    validate_name(name)?;
    let bytes = read_bytes(&dir.join(name))?;
    let label = detect(&bytes);
    Ok(ScriptSource {
        text: decode_all(label, &bytes).text,
        version: version(&bytes),
        encoding: label.as_str(),
    })
}

// Textareas normalize CR and CRLF to LF. Retain uniform line endings, the BOM
// and the original codec only if both old and new content round-trip exactly.
fn encode_update(bytes: &[u8], text: &str) -> Result<Vec<u8>, IpcError> {
    let label = detect(bytes);
    let original = decode_all(label, bytes).text;
    let encode = |s: &str| {
        let mut result = encode_all(label, s);
        if matches!(label, EncodingLabel::Utf16Le | EncodingLabel::Utf16Be)
            && lumelog_core::encoding::leading_bom_len(label, bytes) == 0
        {
            result.bytes.drain(..2);
        }
        result
    };
    let before = encode(&original);
    if before.replace_count != 0 || before.bytes != bytes {
        return Err(IpcError::new(
            "invalid_argument",
            "原编码无法无损还原，请另存为 UTF-8 副本",
        ));
    }
    let normalized = original.replace("\r\n", "\n").replace('\r', "\n");
    if text == normalized {
        return Ok(bytes.to_vec());
    }
    let adjusted = if original.contains("\r\n") && original == normalized.replace('\n', "\r\n") {
        text.replace('\n', "\r\n")
    } else if original.contains('\r') && !original.contains('\n') {
        text.replace('\n', "\r")
    } else {
        text.to_owned()
    };
    let after = encode(&adjusted);
    if after.replace_count != 0 || decode_all(detect(&after.bytes), &after.bytes).text != adjusted {
        return Err(IpcError::new(
            "invalid_argument",
            "新内容无法按原编码无损保存，请另存为 UTF-8 副本",
        ));
    }
    Ok(after.bytes)
}

pub(crate) fn write_script_in(
    dir: &Path,
    name: &str,
    text: &str,
    expected: Option<&str>,
) -> Result<String, IpcError> {
    validate_name(name)?;
    check_script_size(text.len())?;
    let _guard = MUTATION.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(dir).map_err(io_error)?;
    let path = dir.join(name);
    let target = OutputTarget::prepare(&path).map_err(io_error)?;
    let bytes = match (expected, target.disk_meta()) {
        (None, None) => text.as_bytes().to_vec(),
        (None, Some(_)) => return Err(IpcError::new("conflict", "同名脚本已存在，请换一个名字")),
        (Some(_), None) => return Err(changed()),
        (Some(token), Some(_)) => {
            let before = read_bytes(&path)?;
            if version(&before) != token {
                return Err(changed());
            }
            encode_update(&before, text)?
        }
    };
    check_script_size(bytes.len())?;
    let mut file = target.stage().map_err(io_error)?;
    file.write_all(&bytes).map_err(io_error)?;
    if let Some(token) = expected {
        if version(&read_bytes(&path)?) != token {
            return Err(changed());
        }
    }
    target.publish(file).map_err(|e| {
        if e.kind() == io::ErrorKind::AlreadyExists {
            changed()
        } else {
            io_error(e)
        }
    })?;
    Ok(version(&bytes))
}

pub(crate) fn delete_script_in(dir: &Path, name: &str, expected: &str) -> Result<(), IpcError> {
    validate_name(name)?;
    let _guard = MUTATION.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(name);
    if !path.try_exists().map_err(io_error)? {
        return Ok(());
    }
    if version(&read_bytes(&path)?) != expected {
        return Err(changed());
    }
    fs::remove_file(path).map_err(io_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    const NAME: &str = "clean.js";

    #[test]
    fn no_overwrite_even_when_the_list_was_stale() {
        let dir = tempfile::tempdir().unwrap();
        let v = write_script_in(dir.path(), NAME, "first", None).unwrap();
        assert!(write_script_in(dir.path(), NAME, "oops", None).is_err());
        let new = write_script_in(dir.path(), NAME, "kept", Some(&v)).unwrap();
        assert_ne!(new, v);
        assert_eq!(new, read_script_in(dir.path(), NAME).unwrap().version);
        assert!(write_script_in(dir.path(), NAME, "oops", Some(&v)).is_err());
        assert!(delete_script_in(dir.path(), NAME, &v).is_err());
        assert_eq!(fs::read_to_string(dir.path().join(NAME)).unwrap(), "kept");
        delete_script_in(dir.path(), NAME, &new).unwrap();
        assert!(write_script_in(dir.path(), NAME, "oops", Some(&new)).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn simultaneous_edits_have_only_one_winner() {
        let dir = tempfile::tempdir().unwrap();
        let v = write_script_in(dir.path(), NAME, "old", None).unwrap();
        std::thread::scope(|s| {
            let a = s.spawn(|| write_script_in(dir.path(), NAME, "first", Some(&v)));
            let b = s.spawn(|| write_script_in(dir.path(), NAME, "second", Some(&v)));
            assert_ne!(a.join().unwrap().is_ok(), b.join().unwrap().is_ok());
        });
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn checks_middle_bytes_even_if_timestamp_and_length_are_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(NAME);
        let mut bytes = vec![b'/'; 8192];
        fs::write(&path, &bytes).unwrap();
        let v = read_script_in(dir.path(), NAME).unwrap().version;
        let stamp = path.metadata().unwrap().modified().unwrap();
        bytes[4096] = b'*';
        fs::write(&path, &bytes).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        assert!(write_script_in(dir.path(), NAME, "new", Some(&v)).is_err());
        assert!(delete_script_in(dir.path(), NAME, &v).is_err());
        assert_eq!(fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn updates_round_trip_bom_and_line_endings() {
        let dir = tempfile::tempdir().unwrap();
        for label in [
            EncodingLabel::Utf8,
            EncodingLabel::Utf8Bom,
            EncodingLabel::Utf16Le,
            EncodingLabel::Utf16Be,
            EncodingLabel::Gbk,
        ] {
            let a="// 中文脚本内容，用于验证保留原有编码和换行。\r\nfunction onLine(l) { return l; }\r\n";
            let b = a.replace("return l;", "return '保留';");
            let path = dir.path().join(NAME);
            fs::write(&path, encode_all(label, a).bytes).unwrap();
            let file = read_script_in(dir.path(), NAME).unwrap();
            assert_eq!(file.text, a, "{label:?}");
            write_script_in(
                dir.path(),
                NAME,
                &b.replace("\r\n", "\n"),
                Some(&file.version),
            )
            .unwrap();
            assert_eq!(
                fs::read(path).unwrap(),
                encode_all(label, &b).bytes,
                "{label:?}"
            );
        }
    }

    #[test]
    fn reserved_names_oversize_and_lossy_updates_leave_no_partial_files() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["nul.js", "LPT1.js", "CoM9.js", "prn.js", "aux.js", "CON.js"] {
            assert!(write_script_in(dir.path(), name, "a", None).is_err());
        }
        let path = dir.path().join(NAME);
        let text = "a".repeat(MAX_SCRIPT_BYTES as usize);
        let v = write_script_in(dir.path(), NAME, &text, None).unwrap();
        assert!(write_script_in(dir.path(), NAME, &format!("{text}b"), Some(&v)).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        fs::write(&path, b"\xef\xbb\xbf\xff").unwrap();
        let bad = read_script_in(dir.path(), NAME).unwrap();
        assert!(write_script_in(dir.path(), NAME, "updated", Some(&bad.version)).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"\xef\xbb\xbf\xff");
        fs::write(&path, format!("{text}b")).unwrap();
        assert!(read_script_in(dir.path(), NAME).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
