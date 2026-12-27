//! Capture the indexed parts of a filtered view and a small preview window
//! under the document lock. Matching and page reads happen on a separate file.

use super::{
    FindIndex, FindPattern, FindProgress, FindWindow, Position, ReadSnapshot, BLOCK, MAX_TEXT_BYTES,
};
use crate::doc::DocFile;
use crate::error::CoreError;
use std::path::Path;

pub(super) struct Span {
    pub start: u64,
    pub end: u64,
    pub line: u64,
}

pub struct PreparedFind {
    source: ReadSnapshot,
    pattern: FindPattern,
    start_line: u64,
    spans: Option<Vec<Span>>,
    window: Option<FindWindow>,
}

impl PreparedFind {
    pub fn capture(
        doc: &DocFile,
        pattern: FindPattern,
        start_line: u64,
        backwards: bool,
    ) -> Result<Self, CoreError> {
        let source = doc.read_snapshot()?;
        let spans = if let Some(rows) = pattern.rows.as_ref().filter(|_| doc.index_done()) {
            let mut spans = Vec::<Span>::new();
            for &[first, last] in rows {
                let Some((start, _)) = doc.line_byte_range(first as usize) else {
                    break;
                };
                let end = doc
                    .line_byte_range(last as usize)
                    .map_or(doc.size(), |r| r.1);
                // Reading a short gap costs less than a seek and a decoder
                // restart. The matcher still checks the exact source rows.
                if let Some(prev) = spans.last_mut().filter(|r| start - r.end <= 64 * 1024) {
                    prev.end = end;
                } else {
                    spans.push(Span {
                        start,
                        end,
                        line: u64::from(first) + 1,
                    });
                }
            }
            Some(spans)
        } else {
            None
        };
        let window = FindWindow::capture(doc, start_line, backwards);
        Ok(Self {
            source,
            pattern,
            start_line,
            spans,
            window,
        })
    }

    pub fn path(&self) -> &Path {
        self.source.path()
    }

    pub fn preview(&self) -> Result<Option<(usize, Vec<Position>)>, CoreError> {
        match &self.window {
            Some(window) => window.preview(&self.source, &self.pattern),
            None => Ok(None),
        }
    }

    pub fn build(
        self,
        progress: impl FnMut(FindProgress) -> bool,
    ) -> Result<Option<FindIndex>, CoreError> {
        FindIndex::scan(
            self.source,
            self.pattern,
            self.start_line,
            progress,
            BLOCK,
            MAX_TEXT_BYTES as usize,
            self.spans,
        )
    }
}
