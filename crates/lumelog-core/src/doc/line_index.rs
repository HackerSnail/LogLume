//! Absolute source positions with compact, independently encoded groups.
//! A fixed-length log needs two numbers per group. Variable-length records
//! normally use 16-bit relative offsets, even many GiB into a file.

use crate::error::CoreError;

const GROUP: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Group {
    base: u64,
    positions: Positions,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Positions {
    Stride(u64),
    Small(Vec<u16>),
    Medium(Vec<u32>),
    Large(Vec<u64>),
}

impl Group {
    fn new(base: u64) -> Self {
        Self {
            base,
            positions: Positions::Stride(0),
        }
    }

    #[inline]
    fn relative(&self, i: usize) -> u64 {
        match &self.positions {
            Positions::Stride(step) => step * i as u64,
            Positions::Small(v) => u64::from(v[i]),
            Positions::Medium(v) => u64::from(v[i]),
            Positions::Large(v) => v[i],
        }
    }

    #[inline]
    fn append(&mut self, i: usize, position: u64) -> Result<(), CoreError> {
        let delta = position - self.base;
        match &mut self.positions {
            Positions::Stride(step) if i == 1 => *step = delta,
            Positions::Stride(step) if step.checked_mul(i as u64) == Some(delta) => {}
            Positions::Small(v) if delta <= u16::MAX as u64 => v.push(delta as u16),
            Positions::Medium(v) if delta <= u32::MAX as u64 => v.push(delta as u32),
            Positions::Large(v) => v.push(delta),
            _ => self.widen(i, delta)?,
        }
        Ok(())
    }

    fn widen(&mut self, i: usize, delta: u64) -> Result<(), CoreError> {
        // Positions are increasing, so the newest delta bounds all earlier ones.
        fn copy<T>(
            g: &Group,
            i: usize,
            delta: u64,
            cast: impl Fn(u64) -> T,
        ) -> Result<Vec<T>, CoreError> {
            let mut v = Vec::new();
            v.try_reserve_exact(GROUP)
                .map_err(|_| CoreError::TooLarge)?;
            v.extend((0..i).map(|j| cast(g.relative(j))));
            v.push(cast(delta));
            Ok(v)
        }
        self.positions = if delta <= u16::MAX as u64 {
            Positions::Small(copy(self, i, delta, |n| n as u16)?)
        } else if delta <= u32::MAX as u64 {
            Positions::Medium(copy(self, i, delta, |n| n as u32)?)
        } else {
            Positions::Large(copy(self, i, delta, |n| n)?)
        };
        Ok(())
    }

    fn truncate(&mut self, len: usize) {
        match &mut self.positions {
            Positions::Stride(_) => {}
            Positions::Small(v) => v.truncate(len),
            Positions::Medium(v) => v.truncate(len),
            Positions::Large(v) => v.truncate(len),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineIndex {
    groups: Vec<Group>,
    lines: usize,
    file_size: u64,
}

impl LineIndex {
    pub fn line_count(&self) -> usize {
        self.lines
    }

    pub fn empty() -> LineIndex {
        LineIndex {
            groups: vec![Group::new(0)],
            lines: 1,
            file_size: 0,
        }
    }

    #[inline]
    fn start(&self, n: usize) -> u64 {
        let group = &self.groups[n / GROUP];
        group.base + group.relative(n % GROUP)
    }

    /// Byte range `[start, end)` of line `n` including its terminator, if any.
    pub fn line_range(&self, n: usize) -> Option<(u64, u64)> {
        if n >= self.lines {
            return None;
        }
        let end = if n + 1 < self.lines {
            self.start(n + 1)
        } else {
            self.file_size
        };
        Some((self.start(n), end))
    }

    /// Iterate over absolute line starts without expanding the index.
    pub fn offsets(&self) -> impl DoubleEndedIterator<Item = u64> + ExactSizeIterator + '_ {
        (0..self.lines).map(|i| self.start(i))
    }

    pub fn file_size(&self) -> u64 {
        self.file_size
    }

    /// Zero-based line containing this byte, clamped at EOF.
    pub fn line_at_byte(&self, byte: u64) -> usize {
        let group = self.groups.partition_point(|g| g.base <= byte) - 1;
        let mut lo = group * GROUP;
        let mut hi = (lo + GROUP).min(self.lines);
        while lo + 1 < hi {
            let mid = lo + (hi - lo) / 2;
            if self.start(mid) <= byte {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        lo
    }

    #[inline]
    fn push(&mut self, position: u64) -> Result<(), CoreError> {
        // IPC, the hit list and the chunk-cache key all use 32-bit line numbers.
        if self.lines == u32::MAX as usize {
            return Err(CoreError::TooLarge);
        }
        let i = self.lines % GROUP;
        if i == 0 {
            self.groups
                .try_reserve(1)
                .map_err(|_| CoreError::TooLarge)?;
            self.groups.push(Group::new(position));
        } else {
            self.groups[self.lines / GROUP].append(i, position)?;
        }
        self.lines += 1;
        Ok(())
    }

    fn checked_end(&self, base: u64, count: usize) -> Result<u64, CoreError> {
        if base < self.start(self.lines - 1) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "line offsets moved backwards",
            )
            .into());
        }
        base.checked_add(count as u64).ok_or(CoreError::TooLarge)
    }

    /// Append an ASCII-compatible span. A failed extension leaves the
    /// previous line ranges intact, including the old last line.
    pub fn extend(&mut self, appended: &[u8], base_offset: u64) -> Result<(), CoreError> {
        let end = self.checked_end(base_offset, appended.len())?;
        let previous = self.lines;
        for i in memchr::memchr_iter(b'\n', appended) {
            if let Err(e) = self.push(base_offset + i as u64 + 1) {
                self.rollback_append(previous, self.file_size);
                return Err(e);
            }
        }
        self.file_size = end;
        Ok(())
    }

    /// Scan aligned UTF-16 code units, preserving a split unit across reads.
    /// The even base position includes a pending byte, when present.
    pub fn extend_u16(
        &mut self,
        appended: &[u8],
        base_offset: u64,
        pattern: u16,
        little_endian: bool,
        carry: &mut Option<u8>,
    ) -> Result<(), CoreError> {
        let buffered = usize::from(carry.is_some());
        let end = self.checked_end(base_offset, appended.len().saturating_add(buffered))?;
        if appended.is_empty() {
            return Ok(());
        }
        let pair = if little_endian {
            pattern.to_le_bytes()
        } else {
            pattern.to_be_bytes()
        };
        let previous = self.lines;
        if carry.is_some_and(|first| [first, appended[0]] == pair) {
            self.push(base_offset + 2)?;
        }
        let bytes = &appended[buffered..];
        let start = base_offset + (2 * buffered) as u64;
        // Scan for the nonzero byte first. A NUL is very common in UTF-16.
        let at = usize::from(pair[0] == 0);
        for p in memchr::memchr_iter(pair[at], bytes) {
            if p % 2 != at {
                continue;
            }
            let i = p - at;
            if bytes.get(i..i + 2) == Some(&pair[..]) {
                if let Err(e) = self.push(start + i as u64 + 2) {
                    self.rollback_append(previous, self.file_size);
                    return Err(e);
                }
            }
        }
        *carry = if bytes.len().is_multiple_of(2) {
            None
        } else {
            bytes.last().copied()
        };
        self.file_size = end - u64::from(carry.is_some());
        Ok(())
    }

    pub(super) fn rollback_append(&mut self, lines: usize, size: u64) {
        self.groups.truncate(lines.div_ceil(GROUP));
        self.groups[(lines - 1) / GROUP].truncate((lines - 1) % GROUP + 1);
        self.lines = lines;
        self.file_size = size;
    }

    pub fn set_file_size(&mut self, size: u64) {
        self.file_size = size;
    }
}

pub fn build(data: &[u8]) -> Result<LineIndex, CoreError> {
    let mut index = LineIndex::empty();
    index.extend(data, 0)?;
    Ok(index)
}

pub fn build_aligned(
    data: &[u8],
    pattern: u16,
    little_endian: bool,
) -> Result<LineIndex, CoreError> {
    let mut index = LineIndex::empty();
    index.extend_u16(data, 0, pattern, little_endian, &mut None)?;
    index.set_file_size(data.len() as u64);
    Ok(index)
}

/// Streaming builder over a known file size. Reject a truncated or growing
/// input instead of inventing the byte range of its last line.
pub struct LineIndexBuilder {
    index: LineIndex,
    file_size: u64,
    error: Option<CoreError>,
}

impl LineIndexBuilder {
    pub fn new(file_size: u64) -> Self {
        Self {
            index: LineIndex::empty(),
            file_size,
            error: None,
        }
    }

    pub fn push_chunk(&mut self, bytes: &[u8]) {
        if self.error.is_none() {
            self.error = self.index.extend(bytes, self.index.file_size).err();
        }
    }

    pub fn finish(self) -> Result<LineIndex, CoreError> {
        if let Some(e) = self.error {
            return Err(e);
        }
        if self.index.file_size != self.file_size {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "index size differs from source",
            )
            .into());
        }
        Ok(self.index)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offs(idx: &LineIndex) -> Vec<u64> {
        idx.offsets().collect()
    }

    #[test]
    fn empty_file_is_one_line() {
        let idx = build(b"").unwrap();
        assert_eq!(idx.line_count(), 1);
        assert_eq!(idx.line_range(0), Some((0, 0)));
    }

    #[test]
    fn no_trailing_newline_counts_last_line() {
        let idx = build(b"ab\ncd").unwrap();
        assert_eq!(idx.line_count(), 2);
        assert_eq!(idx.line_range(0), Some((0, 3))); // "ab\n"
        assert_eq!(idx.line_range(1), Some((3, 5))); // "cd"
    }

    #[test]
    fn crlf_belongs_to_previous_line() {
        let idx = build(b"ab\r\ncd").unwrap();
        assert_eq!(idx.line_count(), 2);
        // line 0 spans through the \r\n (split only on 0x0A)
        assert_eq!(idx.line_range(0), Some((0, 4))); // "ab\r\n"
        assert_eq!(idx.line_range(1), Some((4, 6))); // "cd"
    }

    #[test]
    fn utf16le_scan_even_aligned_only() {
        // [0x41,0x0A] = code unit 0x0A41 (0x0A at odd byte -> NOT a break),
        // [0x0A,0x00] = code unit 0x000A (real LF at even byte -> break).
        let data = [0x41u8, 0x0A, 0x0A, 0x00];
        let idx = build_aligned(&data, 0x000A, true).unwrap();
        assert_eq!(idx.line_count(), 2, "only the aligned 0x000A is a break");
        assert_eq!(offs(&idx), vec![0, 4]);
    }

    #[test]
    fn utf16be_scan_even_aligned_only() {
        // Big-endian mirror of the LE test: [0x0A,0x41] = unit 0x0A41 (LF in
        // high byte, NOT a break), [0x00,0x0A] = unit 0x000A (real LF -> break).
        let data = [0x0Au8, 0x41, 0x00, 0x0A];
        let idx = build_aligned(&data, 0x000A, false).unwrap();
        assert_eq!(idx.line_count(), 2, "only the aligned 0x000A is a break");
        assert_eq!(offs(&idx), vec![0, 4]);
    }

    #[test]
    fn builder_rejects_incomplete_source() {
        let mut b = LineIndexBuilder::new(5);
        b.push_chunk(b"a\n");
        assert!(matches!(b.finish(), Err(CoreError::Io(_))));
    }

    #[test]
    fn mixed_width_positions_cross_4gib_and_rollback() {
        let boundary = 1_u64 << 32;
        let mut idx = build(b"a\nb\nc").unwrap();
        idx.extend(b"\n", 70_000).unwrap();
        idx.extend(b"A\nB\nC", boundary - 2).unwrap();
        assert_eq!(offs(&idx), [0, 2, 4, 70_001, boundary, boundary + 2]);
        assert_eq!(idx.line_at_byte(boundary - 1), 3);
        assert_eq!(idx.line_at_byte(boundary), 4);
        assert_eq!(idx.line_range(4), Some((boundary, boundary + 2)));
        assert_eq!(idx.line_range(5), Some((boundary + 2, boundary + 3)));
        idx.rollback_append(3, 5);
        idx.extend(b"d\neee\n", 5).unwrap();
        assert_eq!(offs(&idx), [0, 2, 4, 7, 11]);
    }

    #[test]
    fn uniform_records_need_no_per_line_offset_table() {
        let mut idx = build(&b"123456789\n".repeat(10_000)).unwrap();
        assert!(idx
            .groups
            .iter()
            .all(|b| matches!(b.positions, Positions::Stride(_))));
        assert_eq!(idx.groups.len(), 10_001usize.div_ceil(GROUP));
        idx.extend(b"now a longer record\n", 100_000).unwrap();
        assert!(matches!(
            idx.groups.last().unwrap().positions,
            Positions::Small(_)
        ));
        assert_eq!(idx.line_range(10_000), Some((100_000, 100_020)));
    }

    #[test]
    fn every_group_preserves_absolute_ranges_and_binary_search() {
        let mut idx = LineIndex::empty();
        let mut expected = vec![0_u64];
        let mut base = 5_u64 << 30;
        for i in 0..(GROUP * 5 + 19) {
            base += (i * 83 % (if i >= 2 * GROUP { 9000 } else { 140 })) as u64;
            idx.extend(b"\n", base).unwrap();
            base += 1;
            expected.push(base);
        }
        assert_eq!(offs(&idx), expected);
        for (i, w) in expected.windows(2).enumerate() {
            assert_eq!(idx.line_at_byte(w[0]), i);
            assert_eq!(idx.line_at_byte(w[1] - 1), i);
            assert_eq!(idx.line_range(i), Some((w[0], w[1])));
        }
        idx.rollback_append(GROUP - 1, expected[GROUP - 1] - 1);
        idx.extend(b"\n\n", expected[GROUP - 1] - 1).unwrap();
        assert_eq!(
            idx.line_range(GROUP - 1),
            Some((expected[GROUP - 1], expected[GROUP - 1] + 1))
        );
    }

    #[test]
    fn split_utf16_newline_straddles_four_gib() {
        for le in [true, false] {
            let mut idx = LineIndex::empty();
            let mut carry = None;
            let lf = if le { [10, 0] } else { [0, 10] };
            let base = (1_u64 << 32) - 2;
            idx.extend_u16(&lf[..1], base, 10, le, &mut carry).unwrap();
            assert_eq!(carry, Some(lf[0]));
            idx.extend_u16(&lf[1..], base, 10, le, &mut carry).unwrap();
            idx.extend_u16(&lf, base + 2, 10, le, &mut carry).unwrap();
            assert_eq!(offs(&idx), [0, base + 2, base + 4]);
            assert_eq!(idx.file_size(), base + 4);
        }
    }

    #[test]
    fn builder_chunks_equal_whole() {
        let data = b"line1\nline2\nline3\n\ntrailing".to_vec();
        let whole = build(&data).unwrap();
        for &size in &[1usize, 3, 8 * 1024 * 1024] {
            let mut b = LineIndexBuilder::new(data.len() as u64);
            for chunk in data.chunks(size.max(1)) {
                b.push_chunk(chunk);
            }
            assert_eq!(b.finish().unwrap(), whole, "chunk size {size}");
        }
    }

    #[test]
    fn scanner_splits_on_every_lf_regardless_of_bytes() {
        // The raw scanner is content-agnostic: it splits on every 0x0A. Note
        // this is NOT a valid GB18030 4-byte sequence — GB18030 trail bytes are
        // 0x30-0x39, so 0x0A can never be one; for every supported codec 0x0A
        // is only ever a real newline. The bytes are arbitrary and just pin the
        // split / no-panic behavior; display merge-retry lives in DocFile.
        let data = [0x81u8, 0x30, 0x88, 0x0A, b'x', b'\n'];
        let idx = build(&data).unwrap();
        // 0x0A at index 3 splits (line1 starts at 4), final 0x0A at index 5
        // splits again (line2 starts at 6, empty) => 3 lines
        assert_eq!(idx.line_count(), 3);
        assert_eq!(idx.line_range(2), Some((6, 6)));
    }

    #[test]
    fn line_at_byte_maps_to_containing_line() {
        let idx = build(b"aaa\nbb\ncccc").unwrap();
        assert_eq!(idx.line_at_byte(0), 0);
        assert_eq!(idx.line_at_byte(3), 0); // the \n at index 3 belongs to line 0
        assert_eq!(idx.line_at_byte(4), 1);
        assert_eq!(idx.line_at_byte(7), 2);
    }

    #[test]
    fn extend_after_trailing_lf() {
        let mut idx = build(b"a\nb\n").unwrap(); // [0,2,4] (trailing empty line)
        idx.extend(b"c\n", 4).unwrap();
        assert_eq!(offs(&idx), vec![0, 2, 4, 6]);
        assert_eq!(idx.file_size(), 6);
    }

    #[test]
    fn extend_after_no_trailing_lf() {
        let mut idx = build(b"a\nb").unwrap(); // [0,2], size 3
        idx.extend(b"\nc", 3).unwrap();
        assert_eq!(offs(&idx), vec![0, 2, 4]);
        assert_eq!(idx.line_range(2), Some((4, 5)));
    }

    #[test]
    fn extend_empty_noop() {
        let mut idx = build(b"a\n").unwrap();
        idx.extend(b"", 2).unwrap();
        assert_eq!(offs(&idx), vec![0, 2]);
        assert_eq!(idx.file_size(), 2);
    }

    #[test]
    fn extend_multiple_lf() {
        let mut idx = build(b"").unwrap();
        idx.extend(b"x\ny\n", 0).unwrap();
        assert_eq!(offs(&idx), vec![0, 2, 4]);
    }

    #[test]
    fn extend_overflow_rejected() {
        let mut idx = build(b"").unwrap();
        assert!(matches!(
            idx.extend(b"\n", u64::MAX),
            Err(CoreError::TooLarge)
        ));
    }
}

#[cfg(test)]
mod extend_u16_tests {
    use super::*;

    /// Feed `data` through extend_u16 in `chunk`-byte pieces; result must match
    /// the whole-buffer build_aligned.
    fn assert_streaming(data: &[u8], chunk: usize, le: bool) {
        let whole = build_aligned(data, 0x000A, le).unwrap();
        let mut idx = LineIndex::empty();
        let mut carry: Option<u8> = None;
        let mut base = 0u64;
        let mut i = 0usize;
        while i < data.len() {
            let end = (i + chunk).min(data.len());
            idx.extend_u16(&data[i..end], base, 0x000A, le, &mut carry)
                .unwrap();
            base = idx.file_size();
            i = end;
        }
        idx.set_file_size(data.len() as u64);
        assert!(idx.offsets().eq(whole.offsets()), "le={le} chunk={chunk}");
        assert_eq!(idx.file_size(), whole.file_size());
    }

    #[test]
    fn extend_u16_matches_whole_scan_with_odd_chunks() {
        // Noise with 0x0A bytes at BOTH parities: only even-aligned units count.
        let mut data: Vec<u8> = Vec::new();
        for i in 0..4096u32 {
            data.extend_from_slice(&i.to_le_bytes());
            if i % 3 == 0 {
                data.push(0x0A); // odd-position LF high byte: NOT a break
            }
            if i % 5 == 0 {
                data.push(0x0A);
                data.push(0x00); // LE code unit 0x000A at even offset: break
            }
        }
        for &chunk in &[1usize, 2, 3, 7, 64] {
            assert_streaming(&data, chunk, true);
            assert_streaming(&data, chunk, false);
        }
    }

    #[test]
    fn overflow_does_not_consume_the_carried_byte_or_modify_offsets() {
        let mut idx = LineIndex::empty();
        let mut carry = Some(10);
        assert!(idx
            .extend_u16(&[0, 0], u64::MAX - 1, 10, true, &mut carry)
            .is_err());
        assert_eq!(carry, Some(10));
        assert_eq!(idx, LineIndex::empty());
        assert!(idx.extend(b"\n", u64::MAX).is_err());
        assert_eq!(idx, LineIndex::empty());
    }

    #[test]
    fn extend_u16_carry_survives_into_next_call() {
        // 0x0A 0x00 split across two calls: the LF unit completes only after
        // the carry is consumed by the second chunk.
        let mut idx = LineIndex::empty();
        let mut carry: Option<u8> = None;
        idx.extend_u16(&[0x41, 0x42, 0x0A], 0, 0x000A, true, &mut carry)
            .unwrap();
        assert_eq!(carry, Some(0x0A));
        idx.extend_u16(&[0x00, 0x41], 2, 0x000A, true, &mut carry)
            .unwrap();
        // 0x41 is a lone odd tail byte: parked in the carry, not consumed.
        assert_eq!(carry, Some(0x41));
        assert_eq!(idx.file_size(), 4);
        assert!(idx.offsets().eq([0, 4]));
    }
}
