use super::*;
use crate::ai::{read_ai_config, write_ai_config, AiConfig};
use crate::keymap::{read_keymap, set_binding};
use crate::recovery::{read_recovery_enabled, set_recovery_enabled};
use lumelog_core::doc::DocFile;
use tempfile::tempdir;

fn toggle(path: &Path, docs: &AppDocs) -> Result<(), IpcError> {
    update_at(path, docs, |text| {
        Ok((set_recovery_enabled(text, false)?, ()))
    })
}

#[test]
fn refuses_invalid_toml_without_exposing_source_or_replacing_bytes() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("config.toml");
    for text in [
        "[ai]\napi_key = 'example-secret",
        "model = 'a'\nmodel='example-secret'\n",
        "recovery_enabled = { nested = 'example-secret' }",
    ] {
        fs::write(&path, text).unwrap();
        let e = toggle(&path, &AppDocs::default()).unwrap_err();
        assert_eq!(e.code, "invalid_config");
        assert!(e.message.contains(&path.display().to_string()));
        if text.contains('\n') {
            assert!(e.message.contains("第 2 行"), "{}", e.message);
        }
        assert!(!serde_json::to_string(&e)
            .unwrap()
            .contains("example-secret"));
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
    fs::write(&path, [0xff, 0xfe, 88, 0]).unwrap();
    assert!(toggle(&path, &AppDocs::default()).is_err());
    assert_eq!(fs::read(&path).unwrap(), [0xff, 0xfe, 88, 0]);
}

#[test]
fn comments_unknown_keys_inline_tables_bom_and_crlf_survive() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("config.toml");
    let docs = AppDocs::default();
    fs::write(
        &path,
        concat!(
            "\u{feff}# 配置\r\nrecovery_enabled  = true # switch\r\n",
            "keymap = { open = 'Ctrl+O' }\r\n",
            "[ai] # custom\r\nmodel = 'test' # retain\r\n",
            "future = [1, 2]\r\n[theme]\r\nnight = 'dark'",
        ),
    )
    .unwrap();
    toggle(&path, &docs).unwrap();
    update_at(&path, &docs, |text| {
        Ok((set_binding(text, "edit.save", Some("Ctrl+S"))?, ()))
    })
    .unwrap();
    let next = AiConfig {
        model: "test 2".to_owned(),
        ..Default::default()
    };
    update_at(&path, &docs, |text| {
        Ok((write_ai_config(text, &next, false)?, ()))
    })
    .unwrap();
    let stored = fs::read_to_string(&path).unwrap();
    let body = stored.strip_prefix(BOM).unwrap();
    assert!(body.starts_with("# 配置\r\nrecovery_enabled  = false # switch\r\n"));
    assert!(body.contains("keymap = { open = 'Ctrl+O'"));
    assert!(body.contains("[ai] # custom\r\nmodel = \"test 2\" # retain\r\nfuture = [1, 2]"));
    assert!(body.ends_with("[theme]\r\nnight = 'dark'"));
    assert!(!body.replace("\r\n", "").contains('\n'));
    assert_eq!(read_keymap(body)["edit.save"], "Ctrl+S");
    assert_eq!(read_ai_config(body), next);
}

#[test]
fn inline_ai_and_dotted_bindings_roundtrip_and_clear_only_owned_fields() {
    let src = "ai = { enabled = false, custom = 42 }\nkeymap.open = 'Ctrl+O'\n";
    let cfg = AiConfig {
        base_url: "http://localhost:11434".into(),
        api_key: "example-only".into(),
        ..Default::default()
    };
    let saved = write_ai_config(src, &cfg, false).unwrap();
    assert_eq!(read_ai_config(&saved), cfg);
    let saved = set_binding(&saved, "open", Some("Alt+O")).unwrap();
    let next = write_ai_config(&saved, &AiConfig::default(), true).unwrap();
    assert!(!next.contains("example-only") && !next.contains("key_base_url"));
    assert!(next.contains("custom = 42"));
    assert_eq!(read_keymap(&next)["open"], "Alt+O");
    for bad in [
        "ai = [1, 2]",
        "[ai.model]\nx = 1",
        "[ai]\napi_key = { private = 5 }",
    ] {
        assert!(write_ai_config(bad, &cfg, true).is_err());
    }
}

#[test]
fn concurrent_preferences_merge_and_create_missing_parents() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("prefs/config.toml");
    let docs = AppDocs::default();
    let path = &path;
    let docs = &docs;
    std::thread::scope(|scope| {
        for i in 0..10 {
            scope.spawn(move || {
                update_at(path, docs, |text| {
                    Ok((set_binding(text, &format!("key.{i}"), Some("Alt+M"))?, ()))
                })
                .unwrap();
            });
        }
        scope.spawn(|| toggle(path, docs).unwrap());
        scope.spawn(|| {
            let cfg = AiConfig {
                model: "test".to_string(),
                ..Default::default()
            };
            update_at(path, docs, |text| {
                Ok((write_ai_config(text, &cfg, false)?, ()))
            })
            .unwrap();
        });
    });
    let text = fs::read_to_string(path).unwrap();
    assert_eq!(read_keymap(&text).len(), 10);
    assert_eq!(read_ai_config(&text).model, "test");
    assert!(!read_recovery_enabled(&text));
}

#[test]
fn catches_middle_only_edits_deletions_and_empty_file_creation() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("config.toml");
    let docs = AppDocs::default();
    let orig = format!("#{}\nvalue='a'\n#{}\n", "x".repeat(650), "y".repeat(650));
    let external = orig.replace("'a'", "'b'");
    fs::write(&path, orig).unwrap();
    let modified = path.metadata().unwrap().modified().unwrap();
    let result = update_at(&path, &docs, |text| {
        fs::write(&path, &external).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        Ok((set_recovery_enabled(text, false)?, ()))
    });
    assert_eq!(result.unwrap_err().code, "conflict");
    assert_eq!(fs::read_to_string(&path).unwrap(), external);
    for delete in [true, false] {
        let result = update_at(&path, &docs, |text| {
            if delete {
                fs::remove_file(&path).unwrap();
            } else {
                fs::write(&path, "").unwrap();
            }
            Ok((set_recovery_enabled(text, false)?, ()))
        });
        assert_eq!(result.unwrap_err().code, "conflict");
        assert_eq!(path.exists(), !delete);
    }
    assert_eq!(fs::read(&path).unwrap(), b"");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn open_hard_link_blocks_a_change_and_no_op_does_not_replace() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("config.toml");
    let alias = dir.path().join("review.toml");
    let docs = AppDocs::default();
    let text = "recovery_enabled = true # setting\n";
    fs::write(&path, text).unwrap();
    fs::hard_link(&path, &alias).unwrap();
    let id = docs.insert(DocFile::open(&alias, u64::MAX).unwrap());
    assert_eq!(toggle(&path, &docs).unwrap_err().code, "conflict");
    assert_eq!(fs::read_to_string(&path).unwrap(), text);
    docs.remove(id);
    update_at(&path, &docs, |text| {
        Ok((set_recovery_enabled(text, true)?, ()))
    })
    .unwrap();
    assert!(same_file::is_same_file(&path, &alias).unwrap());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}
