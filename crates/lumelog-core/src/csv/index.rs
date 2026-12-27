use super::predicate::{Key, Predicate};
use super::{
    blank, delimiter, detect_delimiter, malformed, Condition, Order, Record, MAX_COLUMNS,
    MAX_RECORD_BYTES,
};
use crate::doc::{ReadSnapshot, RecordReader};
use crate::encoding::EncodingLabel;
use crate::error::CoreError;
use std::io::{self, BufReader, Cursor, Read, Seek};
use std::ops::Range;

const SAMPLE_BYTES: usize = 64 * 1024;
const SORT_BUDGET: usize = 256 * 1024 * 1024;

#[derive(Debug)]
pub enum Data {
    File(ReadSnapshot),
    Editor(String),
}

trait ReadSeek: Read + Seek {}
impl<T: Read + Seek> ReadSeek for T {}

impl Data {
    pub fn size(&self) -> u64 {
        match self {
            Self::File(f) => f.size(),
            Self::Editor(t) => t.len() as u64,
        }
    }

    pub fn encoding(&self) -> EncodingLabel {
        match self {
            Self::File(f) => f.encoding(),
            Self::Editor(_) => EncodingLabel::Utf8,
        }
    }

    fn bom_len(&self) -> usize {
        match self {
            Self::File(f) => f.bom_len(),
            Self::Editor(_) => 0,
        }
    }

    fn read<T>(
        &self,
        f: impl FnOnce(&mut dyn ReadSeek) -> Result<T, CoreError>,
    ) -> Result<T, CoreError> {
        match self {
            Self::File(source) => source.with_reader(|file| f(file)),
            Self::Editor(text) => f(&mut Cursor::new(text.as_bytes())),
        }
    }

    fn lines<'a>(
        &self,
        reader: &'a mut dyn ReadSeek,
    ) -> Result<RecordReader<&'a mut dyn ReadSeek>, CoreError> {
        RecordReader::new(
            reader,
            self.size(),
            self.encoding(),
            self.bom_len(),
            MAX_RECORD_BYTES,
        )
    }
}

#[derive(Debug, Clone)]
pub struct Options {
    /// None detects comma, semicolon, tab or pipe and accepts Excel's sep= line.
    pub delimiter: Option<char>,
    pub header: bool,
    pub skip_lines: u64,
    pub conditions: Vec<Condition>,
    pub order: Option<Order>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            delimiter: None,
            header: true,
            skip_lines: 0,
            conditions: vec![],
            order: None,
        }
    }
}

#[derive(Debug, Default, Clone)]
pub struct Summary {
    pub delimiter: char,
    pub header: Option<Vec<String>>,
    /// Widest row, including the header and rows excluded by filters.
    pub columns: usize,
    /// All logical data records before filtering, excluding the header.
    pub records: usize,
    pub lines: u64,
    pub skipped: u64,
    pub multiline: u64,
    pub ragged: u64,
    pub first_ragged: Option<u64>,
    pub invalid_lines: u64,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct Progress {
    pub bytes: u64,
    pub records: usize,
    pub matched: usize,
    pub sorting: bool,
}

/// One cursor per visible record. Text stays at the source, so memory usage
/// is independent of the number of cells and the total file length.
#[derive(Debug, Clone, Copy)]
struct Location {
    start: u64,
    bytes: u32,
    line: u32,
}

#[derive(Debug)]
pub struct Table {
    data: Data,
    summary: Summary,
    rows: Vec<Location>,
}

pub struct Row<'a> {
    /// First physical line (one-based), even for a multi-line quoted field.
    pub line: u64,
    pub cells: &'a [String],
}

pub(super) fn check(cancelled: bool) -> Result<(), CoreError> {
    if cancelled {
        return Err(io::Error::new(io::ErrorKind::Interrupted, "已停止表格任务").into());
    }
    Ok(())
}

fn sep_hint(text: &str) -> Option<char> {
    text.get(..4)?
        .eq_ignore_ascii_case("sep=")
        .then(|| delimiter(&text[4..]).ok())
        .flatten()
}

fn dialect(
    data: &Data,
    reader: &mut dyn ReadSeek,
    options: &Options,
    cancel: &impl Fn() -> bool,
) -> Result<(char, u64), CoreError> {
    let mut sample = String::new();
    let mut input = data.lines(reader)?;
    let skip = options.skip_lines;
    let mut count = 0;
    while let Some(line) = input.next_line()? {
        check(cancel())?;
        if line.number <= skip {
            continue;
        }
        if line.number == skip + 1 {
            if let Some(hint) = sep_hint(line.body()) {
                if options.delimiter.is_none_or(|d| d == hint) {
                    return Ok((hint, skip + 1));
                }
            }
        }
        if let Some(delim) = options.delimiter {
            return Ok((delim, skip));
        }
        let mut n = line.text.len().min(SAMPLE_BYTES - sample.len());
        while !line.text.is_char_boundary(n) {
            n -= 1;
        }
        sample.push_str(&line.text[..n]);
        count += 1;
        if n < line.text.len() || sample.len() >= SAMPLE_BYTES || count >= 128 {
            break;
        }
    }
    Ok((
        options
            .delimiter
            .unwrap_or_else(|| detect_delimiter(&sample)),
        skip,
    ))
}

#[derive(Default)]
struct Index {
    rows: Vec<Location>,
    keys: Vec<(Key, Location)>,
    key_bytes: usize,
}

impl Index {
    fn push(
        &mut self,
        pos: Location,
        cells: &[String],
        order: Option<Order>,
    ) -> Result<(), CoreError> {
        if let Some(order) = order {
            let key = Key::new(
                cells.get(order.column).map_or("", String::as_str),
                order.mode,
            );
            self.key_bytes = self
                .key_bytes
                .saturating_add(key.bytes() + std::mem::size_of::<(Key, Location)>());
            if self.key_bytes > SORT_BUDGET {
                return Err(CoreError::Encoding(
                    "排序键超过 256 MiB，请先筛选行或取消排序".into(),
                ));
            }
            if self.keys.len() == self.keys.capacity() {
                // Geometric growth, bounded near the key budget.
                let max_keys = SORT_BUDGET / std::mem::size_of::<(Key, Location)>();
                let extra = self.keys.len().max(128).min(max_keys - self.keys.len());
                self.keys
                    .try_reserve_exact(extra)
                    .map_err(|_| CoreError::TooLarge)?;
            }
            self.keys.push((key, pos));
        } else {
            if self.rows.len() == self.rows.capacity() {
                self.rows.try_reserve(1).map_err(|_| CoreError::TooLarge)?;
            }
            self.rows.push(pos);
        }
        Ok(())
    }

    fn finish(
        mut self,
        order: Option<Order>,
        cancel: &impl Fn() -> bool,
    ) -> Result<Vec<Location>, CoreError> {
        if let Some(order) = order {
            sort_keys(&mut self.keys, order.descending, cancel)?;
            self.rows
                .try_reserve_exact(self.keys.len())
                .map_err(|_| CoreError::TooLarge)?;
            self.rows.extend(self.keys.into_iter().map(|(_, row)| row));
        }
        Ok(self.rows)
    }
}

// Split large partitions around their median so cancellation stays responsive
// during sorting without an additional buffer for the keys or their payloads.
fn sort_keys(
    keys: &mut [(Key, Location)],
    descending: bool,
    cancel: &impl Fn() -> bool,
) -> Result<(), CoreError> {
    check(cancel())?;
    let compare = |(a, x): &(Key, Location), (b, y): &(Key, Location)| {
        a.compare(b, descending).then_with(|| x.line.cmp(&y.line))
    };
    if keys.len() <= 32_768 {
        keys.sort_unstable_by(compare);
        return Ok(());
    }
    let (left, _, right) = keys.select_nth_unstable_by(keys.len() / 2, compare);
    sort_keys(left, descending, cancel)?;
    sort_keys(right, descending, cancel)
}

impl Table {
    /// Count without retaining row offsets or sort keys.
    pub fn summarize(
        data: &Data,
        options: &Options,
        progress: impl FnMut(Progress),
        cancel: impl Fn() -> bool,
    ) -> Result<(Summary, usize), CoreError> {
        Self::scan(data, options, progress, &cancel, |_, _| Ok(()))
    }

    pub fn build(
        data: Data,
        options: Options,
        mut progress: impl FnMut(Progress),
        cancel: impl Fn() -> bool,
    ) -> Result<Self, CoreError> {
        let mut index = Index::default();
        let (summary, matched) = Self::scan(
            &data,
            &options,
            &mut progress,
            &cancel,
            |location, cells| index.push(location, cells, options.order),
        )?;
        if options.order.is_some() {
            progress(Progress {
                bytes: data.size(),
                records: summary.records,
                matched,
                sorting: true,
            });
        }
        let rows = index.finish(options.order, &cancel)?;
        check(cancel())?;
        Ok(Self {
            data,
            summary,
            rows,
        })
    }

    fn scan(
        data: &Data,
        options: &Options,
        mut progress: impl FnMut(Progress),
        cancel: &impl Fn() -> bool,
        mut push: impl FnMut(Location, &[String]) -> Result<(), CoreError>,
    ) -> Result<(Summary, usize), CoreError> {
        if let Some(d) = options.delimiter {
            delimiter(&d.to_string())?;
        }
        let filters = options
            .conditions
            .iter()
            .enumerate()
            .map(|(i, condition)| {
                condition.compile().map_err(|e| match e {
                    CoreError::InvalidPattern(why) => {
                        CoreError::InvalidPattern(format!("第 {} 条筛选条件无效：{why}", i + 1))
                    }
                    e => e,
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let wanted = options
            .conditions
            .iter()
            .filter_map(|c| c.column)
            .chain(options.order.map(|o| o.column))
            .max();
        if wanted.is_some_and(|i| i >= MAX_COLUMNS) {
            return Err(CoreError::InvalidPattern("列号超出范围".into()));
        }
        let mut info = Summary::default();
        let mut update = Progress::default();
        progress(update);
        check(cancel())?;
        data.read(|reader| {
            let (delim, skip) = dialect(data, reader, options, cancel)?;
            info.delimiter = delim;
            let mut input = data.lines(reader)?;
            let mut rec = Record::default();
            let mut start = 0;
            let mut number = 0;
            let mut width = None;
            let mut next_update = 0;
            while let Some(line) = input.next_line()? {
                check(cancel())?;
                info.lines = line.number;
                update.bytes = line.end;
                if line.end >= next_update {
                    progress(update);
                    next_update = line.end + 512 * 1024;
                }
                if line.number <= skip || (!rec.quoted && blank(&line.text)) {
                    info.skipped += 1;
                    continue;
                }
                if !rec.quoted {
                    start = line.start;
                    number = line.number;
                }
                if line.invalid {
                    info.invalid_lines += 1;
                }
                if line.end - start > MAX_RECORD_BYTES as u64 {
                    return Err(malformed(number, "超过 16 MiB，请核对引号或改用文本查看"));
                }
                if !rec.feed(&line.text, delim, number)? {
                    continue;
                }
                info.columns = info.columns.max(rec.cells.len());
                let expected = *width.get_or_insert(rec.cells.len());
                if options.header && info.header.is_none() {
                    info.header = Some(rec.cells.clone());
                    continue;
                }
                if rec.cells.len() != expected {
                    info.ragged += 1;
                    info.first_ragged.get_or_insert(number);
                }
                if number != line.number {
                    info.multiline += 1;
                }
                info.records += 1;
                update.records = info.records;
                if !matches_all(&filters, &rec.cells) {
                    continue;
                }
                push(
                    Location {
                        start,
                        bytes: (line.end - start) as u32,
                        line: u32::try_from(number).map_err(|_| CoreError::TooLarge)?,
                    },
                    &rec.cells,
                )?;
                update.matched += 1;
            }
            if rec.quoted {
                return Err(malformed(number, "缺少结束引号"));
            }
            Ok(())
        })?;
        if let Some(i) = wanted.filter(|i| *i >= info.columns) {
            return Err(CoreError::InvalidPattern(format!(
                "表格只有 {} 列，找不到第 {} 列",
                info.columns,
                i + 1
            )));
        }
        update.bytes = data.size();
        progress(update);
        check(cancel())?;
        Ok((info, update.matched))
    }

    pub fn summary(&self) -> &Summary {
        &self.summary
    }
    pub fn len(&self) -> usize {
        self.rows.len()
    }
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }
    pub fn encoding(&self) -> EncodingLabel {
        self.data.encoding()
    }

    /// Read only the requested range, already in the chosen view order. Both
    /// export and display go through this path, including after numeric sorts.
    pub fn visit(
        &self,
        range: Range<usize>,
        visit: impl FnMut(Row<'_>) -> Result<(), CoreError>,
    ) -> Result<(), CoreError> {
        self.visit_checked(range, visit, || false)
    }

    pub(super) fn visit_checked(
        &self,
        range: Range<usize>,
        mut visit: impl FnMut(Row<'_>) -> Result<(), CoreError>,
        cancel: impl Fn() -> bool,
    ) -> Result<(), CoreError> {
        let mut locs = self.rows.get(range).ok_or(CoreError::LineOutOfRange)?;
        self.data.read(|file| {
            let mut reader = BufReader::with_capacity(64 * 1024, file);
            let mut offset = 0;
            let mut bytes = Vec::new();
            let mut plan = Vec::new();
            let mut record = Record::default();
            let encoding = self.encoding().encoding();
            while !locs.is_empty() {
                check(cancel())?;
                // Read a bounded batch in disk order. A sorted or reversed view
                // would otherwise cause a new 64 KiB read per displayed row.
                // The destination range restores view order without moving text.
                plan.clear();
                let mut size = 0;
                for loc in locs.iter().take(65_536) {
                    let end = size + loc.bytes as usize;
                    if end > 8 * 1024 * 1024 && size > 0 {
                        break;
                    }
                    plan.push((loc.start, size..end));
                    size = end;
                }
                let (batch, remaining) = locs.split_at(plan.len());
                locs = remaining;
                plan.sort_unstable_by_key(|(start, _)| *start);
                bytes.resize(size, 0);
                for (start, dest) in &plan {
                    check(cancel())?;
                    if *start != offset {
                        let distance = i64::try_from(*start).map_err(|_| CoreError::TooLarge)?
                            - i64::try_from(offset).map_err(|_| CoreError::TooLarge)?;
                        reader.seek_relative(distance)?;
                    }
                    reader.read_exact(&mut bytes[dest.clone()])?;
                    offset = *start + dest.len() as u64;
                }
                let mut view = &bytes[..];
                for loc in batch {
                    check(cancel())?;
                    let (raw, rest) = view.split_at(loc.bytes as usize);
                    view = rest;
                    let (text, _) = encoding.decode_without_bom_handling(raw);
                    let line = u64::from(loc.line);
                    if !record.feed(&text, self.summary.delimiter, line)? {
                        return Err(malformed(line, "缺少结束引号"));
                    }
                    visit(Row {
                        line,
                        cells: &record.cells,
                    })?;
                }
            }
            Ok(())
        })
    }
}

fn matches_all(filters: &[Predicate], cells: &[String]) -> bool {
    filters.iter().all(|f| f.allows(cells))
}
