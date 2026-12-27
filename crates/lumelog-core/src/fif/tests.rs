use super::*;
use std::fs;

fn write(path: &Path, bytes: &[u8]) {
    if let Some(p) = path.parent() {
        fs::create_dir_all(p).unwrap();
    }
    fs::write(path, bytes).unwrap();
}

#[test]
fn literal_and_case_modes_over_mixed_encodings() {
    let dir = std::env::temp_dir().join(format!("fif-mixed-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    write(&dir.join("a.log"), b"start\nCAN tx id=1\nend\n");
    // GBK sample big enough for chardetng to call GBK plausible (a 13-byte
    // file reads as 1252/UTF-8 noise). Encoded via encoding_rs, not hand-
    // assembled bytes.
    let (gbk_bytes, _, _) = encoding_rs::GBK.encode(
        "时间 出错 报警 id=7\n重复 数据 报警 路径\n更多 信息 报警 记录\n数据 报警 时间 记录\n",
    );
    write(&dir.join("gbk.log"), &gbk_bytes);
    write(&dir.join(".hide").join("x.log"), b"CAN tx hidden\n");
    write(&dir.join(".gitless.log"), b"CAN tx in dotfile\n");

    // Case-sensitive literal misses; insensitive hits.
    let cs = FifMatcher::build("can tx", "literal", true).unwrap();
    let stats = scan_dir(&dir, &cs, 10_000, 1 << 20, &mut |_| {}, &|| false);
    assert_eq!(stats.hits, 0);
    let ci = FifMatcher::build("can tx", "literal", false).unwrap();
    let mut hits: Vec<FifHit> = Vec::new();
    let stats = scan_dir(&dir, &ci, 10_000, 1 << 20, &mut |b| hits.extend(b), &|| {
        false
    });
    // a.log + .gitless.log (dot FILES are scanned; dot DIRS are skipped)
    assert_eq!(stats.hits, 2);
    assert!(hits.iter().all(|h| !h.path.contains('\\')));

    // GBK content matches after decode (literal "报警").
    let gbk = FifMatcher::build("报警", "literal", true).unwrap();
    let mut ghits: Vec<FifHit> = Vec::new();
    scan_dir(
        &dir,
        &gbk,
        10_000,
        1 << 20,
        &mut |b| ghits.extend(b),
        &|| false,
    );
    assert_eq!(ghits.len(), 4, "all four GBK lines contain 报警");
    assert!(ghits[0].path.starts_with("gbk.log"));
    assert!(ghits[0].text.contains("id=7"));
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn regex_mode_and_truncation() {
    let dir = std::env::temp_dir().join(format!("fif-re-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let mut big = String::new();
    for i in 0..300 {
        big.push_str(&format!("row {i} val={i}\n"));
    }
    write(&dir.join("big.log"), big.as_bytes());
    let re = FifMatcher::build("val=\\d+", "regex", true).unwrap();
    let stats = scan_dir(&dir, &re, 10, 1 << 20, &mut |_| {}, &|| false);
    assert_eq!(stats.hits, 10);
    assert!(stats.truncated);

    assert!(FifMatcher::build("([", "regex", true).is_err());
    assert!(FifMatcher::build("", "literal", true).is_err());
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn unicode_long_line_truncates_at_char_boundary() {
    let dir = std::env::temp_dir().join(format!("fif-utf8-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    // 167 x "中" is 501 bytes, so byte 500 falls inside the last char;
    // "LogLume" makes the line a hit before truncation.
    let line = format!("{}LogLume", "中".repeat(167));
    write(&dir.join("cn.log"), line.as_bytes());
    let m = FifMatcher::build("LogLume", "literal", true).unwrap();
    let mut hits: Vec<FifHit> = Vec::new();
    let stats = scan_dir(&dir, &m, 10_000, 1 << 20, &mut |b| hits.extend(b), &|| {
        false
    });
    assert_eq!(stats.hits, 1);
    assert_eq!(hits.len(), 1);
    let hit = &hits[0];
    assert!(hit.text.len() <= 500 && hit.text.starts_with('…') && hit.text.ends_with("LogLume"));
    assert_eq!((hit.column, hit.length), (168, 7));
    assert_eq!(mark(hit), "LogLume");
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn skips_oversize_files_dot_dirs_and_respects_cancel() {
    let dir = std::env::temp_dir().join(format!("fif-skip-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    write(&dir.join("small.log"), b"needle\n");
    write(&dir.join("huge.log"), &[b'x'; 100]);
    write(&dir.join("target").join("in.log"), b"needle\n");
    let m = FifMatcher::build("needle", "literal", true).unwrap();
    let stats = scan_dir(&dir, &m, 10_000, 50, &mut |_| {}, &|| false);
    assert_eq!(stats.hits, 1); // only small.log; huge skipped, target dir skipped
    assert_eq!(stats.skipped, 1);

    let stats = scan_dir(&dir, &m, 10_000, 50, &mut |_| {}, &|| true);
    assert_eq!(stats.hits, 0, "cancelled before any file");
    fs::remove_dir_all(&dir).ok();
}

fn mark(hit: &FifHit) -> String {
    let text: Vec<_> = hit.text.encode_utf16().collect();
    String::from_utf16(&text[hit.mark[0]..hit.mark[1]]).unwrap()
}

fn run(root: &Path, matcher: &FifMatcher, opts: &Options) -> (FifStats, Vec<FifHit>) {
    let mut hits = vec![];
    let stats = scan(
        root,
        matcher,
        opts,
        |e| {
            if let Event::Hit(h) = e {
                hits.push(h);
            }
            Ok(())
        },
        || false,
    )
    .unwrap();
    (stats, hits)
}

#[test]
fn nested_matches_use_real_paths_and_masks_without_counting_binary_as_text() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let folder = dir.join("工位 A");
    let good = folder.join("CAN01.LOG");
    let utf16 =
        encoding::encode_all(EncodingLabel::Utf16Be, "上车\r\n🚗 错误-DTC 错误-DTC\r\n").bytes;
    write(&good, &utf16);
    write(&folder.join("DTC_备份.log"), &utf16);
    write(&dir.join("other.txt"), &utf16);
    write(&dir.join("ignore").join("bad.log"), &utf16);
    write(&dir.join(".data").join("hidden.log"), &utf16);
    write(&dir.join("bytes.log"), b"PK\x03\x04\0\0\x01 error-DTC");
    let matcher = FifMatcher::with_words("DTC", "literal", false, true).unwrap();
    let mut opts = Options {
        masks: Masks::new(&["*.log".into()], &["ignore;*_备份.*".into()]).unwrap(),
        ..Options::default()
    };
    let (stats, hits) = run(dir, &matcher, &opts);
    assert_eq!(
        (
            stats.files,
            stats.skipped,
            stats.binary,
            stats.hits,
            stats.matched_files
        ),
        (1, 1, 1, 1, 1)
    );
    assert_eq!(stats.bytes, utf16.len() as u64);
    let hit = &hits[0];
    assert_eq!((hit.line, hit.column, hit.length), (2, 7, 3));
    assert_eq!(hit.path, "工位 A/CAN01.LOG");
    assert_eq!(fs::read(&hit.absolute).unwrap(), utf16);
    assert!(Path::new(&hit.absolute).is_absolute());
    assert_eq!(mark(hit), "DTC");
    assert_eq!(hit.encoding, EncodingLabel::Utf16Be);
    opts.hidden_dirs = true;
    assert_eq!(run(dir, &matcher, &opts).0.hits, 2);
    opts.recursive = false;
    assert_eq!(run(dir, &matcher, &opts).0.hits, 0);
    #[cfg(windows)]
    {
        let junction = dir.join("loop");
        if std::os::windows::fs::symlink_dir(dir, &junction).is_ok() {
            opts.recursive = true;
            assert_eq!(run(dir, &matcher, &opts).0.hits, 2);
            fs::remove_dir(junction).unwrap();
        }
    }
}

#[test]
fn match_cap_is_exact_and_count_only_mode_emits_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let pattern = FifMatcher::build("ok$", "regex", true).unwrap();
    let path = temp.path().join("sample");
    fs::write(&path, "ok\r\nok\nokay\n").unwrap();
    let mut opts = Options {
        max_hits: 2,
        ..Options::default()
    };
    let (s, hits) = run(temp.path(), &pattern, &opts);
    assert!(!s.truncated);
    assert_eq!(s.hits, 2);
    assert_eq!(hits[0].text, "ok");
    fs::write(&path, "ok\nok\nok\n").unwrap();
    let (s, hits) = run(temp.path(), &pattern, &opts);
    assert!(s.truncated);
    assert_eq!(hits.len(), 2);
    opts.max_hits = 0;
    let (s, hits) = run(temp.path(), &pattern, &opts);
    assert_eq!(s.hits, 3);
    assert!(hits.is_empty() && !s.truncated);
    let empty = FifMatcher::build("^$", "regex", true).unwrap();
    fs::write(&path, "ok\n\r\n").unwrap();
    assert_eq!(
        run(temp.path(), &empty, &opts).0.hits,
        1,
        "no phantom line after a terminal LF"
    );
}

#[test]
fn cancellation_inside_one_large_file_and_a_failed_sink_both_stop_immediately() {
    use std::cell::Cell;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("only.log");
    fs::write(&path, "🚗a\n".repeat(450_000)).unwrap();
    let stop = Cell::new(false);
    let matcher = FifMatcher::build("nothing", "literal", true).unwrap();
    let s = scan(
        temp.path(),
        &matcher,
        &Options::default(),
        |e| {
            if let Event::Progress { stats, .. } = e {
                stop.set(stats.bytes > 1_000_000);
            }
            Ok(())
        },
        || stop.get(),
    )
    .unwrap();
    assert!(s.cancelled && s.files == 1 && s.bytes < fs::metadata(&path).unwrap().len());
    let matcher = FifMatcher::build("a", "literal", true).unwrap();
    let result = scan(
        temp.path(),
        &matcher,
        &Options::default(),
        |e| {
            if matches!(e, Event::Hit(_)) {
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed").into());
            }
            Ok(())
        },
        || false,
    );
    assert!(matches!(result, Err(CoreError::Io(e)) if e.kind() == io::ErrorKind::BrokenPipe));
}

#[test]
fn precise_long_record_location_beyond_a_split_multibyte_boundary() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("large.log");
    let line = format!("{}\u{1F697} 斑马FAULT-07 正常", "测".repeat(350_000));
    for label in [
        EncodingLabel::Utf8Bom,
        EncodingLabel::Utf16Le,
        EncodingLabel::Utf16Be,
        EncodingLabel::Gb18030,
    ] {
        let text = format!("first\r\n{line}\nthird");
        let enc = encoding::encode_all(label, &text);
        assert_eq!(enc.replace_count, 0);
        fs::write(&path, &enc.bytes).unwrap();
        let opts = Options {
            encoding: Some(label),
            ..Options::default()
        };
        for (pattern, mode) in [("斑马fault-07", "literal"), (r"斑马FAULT-\d+", "regex")] {
            let matcher = FifMatcher::build(pattern, mode, false).unwrap();
            let (stats, hits) = run(dir.path(), &matcher, &opts);
            assert_eq!(stats.hits, 1, "{label:?} {mode}");
            assert_eq!(
                (hits[0].line, hits[0].column, hits[0].length),
                (2, 350_004, 10)
            );
            assert_eq!(mark(&hits[0]), "斑马FAULT-07");
            assert_eq!(stats.bytes, enc.bytes.len() as u64);
        }
    }
}

#[test]
fn explicit_utf16_keeps_binary_signatures_out_of_text_search() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("image"), b"\x89PNG\r\n\x1a\nD\0T\0C\0").unwrap();
    fs::write(dir.path().join("test"), b"D\0T\0C\0").unwrap();
    let matcher = FifMatcher::build("DTC", "literal", true).unwrap();
    let opts = Options {
        encoding: Some(EncodingLabel::Utf16Le),
        ..Options::default()
    };
    let (s, hits) = run(dir.path(), &matcher, &opts);
    assert_eq!((s.hits, s.binary, s.files), (1, 1, 1));
    assert_eq!(hits[0].path, "test");
}

#[test]
fn malformed_decoding_is_distinct_from_literal_replacement_characters_on_split_lines() {
    let dir = tempfile::tempdir().unwrap();
    let text = format!("{}�DTC\n", "x".repeat(310_000));
    fs::write(dir.path().join("literal"), &text).unwrap();
    let mut invalid = text.into_bytes();
    invalid.push(0xff);
    invalid.extend_from_slice(&vec![b'x'; 320_000]);
    fs::write(dir.path().join("invalid"), invalid).unwrap();
    let matcher = FifMatcher::build("DTC", "literal", true).unwrap();
    let (s, _) = run(dir.path(), &matcher, &Options::default());
    assert_eq!((s.hits, s.invalid_files), (2, 1));
}
