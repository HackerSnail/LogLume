//! A filtered view keeps one cumulative count per 1,024 fixed-size records.
//! Dense reports spill to a private temporary file rather than retaining frames.
use super::{failed, invalid, IpcError, Job};
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::marker::PhantomData;
use tempfile::{spooled_tempfile, SpooledTempFile};

const BLOCK: u64 = 1024;

pub(super) trait Record<const ROW: usize>: Copy {
    type Filter: Copy + PartialEq + Default;
    fn encode(self) -> [u8; ROW];
    fn decode(row: &[u8; ROW]) -> Result<Self, IpcError>;
    fn matches(self, filter: Self::Filter) -> bool;
}

pub(super) struct Collector<T, const ROW: usize>(BufWriter<SpooledTempFile>, PhantomData<T>);

impl<T: Record<ROW>, const ROW: usize> Collector<T, ROW> {
    pub fn new() -> Self {
        Self(BufWriter::new(spooled_tempfile(1024 * 1024)), PhantomData)
    }
    pub fn push(&mut self, event: T) -> io::Result<()> {
        self.0.write_all(&event.encode())
    }
    pub fn finish(self, count: u64) -> Result<Events<T, ROW>, IpcError> {
        let mut file = self.0.into_inner().map_err(failed)?;
        if file.stream_position().map_err(failed)?
            != count
                .checked_mul(ROW as u64)
                .ok_or_else(|| failed("记录过多"))?
        {
            return Err(failed("临时记录数量不符"));
        }
        Ok(Events {
            file,
            count,
            index: None,
        })
    }
}

pub(super) struct Events<T: Record<ROW>, const ROW: usize> {
    file: SpooledTempFile,
    count: u64,
    index: Option<(T::Filter, Vec<u64>)>,
}

impl<T: Record<ROW>, const ROW: usize> Events<T, ROW> {
    fn read(reader: &mut impl Read) -> Result<T, IpcError> {
        let mut row = [0; ROW];
        reader.read_exact(&mut row).map_err(failed)?;
        T::decode(&row)
    }

    pub fn visit(
        &mut self,
        filter: T::Filter,
        job: &mut Job<'_>,
        mut visit: impl FnMut(T) -> Result<(), IpcError>,
    ) -> Result<u64, IpcError> {
        let mut matched = 0;
        self.file.rewind().map_err(failed)?;
        let mut reader = BufReader::with_capacity(ROW * BLOCK as usize, &mut self.file);
        for i in 0..self.count {
            if i % BLOCK == 0 {
                job.update(i, matched, self.count)?;
            }
            let e = Self::read(&mut reader)?;
            if e.matches(filter) {
                visit(e)?;
                matched += 1;
            }
        }
        job.check()?;
        Ok(matched)
    }

    fn index(&mut self, filter: T::Filter, job: &mut Job<'_>) -> Result<(), IpcError> {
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
            matches += u64::from(Self::read(&mut reader)?.matches(filter));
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
        filter: T::Filter,
        offset: u64,
        limit: usize,
        job: &mut Job<'_>,
    ) -> Result<(u64, Vec<T>), IpcError> {
        let prefix = if filter != T::Filter::default() {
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
                let e = Self::read(&mut reader)?;
                if !e.matches(filter) {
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
