use super::*;
use crate::fields::Format;

fn stream<W: Write>(out: W, dest: Destination) -> Stream<W> {
    Extraction::new(Parser::Builtin(Format::Jsonl), vec![], Policy::Skip)
        .unwrap()
        .start(dest, out)
        .unwrap()
}
fn line(n: u64, text: &str) -> DecodedLine<'_> {
    DecodedLine {
        number: n,
        start: 0,
        end: text.len() as u64,
        text: text.into(),
        invalid: false,
    }
}

#[test]
fn discovery_does_not_emit_rows_or_previews_and_rewinds_all_counts() {
    let mut data = vec![];
    let mut view = vec![];
    let mut out = stream(&mut data, Destination::Tsv);
    for first in [true, false] {
        assert_eq!(out.discovering(), first);
        assert_eq!(out.report().scanned, 0);
        for (i, text) in [
            r#"{"id":"001","@x":"=test"}"#,
            "bad",
            " ",
            r#"{"late":-1.0020}"#,
        ]
        .iter()
        .enumerate()
        {
            out.push(&line(i as u64 + 1, text), true, Some(&mut view))
                .unwrap();
        }
        if first {
            assert!(out.writer.is_empty());
            assert!(view.is_empty());
        }
        assert_eq!(out.next_pass().unwrap(), first);
    }
    let report = out.finish().unwrap();
    assert_eq!(
        (
            report.scanned,
            report.rows,
            report.parsed,
            report.blank,
            report.malformed
        ),
        (4, 2, 2, 1, 1)
    );
    assert_eq!(report.keys, ["id", "@x", "late"]);
    assert_eq!(
        String::from_utf8(data).unwrap(),
        "\u{feff}原始行号\tid\t'@x\tlate\r\n1\t001\t'=test\t\r\n4\t\t\t-1.0020\r\n"
    );
    let text = String::from_utf8(view).unwrap();
    assert!(text.contains(r#""@x":"=test""#));
    assert_eq!(text.lines().count(), 2);
}

#[test]
fn count_drift_missing_passes_changed_fields_and_gaps_are_errors() {
    let row = line(1, r#"{"id":1}"#);
    let mut out = stream(io::sink(), Destination::Csv);
    out.push(&row, true, None).unwrap();
    assert!(out.finish().is_err());
    let mut out = stream(io::sink(), Destination::Csv);
    out.push(&row, true, None).unwrap();
    out.push(&line(2, "bad"), true, None).unwrap();
    assert!(out.next_pass().unwrap());
    out.push(&row, true, None).unwrap();
    assert!(out.finish().is_err());
    let mut out = stream(io::sink(), Destination::Csv);
    out.push(&row, true, None).unwrap();
    out.next_pass().unwrap();
    assert!(out.push(&line(1, r#"{"changed":1}"#), true, None).is_err());
    let mut out = stream(io::sink(), Destination::Jsonl);
    assert!(out.push(&line(2, "bad"), false, None).is_err());
}

struct Broken;
impl Write for Broken {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Err(io::Error::other("flush failure"))
    }
}

#[test]
fn output_and_preview_write_failures_are_not_lost() {
    let row = line(1, r#"{"id":1}"#);
    let mut out = stream(Broken, Destination::Jsonl);
    out.push(&row, true, None).unwrap();
    assert!(matches!(out.finish(), Err(CoreError::Io(_))));
    let mut out = stream(io::sink(), Destination::Count);
    assert!(out.push(&row, true, Some(&mut &mut [0u8; 1][..])).is_err());
    let mut out = stream(&mut [0u8; 0][..], Destination::Jsonl);
    assert!(out.push(&row, true, None).is_err());
}

#[test]
fn over_limit_raw_errors_are_not_clipped_and_reason_only_stays_available() {
    let body = "x".repeat(MAX_RECORD_BYTES + 1);
    let row = line(1, &body);
    let export = |keys| {
        Extraction::new(Parser::Builtin(Format::Auto), keys, Policy::ErrorsOnly)
            .unwrap()
            .start(Destination::Jsonl, io::sink())
            .unwrap()
    };
    assert!(export(vec![]).push(&row, true, None).is_err());
    let mut only_reason = export(vec!["reason".into()]);
    only_reason.push(&row, true, None).unwrap();
    assert_eq!(only_reason.finish().unwrap().rows, 1);
}
