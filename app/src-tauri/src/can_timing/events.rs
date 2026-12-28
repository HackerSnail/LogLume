//! Fixed-size temporary records in source order. A filtered view keeps just
//! one cumulative count per 1024 records, never a second copy of the events.
use super::{failed, invalid, IpcError, Job};
use lumelog_can::timing::{Event, FrameKind, Issue, SeriesKey};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use tempfile::{spooled_tempfile, SpooledTempFile};

const ROW: usize = 32;
const BLOCK: u64 = 1024;

// An interval between two i64 microsecond timestamps fits in a u64 magnitude.
// Only reversals are negative. All input line/frame numbers start at 1.
fn encode(e: Event) -> [u8; ROW] {
    let mut row = [0; ROW];
    row[0] = e.key.channel;
    row[1] = u8::from(e.key.extended);
    row[2] = match e.key.kind {
        FrameKind::Classic => 0,
        FrameKind::Fd => 1,
        FrameKind::Remote => 2,
        FrameKind::Error => 3,
    };
    row[3] = match e.issue {
        Issue::NoTimestamp => 0,
        Issue::Reversal => 1,
        Issue::TooShort => 2,
        Issue::TooLong => 3,
    };
    row[4..8].copy_from_slice(&e.key.id.to_le_bytes());
    row[8..16].copy_from_slice(&e.previous_line.unwrap_or(0).to_le_bytes());
    row[16..24].copy_from_slice(&e.line.to_le_bytes());
    let magnitude = e.delta_us.unwrap_or(0).unsigned_abs() as u64;
    row[24..].copy_from_slice(&magnitude.to_le_bytes());
    row
}

fn decode(row: &[u8; ROW]) -> Result<Event, IpcError> {
    let kind = match row[2] {
        0 => FrameKind::Classic,
        1 => FrameKind::Fd,
        2 => FrameKind::Remote,
        3 => FrameKind::Error,
        _ => return Err(failed("无效的临时记录")),
    };
    let key = SeriesKey {
        channel: row[0],
        id: u32::from_le_bytes(row[4..8].try_into().unwrap()),
        extended: row[1] != 0,
        kind,
    };
    let previous = u64::from_le_bytes(row[8..16].try_into().unwrap());
    let delta = i128::from(u64::from_le_bytes(row[24..].try_into().unwrap()));
    let (issue, delta_us) = match row[3] {
        0 => (Issue::NoTimestamp, None),
        1 => (Issue::Reversal, Some(-delta)),
        2 => (Issue::TooShort, Some(delta)),
        3 => (Issue::TooLong, Some(delta)),
        _ => return Err(failed("无效的临时记录")),
    };
    Ok(Event {
        key,
        previous_line: (previous != 0).then_some(previous),
        line: u64::from_le_bytes(row[16..24].try_into().unwrap()),
        issue,
        delta_us,
    })
}

pub(super) struct Collector(BufWriter<SpooledTempFile>);

impl Collector {
    pub fn new() -> Self {
        Self(BufWriter::new(spooled_tempfile(1024 * 1024)))
    }
    pub fn push(&mut self, event: Event) -> Result<(), IpcError> {
        self.0.write_all(&encode(event)).map_err(failed)
    }
    pub fn finish(self, count: u64) -> Result<Events, IpcError> {
        Ok(Events {
            file: self.0.into_inner().map_err(failed)?,
            count,
            index: None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) struct Filter {
    pub key: Option<SeriesKey>,
    pub issue: Option<Issue>,
}

impl Filter {
    fn matches(self, e: Event) -> bool {
        self.key.is_none_or(|k| k == e.key) && self.issue.is_none_or(|i| i == e.issue)
    }
}

pub(super) struct Events {
    file: SpooledTempFile,
    count: u64,
    index: Option<(Filter, Vec<u64>)>,
}

fn read(reader: &mut impl Read) -> Result<Event, IpcError> {
    let mut row = [0; ROW];
    reader.read_exact(&mut row).map_err(failed)?;
    decode(&row)
}

impl Events {
    pub fn visit(
        &mut self,
        filter: Filter,
        job: &mut Job<'_>,
        mut visit: impl FnMut(Event) -> Result<(), IpcError>,
    ) -> Result<u64, IpcError> {
        let mut matched = 0;
        self.file.rewind().map_err(failed)?;
        let mut reader = BufReader::with_capacity(ROW * BLOCK as usize, &mut self.file);
        for i in 0..self.count {
            if i % BLOCK == 0 {
                job.update(i, matched, self.count)?;
            }
            let e = read(&mut reader)?;
            if filter.matches(e) {
                visit(e)?;
                matched += 1;
            }
        }
        job.check()?;
        Ok(matched)
    }

    fn index(&mut self, filter: Filter, job: &mut Job<'_>) -> Result<(), IpcError> {
        if self.index.as_ref().is_some_and(|(f, _)| *f == filter) {
            return Ok(());
        }
        self.file.rewind().map_err(failed)?;
        let mut reader = BufReader::with_capacity(ROW * BLOCK as usize, &mut self.file);
        let mut prefix = vec![0];
        let mut matches = 0;
        for i in 0..self.count {
            if i % BLOCK == 0 {
                job.update(i, matches, self.count)?;
            }
            matches += u64::from(filter.matches(read(&mut reader)?));
            if (i + 1) % BLOCK == 0 || i + 1 == self.count {
                prefix.push(matches);
            }
        }
        job.check()?;
        self.index = Some((filter, prefix));
        Ok(())
    }

    pub fn page(
        &mut self,
        filter: Filter,
        offset: u64,
        limit: usize,
        job: &mut Job<'_>,
    ) -> Result<(u64, Vec<Event>), IpcError> {
        let prefix = if filter != Filter::default() {
            self.index(filter, job)?;
            self.index.as_ref().map(|(_, p)| p.as_slice())
        } else {
            None
        };
        let total = prefix.and_then(|p| p.last().copied()).unwrap_or(self.count);
        if offset > total {
            return Err(invalid("页码超出范围"));
        }
        let mut rows = Vec::with_capacity(limit);
        let mut reader = BufReader::with_capacity(ROW * BLOCK as usize, &mut self.file);
        while rows.len() < limit && offset + (rows.len() as u64) < total {
            job.check()?;
            let next = offset + rows.len() as u64;
            let (start, mut skip) = if let Some(prefix) = prefix {
                // Binary search jumps straight over empty blocks even when
                // the selected series has only a few events in a huge trace.
                let block = prefix.partition_point(|&n| n <= next) - 1;
                (block as u64 * BLOCK, next - prefix[block])
            } else {
                (next, 0)
            };
            reader
                .seek(SeekFrom::Start(start * ROW as u64))
                .map_err(failed)?;
            let before = rows.len();
            for _ in start..(start + BLOCK).min(self.count) {
                let e = read(&mut reader)?;
                if !filter.matches(e) {
                    continue;
                }
                if skip > 0 {
                    skip -= 1;
                } else {
                    rows.push(e);
                    if rows.len() == limit {
                        break;
                    }
                }
            }
            if rows.len() == before {
                return Err(failed("临时记录索引失效"));
            }
        }
        Ok((total, rows))
    }
}
