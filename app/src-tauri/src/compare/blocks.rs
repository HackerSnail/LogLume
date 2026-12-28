//! Return the original, unabridged records for a reviewed set of edits.
//! Editing stays in CodeMirror's undo history, never in the backing files.
use super::{invalid, IpcError, Session};
use crate::export_file::MAX_TEXT;
use lumelog_core::compare::Lines;
use serde::Serialize;

const MAX_EDITS: usize = 10_000;

#[derive(Debug, Serialize)]
pub struct Part {
    pub line: u64,
    pub count: usize,
    pub text: String,
}

#[derive(Debug, Serialize)]
pub struct Block {
    pub left: Part,
    pub right: Part,
}

impl Session {
    pub(super) fn blocks(&self, indices: &[usize]) -> Result<Vec<Block>, IpcError> {
        if indices.is_empty() || indices.len() > MAX_EDITS {
            return Err(invalid("一次可合并 1 至 10,000 处差异，请分批选择"));
        }
        let bad = || invalid("差异不存在、重复或顺序已变化，请重新选择");
        if indices.windows(2).any(|p| p[0] >= p[1]) {
            return Err(bad());
        }
        let mut remaining = MAX_TEXT;
        let mut part = |lines: &Lines, start: usize, count: usize| {
            let text = lines.slice(start, count);
            remaining = remaining
                .checked_sub(text.len())
                .ok_or_else(|| invalid("合并两侧文本合计限 16 MiB，请减少勾选或缩小行范围"))?;
            Ok::<_, IpcError>(Part {
                line: lines.first() + start as u64,
                count,
                text: text.to_owned(),
            })
        };
        let mut blocks = Vec::with_capacity(indices.len());
        for &index in indices {
            let c = self.diff.changes().get(index).ok_or_else(bad)?;
            blocks.push(Block {
                left: part(self.diff.left(), c.left, c.old)?,
                right: part(self.diff.right(), c.right, c.new)?,
            });
        }
        Ok(blocks)
    }
}
