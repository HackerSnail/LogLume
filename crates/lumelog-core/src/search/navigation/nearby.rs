//! Capture a bounded window around the indexed viewport before releasing the
//! document lock. The initial group of nearby hits supports both directions
//! while the background pass is still counting matches far from this view.

use super::{Checkpoint, Cursor, FindPattern, Position, ReadSnapshot};
use crate::doc::DocFile;
use crate::error::CoreError;
use std::collections::VecDeque;
use std::io::{Read, Seek, SeekFrom};

const RADIUS: u64 = 64 * 1024;
const PER_SIDE: usize = 64;

pub struct FindWindow {
    first: Cursor,
    origin: u64,
    end: u64,
    backwards: bool,
}

impl FindWindow {
    /// Call alongside read_snapshot on the same document version. If the
    /// requested row is not indexed the full scan remains authoritative.
    pub fn capture(doc: &DocFile, start: u64, backwards: bool) -> Option<Self> {
        let (origin, middle, pivot) = if backwards && start == 1 {
            if !doc.index_done() {
                return None;
            }
            (doc.line_count() as u64 + 1, doc.size(), doc.line_count())
        } else {
            let row = usize::try_from(start.checked_sub(1)?).ok()?;
            (start, doc.line_byte_range(row)?.0, row)
        };
        let left = middle.saturating_sub(RADIUS);
        let mut lo = 0;
        let mut hi = pivot;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if doc.line_byte_range(mid)?.0 < left {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let offset = doc.line_byte_range(lo)?.0.max(doc.bom_len() as u64);
        Some(Self {
            first: Cursor {
                offset,
                line: lo as u64 + 1,
                column: 1,
                skip: 0,
            },
            origin,
            end: middle.saturating_add(RADIUS).min(doc.size()),
            backwards,
        })
    }

    /// A zero-based initial index within the nearby positions, in source order.
    /// Never report a wrap until the far end of the search is known.
    pub fn preview(
        &self,
        source: &ReadSnapshot,
        pattern: &FindPattern,
    ) -> Result<Option<(usize, Vec<Position>)>, CoreError> {
        source.with_reader(|file| {
            file.seek(SeekFrom::Start(self.first.offset))?;
            let mut raw = vec![0; (self.end - self.first.offset) as usize];
            file.read_exact(&mut raw)?;
            let eof = self.end == source.size();
            if !eof {
                let Some(end) = super::line_ends(&raw, source.label).next_back() else {
                    return Ok(None);
                };
                raw.truncate(end);
            }
            let text = source.label.encoding().decode_without_bom_handling(&raw).0;
            let marker = Checkpoint {
                cursor: self.first,
                bytes: raw.len(),
                first: 0,
                stop: None,
            };
            let mut items = VecDeque::with_capacity(PER_SIDE * 2);
            let mut before = 0;
            marker.visit(pattern, &text, eof, |p| {
                if p.line < self.origin {
                    if before == PER_SIDE {
                        items.pop_front();
                    } else {
                        before += 1;
                    }
                }
                items.push_back(p);
                items.len() - before < PER_SIDE
            })?;
            let Some(initial) = before.checked_sub(usize::from(self.backwards)) else {
                return Ok(None);
            };
            Ok((initial < items.len()).then(|| (initial, items.into())))
        })
    }
}
