//! Pixel level column detection (spec §10.2, Phase 1.5).
//!
//! The CTC peaks of the recognizer are too coarse to tell a letter spacing
//! from a word spacing, so the *columns* of a table screenshot are found in
//! the pixels instead: the vertical ink projection of a table has empty
//! strips between the columns, and those strips are exact.
//!
//! Project each text band independently. An isolated heading can span a
//! gutter and a row may contain nothing but a single digit in a column.

use crate::ocr::DecodedImage;

/// Tuning for the column detection.
#[derive(Debug, Clone, Copy)]
pub struct ColumnOptions {
    /// A gap must be at least this many pixels wide to count as a separator.
    pub min_gap_px: i32,
    /// A column gap may have ink on at most this fraction of the text rows.
    ///
    /// This tolerates a heading that spans multiple columns.
    pub max_ink_rows: f32,
    /// Minimum ink coverage of a row for it to count as a horizontal rule.
    pub rule_row_coverage: f32,
    /// Maximum height of a horizontal rule in pixels.
    pub rule_max_height: i32,
    /// Fraction of the text rows a gap must repeat in to count as a column gap.
    pub min_repeated_rows: f32,
    /// How far (pixels) the ink edges may be from the gap and still count as
    /// aligned.
    pub align_tolerance_px: i32,
}

impl Default for ColumnOptions {
    fn default() -> Self {
        ColumnOptions {
            // A column gap is much wider than the spacing inside a value
            // (e.g. the spaces between the bytes of "00 1A 2B"): 12px keeps
            // the two apart.
            min_gap_px: 12,
            max_ink_rows: 0.1,
            rule_row_coverage: 0.6,
            rule_max_height: 3,
            min_repeated_rows: 0.3,
            align_tolerance_px: 3,
        }
    }
}

/// One column of the table, in image pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ColumnStrip {
    /// Left edge (inclusive).
    pub x0: i32,
    /// Right edge (exclusive).
    pub x1: i32,
}

impl ColumnStrip {
    /// Width in pixels.
    pub fn width(&self) -> i32 {
        self.x1 - self.x0
    }
}

/// Grayscale + Otsu threshold: `true` means ink.
pub fn binarize(image: &DecodedImage) -> Vec<bool> {
    let (w, h) = (image.width as usize, image.height as usize);
    let mut gray = vec![0u8; w * h];
    for (i, px) in image.bgra.chunks(4).enumerate() {
        // BGRA → luminance
        let g = (0.114 * px[0] as f32 + 0.587 * px[1] as f32 + 0.299 * px[2] as f32) as u32;
        gray[i] = g.min(255) as u8;
    }
    // Otsu: pick the threshold that maximizes the between class variance.
    let mut hist = [0u32; 256];
    for g in gray.iter() {
        hist[*g as usize] += 1;
    }
    let total = gray.len() as u64;
    let mut sum_all = 0u64;
    for (i, c) in hist.iter().enumerate() {
        sum_all += *c as u64 * i as u64;
    }
    let mut sum_b = 0u64;
    let mut w_b = 0u64;
    let mut best = (0f64, 0usize);
    for (t, count) in hist.iter().enumerate() {
        w_b += *count as u64;
        if w_b == 0 {
            continue;
        }
        let w_f = total - w_b;
        if w_f == 0 {
            break;
        }
        sum_b += *count as u64 * t as u64;
        let m_b = sum_b as f64 / w_b as f64;
        let m_f = (sum_all - sum_b) as f64 / w_f as f64;
        let between = w_b as f64 * w_f as f64 * (m_b - m_f) * (m_b - m_f);
        if between > best.0 {
            best = (between, t);
        }
    }
    let threshold = best.1 as u8;
    // In a terminal screenshot the white glyphs are the minority. Treating
    // the dark background as ink used to turn the entire image into one block.
    let dark: u64 = hist[..=threshold as usize].iter().map(|n| *n as u64).sum();
    let inverted = dark > total / 2;
    gray.iter().map(|g| (*g <= threshold) != inverted).collect()
}

fn ranges(bits: &[bool], join: usize) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    for (i, bit) in bits.iter().enumerate() {
        if !bit {
            continue;
        }
        if let Some((_, end)) = out.last_mut() {
            if i - *end <= join {
                *end = i + 1;
                continue;
            }
        }
        out.push((i, i + 1));
    }
    out
}

/// Suppress thin horizontal and vertical rules. Each projection is computed
/// once, including on uniform backgrounds and dark terminal screenshots.
fn without_rules(image: &DecodedImage, opts: &ColumnOptions) -> Vec<bool> {
    let (w, h) = (image.width as usize, image.height as usize);
    let mut ink = binarize(image);
    if w < 8 || h < 8 {
        return ink;
    }
    let mut cols = vec![0usize; w];
    let dense: Vec<_> = ink
        .chunks_exact(w)
        .map(|row| {
            let mut count = 0;
            for (x, &on) in row.iter().enumerate() {
                if on {
                    count += 1;
                    cols[x] += 1;
                }
            }
            count as f32 >= opts.rule_row_coverage * w as f32
        })
        .collect();
    let thickness = opts.rule_max_height.max(0) as usize;
    for (y0, y1) in ranges(&dense, 0) {
        if y1 - y0 <= thickness {
            ink[y0 * w..y1 * w].fill(false);
        }
    }
    let dense: Vec<_> = cols
        .iter()
        .map(|&n| n as f32 >= opts.rule_row_coverage * h as f32)
        .collect();
    for (x0, x1) in ranges(&dense, 0) {
        if x1 - x0 <= thickness {
            for row in ink.chunks_exact_mut(w) {
                row[x0..x1].fill(false);
            }
        }
    }
    ink
}

/// A single baseline in source pixels. Runs span all glyphs, including
/// isolated digits and the ends of long, space-separated values.
#[derive(Debug)]
pub(crate) struct TextBand {
    pub y0: i32,
    pub y1: i32,
    pub runs: Vec<(i32, i32)>,
}

impl TextBand {
    /// A merged heading can cross several inferred columns. Only split if
    /// there is a real blank gutter in this row, never through a word.
    pub fn cells(&self, bounds: &[lumelog_core::ocr::ColumnSpan]) -> Vec<&[(i32, i32)]> {
        let mut result = Vec::new();
        let mut start = 0;
        let min_gap = ((self.y1 - self.y0) * 2 / 3).max(5);
        for bound in bounds.iter().take(bounds.len().saturating_sub(1)) {
            let i = self.runs.partition_point(|&(_, end)| end <= bound.x1);
            if i <= start || i >= self.runs.len() {
                continue;
            }
            let gap = self.runs[i].0 - self.runs[i - 1].1;
            if self.runs[i].0 >= bound.x1 && gap >= min_gap {
                result.push(&self.runs[start..i]);
                start = i;
            }
        }
        if start < self.runs.len() {
            result.push(&self.runs[start..]);
        }
        result
    }
}

/// Use the same row bands when inferring the columns and cropping cells.
/// Counting raw scanlines lets one large heading hide a real column gap.
pub(crate) fn table_layout(
    image: &DecodedImage,
    opts: &ColumnOptions,
) -> (Vec<ColumnStrip>, Vec<TextBand>) {
    let w = image.width as usize;
    let full = vec![ColumnStrip {
        x0: 0,
        x1: w as i32,
    }];
    if w < 8 || image.height < 8 {
        return (full, vec![]);
    }
    let ink = without_rules(image, opts);
    let occupied: Vec<_> = ink
        .chunks_exact(w)
        .map(|row| row.iter().any(|&x| x))
        .collect();
    let mut bands = Vec::new();
    let mut counts = vec![0usize; w];
    let mut projected = vec![false; w];
    let row_ranges = ranges(&occupied, 1);
    let has_text_height = row_ranges.iter().any(|(y0, y1)| y1 - y0 >= 3);
    for (y0, y1) in row_ranges {
        // Ignore isolated speckles among normal lines. When all rows are
        // thin, still use their repeated alignment for column detection.
        if has_text_height && y1 - y0 < 3 {
            continue;
        }
        projected.fill(false);
        for row in ink[y0 * w..y1 * w].chunks_exact(w) {
            for (present, &pixel) in projected.iter_mut().zip(row) {
                *present |= pixel;
            }
        }
        for (count, &present) in counts.iter_mut().zip(&projected) {
            *count += usize::from(present);
        }
        let runs = ranges(&projected, 0)
            .into_iter()
            .map(|(a, b)| (a as i32, b as i32))
            .collect();
        bands.push(TextBand {
            y0: y0 as i32,
            y1: y1 as i32,
            runs,
        });
    }
    if bands.is_empty() {
        return (full, bands);
    }
    let mut heights: Vec<_> = bands.iter().map(|r| r.y1 - r.y0).collect();
    heights.sort_unstable();
    let typical = heights[heights.len() / 2];
    // A title above the table may span a gutter. Repeated gaps between
    // individual bytes are narrower than a glyph height at the same scale.
    let allowed = ((bands.len() as f32 * opts.max_ink_rows).round() as usize)
        .min(bands.len().saturating_sub(1) / 2);
    let needed = ((bands.len() as f32 * opts.min_repeated_rows).ceil() as usize)
        .max(2)
        .min(bands.len());
    let min_gap = opts.min_gap_px.max(typical + typical / 4);
    let tol = opts.align_tolerance_px.max(1);
    let sparse: Vec<_> = counts.iter().map(|&n| n <= allowed).collect();
    let mut strips = Vec::new();
    let mut cursor = 0;
    for (a, b) in ranges(&sparse, 0) {
        let (a, b) = (a as i32, b as i32);
        if b - a < min_gap || a == 0 || b == w as i32 {
            continue;
        }
        let aligned = bands
            .iter()
            .filter(|row| {
                let i = row.runs.partition_point(|&(_, end)| end <= b);
                i > 0
                    && row
                        .runs
                        .get(i)
                        .is_some_and(|(start, _)| (*start - b).abs() <= tol)
            })
            .count();
        if aligned >= needed {
            strips.push(ColumnStrip { x0: cursor, x1: a });
            cursor = b;
        }
    }
    strips.push(ColumnStrip {
        x0: cursor,
        x1: w as i32,
    });
    (strips, bands)
}

pub fn column_strips(image: &DecodedImage, opts: &ColumnOptions) -> Vec<ColumnStrip> {
    table_layout(image, opts).0
}

/// Leave room for an unusually long header or value at the end of a
/// left-aligned column. The next column starts at a repeated ink edge.
pub(crate) fn column_bounds(strips: &[ColumnStrip]) -> Vec<lumelog_core::ocr::ColumnSpan> {
    let mut bounds = Vec::with_capacity(strips.len());
    let mut x0 = 0;
    for (i, strip) in strips.iter().enumerate() {
        let x1 = strips.get(i + 1).map_or(strip.x1, |next| {
            next.x0 - ((next.x0 - strip.x1) / 2).min(12)
        });
        bounds.push(lumelog_core::ocr::ColumnSpan { x0, x1 });
        x0 = x1;
    }
    bounds
}

/// Crop the image to a column strip (the pixels stay BGRA).
pub fn crop_strip(image: &DecodedImage, strip: &ColumnStrip) -> DecodedImage {
    let (w, h) = (image.width as usize, image.height as usize);
    let x0 = strip.x0.max(0) as usize;
    let x1 = (strip.x1.max(0) as usize).min(w);
    let width = x1.saturating_sub(x0).max(1);
    let mut bgra = Vec::with_capacity(width * h * 4);
    for y in 0..h {
        let start = (y * w + x0) * 4;
        bgra.extend_from_slice(&image.bgra[start..start + width * 4]);
    }
    DecodedImage {
        width: width as u32,
        height: h as u32,
        bgra,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 200×80 image with two text columns separated by a 30px gap and a
    /// horizontal rule across the whole width.
    fn table_image() -> DecodedImage {
        let (w, h) = (200usize, 80usize);
        let mut bgra = vec![255u8; w * h * 4];
        let mut put = |x: usize, y: usize| {
            let i = (y * w + x) * 4;
            bgra[i] = 0;
            bgra[i + 1] = 0;
            bgra[i + 2] = 0;
        };
        // left column text at x=10..40, right column at x=100..140
        for y in 5..15 {
            for x in 10..40 {
                put(x, y);
            }
        }
        for y in 5..15 {
            for x in 100..140 {
                put(x, y);
            }
        }
        // a table rule across the whole width
        for x in 0..w {
            put(x, 40);
        }
        DecodedImage {
            width: w as u32,
            height: h as u32,
            bgra,
        }
    }

    #[test]
    fn all_sample_tables_retain_rows_and_columns_including_dark_mode() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/ocr-samples");
        for kind in ["can-tool", "monitor-panel", "scada-alarm", "terminal-table"] {
            for quality in ["clean", "noisy"] {
                let path = root.join(format!("{kind}-{quality}.png"));
                let image = crate::ocr::decode_image(&path).unwrap();
                let (strips, bands) = table_layout(&image, &ColumnOptions::default());
                let truth = std::fs::read_to_string(path.with_extension("truth.tsv")).unwrap();
                assert_eq!(strips.len(), 5, "{path:?}");
                assert_eq!(bands.len(), truth.lines().count() + 1, "{path:?}");
                let bounds = column_bounds(&strips);
                for (i, row) in bands.iter().enumerate().skip(1) {
                    assert_eq!(row.cells(&bounds).len(), 5, "{path:?} row {i}");
                }
                if kind == "can-tool" {
                    let cells = bands[2].cells(&bounds);
                    let data = cells[3];
                    let width = data.last().unwrap().1 - data[0].0;
                    assert!(
                        width > image.width as i32 / 4,
                        "truncated payload {width}, {path:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_heading_that_crosses_a_column_cut_is_never_split_inside_a_glyph() {
        let row = TextBand {
            y0: 10,
            y1: 22,
            runs: vec![(0, 4), (7, 21), (23, 28), (55, 60)],
        };
        let bounds = column_bounds(&[
            ColumnStrip { x0: 0, x1: 10 },
            ColumnStrip { x0: 24, x1: 30 },
            ColumnStrip { x0: 55, x1: 80 },
        ]);
        let cells = row.cells(&bounds);
        assert_eq!(cells.len(), 2);
        assert_eq!(cells[0], &row.runs[..3]);
        assert_eq!(cells[1], &[(55, 60)]);
    }

    #[test]
    fn finds_the_gap_between_two_columns() {
        let strips = column_strips(&table_image(), &ColumnOptions::default());
        assert_eq!(strips.len(), 2, "strips: {:?}", strips);
        assert!(strips[0].x1 <= 50, "left column ends before the gap");
        assert!(strips[1].x0 >= 90, "right column starts after the gap");
    }

    #[test]
    fn a_horizontal_rule_does_not_hide_the_columns() {
        // The rule covers every column; without removing it the projection
        // would never reach zero and no gap would be found.
        let strips = column_strips(&table_image(), &ColumnOptions::default());
        assert!(strips.len() >= 2);
    }

    #[test]
    fn plain_text_yields_one_strip() {
        let (w, h) = (120usize, 40usize);
        let mut bgra = vec![255u8; w * h * 4];
        for y in 5..15 {
            for x in 5..60 {
                let i = (y * w + x) * 4;
                bgra[i] = 0;
                bgra[i + 1] = 0;
                bgra[i + 2] = 0;
            }
        }
        let image = DecodedImage {
            width: w as u32,
            height: h as u32,
            bgra,
        };
        let strips = column_strips(&image, &ColumnOptions::default());
        assert_eq!(strips.len(), 1);
    }

    /// A table whose values are wide and shift from row to row: the gap
    /// between the columns is aligned, the gaps inside the values are not.
    #[test]
    fn alignment_beats_width() {
        let (w, h) = (240usize, 90usize);
        let mut bgra = vec![255u8; w * h * 4];
        let mut put = |x: usize, y: usize| {
            let i = (y * w + x) * 4;
            bgra[i] = 0;
            bgra[i + 1] = 0;
            bgra[i + 2] = 0;
        };
        // Two columns: the left one at x=10, the right one at x=140.
        for row in 0..3 {
            let y = 10 + row * 25;
            // left cell: a short value
            for x in 10..40 {
                put(x, y);
            }
            // right cell: a value whose internal gap moves from row to row
            let gap = 150 + row * 6;
            for x in 140..gap {
                put(x, y);
            }
            for x in (gap + 14)..(gap + 40) {
                put(x, y);
            }
        }
        let image = DecodedImage {
            width: w as u32,
            height: h as u32,
            bgra,
        };
        let strips = column_strips(&image, &ColumnOptions::default());
        assert_eq!(strips.len(), 2, "strips: {:?}", strips);
        // The column gap is at x≈140, the shifting inner gap must not split it.
        assert!(
            strips[1].x0 >= 130 && strips[1].x0 <= 150,
            "right column starts at {}",
            strips[1].x0
        );
    }

    #[test]
    fn crop_keeps_the_rows_and_cuts_the_columns() {
        let image = table_image();
        let strip = ColumnStrip { x0: 100, x1: 140 };
        let cropped = crop_strip(&image, &strip);
        assert_eq!(cropped.width, 40);
        assert_eq!(cropped.height, 80);
        assert_eq!(cropped.bgra.len(), 40 * 80 * 4);
    }
}
