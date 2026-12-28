//! Concatenate LOG_CONTAINER payloads without materialising a whole container.
//! A BLF can split an inner header, body or padding at *any* byte boundary.
use super::{
    io_to_format, read_object_base, skip_padding, CanError, COMPRESSION_NONE, COMPRESSION_ZLIB,
    LOG_CONTAINER, LOG_CONTAINER_HEADER, MAX_CONTAINER_DECOMPRESSED, MAX_OBJECT_SIZE,
    OBJ_HEADER_BASE,
};
use flate2::{Decompress, FlushDecompress, Status};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const BLOCK: usize = 64 * 1024;

enum Body {
    Stored,
    Compressed(Decompress),
    Skip,
}

struct Container {
    size: u64,
    remaining: usize,
    declared: u64,
    produced: u64,
    body: Body,
}

pub(super) struct Blocks {
    file: BufReader<File>,
    current: Option<Container>,
    bytes: Vec<u8>,
    start: usize,
    end: usize,
    pub skipped: u64,
    pub cancel: Option<Arc<AtomicBool>>,
}

impl Blocks {
    pub fn new(file: BufReader<File>) -> Self {
        Self {
            file,
            current: None,
            bytes: vec![0; BLOCK],
            start: 0,
            end: 0,
            skipped: 0,
            cancel: None,
        }
    }

    pub fn cancelled(&self) -> bool {
        self.cancel
            .as_ref()
            .is_some_and(|c| c.load(Ordering::Relaxed))
    }

    /// Consume up to 'len' bytes. Only copy the prefix needed for decoding,
    /// discarding large unsupported records and vendor extensions in place.
    pub fn consume(&mut self, len: usize, dst: &mut [u8]) -> Result<usize, CanError> {
        let mut done = 0;
        while done < len {
            if self.start == self.end && !self.refill()? {
                break;
            }
            let count = (len - done).min(self.end - self.start);
            if done < dst.len() {
                let copy = count.min(dst.len() - done);
                dst[done..done + copy].copy_from_slice(&self.bytes[self.start..self.start + copy]);
            }
            self.start += count;
            done += count;
        }
        Ok(done)
    }

    fn begin(&mut self) -> Result<bool, CanError> {
        let mut base = [0; OBJ_HEADER_BASE];
        if !read_object_base(&mut self.file, &mut base)? {
            return Ok(false);
        }
        if &base[..4] != b"LOBJ" {
            return Err(CanError::SourceFormat("blf: bad object signature".into()));
        }
        let size = u32::from_le_bytes(base[8..12].try_into().unwrap()) as u64;
        let kind = u32::from_le_bytes(base[12..16].try_into().unwrap());
        if !(OBJ_HEADER_BASE as u64..=MAX_OBJECT_SIZE).contains(&size) {
            return Err(CanError::SourceFormat(format!(
                "blf: invalid object size {size}"
            )));
        }
        let mut remaining = size as usize - OBJ_HEADER_BASE;
        let mut declared = 0;
        let body = if kind == LOG_CONTAINER {
            remaining = remaining
                .checked_sub(LOG_CONTAINER_HEADER)
                .ok_or_else(|| CanError::SourceFormat("blf: container header too small".into()))?;
            let mut header = [0; LOG_CONTAINER_HEADER];
            self.file
                .read_exact(&mut header)
                .map_err(|e| io_to_format(e, "truncated container header"))?;
            declared = u32::from_le_bytes(header[8..12].try_into().unwrap()) as u64;
            match u16::from_le_bytes(header[..2].try_into().unwrap()) {
                COMPRESSION_NONE => Body::Stored,
                COMPRESSION_ZLIB => Body::Compressed(Decompress::new(true)),
                _ => Body::Skip,
            }
        } else {
            Body::Skip
        };
        if matches!(body, Body::Skip) {
            self.skipped += 1;
            declared = 0;
        } else if declared > MAX_CONTAINER_DECOMPRESSED {
            return Err(CanError::SourceFormat(
                "blf: decompressed container too large".into(),
            ));
        }
        self.current = Some(Container {
            size,
            remaining,
            declared,
            produced: 0,
            body,
        });
        Ok(true)
    }

    fn refill(&mut self) -> Result<bool, CanError> {
        self.start = 0;
        self.end = 0;
        while !self.cancelled() {
            if self.current.is_none() && !self.begin()? {
                return Ok(false);
            }
            let c = self.current.as_mut().unwrap();
            if c.remaining == 0 && !matches!(c.body, Body::Compressed(_)) {
                if c.declared != 0 && c.produced != c.declared {
                    return Err(CanError::SourceFormat(format!(
                        "blf: expected {} container bytes, read {}",
                        c.declared, c.produced
                    )));
                }
                skip_padding(&mut self.file, c.size)?;
                self.current = None;
                continue;
            }
            match &mut c.body {
                Body::Stored | Body::Skip => {
                    let n = c.remaining.min(BLOCK);
                    self.file
                        .read_exact(&mut self.bytes[..n])
                        .map_err(|e| io_to_format(e, "truncated object"))?;
                    c.remaining -= n;
                    if matches!(c.body, Body::Stored) {
                        self.end = n;
                    }
                }
                Body::Compressed(decoder) => {
                    // Never feed outer padding or the next object to the inflater.
                    // It can still have pending output after consuming all input.
                    let input = if c.remaining == 0 {
                        &[][..]
                    } else {
                        let buf = self.file.fill_buf()?;
                        &buf[..buf.len().min(c.remaining)]
                    };
                    let before_in = decoder.total_in();
                    let before_out = decoder.total_out();
                    let status = decoder
                        .decompress(input, &mut self.bytes, FlushDecompress::None)
                        .map_err(|_| {
                            CanError::SourceFormat("blf: corrupt zlib container".into())
                        })?;
                    let used = (decoder.total_in() - before_in) as usize;
                    self.end = (decoder.total_out() - before_out) as usize;
                    self.file.consume(used);
                    c.remaining -= used;
                    if status == Status::StreamEnd {
                        // Ignore unused payload bytes as before, but still check
                        // that the entire declared object is present on disk.
                        c.body = Body::Skip;
                    } else if used == 0 && self.end == 0 {
                        return Err(CanError::SourceFormat(
                            "blf: incomplete zlib container".into(),
                        ));
                    }
                }
            }
            c.produced += self.end as u64;
            if c.produced > MAX_CONTAINER_DECOMPRESSED {
                return Err(CanError::SourceFormat(
                    "blf: decompressed container too large".into(),
                ));
            }
            if self.end > 0 {
                return Ok(true);
            }
        }
        Ok(false)
    }
}
