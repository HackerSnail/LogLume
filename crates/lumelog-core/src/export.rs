//! Export the same records and context the query selected, with original
//! terminators, encoding and a single source BOM. No content re-encoding.

use crate::doc::{DocFile, ReadSnapshot};
use crate::error::CoreError;
use crate::filter::{LineFilter, ScanOptions, ScanStats};
use std::io::{self, BufRead, BufReader, Seek, SeekFrom, Write};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ExportStats {
    pub written: u64,
    pub scanned: u64,
    pub cancelled: bool,
    pub errored: bool,
}

/// Copy ranges in source order. Nearby disjoint records reuse a read-ahead
/// buffer. A dense export never seeks back to disk for every record.
pub fn filtered(
    source: &mut ReadSnapshot,
    matcher: &LineFilter,
    mut options: ScanOptions,
    writer: &mut impl Write,
    progress: impl FnMut(ScanStats),
    cancel: impl Fn() -> bool,
) -> Result<ScanStats, CoreError> {
    let bom = source.bom_len();
    let mut reader = BufReader::with_capacity(256 * 1024, source.copy_reader()?);
    let mut pos = 0u64;
    options.highlight_limit = 0;
    matcher.scan(
        source,
        options,
        |line| {
            if pos == 0 && bom != 0 {
                let mut prefix = [0; 3];
                io::Read::read_exact(&mut reader, &mut prefix[..bom])?;
                writer.write_all(&prefix[..bom])?;
                pos = bom as u64;
            }
            if line.start != pos {
                let gap = line.start - pos;
                if gap <= reader.buffer().len() as u64 {
                    reader.consume(gap as usize);
                } else {
                    reader.seek(SeekFrom::Start(line.start))?;
                }
                pos = line.start;
            }
            while pos < line.end {
                let bytes = reader.fill_buf()?;
                if bytes.is_empty() {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "log truncated during export",
                    )
                    .into());
                }
                let n = (line.end - pos).min(bytes.len() as u64) as usize;
                writer.write_all(&bytes[..n])?;
                pos += n as u64;
                reader.consume(n);
                if pos < line.end && cancel() {
                    // Never publish a partial record. A regular stop between
                    // lines can still publish the completed prefix.
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "export interrupted inside a record",
                    )
                    .into());
                }
            }
            Ok(())
        },
        progress,
        &cancel,
    )
}

/// Compatibility entry point for callers that only need terminal counters.
pub fn run<W: Write>(
    doc: &mut DocFile,
    matcher: &LineFilter,
    writer: &mut W,
    on_progress: &mut dyn FnMut(u64),
    cancel: &dyn Fn() -> bool,
) -> ExportStats {
    let mut stats = ExportStats::default();
    let result = doc.read_snapshot().and_then(|mut source| {
        filtered(
            &mut source,
            matcher,
            ScanOptions::default(),
            writer,
            |s| {
                stats.written = s.selected;
                stats.scanned = s.scanned;
                on_progress(s.selected);
            },
            cancel,
        )
    });
    match result {
        Ok(s) => ExportStats {
            written: s.selected,
            scanned: s.scanned,
            cancelled: s.cancelled,
            errored: false,
        },
        Err(_) => ExportStats {
            errored: true,
            ..stats
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::{self, EncodingLabel};
    use std::path::PathBuf;

    fn temp_file(bytes: &[u8]) -> PathBuf {
        let mut dir = std::env::temp_dir();
        static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let id = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        dir.push(format!("lumelog_export_{}_{id}.log", std::process::id()));
        let mut f = std::fs::File::create(&dir).unwrap();
        f.write_all(bytes).unwrap();
        f.flush().unwrap();
        dir
    }

    fn keep_all() -> LineFilter {
        // No conditions/timeline/range → every line kept (empty ranges).
        LineFilter::build(vec![], true, None, None).unwrap()
    }

    #[test]
    fn export_selected_lines_byte_parity() {
        let p = temp_file(b"a\nbb\nccc\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let lf = LineFilter::build(
            vec![crate::filter::CondSpec {
                mode: crate::filter::CondMode::Include,
                kind: crate::filter::CondKind::Literal,
                text: "b".to_string(),
            }],
            true,
            None,
            None,
        )
        .unwrap();
        let mut out: Vec<u8> = Vec::new();
        let stats = run(&mut doc, &lf, &mut out, &mut |_| {}, &|| false);
        assert_eq!(
            out, b"bb\n",
            "only the line containing 'b', raw bytes with terminator"
        );
        assert_eq!((stats.written, stats.scanned), (1, 3));
        assert!(!stats.cancelled && !stats.errored);
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn export_all_preserves_exact_bytes_crlf_no_trailing_newline() {
        let src = b"one\r\ntwo\r\nthree"; // CRLF, last line has no terminator
        let p = temp_file(src);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let mut out: Vec<u8> = Vec::new();
        let stats = run(&mut doc, &keep_all(), &mut out, &mut |_| {}, &|| false);
        assert_eq!(
            out,
            src.to_vec(),
            "byte-for-byte identical, incl. CRLF + missing final NL"
        );
        assert_eq!(stats.written, 3);
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn export_preserves_multibyte_bytes() {
        let bytes = encoding::encode_all(EncodingLabel::Gbk, "错误 日志\nok\n").bytes;
        let p = temp_file(&bytes);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let mut out: Vec<u8> = Vec::new();
        let _ = run(&mut doc, &keep_all(), &mut out, &mut |_| {}, &|| false);
        assert_eq!(out, bytes, "GBK bytes copied verbatim (no transcoding)");
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn export_rejects_a_short_read_even_when_decoded_text_is_cached() {
        let p = temp_file(b"abc\ndef\n");
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let _ = doc.chunk_at(0, doc.line_count()).unwrap();
        std::fs::write(&p, b"ab").unwrap();
        let mut out = Vec::new();
        let stats = run(&mut doc, &keep_all(), &mut out, &mut |_| {}, &|| false);
        assert!(stats.errored);
        assert_eq!(stats.written, 0);
        assert!(out.is_empty());
        std::fs::remove_file(p).ok();
    }

    #[test]
    fn export_cancel_stops_early() {
        let mut src = Vec::new();
        for i in 0..20 {
            src.extend_from_slice(format!("line {i}\n").as_bytes());
        }
        let p = temp_file(&src);
        let mut doc = DocFile::open(&p, 1 << 20).unwrap();
        let seen = std::cell::Cell::new(0u32);
        let mut out: Vec<u8> = Vec::new();
        let stats = run(&mut doc, &keep_all(), &mut out, &mut |_| {}, &|| {
            let c = seen.get();
            seen.set(c + 1);
            c >= 5
        });
        assert!(stats.cancelled, "cancel reported");
        assert!((stats.written as usize) < 20, "stopped before all lines");
        // output is a prefix of the source
        assert!(src.starts_with(&out), "written bytes are a source prefix");
        std::fs::remove_file(&p).ok();
    }
}

#[cfg(test)]
mod streamed_export_tests {
    use super::*;
    use crate::encoding::{encode_all, EncodingLabel::*};
    use crate::filter::{CondKind, CondMode, CondSpec};
    use std::fs;

    fn with_text(value: &str) -> LineFilter {
        LineFilter::build(
            vec![CondSpec {
                mode: CondMode::Include,
                kind: CondKind::Literal,
                text: value.into(),
            }],
            true,
            None,
            None,
        )
        .unwrap()
    }

    #[test]
    fn bomless_wide_logs_and_interior_bom_are_byte_exact_when_skipping_first_line() {
        for label in [Utf16Be, Utf16Le] {
            let file = tempfile::NamedTempFile::new().unwrap();
            let raw = encode_all(label, "discard\r\n\u{feff}OK\nskip\r\nOK\r").bytes;
            fs::write(file.path(), &raw[2..]).unwrap();
            let doc = DocFile::open_with_encoding(file.path(), u64::MAX, label).unwrap();
            let mut out = Vec::new();
            let stats = filtered(
                &mut doc.read_snapshot().unwrap(),
                &with_text("OK"),
                ScanOptions::default(),
                &mut out,
                |_| {},
                || false,
            )
            .unwrap();
            assert_eq!(out, &encode_all(label, "\u{feff}OK\nOK\r").bytes[2..]);
            assert_eq!(stats.selected, 2);
        }
    }

    #[test]
    fn no_hits_produce_no_bom_and_a_concurrent_source_change_is_an_error() {
        let file = tempfile::NamedTempFile::new().unwrap();
        fs::write(file.path(), encode_all(Utf8Bom, "one\nsecond\n").bytes).unwrap();
        let doc = DocFile::open(file.path(), u64::MAX).unwrap();
        let mut out = Vec::new();
        let stats = filtered(
            &mut doc.read_snapshot().unwrap(),
            &with_text("absent"),
            ScanOptions::default(),
            &mut out,
            |_| {},
            || false,
        )
        .unwrap();
        assert_eq!(stats.selected, 0);
        assert!(out.is_empty());
        let result = filtered(
            &mut doc.read_snapshot().unwrap(),
            &with_text("one"),
            ScanOptions::default(),
            &mut out,
            |_| {
                fs::write(file.path(), "different").unwrap();
            },
            || false,
        );
        assert!(result.is_err());
    }

    #[test]
    fn a_bad_writer_never_reports_a_successful_export() {
        let file = tempfile::NamedTempFile::new().unwrap();
        fs::write(file.path(), b"record 1\nrecord 2").unwrap();
        let doc = DocFile::open(file.path(), u64::MAX).unwrap();
        let mut tiny = [0u8; 11];
        let result = filtered(
            &mut doc.read_snapshot().unwrap(),
            &with_text("record"),
            ScanOptions::default(),
            &mut tiny.as_mut_slice(),
            |_| {},
            || false,
        );
        assert!(matches!(result, Err(CoreError::Io(e)) if e.kind() == io::ErrorKind::WriteZero));
    }
}
