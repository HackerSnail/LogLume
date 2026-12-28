use super::*;
use crate::compare::align;
use proptest::prelude::*;
use std::cell::Cell;
use std::path::Path;

fn lines(src: &str, first: u64) -> Lines {
    let mut data = Lines::new(first);
    for (n, line) in src.split_inclusive('\n').enumerate() {
        data.push(&DecodedLine {
            number: first + n as u64,
            start: 0,
            end: 0,
            text: line.into(),
            invalid: false,
        })
        .unwrap();
    }
    data
}

fn compare(a: &str, b: &str) -> Comparison {
    Comparison::build(lines(a, 1), lines(b, 1), Options::default(), || true).unwrap()
}

fn patch(diff: &Comparison, context: usize) -> String {
    let mut out = vec![];
    diff.unified(
        &mut out,
        Path::new("d/old.txt"),
        Path::new("new.txt"),
        context,
        || true,
    )
    .unwrap();
    String::from_utf8(out).unwrap()
}

fn verify(diff: &Comparison) {
    let (mut x, mut y, mut block) = (0, 0, 0);
    let mut rebuilt = String::new();
    for i in 0..diff.stats().rows {
        let row = diff.row(i).unwrap();
        assert!(row.left.is_some() || row.right.is_some());
        if let Some(c) = row.change {
            let change = diff.changes()[c];
            if i == change.row {
                assert_eq!(c, block);
                assert_eq!((change.left, change.right), (x, y));
                block += 1;
                rebuilt.push_str(diff.right().slice(y, change.new));
            }
            assert!(i - change.row < change.rows());
            if let (Some(a), Some(b)) = (row.left, row.right) {
                assert_eq!(a - change.left, b - change.right);
            }
        } else {
            assert_eq!(diff.left().line(x), diff.right().line(y));
            assert_eq!(row.left, Some(x));
            assert_eq!(row.right, Some(y));
            rebuilt.push_str(diff.left().line(x));
        }
        if let Some(i) = row.left {
            assert_eq!(i, x);
            x += 1;
        }
        if let Some(i) = row.right {
            assert_eq!(i, y);
            y += 1;
        }
    }
    assert_eq!(diff.row(diff.stats().rows), None);
    assert_eq!(rebuilt, diff.right.text);
    assert_eq!(block, diff.changes().len());
    assert_eq!((x, y), (diff.left().len(), diff.right().len()));
    let s = diff.stats();
    assert_eq!(s.unchanged + s.modified + s.deleted, x);
    assert_eq!(s.unchanged + s.modified + s.inserted, y);
}

fn lcs(a: &[u8], b: &[u8]) -> usize {
    let mut row = vec![0; b.len() + 1];
    for x in a {
        let mut prev = 0;
        for (j, y) in b.iter().enumerate() {
            let n = if x == y {
                prev + 1
            } else {
                row[j].max(row[j + 1])
            };
            prev = std::mem::replace(&mut row[j + 1], n);
        }
    }
    row[b.len()]
}

proptest! {
    #[test]
    fn small_repeated_inputs_match_an_independent_optimum(
        a in prop::collection::vec(0u8..5,0..70), b in prop::collection::vec(0u8..5,0..70)
    ) {
        let format = |v: &[u8]| v.iter().map(|x| format!("{x}\n")).collect::<String>();
        let diff = compare(&format(&a), &format(&b));
        verify(&diff);
        prop_assert!(!diff.stats().coarse);
        prop_assert_eq!(diff.stats().unchanged, lcs(&a, &b));
    }
}

#[test]
fn aligns_a_middle_insertion_and_preserves_final_terminators() {
    let d = compare("a\r\nc\nz", "a\nb\nc\nz\n");
    verify(&d);
    assert_eq!(
        (d.stats.modified, d.stats.inserted, d.stats.deleted),
        (1, 1, 0)
    );
    assert_eq!(d.row(1).unwrap().left, None);
    assert_eq!(d.row(2).unwrap().right, Some(2));
    assert_eq!(patch(&d,3),"--- a/old.txt\n+++ b/new.txt\n@@ -1,3 +1,4 @@\n a\n+b\n c\n-z\n\\ No newline at end of file\n+z\n");
    assert_eq!(patch(&d,0),"--- a/old.txt\n+++ b/new.txt\n@@ -1,0 +2 @@\n+b\n@@ -3 +4 @@\n-z\n\\ No newline at end of file\n+z\n");
}

#[test]
fn adjacent_deletion_and_final_newline_keep_the_same_last_line_paired() {
    for (a, b) in [("old\nend", "end\n"), ("end\n", "old\nend")] {
        let d = compare(a, b);
        verify(&d);
        assert_eq!(d.changes().len(), 2);
        let row = d.row(1).unwrap();
        assert_eq!(d.left().line(row.left.unwrap()).trim_end(), "end");
        assert_eq!(d.right().line(row.right.unwrap()).trim_end(), "end");
        assert_eq!(patch(&d, 0).matches("@@ -").count(), 1);
    }
}

#[test]
fn context_hunks_merge_only_when_touching() {
    let d = compare("a\n1\n2\nb\n3\n4\n5\nc\n", "A\n1\n2\nB\n3\n4\n5\nC\n");
    assert_eq!(patch(&d,1),"--- a/old.txt\n+++ b/new.txt\n@@ -1,5 +1,5 @@\n-a\n+A\n 1\n 2\n-b\n+B\n 3\n@@ -7,2 +7,2 @@\n 5\n-c\n+C\n");
    assert_eq!(patch(&d, usize::MAX).matches("@@ -").count(), 1);
}

#[test]
fn empty_inputs_blank_lines_and_headers() {
    assert_eq!(patch(&compare("", ""), 3), "");
    assert_eq!(
        patch(&compare("", "\n"), 3),
        "--- a/old.txt\n+++ b/new.txt\n@@ -0,0 +1 @@\n+\n"
    );
    assert_eq!(
        patch(&compare("中文", ""), 3),
        "--- a/old.txt\n+++ b/new.txt\n@@ -1 +0,0 @@\n-中文\n\\ No newline at end of file\n"
    );
    let mut out = vec![];
    compare("x", "y")
        .unified(
            &mut out,
            Path::new("dir/test\t\n+++ xx"),
            Path::new("dir/h"),
            3,
            || true,
        )
        .unwrap();
    assert!(String::from_utf8(out)
        .unwrap()
        .starts_with("--- a/test__+++ xx\n+++ b/h\n"));
}

#[test]
fn normalization_respects_field_boundaries_and_uses_left_context() {
    let d = Comparison::build(
        lines("  Ä\tB \r\n1 2\nEND", 41),
        lines("ä  b\n12\nend\n", 131),
        Options {
            ignore_case: true,
            ignore_space: true,
        },
        || true,
    )
    .unwrap();
    assert_eq!(d.stats.ignored, 1);
    assert_eq!(d.stats.modified, 2);
    assert_eq!(patch(&d,1),"--- a/old.txt\n+++ b/new.txt\n@@ -41,3 +131,3 @@\n   Ä\tB \n-1 2\n-END\n\\ No newline at end of file\n+12\n+end\n");
}

#[test]
fn large_distance_splits_at_increasing_anchors_or_marks_a_coarse_gap() {
    let large = |s| {
        (0..12_000)
            .map(|i| {
                if i % 3 == 0 {
                    format!("key {i}\n")
                } else {
                    format!("{s}\n")
                }
            })
            .collect::<String>()
    };
    let d = compare(&large("a"), &large("b"));
    assert_eq!(d.stats.unchanged, 4000);
    assert_eq!(d.changes.len(), 4000);
    assert!(!d.stats.coarse);
    verify(&d);
    let d = compare(
        &("x\n".repeat(3000) + "y\ny\n"),
        &("y\n".repeat(3000) + "x\nx\n"),
    );
    assert!(d.stats.coarse);
    verify(&d);
    let d = compare(&"x\n".repeat(3000), &"z\n".repeat(3001));
    assert!(!d.stats.coarse);
    verify(&d);
}

#[test]
fn stop_during_index_search_or_export_is_an_error() {
    let n = Cell::new(0);
    let run = || {
        n.set(n.get() + 1);
        n.get() < 5
    };
    let d = Comparison::build(
        lines(&"a\n".repeat(5000), 1),
        lines("b\n", 1),
        Options::default(),
        run,
    );
    assert!(matches!(d,Err(CoreError::Io(e)) if e.kind()==io::ErrorKind::Interrupted));
    let mut out = Vec::new();
    n.set(0);
    assert!(compare("a\nb\n", "A\nB\n")
        .unified(&mut out, Path::new("x"), Path::new("y"), 0, run)
        .is_err());
    n.set(0);
    assert!(align::changes(
        &lines("x\na\nb\n", 1),
        &lines("a\nx\nc\n", 1),
        Options::default(),
        &run
    )
    .is_err());
}

#[test]
fn rejects_invalid_or_skipped_rows_and_the_first_row_over_budget() {
    let mut src = Lines::new(1);
    let mut row = DecodedLine {
        number: 1,
        start: 0,
        end: 1,
        text: "\n".into(),
        invalid: true,
    };
    assert!(src.push(&row).is_err());
    row.invalid = false;
    row.number = 2;
    assert!(src.push(&row).is_err());
    src.offsets.resize(MAX_LINES + 1, 0);
    row.number = MAX_LINES as u64 + 1;
    assert!(src.push(&row).is_err());
}
