use super::*;
use crate::doc::DocFile;
use crate::encoding::{encode_all, EncodingLabel::*};
use std::io::Write;
use tempfile::NamedTempFile;

fn snapshot(label: EncodingLabel, bytes: &[u8]) -> (NamedTempFile, ReadSnapshot) {
    let mut file = NamedTempFile::new().unwrap();
    file.write_all(bytes).unwrap();
    let doc = DocFile::open_with_encoding(file.path(), u64::MAX, label).unwrap();
    (file, doc.read_snapshot().unwrap())
}

fn literal(s: &str) -> FindPattern {
    FindPattern::new(s, false, true, false, None).unwrap()
}

fn pos(line: u64, column: u64, length: u64) -> Position {
    Position {
        line,
        column,
        length,
    }
}

fn compare(label: EncodingLabel, bytes: &[u8], pattern: FindPattern, step: usize) {
    let (_file, source) = snapshot(label, bytes);
    let text = label
        .encoding()
        .decode_without_bom_handling(&bytes[source.bom_len..])
        .0;
    let mut expected = Vec::new();
    for (i, row) in text.split('\n').enumerate() {
        let line = i as u64 + 1;
        if !pattern.includes(line) {
            continue;
        }
        let row = row.strip_suffix('\r').unwrap_or(row);
        for hit in pattern.regex.find_iter(row) {
            expected.push(pos(
                line,
                1 + units(&row[..hit.start()]),
                units(hit.as_str()),
            ));
        }
    }
    let mut prev = FindProgress::default();
    let index = FindIndex::scan(
        source,
        pattern,
        2,
        |p| {
            assert!(
                p.bytes >= prev.bytes && p.bytes <= p.total,
                "{prev:?} {p:?}"
            );
            assert!(p.matches >= prev.matches);
            prev = p;
            true
        },
        step,
        1024 * 1024,
        None,
    )
    .unwrap()
    .unwrap();
    assert_eq!(prev.bytes, bytes.len() as u64);
    assert_eq!(prev.first.as_ref(), expected.iter().find(|p| p.line >= 2));
    assert_eq!(index.len(), expected.len() as u64, "{label:?}, {step}");
    let mut at = 0;
    while at < index.len() {
        let page = index.page(at).unwrap();
        assert_eq!(page.first, at);
        assert!(!page.items.is_empty() && page.items.len() <= PAGE as usize);
        let end = at as usize + page.items.len();
        assert_eq!(
            &page.items,
            &expected[at as usize..end],
            "{label:?}, {step}"
        );
        at = end as u64;
    }
    assert!(index.page(at).is_err());
}

#[test]
fn all_positions_agree_with_whole_lines_at_character_and_match_seams() {
    for (label, symbol) in [
        (Utf8Bom, "🚗"),
        (Utf16Le, "ਊ🚗"),
        (Utf16Be, "ਊ🚗"),
        (Gb18030, "🚗"),
        (Gbk, "中"),
        (Big5, "台"),
        (ShiftJis, "車"),
        (EucJp, "車"),
        (EucKr, "차"),
    ] {
        let needle = format!("A{symbol}END");
        let content = format!(
            "one\r\n{}\r\n\n{}a{needle}\n{needle}\r\n",
            format!("xx{needle}{needle}").repeat(47),
            symbol.repeat(79)
        );
        let data = encode_all(label, &content);
        assert_eq!(data.replace_count, 0);
        for step in [27, 64, 101] {
            compare(label, &data.bytes, literal(&needle), step);
        }
    }
    let bytes = [0x88, 0x62, b'a', 0x88, 0x62, b'B'].repeat(71);
    compare(Big5, &bytes, literal("\u{304}aÊ"), 51);
    compare(
        Utf8,
        &[0xff, 0x80, b'x', b'y', b'\n', b'z'].repeat(109),
        literal("�x"),
        9,
    );
}

#[test]
fn word_boundaries_case_folding_and_dense_nonoverlap_survive_restarts() {
    for step in [29, 38, 43, 92] {
        let text = format!(
            "{}\n{}\n",
            "k Kx K kkk K! k-x ".repeat(41),
            "a".repeat(2307)
        );
        compare(
            Utf8,
            text.as_bytes(),
            FindPattern::new("k", false, false, true, None).unwrap(),
            step,
        );
        compare(Utf8, text.as_bytes(), literal("aaa"), step);
    }
}

#[test]
fn zero_length_matches_and_final_empty_lines_are_real_only_at_eof() {
    for text in ["", "\n", "\r\n🚗\r\n\n", "x\n\nend", "A\r\nB\r\nC\r"] {
        for expr in ["^", "$", "^$", "a*", r"\b"] {
            let data = encode_all(Utf16Be, text);
            compare(
                Utf16Be,
                &data.bytes,
                FindPattern::new(expr, true, true, false, None).unwrap(),
                4,
            );
        }
    }
    let long = format!("one\nX{}Y\r\nend", "🚗abc".repeat(120));
    compare(
        Utf8,
        long.as_bytes(),
        FindPattern::new("^X.+Y$", true, true, false, None).unwrap(),
        19,
    );
}

#[test]
fn filtered_rows_start_direction_and_wrapping_use_source_numbers() {
    let (_file, source) = snapshot(Utf8, b"hit hit\nhit\nmiss\nhit\nhit\nhit");
    let q = FindPattern::new(
        "hit",
        false,
        true,
        false,
        Some(vec![[0, 0], [2, 3], [5, 5]]),
    )
    .unwrap();
    let index = FindIndex::build(source, q, 3, |_| true).unwrap().unwrap();
    assert_eq!(index.len(), 4);
    assert_eq!(index.initial(false), Some(2));
    assert_eq!(index.initial(true), Some(1));
    assert_eq!(
        index.page(3).unwrap().items,
        vec![pos(1, 1, 3), pos(1, 5, 3), pos(4, 1, 3), pos(6, 1, 3)]
    );
    for (start, forward, back) in [(1, 0, 1), (2, 1, 0), (4, 0, 1)] {
        let (_file, source) = snapshot(Utf8, b"a\nb\na");
        let idx = FindIndex::build(source, literal("a"), start, |_| true)
            .unwrap()
            .unwrap();
        assert_eq!(idx.initial(false), Some(forward));
        assert_eq!(idx.initial(true), Some(back));
    }
    let (_file, source) = snapshot(Utf8, b"a\nb\na");
    let pattern = FindPattern::new(".", true, true, false, Some(vec![])).unwrap();
    let idx = FindIndex::build(source, pattern, 1, |_| true)
        .unwrap()
        .unwrap();
    assert!(idx.is_empty());
    assert_eq!(idx.initial(false), None);
    assert_eq!(idx.initial(true), None);
}

#[test]
fn dense_file_retains_only_blocks_and_replays_requested_page() {
    let (_file, source) = snapshot(Utf8, &b"abc ".repeat(225_111));
    let index = FindIndex::build(source, literal("abc"), 1, |_| true)
        .unwrap()
        .unwrap();
    assert_eq!(index.blocks.len(), 2);
    assert_eq!(index.len(), 225_111);
    for n in [0, 11, 128, 132_123, 225_110] {
        let page = index.page(n).unwrap();
        assert_eq!(page.items[(n - page.first) as usize], pos(1, 4 * n + 1, 3));
    }
}

#[test]
fn cancellation_limits_and_stale_files_never_return_incomplete_results() {
    let (mut file, source) = snapshot(Utf8, &vec![b'x'; 60_000]);
    let doc = DocFile::open(file.path(), u64::MAX).unwrap();
    let new = || doc.read_snapshot().unwrap();
    assert!(
        FindIndex::build(source, literal("x"), 1, |p| p.matches < 8192)
            .unwrap()
            .is_none()
    );
    let regex = |rows| FindPattern::new("x+", true, true, false, rows).unwrap();
    assert!(
        FindIndex::scan(new(), regex(None), 1, |p| p.bytes < 2048, 1024, 4096, None)
            .unwrap()
            .is_none()
    );
    assert!(FindIndex::scan(new(), regex(None), 1, |_| true, 1024, 4096, None).is_err());
    assert!(FindIndex::scan(
        new(),
        regex(Some(vec![[1, 5]])),
        1,
        |_| true,
        1024,
        4096,
        None
    )
    .unwrap()
    .unwrap()
    .is_empty());
    let idx = FindIndex::build(new(), literal("x"), 1, |_| true)
        .unwrap()
        .unwrap();
    let result = FindIndex::build(new(), literal("y"), 1, |p| {
        if p.bytes == p.total {
            file.write_all(b"changed").unwrap();
        }
        true
    });
    assert!(result.is_err());
    assert!(idx.page(1).is_err());
    for bad in ["", "\r", "a\nb", "[", &"x".repeat(MAX_PATTERN + 1)] {
        assert!(FindPattern::new(bad, true, true, false, None).is_err());
    }
    for bad in [vec![[1, 0]], vec![[1, 3], [3, 4]], vec![[5, 6], [0, 1]]] {
        assert!(FindPattern::new("a", false, true, false, Some(bad)).is_err());
    }
}

#[test]
fn nearby_positions_match_page_ordinals_before_the_total_is_known() {
    let rows = [[0, 91], [200, 670], [2430, 4952], [4999, 5000]];
    for label in [Utf8Bom, Utf16Le, Utf16Be, Gb18030] {
        let content = "🚗 1234567890 abc HIT | hit\r\n".repeat(5000);
        let bytes = encode_all(label, &content);
        let (file, _) = snapshot(label, &bytes.bytes);
        let doc = DocFile::open_with_encoding(file.path(), u64::MAX, label).unwrap();
        for (start, backwards) in [
            (1, true),
            (1, false),
            (504, true),
            (2900, false),
            (4954, false),
            (5001, true),
        ] {
            let source = doc.read_snapshot().unwrap();
            let re = FindPattern::new(r"hit|^$", true, false, false, Some(rows.to_vec())).unwrap();
            let (initial, hits) = FindWindow::capture(&doc, start, backwards)
                .unwrap()
                .preview(&source, &re)
                .unwrap()
                .unwrap();
            assert!(!hits.is_empty() && hits.len() <= 128);
            let idx = FindIndex::build(source, re, start, |_| true)
                .unwrap()
                .unwrap();
            let ordinal = idx.initial(backwards).unwrap();
            let mut page = idx.page(ordinal).unwrap();
            for (offset, hit) in hits.iter().enumerate() {
                let n = ordinal + offset as u64 - initial as u64;
                if n < page.first || n >= page.first + page.items.len() as u64 {
                    page = idx.page(n).unwrap();
                }
                assert_eq!(
                    *hit,
                    page.items[(n - page.first) as usize],
                    "{label:?} at {start} {backwards}"
                );
            }
        }
    }
}

#[test]
fn nearby_preview_never_reports_false_anchors_in_partial_rows_or_unindexed_data() {
    let (file, source) = snapshot(
        Utf8,
        format!("x\n{}\nlast\n", "a".repeat(150_000)).as_bytes(),
    );
    let doc = DocFile::open(file.path(), u64::MAX).unwrap();
    let pattern = FindPattern::new("a$|^$", true, true, false, None).unwrap();
    for start in [1, 2] {
        let sample = FindWindow::capture(&doc, start, false).unwrap();
        assert!(sample.preview(&source, &pattern).unwrap().is_none());
    }
    let partial = DocFile::open_deferred(file.path(), u64::MAX).unwrap();
    assert!(FindWindow::capture(&partial, 1, true).is_none());
    assert!(FindWindow::capture(&partial, 3, false).is_none());
    assert!(FindWindow::capture(&partial, 0, false).is_none());
}

#[test]
fn filtered_scans_seek_around_hidden_records_and_do_not_invent_empty_rows_at_gaps() {
    for label in [Utf8Bom, Utf16Be, Utf16Le, Gbk] {
        let text = format!(
            "HIT\n{}\r\nhit\nskip hit\nHIT\n{}\nlast\n",
            "hit ".repeat(50_000),
            " ".repeat(80_000)
        );
        let data = encode_all(label, &text);
        let (file, _) = snapshot(label, &data.bytes);
        let doc = DocFile::open_with_encoding(file.path(), u64::MAX, label).unwrap();
        let pat = FindPattern::new(
            "hit|^$",
            true,
            false,
            false,
            Some(vec![[0, 0], [2, 2], [4, 4], [7, 7]]),
        )
        .unwrap();
        let job = PreparedFind::capture(&doc, pat, 3, false).unwrap();
        let index = job
            .build(|p| {
                assert!(p.bytes <= p.total && p.total < 100);
                true
            })
            .unwrap()
            .unwrap();
        assert_eq!(index.initial(false), Some(1));
        assert_eq!(index.len(), 4);
        assert_eq!(index.blocks.len(), 3);
        for (n, line) in [1, 3, 5, 8].into_iter().enumerate() {
            let result = index.page(n as u64).unwrap();
            assert_eq!(result.items[n - result.first as usize].line, line);
        }
        let none = FindPattern::new(".", true, true, false, Some(vec![])).unwrap();
        let empty = PreparedFind::capture(&doc, none, 1, false)
            .unwrap()
            .build(|p| p.total == 0)
            .unwrap()
            .unwrap();
        assert!(empty.is_empty());
    }
}
