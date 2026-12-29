//! Scan line prefixes only. A log may have multi-gigabyte lines; do not
//! allocate one string per line or require UTF-8 for these ASCII delimiters.
use std::io::{self, BufRead, BufReader};
use std::path::Path;

pub(super) fn first(repo: &git2::Repository, path: &Path) -> Result<Option<u64>, String> {
    let width = repo
        .get_attr(
            path,
            "conflict-marker-size",
            git2::AttrCheckFlags::default(),
        )
        .map_err(|e| format!("[git]读取冲突标记长度失败：{e}"))?
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(7);
    let full = super::workdir(repo)?.join(path);
    let input = std::fs::File::open(&full).map_err(|e| format!("[git]打开文件失败：{e}"))?;
    scan(BufReader::with_capacity(65536, input), width)
        .map_err(|e| format!("[git]核对冲突标记失败：{e}"))
}

fn scan(mut input: impl BufRead, width: usize) -> io::Result<Option<u64>> {
    let (bom, wide) = match input.fill_buf()? {
        [0xff, 0xfe, ..] => (2, Some(true)),
        [0xfe, 0xff, ..] => (2, Some(false)),
        [0xef, 0xbb, 0xbf, ..] => (3, None),
        _ => (0, None),
    };
    input.consume(bom);
    let mut line = 1;
    let mut half = None;
    let mut marker = 0u8;
    let mut len = 0;
    let mut start = true;
    let mut cr = false;
    loop {
        let buf = input.fill_buf()?;
        if buf.is_empty() {
            return Ok((len == width || len == 7).then_some(line));
        }
        for &byte in buf {
            let c = if let Some(le) = wide {
                let Some(first) = half.take() else {
                    half = Some(byte);
                    continue;
                };
                let (lo, hi) = if le { (first, byte) } else { (byte, first) };
                if hi == 0 {
                    lo
                } else {
                    0xff
                }
            } else {
                byte
            };
            if start && matches!(c, b'<' | b'>' | b'|') {
                marker = c;
                len = 1;
            } else if len != 0 && c == marker {
                len += 1;
            } else {
                if (len == width || len == 7) && c.is_ascii_whitespace() {
                    return Ok(Some(line));
                }
                len = 0;
            }
            start = matches!(c, b'\r' | b'\n');
            if start && !(cr && c == b'\n') {
                line += 1;
            }
            cr = c == b'\r';
        }
        let n = buf.len();
        input.consume(n);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_prefixes_cross_chunks_and_support_utf16_boms() {
        let src = "日志\r\nnext\r<<<<<<< HEAD\n=======\n>>>>>>> side";
        let mut le = vec![0xff, 0xfe];
        let mut be = vec![0xfe, 0xff];
        for unit in src.encode_utf16() {
            le.extend_from_slice(&unit.to_le_bytes());
            be.extend_from_slice(&unit.to_be_bytes());
        }
        for data in [format!("\u{feff}{src}").into_bytes(), le, be] {
            for block in 3..=19 {
                assert_eq!(
                    scan(BufReader::with_capacity(block, &data[..]), 7).unwrap(),
                    Some(3)
                );
            }
        }
    }

    #[test]
    fn custom_width_and_diff3_without_matching_normal_log_text_or_headings() {
        for (line, width) in [
            ("<<<< ours", 4),
            (">>>>>>> other", 7),
            ("||||||| base", 7),
            (">>>>>>>>>>", 10),
        ] {
            let bytes = format!("one\n{line}");
            assert_eq!(scan(bytes.as_bytes(), width).unwrap(), Some(2));
        }
        assert_eq!(
            scan(
                &b"Title\n=======\nvalues >>>>>>> word\n<<<<<<<x\n< \n"[..],
                7
            )
            .unwrap(),
            None
        );
        let bytes = format!("{}\n<<<<<<< HEAD\n", "x".repeat(1 << 20));
        assert_eq!(scan(bytes.as_bytes(), 7).unwrap(), Some(2));
    }
}
