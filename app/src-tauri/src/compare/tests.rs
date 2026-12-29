use super::*;
use rows::Window;
use std::fs;

fn side(docs: &AppDocs, file: Option<&Path>, text: Option<&str>) -> Side {
    let d = if let Some(path) = file {
        DocFile::open_deferred(path, u64::MAX).unwrap()
    } else {
        DocFile::draft("old draft", u64::MAX).unwrap()
    };
    let input = LineInput {
        revision: d.revision(),
        encoding: d.encoding().as_str().to_owned(),
        text: text.map(str::to_owned),
    };
    Side {
        doc_id: docs.insert(d),
        current_disk: false,
        input,
        name: "draft.txt".into(),
        first: 1,
        last: None,
    }
}

fn req(left: Side, right: Side) -> Request {
    Request {
        left,
        right,
        ignore_case: false,
        ignore_space: false,
    }
}
fn make(docs: &AppDocs, request: Request) -> Session {
    let ids = [request.left.doc_id, request.right.doc_id];
    request
        .build(docs, &Arc::new(AtomicBool::new(false)), |_, _| {
            for id in ids {
                assert!(docs.get(id).unwrap().try_lock().is_ok());
            }
        })
        .unwrap()
}
fn page(start: usize, count: usize, compact: bool, block: Option<usize>) -> Window {
    Window {
        session_id: 0,
        start,
        count,
        compact,
        block,
    }
}

#[test]
fn selected_blocks_use_unclipped_records_origin_and_insertion_points() {
    let docs = AppDocs::default();
    let long = format!("{}差异末尾\n", "🚗".repeat(10_000));
    let mut left = side(&docs, None, Some("old\nsame\nend\nold tail"));
    let mut right = side(&docs, None, Some(&format!("{long}same\nnew line\nend\n")));
    left.first = 120;
    right.first = 6;
    let s = make(&docs, req(left, right));
    let blocks = s.blocks(&[0, 1, 2]).unwrap();
    assert_eq!(blocks[0].left.text, "old\n");
    assert_eq!(blocks[0].right.text, long);
    assert_eq!((blocks[1].left.line, blocks[1].left.count), (122, 0));
    assert_eq!((blocks[1].right.line, blocks[1].right.count), (8, 1));
    assert_eq!(blocks[2].left.text, "old tail");
    assert_eq!(blocks[2].right.line, 10);
    assert_eq!(blocks[2].right.text, "");
    for invalid in [&[][..], &[1, 0], &[0, 0], &[3], &vec![0; 10_001]] {
        assert!(s.blocks(invalid).is_err());
    }
    assert_eq!(s.blocks(&[0, 2]).unwrap().len(), 2);
}

#[test]
fn refuses_oversized_merges_before_transferring_the_full_text() {
    let docs = AppDocs::default();
    let text = "x".repeat(crate::export_file::MAX_TEXT / 2);
    let s = make(
        &docs,
        req(
            side(&docs, None, Some(&text)),
            side(&docs, None, Some(&format!("{text}!"))),
        ),
    );
    assert!(s.blocks(&[0]).unwrap_err().message.contains("16 MiB"));
}

#[test]
fn unindexed_disk_and_editor_slices_keep_independent_original_line_numbers() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("source.txt");
    fs::write(&path, "a\nb\nOne\nsame\n随🚗改了\n同\nlast\nextra\n").unwrap();
    let docs = AppDocs::default();
    let mut left = side(&docs, Some(&path), None);
    left.first = 3;
    left.last = Some(7);
    let mut right = side(&docs, None, Some("one\nnew\nsame\n随🚗好了\n同\nlast"));
    right.first = 50;
    let mut request = req(left, right);
    request.ignore_case = true;
    let session = make(&docs, request);
    let s = session.summary(12);
    assert_eq!(
        (
            s.left_lines,
            s.right_lines,
            s.rows,
            s.blocks,
            s.changed_rows,
            s.ignored
        ),
        (5, 6, 6, 3, 3, 1)
    );
    let rows = session.page(page(0, 16, false, None)).unwrap().rows;
    assert!(rows[0].ignored);
    assert_eq!(rows[0].before, 0);
    assert_eq!(rows[0].left.as_ref().unwrap().line, 3);
    assert_eq!(rows[0].right.as_ref().unwrap().line, 50);
    assert!(rows[1].left.is_none());
    assert_eq!(rows[1].right.as_ref().unwrap().line, 51);
    assert_eq!(rows[2].before, 1);
    assert_eq!(rows[3].left.as_ref().unwrap().column, 4);
    assert_eq!(rows[3].right.as_ref().unwrap().mark, Some((3, 4)));
    assert!(rows[5].left.as_ref().unwrap().newline);
    assert!(!rows[5].right.as_ref().unwrap().newline);
    let compact = session.page(page(0, 3, true, Some(1))).unwrap();
    assert_eq!(compact.anchor, Some(1));
    assert_eq!(compact.rows.len(), 3);
    assert!(compact.rows.iter().all(|row| row.first));
    assert_eq!(compact.rows[1].left.as_ref().unwrap().line, 5);
    let last = session.page(page(0, 2, false, Some(2))).unwrap();
    assert_eq!((last.start, last.anchor), (4, Some(5)));
    for bad in [
        page(7, 3, false, None),
        page(0, 0, true, None),
        page(0, 193, true, None),
        page(0, 20, false, Some(3)),
    ] {
        assert!(session.page(bad).is_err());
    }
}

#[test]
fn excerpts_center_on_multibyte_edits_and_compact_rows_align_with_padding() {
    let docs = AppDocs::default();
    let prefix = "🚗长".repeat(4000);
    let suffix = "尾".repeat(1234);
    let left = format!("x\n{prefix}🙃{suffix}\nX\nY\nz\n");
    let right = format!("x\n{prefix}🙂{suffix}\nz\nnew\n");
    let s = make(
        &docs,
        req(
            side(&docs, None, Some(&left)),
            side(&docs, None, Some(&right)),
        ),
    );
    let rows = s.page(page(0, 10, true, None)).unwrap().rows;
    assert_eq!(rows.len(), 4);
    let first = rows[0].left.as_ref().unwrap();
    assert_eq!(first.column, 12001);
    assert!(first.clipped_start && first.clipped_end && first.text.len() <= 2048);
    assert!(first.text.contains('🙃'));
    let (from, to) = first.mark.unwrap();
    assert_eq!(to - from, 2);
    assert_eq!(
        from,
        first
            .text
            .split_once('🙃')
            .unwrap()
            .0
            .encode_utf16()
            .count()
    );
    assert!(rows[1].right.is_none() && !rows[1].first);
    assert!(rows[2].right.is_none() && !rows[2].first);
    assert!(rows[3].left.is_none() && rows[3].first);
    assert_eq!(rows[3].block, Some(1));
}

#[test]
fn output_preserves_open_sources_settings_and_prior_files_after_stop_or_rotation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a.txt");
    let other = dir.path().join("b.txt");
    let settings = dir.path().join("conf.toml");
    let target = dir.path().join("a.diff");
    let alias = dir.path().join("alias.diff");
    for p in [&path, &other, &settings, &target] {
        fs::write(p, "original\n").unwrap();
    }
    fs::hard_link(&other, &alias).unwrap();
    let docs = AppDocs::default();
    let session = make(
        &docs,
        req(
            side(&docs, Some(&path), None),
            side(&docs, Some(&other), Some("draft\n")),
        ),
    );
    let export =
        |to: Option<&Path>, stop| session.output(&docs, &settings, to, 3, &AtomicBool::new(stop));
    for p in [&path, &other, &settings, &alias] {
        assert!(export(Some(p), false).is_err());
        assert_eq!(fs::read_to_string(p).unwrap(), "original\n");
    }
    assert!(export(Some(&target), true).is_err());
    assert_eq!(fs::read_to_string(&target).unwrap(), "original\n");
    let text = export(None, false).unwrap().unwrap();
    assert_eq!(
        text,
        "--- a/a.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-original\n+draft\n"
    );
    assert!(export(Some(&target), false).unwrap().is_none());
    assert_eq!(fs::read_to_string(&target).unwrap(), text);
    fs::write(&path, "rotated\n").unwrap();
    assert!(export(Some(&target), false).is_err());
    assert_eq!(fs::read_to_string(&target).unwrap(), text);
}

#[test]
fn newer_session_wins_and_closing_either_owner_releases_stale_results() {
    let docs = AppDocs::default();
    let build = || {
        make(
            &docs,
            req(side(&docs, None, Some("A")), side(&docs, None, Some("B"))),
        )
    };
    let sessions = Sessions::default();
    let a = build();
    let b = build();
    let ids = [b.sources[0].id, b.sources[1].id];
    sessions.begin(0, [0, 1], a.closed.clone()).unwrap();
    sessions.begin(1, ids, b.closed.clone()).unwrap();
    assert!(a.closed.load(Ordering::Relaxed));
    assert!(sessions.insert(0, a).is_err());
    sessions.insert(1, b).unwrap();
    sessions.remove(|s| s.id == 0);
    let current = sessions.get(1).unwrap();
    current.check(&docs, true).unwrap();
    docs.get(ids[0])
        .unwrap()
        .lock()
        .unwrap()
        .set_encoding(EncodingLabel::Gbk)
        .unwrap();
    assert!(current.check(&docs, false).is_err());
    sessions.remove_doc(ids[1]);
    assert!(sessions.get(1).is_err());
    assert!(current.closed.load(Ordering::Relaxed));
}

#[test]
fn abort_while_scanning_or_before_alignment_never_returns_a_partial_diff() {
    let docs = AppDocs::default();
    for stage in ["left", "right", "align"] {
        let cancel = Arc::new(AtomicBool::new(false));
        let req = req(
            side(&docs, None, Some(&"x\n".repeat(30000))),
            side(&docs, None, Some("y\n")),
        );
        assert!(req
            .build(&docs, &cancel, |s, _| {
                if s == stage {
                    cancel.store(true, Ordering::Relaxed)
                }
            })
            .is_err());
    }
    let mut no_text = side(&docs, None, None);
    no_text.first = 2;
    assert!(req(no_text, side(&docs, None, Some("")))
        .build(&docs, &Arc::new(AtomicBool::new(false)), |_, _| {})
        .is_err());
}

fn current_side(editor: &Side) -> Side {
    Side {
        doc_id: editor.doc_id,
        input: LineInput {
            revision: editor.input.revision,
            encoding: editor.input.encoding.clone(),
            text: None,
        },
        current_disk: true,
        name: editor.name.clone(),
        first: editor.first,
        last: editor.last,
    }
}

#[test]
fn current_disk_is_reviewed_without_advancing_the_editors_save_baseline() {
    use lumelog_core::doc::{save_text, EolStyle, OverwritePolicy, SaveOptions};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("device.txt");
    fs::write(&path, "base\nsame\n").unwrap();
    let docs = AppDocs::default();
    let editor = side(&docs, Some(&path), Some("mine\nsame\n"));
    let owner = docs.get(editor.doc_id).unwrap();
    let original = editor.input.revision;
    let old = dir.path().join("old");
    fs::rename(&path, &old).unwrap();
    fs::write(&path, "theirs\r\nsame\r\n").unwrap();
    let s = make(&docs, req(current_side(&editor), editor));
    let change = s.blocks(&[0]).unwrap();
    assert_eq!(change[0].left.text, "theirs\n");
    assert_eq!(change[0].right.text, "mine\n");
    let mut d = owner.lock().unwrap();
    assert_eq!(d.revision(), original);
    let options = SaveOptions {
        path: None,
        encoding: d.encoding(),
        eol: EolStyle::Lf,
        overwrite_policy: OverwritePolicy::SafetyConfirm,
    };
    let meta = d.disk_meta();
    assert!(matches!(
        save_text(&mut d, "merged", &options, meta),
        Err(CoreError::Conflict { .. })
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "theirs\r\nsame\r\n");
    assert_eq!(fs::read_to_string(&old).unwrap(), "base\nsame\n");
}

#[test]
fn changes_through_a_hard_link_with_same_size_and_mtime_block_review_and_export() {
    use std::io::{Seek, Write};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("input.txt");
    let alias = dir.path().join("alias");
    let out = dir.path().join("old.diff");
    fs::write(&path, "base\n").unwrap();
    fs::hard_link(&path, &alias).unwrap();
    fs::write(&out, "old").unwrap();
    let docs = AppDocs::default();
    let mut editor = side(&docs, Some(&path), Some("mine\n"));
    editor.first = 2;
    editor.last = Some(2);
    let text = format!("{}\nabc\n{}\n", "a".repeat(800), "b".repeat(800));
    fs::write(&alias, text).unwrap();
    let disk = current_side(&editor);
    let s = make(&docs, req(editor, disk));
    let blocks = s.blocks(&[0]).unwrap();
    assert_eq!(blocks[0].right.line, 2);
    assert_eq!(blocks[0].right.text, "abc\n");
    s.check(&docs, true).unwrap();
    let time = fs::metadata(&path).unwrap().modified().unwrap();
    let mut f = fs::OpenOptions::new().write(true).open(&alias).unwrap();
    f.seek(io::SeekFrom::Start(802)).unwrap();
    f.write_all(b"X").unwrap();
    f.set_modified(time).unwrap();
    drop(f);
    assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), time);
    s.check(&docs, false).unwrap();
    assert!(s.check(&docs, true).is_err());
    assert!(s
        .output(
            &docs,
            &dir.path().join("config"),
            Some(&out),
            3,
            &AtomicBool::new(false)
        )
        .is_err());
    assert_eq!(fs::read_to_string(out).unwrap(), "old");
}

#[test]
fn current_disk_respects_selected_encoding_and_rejects_invalid_or_conflicting_bom() {
    use lumelog_core::encoding::encode_all;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("encoded");
    let docs = AppDocs::default();
    for label in [
        EncodingLabel::Gbk,
        EncodingLabel::Utf16Le,
        EncodingLabel::Utf16Be,
        EncodingLabel::Utf8,
    ] {
        fs::write(&path, "base").unwrap();
        let mut editor = side(&docs, Some(&path), Some("我的\n"));
        docs.get(editor.doc_id)
            .unwrap()
            .lock()
            .unwrap()
            .set_encoding(label)
            .unwrap();
        editor.input.encoding = label.as_str().to_owned();
        let file_label = if label == EncodingLabel::Utf8 {
            EncodingLabel::Utf8Bom
        } else {
            label
        };
        fs::write(&path, encode_all(file_label, "磁盘\r\n").bytes).unwrap();
        let session = make(&docs, req(current_side(&editor), editor));
        assert_eq!(session.blocks(&[0]).unwrap()[0].left.text, "磁盘\n");
    }
    fs::write(&path, "UTF8").unwrap();
    let editor = side(&docs, Some(&path), Some("mine"));
    for (bytes, message) in [
        (vec![0xff, 0xfe, 0x61, 0], "BOM"),
        (vec![0xff, 0x61], "无效编码"),
    ] {
        fs::write(&path, bytes).unwrap();
        let e = current_side(&editor)
            .read(&docs, &Arc::new(AtomicBool::new(false)), |_| {})
            .err()
            .unwrap();
        assert!(e.message.contains(message), "{}", e.message);
    }
}

#[test]
fn current_disk_rejects_drafts_supplied_text_cancellation_and_stale_owners() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("device.txt");
    fs::write(&path, "base").unwrap();
    let docs = AppDocs::default();
    let editor = side(&docs, Some(&path), Some("pending"));
    let read = |side: Side, stop| side.read(&docs, &Arc::new(AtomicBool::new(stop)), |_| {});
    assert!(read(current_side(&side(&docs, None, Some("draft"))), false).is_err());
    let mut mixed = current_side(&editor);
    mixed.input.text = Some("wrong".into());
    assert!(read(mixed, false).is_err());
    assert!(read(current_side(&editor), true).is_err());
    let mut old = current_side(&editor);
    old.input.revision += 1;
    assert!(read(old, false).is_err());
    let owner = docs.get(editor.doc_id).unwrap();
    let s = make(&docs, req(current_side(&editor), editor));
    fs::remove_file(&path).unwrap();
    assert!(s.check(&docs, true).is_err());
    fs::write(&path, "base").unwrap();
    assert!(s.check(&docs, true).is_err());
    owner
        .lock()
        .unwrap()
        .set_encoding(EncodingLabel::Gbk)
        .unwrap();
    assert!(s.check(&docs, false).is_err());
}
