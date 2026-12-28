use super::{check, Comparison, CoreError, Lines};
use std::io::Write;
use std::path::Path;

/// Never write directories, tabs or control characters supplied by a path
/// into the patch header. Keep the original names in the UI.
fn label(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let name = name.replace(|c: char| c.is_control() || matches!(c, '\\' | '"'), "_");
    if name.trim().is_empty() {
        "document.txt".into()
    } else {
        name
    }
}

fn range(first: u64, start: usize, count: usize) -> String {
    let line = first + start as u64;
    match count {
        0 => format!("{},0", line.saturating_sub(1)),
        1 => line.to_string(),
        _ => format!("{line},{count}"),
    }
}

fn write_lines(
    out: &mut impl Write,
    prefix: u8,
    data: &Lines,
    from: usize,
    count: usize,
    running: &impl Fn() -> bool,
) -> Result<(), CoreError> {
    for i in from..from + count {
        check(running)?;
        let line = data.line(i);
        out.write_all(&[prefix])?;
        for part in line.as_bytes().chunks(256 * 1024) {
            check(running)?;
            out.write_all(part)?;
        }
        if !line.ends_with('\n') {
            out.write_all(b"\n\\ No newline at end of file\n")?;
        }
    }
    Ok(())
}

impl Comparison {
    /// UTF-8 / LF unified diff. Context comes from the original file, so
    /// ignored case or spacing changes are deliberately absent from output.
    pub fn unified(
        &self,
        out: &mut impl Write,
        left: &Path,
        right: &Path,
        context: usize,
        running: impl Fn() -> bool,
    ) -> Result<(), CoreError> {
        check(&running)?;
        let mut rest = self.changes();
        if rest.is_empty() {
            return Ok(());
        }
        writeln!(out, "--- a/{}\n+++ b/{}", label(left), label(right))?;
        while let Some(&first) = rest.first() {
            let mut n = 1;
            while n < rest.len()
                && rest[n].left - (rest[n - 1].left + rest[n - 1].old) <= context.saturating_mul(2)
            {
                n += 1;
                if n % 4096 == 0 {
                    check(&running)?;
                }
            }
            let last = rest[n - 1];
            // Context cannot overlap the preceding or following hunk.
            let before = context.min(first.left).min(first.right);
            let after = context.min(self.left.len() - last.left - last.old);
            let left = first.left - before;
            let right = first.right - before;
            let end = last.left + last.old + after;
            writeln!(
                out,
                "@@ -{} +{} @@",
                range(self.left.first(), left, end - left),
                range(
                    self.right.first(),
                    right,
                    last.right + last.new + after - right
                )
            )?;
            let mut cursor = left;
            for change in &rest[..n] {
                write_lines(
                    out,
                    b' ',
                    &self.left,
                    cursor,
                    change.left - cursor,
                    &running,
                )?;
                write_lines(out, b'-', &self.left, change.left, change.old, &running)?;
                write_lines(out, b'+', &self.right, change.right, change.new, &running)?;
                cursor = change.left + change.old;
            }
            write_lines(out, b' ', &self.left, cursor, after, &running)?;
            rest = &rest[n..];
        }
        Ok(())
    }
}
