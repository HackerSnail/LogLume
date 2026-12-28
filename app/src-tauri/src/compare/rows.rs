use super::{invalid, IpcError, Session};
use serde::{Deserialize, Serialize};

const PREVIEW_BYTES: usize = 2048;
const MAX_ROWS: usize = 192;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub session_id: u64,
    pub start: usize,
    pub count: usize,
    pub compact: bool,
    /// Optional zero-based block to center instead of using start.
    pub block: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub start: usize,
    pub anchor: Option<usize>,
    pub rows: Vec<Row>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub left: Option<Cell>,
    pub right: Option<Cell>,
    pub block: Option<usize>,
    /// Number of changes before this unchanged row, for relative navigation.
    pub before: usize,
    pub first: bool,
    pub ignored: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cell {
    pub line: u64,
    pub text: String,
    pub newline: bool,
    pub clipped_start: bool,
    pub clipped_end: bool,
    /// UTF-16 offsets within the excerpt, and one-based source column.
    pub mark: Option<(usize, usize)>,
    pub column: usize,
}

fn body(s: &str) -> &str {
    s.strip_suffix('\n').unwrap_or(s)
}

fn edges(a: &str, b: &str) -> (usize, usize) {
    let (a, b) = (body(a), body(b));
    let mut start = a.bytes().zip(b.bytes()).take_while(|(x, y)| x == y).count();
    while !a.is_char_boundary(start) || !b.is_char_boundary(start) {
        start -= 1;
    }
    let mut suffix = a[start..]
        .bytes()
        .rev()
        .zip(b[start..].bytes().rev())
        .take_while(|(x, y)| x == y)
        .count();
    while !a.is_char_boundary(a.len() - suffix) || !b.is_char_boundary(b.len() - suffix) {
        suffix -= 1;
    }
    (start, suffix)
}

fn cell(line: u64, raw: &str, common: Option<(usize, usize)>) -> Cell {
    let text = body(raw);
    let focus = common.map_or(0, |c| c.0);
    let mut start = if text.len() > PREVIEW_BYTES {
        focus.saturating_sub(128)
    } else {
        0
    };
    while !text.is_char_boundary(start) {
        start -= 1;
    }
    let mut end = (start + PREVIEW_BYTES).min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let mark = common.map(|(prefix, suffix)| {
        let len = |pos: usize| text[start..pos.min(end)].encode_utf16().count();
        (len(prefix), len(text.len() - suffix))
    });
    Cell {
        line,
        text: text[start..end].to_owned(),
        newline: raw.ends_with('\n'),
        clipped_start: start != 0,
        clipped_end: end < text.len(),
        mark,
        column: text[..focus].encode_utf16().count() + 1,
    }
}

impl Session {
    pub(super) fn page(&self, page: Window) -> Result<Page, IpcError> {
        let bad = || invalid("选择的差异超出范围");
        if !(1..=MAX_ROWS).contains(&page.count) {
            return Err(bad());
        }
        let diff = &self.diff;
        let stats = diff.stats();
        let total = if page.compact {
            stats.rows - stats.unchanged
        } else {
            stats.rows
        };
        let anchor = page
            .block
            .map(|i| {
                let change = diff.changes().get(i).ok_or_else(bad)?;
                Ok::<_, IpcError>(if page.compact {
                    self.compact[i]
                } else {
                    change.row
                })
            })
            .transpose()?;
        let start = anchor.map_or(page.start, |row| {
            row.saturating_sub(page.count / 2)
                .min(total.saturating_sub(page.count))
        });
        if start > total {
            return Err(bad());
        }
        let mut rows = Vec::with_capacity(page.count);
        for index in start..total.min(start + page.count) {
            let full = if page.compact {
                let block = self.compact.partition_point(|&i| i <= index) - 1;
                diff.changes()[block].row + (index - self.compact[block])
            } else {
                index
            };
            let row = diff.row(full).ok_or_else(bad)?;
            let left = row
                .left
                .map(|i| (diff.left().first() + i as u64, diff.left().line(i)));
            let right = row
                .right
                .map(|i| (diff.right().first() + i as u64, diff.right().line(i)));
            let pair = left.zip(right);
            let ignored = row.change.is_none() && pair.is_some_and(|((_, a), (_, b))| a != b);
            let common = if row.change.is_some() || ignored {
                pair.map(|((_, a), (_, b))| edges(a, b))
            } else {
                None
            };
            rows.push(Row {
                left: left.map(|(n, s)| cell(n, s, common)),
                right: right.map(|(n, s)| cell(n, s, common)),
                block: row.change,
                before: row
                    .change
                    .unwrap_or_else(|| diff.changes().partition_point(|c| c.row < full)),
                first: row.change.is_some_and(|i| diff.changes()[i].row == full),
                ignored,
            });
        }
        Ok(Page {
            start,
            anchor,
            rows,
        })
    }
}
