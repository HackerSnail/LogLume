//! PP-OCR via ONNX Runtime from the offline component package (spec §8).
//!
//! The native ONNX Runtime library lives in the component and is loaded at
//! runtime with `ort::init_from` — the main binary never links it, so the
//! installer stays small (P6). The pipeline is the classic PP-OCR two stages:
//!
//! ```text
//! image → det (DB) → text boxes → rec (CTC) → text per box → word boxes
//! ```
//!
//! No direction classifier (the input is always upright) and no separate
//! English model (the `ch` model covers Chinese, English and digits).

use crate::ocr::columns::{column_bounds, table_layout, ColumnOptions, TextBand};
use crate::ocr::component;
use crate::ocr::{DecodedImage, LanguageChoice, OcrError, Progress};
use lumelog_core::ocr::{ColumnSpan, WordBox};
use std::path::Path;
use std::sync::OnceLock;

/// Detection thresholds (PP-OCR defaults).
const DET_THRESHOLD: f32 = 0.3;
const DET_UNCLIP_RATIO: f32 = 1.5;
/// Recognition input height; the width follows the box aspect ratio.
const REC_HEIGHT: usize = 48;
// The component accepts dynamic widths. Keep a full cell together whenever
// possible, with a bounded input for exceptionally long lines.
const REC_MAX_WIDTH: usize = 1024;
const REC_MAX_ASPECT: f32 = REC_MAX_WIDTH as f32 / REC_HEIGHT as f32;
/// Overlap between two chunks, so a word cut at a seam still appears whole in
/// the next chunk (the duplicated characters are dropped afterwards).
const CHUNK_OVERLAP_PX: i32 = 24;

/// One detected text box in image pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TextBox {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    /// Detection confidence (mean probability inside the box).
    pub score: f32,
}

/// Run the PP-OCR pipeline over an image.
///
/// Returns the words and — in table mode — the column spans the caller should
/// use instead of the gap based column detection.
/// Words, the column spans when the engine found the table structure, and the
/// language tag.
pub type OcrWords = (Vec<WordBox>, Option<Vec<ColumnSpan>>, String);

pub fn recognize(
    image: &DecodedImage,
    _language: LanguageChoice,
    progress: Progress<'_>,
) -> Result<OcrWords, OcrError> {
    progress("查找 OCR 组件包", 18)?;
    let comp = component::locate(component::COMPONENT_VERSION)
        .map_err(|e| OcrError::new("component_missing", format!("{}", e)))?;

    progress("加载 ONNX Runtime", 20)?;
    let runtime = comp.runtime_path();
    let env = environment(&runtime)?;

    let det = comp
        .det_model_path()
        .ok_or_else(|| OcrError::new("component_invalid", "组件包缺少检测模型"))?;
    let rec = comp
        .rec_model_path()
        .ok_or_else(|| OcrError::new("component_invalid", "组件包缺少识别模型"))?;
    let dict = comp
        .manifest
        .dict
        .as_ref()
        .map(|d| comp.root.join(&d.path))
        .ok_or_else(|| OcrError::new("component_invalid", "组件包缺少字符字典"))?;
    let chars = read_dict(&dict)?;

    progress("检测表格列", 30)?;
    let (strips, rows) = table_layout(image, &ColumnOptions::default());
    let mut recognizer = load_model(env, &rec)?;
    if strips.len() >= 2 && rows.len() >= 2 {
        let bounds = column_bounds(&strips);
        let words = recognize_table(&mut recognizer, &chars, image, &rows, &bounds, progress)?;
        if !words.is_empty() {
            return Ok((words, Some(bounds), "zh+en".to_string()));
        }
    }

    progress("检测文字", 40)?;
    let boxes = detect(env, &det, image)?;
    progress("识别文字", 60)?;
    let words = recognize_boxes(&mut recognizer, &chars, image, &boxes, progress)?;
    Ok((words, None, "zh+en".to_string()))
}

fn load_model(
    env: &ort::environment::Environment,
    model: &Path,
) -> Result<ort::session::Session, OcrError> {
    let mut builder = ort::session::Session::builder(env)
        .map_err(|e| OcrError::new("component_invalid", format!("创建推理会话失败：{}", e)))?;
    builder
        .commit_from_file(model)
        .map_err(|e| OcrError::new("component_invalid", format!("加载识别模型失败：{}", e)))
}

/// The ONNX Runtime environment, created once per process.
///
/// ONNX Runtime allows a single environment per process, so a second
/// recognition run must reuse the first one instead of loading again.
fn environment(runtime: &Path) -> Result<&'static ort::environment::Environment, OcrError> {
    static ENV: OnceLock<Result<ort::environment::Environment, String>> = OnceLock::new();
    let env = ENV.get_or_init(|| {
        ort::init_from(runtime)
            .map_err(|e| format!("加载 ONNX Runtime 失败：{}", e))?
            .with_name("lumelog")
            .build()
            .map_err(|e| format!("初始化推理环境失败：{}", e))
    });
    match env {
        Ok(env) => Ok(env),
        Err(msg) => Err(OcrError::new("component_invalid", msg.clone())),
    }
}

/// Read the character dictionary (one character per line, blank is implicit).
fn read_dict(path: &std::path::Path) -> Result<Vec<char>, OcrError> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| OcrError::new("component_invalid", format!("读取字符字典失败：{}", e)))?;
    let mut chars: Vec<_> = raw
        .lines()
        .map(|l| l.chars().next().unwrap_or(' '))
        .collect();
    // The mobile recognizer's trailing space class is absent from the text
    // dictionary. Without it all word and byte separators were discarded.
    if !chars.contains(&' ') {
        chars.push(' ');
    }
    Ok(chars)
}

/// Detection stage: run the model and turn the probability map into boxes.
fn detect(
    env: &ort::environment::Environment,
    model: &std::path::Path,
    image: &DecodedImage,
) -> Result<Vec<TextBox>, OcrError> {
    let mut session = load_model(env, model)?;
    let (data, nw, nh, scale) = preprocess_det(image);
    let tensor = ort::value::Tensor::from_array((vec![1usize, 3, nh, nw], data))
        .map_err(|e| OcrError::engine(format!("构造检测输入失败：{}", e)))?;
    let outputs = session
        .run(ort::inputs!["x" => tensor])
        .map_err(|e| OcrError::engine(format!("检测推理失败：{}", e)))?;

    let (shape, prob) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|e| OcrError::engine(format!("读取检测输出失败：{}", e)))?;
    let (h, w) = (
        shape[shape.len() - 2] as usize,
        shape[shape.len() - 1] as usize,
    );
    let mut boxes = boxes_from_prob(prob, w, h, DET_THRESHOLD, scale);
    for b in &mut boxes {
        b.w = b.w.min(image.width as i32 - b.x);
        b.h = b.h.min(image.height as i32 - b.y);
    }
    boxes.retain(|b| b.w > 0 && b.h > 0);
    Ok(boxes)
}

/// Scale the image for detection: longest side to 960 (PP-OCR default),
/// rounded to a multiple of 32. Returns (pixels, width, height, scale).
fn preprocess_det(image: &DecodedImage) -> (Vec<f32>, usize, usize, f32) {
    let (w, h) = (image.width as usize, image.height as usize);
    let scale = (960.0 / w.max(h) as f32).min(1.0);
    let rw = ((w as f32 * scale).round() as usize).max(1);
    let rh = ((h as f32 * scale).round() as usize).max(1);
    let nw = rw.div_ceil(32) * 32;
    let nh = rh.div_ceil(32) * 32;
    let mut data = vec![0f32; 3 * nw * nh];
    for y in 0..rh {
        for x in 0..rw {
            // Resample across the entire image, then pad the right/bottom.
            let sx = ((2 * x + 1) * w / (2 * rw)).min(w - 1);
            let sy = ((2 * y + 1) * h / (2 * rh)).min(h - 1);
            let src = (sy * w + sx) * 4;
            let idx = y * nw + x;
            for (channel, (mean, sd)) in [(0.485, 0.229), (0.456, 0.224), (0.406, 0.225)]
                .iter()
                .enumerate()
            {
                let value = image.bgra[src + 2 - channel] as f32 / 255.0;
                data[channel * nw * nh + idx] = (value - mean) / sd;
            }
        }
    }
    (data, nw, nh, scale)
}

/// Turn the probability map into text boxes.
///
/// Connected components of the thresholded map give the boxes; a component
/// smaller than the minimum size is noise (spec §9.3's noise-box case).
fn boxes_from_prob(prob: &[f32], w: usize, h: usize, threshold: f32, scale: f32) -> Vec<TextBox> {
    let mut mask = vec![false; w * h];
    for (i, p) in prob.iter().enumerate().take(w * h) {
        mask[i] = *p >= threshold;
    }
    let mut visited = vec![false; w * h];
    let mut boxes: Vec<TextBox> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    for start in 0..w * h {
        if !mask[start] || visited[start] {
            continue;
        }
        stack.clear();
        stack.push(start);
        visited[start] = true;
        let mut min_x = w;
        let mut max_x = 0usize;
        let mut min_y = h;
        let mut max_y = 0usize;
        let mut count = 0usize;
        let mut sum = 0f32;
        while let Some(idx) = stack.pop() {
            let x = idx % w;
            let y = idx / w;
            count += 1;
            sum += prob[idx];
            min_x = min_x.min(x);
            max_x = max_x.max(x);
            min_y = min_y.min(y);
            max_y = max_y.max(y);
            for (dx, dy) in [(1i32, 0i32), (-1, 0), (0, 1), (0, -1)] {
                let nx = x as i32 + dx;
                let ny = y as i32 + dy;
                if nx < 0 || ny < 0 || nx >= w as i32 || ny >= h as i32 {
                    continue;
                }
                let n = ny as usize * w + nx as usize;
                if mask[n] && !visited[n] {
                    visited[n] = true;
                    stack.push(n);
                }
            }
        }
        let bw = max_x - min_x + 1;
        let bh = max_y - min_y + 1;
        if count < 5 || bw < 3 || bh < 3 {
            continue;
        }
        // Unclip: grow the box a bit, then scale back to image pixels.
        let grow_x = ((bw.min(bh * 2) as f32) * (DET_UNCLIP_RATIO - 1.0) / 2.0).round() as i32;
        let grow_y = ((bh as f32) * (DET_UNCLIP_RATIO - 1.0) / 2.0).round() as i32;
        let inv = if scale > 0.0 { 1.0 / scale } else { 1.0 };
        boxes.push(TextBox {
            x: ((min_x as i32 - grow_x).max(0) as f32 * inv).round() as i32,
            y: ((min_y as i32 - grow_y).max(0) as f32 * inv).round() as i32,
            w: ((bw as i32 + grow_x + grow_x.min(min_x as i32)) as f32 * inv).round() as i32,
            h: ((bh as i32 + grow_y + grow_y.min(min_y as i32)) as f32 * inv).round() as i32,
            score: sum / count as f32,
        });
    }
    boxes.sort_by_key(|b| (b.y, b.x));
    boxes
}

struct Recognition {
    text: String,
    confidence: f32,
    peaks: Vec<CharPeak>,
    steps: usize,
}

fn read_region(
    session: &mut ort::session::Session,
    chars: &[char],
    image: &DecodedImage,
    region: &TextBox,
) -> Result<Recognition, OcrError> {
    let (crop, rw) = crop_resize(image, region);
    let tensor = ort::value::Tensor::from_array((vec![1usize, 3, REC_HEIGHT, rw], crop))
        .map_err(|e| OcrError::engine(format!("构造识别输入失败：{}", e)))?;
    let outputs = session
        .run(ort::inputs!["x" => tensor])
        .map_err(|e| OcrError::engine(format!("识别推理失败：{}", e)))?;
    let (shape, data) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|e| OcrError::engine(format!("读取识别输出失败：{}", e)))?;
    let steps = shape[shape.len() - 2] as usize;
    let classes = shape[shape.len() - 1] as usize;
    let (text, confidence, peaks) = ctc_decode_with_peaks(data, steps, classes, chars);
    Ok(Recognition {
        text,
        confidence,
        peaks,
        steps,
    })
}

/// Avoid squeezing a long cell, such as a complete CAN FD payload, into
/// too few recognition steps. Prefer an unambiguous space near each seam.
fn segments(mut runs: &[(i32, i32)], limit: i32) -> Vec<&[(i32, i32)]> {
    let mut pieces = Vec::new();
    while !runs.is_empty() {
        let max_x = runs[0].0 + limit;
        let fit = runs.partition_point(|&(_, end)| end <= max_x).max(1);
        let cut = if fit < runs.len() {
            let middle = runs[0].0 + limit / 2;
            (1..=fit)
                .rev()
                .take_while(|&i| runs[i - 1].1 >= middle)
                .find(|&i| runs[i].0 - runs[i - 1].1 >= 3)
                .unwrap_or(fit)
        } else {
            fit
        };
        let (left, right) = runs.split_at(cut);
        pieces.push(left);
        runs = right;
    }
    pieces
}

/// Each row/column intersection is recognized exactly once. Horizontal ink
/// extent comes from the whole cell, even for values missed by the detector.
fn recognize_table(
    session: &mut ort::session::Session,
    chars: &[char],
    image: &DecodedImage,
    rows: &[TextBand],
    bounds: &[ColumnSpan],
    progress: Progress<'_>,
) -> Result<Vec<WordBox>, OcrError> {
    let mut words = Vec::new();
    for (r, row) in rows.iter().enumerate() {
        let pct = 35 + (r * 49 / rows.len()) as u8;
        progress("识别表格", pct)?;
        let height = row.y1 - row.y0;
        let pad = (height / 4).max(2);
        let top = if r > 0 {
            (row.y0 + rows[r - 1].y1) / 2
        } else {
            0
        };
        let bottom = rows
            .get(r + 1)
            .map_or(image.height as i32, |next| (row.y1 + next.y0) / 2);
        let y = (row.y0 - pad).max(top);
        let h = (row.y1 + pad).min(bottom) - y;
        let limit = ((h as f32 * REC_MAX_ASPECT) as i32 - 2 * pad).max(16);
        for runs in row
            .cells(bounds)
            .into_iter()
            .flat_map(|cell| segments(cell, limit))
        {
            let x0 = runs[0].0;
            let x1 = runs[runs.len() - 1].1;
            let x = (x0 - pad).max(0);
            let w = (x1 + pad).min(image.width as i32) - x;
            let region = TextBox {
                x,
                y,
                w,
                h,
                score: 1.0,
            };
            let result = read_region(session, chars, image, &region)?;
            let text = restore_spaces(result.text.trim(), runs, height);
            if !text.is_empty() {
                words.push(WordBox {
                    text,
                    x: x0,
                    y: row.y0,
                    w: x1 - x0,
                    h: height,
                    conf: Some(result.confidence),
                });
            }
        }
    }
    Ok(words)
}

/// Restore a missed separator only when each ASCII symbol maps to a single
/// distinct ink run. Never infer or replace a character from its appearance.
fn restore_spaces(text: &str, runs: &[(i32, i32)], height: i32) -> String {
    if !text.is_ascii() || text.bytes().filter(|b| !b.is_ascii_whitespace()).count() != runs.len() {
        return text.to_owned();
    }
    let mut out = String::new();
    let mut i = 0;
    let threshold = ((height * 2 + 4) / 5).max(4);
    for ch in text.chars() {
        if !ch.is_ascii_whitespace() {
            if i > 0 && !out.ends_with(' ') && runs[i].0 - runs[i - 1].1 >= threshold {
                out.push(' ');
            }
            i += 1;
        }
        out.push(ch);
    }
    out
}

/// Recognition stage for non-tabular images.
fn recognize_boxes(
    session: &mut ort::session::Session,
    chars: &[char],
    image: &DecodedImage,
    boxes: &[TextBox],
    progress: Progress<'_>,
) -> Result<Vec<WordBox>, OcrError> {
    let mut words: Vec<WordBox> = Vec::new();
    for (i, b) in boxes.iter().enumerate() {
        progress("识别文字", 60 + (i * 24 / boxes.len()) as u8)?;
        // Bound the input for a long continuous line.
        let max_w = ((b.h as f32) * REC_MAX_ASPECT).round() as i32;
        if max_w < 16 {
            continue;
        }
        let step = (max_w - CHUNK_OVERLAP_PX).max(16);
        let mut chunk_x = b.x;
        let mut covered_to = b.x;
        while chunk_x < b.x + b.w {
            let chunk_w = max_w.min(b.x + b.w - chunk_x);
            if chunk_w <= 0 {
                break;
            }
            let chunk = TextBox {
                x: chunk_x,
                y: b.y,
                w: chunk_w,
                h: b.h,
                score: b.score,
            };
            let Recognition {
                text, peaks, steps, ..
            } = read_region(session, chars, image, &chunk)?;
            if text.trim().is_empty() {
                if chunk_x + chunk_w >= b.x + b.w {
                    break;
                }
                chunk_x += step;
                continue;
            }
            // The CTC peak of a character is where its ink was; the box is
            // placed there with an estimated glyph width. Word gaps and
            // column gaps then show up as real gaps between the boxes, which
            // is what the column reconstruction needs.
            let px_per_step = chunk_w as f32 / steps as f32;
            for (i, peak) in peaks.iter().enumerate() {
                if peak.ch.is_whitespace() {
                    continue;
                }
                let cx = (peak.step as f32 + 0.5) * px_per_step;
                // A glyph is never wider than the room to the next one: taking
                // the smaller of the estimate and the actual peak distance
                // keeps adjacent letters touching while a real word gap stays
                // a gap.
                let estimate = char_width(peak.ch, b.h).max(1);
                let w = match peaks.get(i + 1) {
                    Some(next) => {
                        let distance =
                            ((next.step - peak.step) as f32 * px_per_step).round() as i32;
                        estimate.min(distance.max(1))
                    }
                    None => estimate,
                };
                let x0 = chunk_x as f32 + cx - w as f32 / 2.0;
                let x1 = x0 + w as f32;
                // Drop what the previous chunk already covered (the overlap).
                if x1.round() as i32 <= covered_to {
                    continue;
                }
                words.push(WordBox {
                    text: peak.ch.to_string(),
                    x: x0.round() as i32,
                    y: b.y,
                    w,
                    h: b.h,
                    conf: Some(peak.conf),
                });
            }
            covered_to = chunk_x + chunk_w;
            if covered_to >= b.x + b.w {
                break;
            }
            chunk_x += step;
        }
    }
    Ok(words)
}

/// Crop a box and resize it to the recognition input size (1 × 3 × 48 × W).
/// Returns the pixels and the resized width.
fn crop_resize(image: &DecodedImage, b: &TextBox) -> (Vec<f32>, usize) {
    let (iw, ih) = (image.width as usize, image.height as usize);
    let x0 = b.x.max(0) as usize;
    let y0 = b.y.max(0) as usize;
    let x1 = ((b.x + b.w).max(0) as usize).min(iw);
    let y1 = ((b.y + b.h).max(0) as usize).min(ih);
    let cw = x1.saturating_sub(x0).max(1);
    let ch = y1.saturating_sub(y0).max(1);
    let ratio = cw as f32 / ch as f32;
    let rw = ((REC_HEIGHT as f32 * ratio) as usize).clamp(16, REC_MAX_WIDTH);
    let mut data = vec![0f32; 3 * REC_HEIGHT * rw];
    // Nearest-neighbour keeps distinct strokes in dense text (for example
    // hex byte pairs). Interpolate short glyphs, which lack that context.
    let dense = cw >= 3 * ch;
    let axis = |i: usize, input: usize, output: usize| {
        if dense {
            let pos = i * input / output;
            return (pos, pos, 0.0);
        }
        let f =
            ((i as f32 + 0.5) * input as f32 / output as f32 - 0.5).clamp(0.0, (input - 1) as f32);
        let lo = f as usize;
        (lo, (lo + 1).min(input - 1), f - lo as f32)
    };
    for y in 0..REC_HEIGHT {
        let (a, b, t) = axis(y, ch, REC_HEIGHT);
        for x in 0..rw {
            let (l, r, s) = axis(x, cw, rw);
            for c in 0..3 {
                let at = |col, row| image.bgra[((y0 + row) * iw + x0 + col) * 4 + c] as f32;
                let top = at(l, a) * (1.0 - s) + at(r, a) * s;
                let bottom = at(l, b) * (1.0 - s) + at(r, b) * s;
                data[(c * REC_HEIGHT + y) * rw + x] = (top * (1.0 - t) + bottom * t) / 127.5 - 1.0;
            }
        }
    }
    (data, rw)
}

/// One decoded character and the CTC time step it peaked at.
///
/// PP-OCR's recognizer emits characters with blank steps in between, so the
/// blanks are not word separators — but the *position* of the peak inside the
/// recognition crop is meaningful: it is where the character's ink was. That
/// is what lets a text line become word boxes (and therefore columns).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CharPeak {
    pub ch: char,
    /// Time step where the character peaked.
    pub step: usize,
    /// Confidence at that step.
    pub conf: f32,
}

/// Greedy CTC decode that also reports where each character peaked.
pub fn ctc_decode_with_peaks(
    logits: &[f32],
    steps: usize,
    classes: usize,
    chars: &[char],
) -> (String, f32, Vec<CharPeak>) {
    let blank = 0usize;
    let mut text = String::new();
    let mut peaks: Vec<CharPeak> = Vec::new();
    let mut conf_sum = 0f32;
    let mut conf_count = 0usize;
    let mut prev = usize::MAX;
    let mut peak_conf = 0f32;

    for s in 0..steps {
        let row = &logits[s * classes..(s + 1) * classes];
        let mut best = 0usize;
        let mut best_v = f32::NEG_INFINITY;
        for (i, v) in row.iter().enumerate() {
            if *v > best_v {
                best_v = *v;
                best = i;
            }
        }
        if best != prev {
            if best != blank {
                if let Some(c) = chars.get(best - 1) {
                    peaks.push(CharPeak {
                        ch: *c,
                        step: s,
                        conf: best_v,
                    });
                    text.push(*c);
                    conf_sum += best_v;
                    conf_count += 1;
                }
            }
            prev = best;
            peak_conf = best_v;
        } else if best != blank && best_v > peak_conf && best <= chars.len() {
            if let Some(peak) = peaks.last_mut() {
                peak.step = s;
                peak.conf = best_v;
                conf_sum += best_v - peak_conf;
            }
            peak_conf = best_v;
        }
    }
    let conf = if conf_count > 0 {
        (conf_sum / conf_count as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    (text, conf, peaks)
}

/// Estimated ink width of a character, in pixels, given the line height.
///
/// CJK glyphs are square (as wide as the line is tall); latin glyphs are about
/// half that. The estimate is what makes a word gap or a column gap visible
/// between two character boxes.
fn char_width(ch: char, line_height: i32) -> i32 {
    let wide = matches!(ch as u32,
        0x1100..=0x115F | 0x2E80..=0xA4CF | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF
        | 0xFE30..=0xFE4F | 0xFF00..=0xFF60 | 0xFFE0..=0xFFE6);
    let factor = if wide { 1.0 } else { 0.55 };
    ((line_height as f32) * factor).round() as i32
}

/// Greedy CTC decode: per step take the best class, collapse repeats, drop
/// blanks. Returns the text and the mean confidence of the kept steps.
pub fn ctc_decode(logits: &[f32], steps: usize, classes: usize, chars: &[char]) -> (String, f32) {
    let blank = 0usize;
    let mut text = String::new();
    let mut prev = usize::MAX;
    let mut conf_sum = 0f32;
    let mut conf_count = 0usize;
    for s in 0..steps {
        let row = &logits[s * classes..(s + 1) * classes];
        let mut best = 0usize;
        let mut best_v = f32::NEG_INFINITY;
        for (i, v) in row.iter().enumerate() {
            if *v > best_v {
                best_v = *v;
                best = i;
            }
        }
        if best != blank && best != prev {
            if let Some(c) = chars.get(best - 1) {
                text.push(*c);
                conf_sum += best_v;
                conf_count += 1;
            }
        }
        prev = best;
    }
    let conf = if conf_count > 0 {
        (conf_sum / conf_count as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    (text, conf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_byte_runs_use_disjoint_windows_at_spaces_and_keep_the_tail() {
        let mut runs = Vec::new();
        for i in 0..64 {
            runs.push((i * 24, i * 24 + 8));
            runs.push((i * 24 + 9, i * 24 + 17));
        }
        let windows = segments(&runs, 260);
        assert!(windows.len() > 1);
        assert!(windows.iter().all(|w| w.len() % 2 == 0));
        assert_eq!(windows.concat(), runs);
        assert_eq!(segments(&[(0, 300)], 50).len(), 1);
    }

    #[test]
    fn detector_samples_the_far_edge_and_pads_to_a_multiple_of_32() {
        let mut image = DecodedImage {
            width: 1920,
            height: 1080,
            bgra: vec![0; 1920 * 1080 * 4],
        };
        for px in image
            .bgra
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .rev()
            .take(1920 * 3)
        {
            px[2] = 255;
        }
        let (pixels, w, h, scale) = preprocess_det(&image);
        assert_eq!((w, h, scale), (960, 544, 0.5));
        assert!(
            pixels[539 * w + 959] > 1.0,
            "bottom-right pixel was cropped out"
        );
        assert_eq!(pixels[540 * w], 0.0);
        let tiny = DecodedImage {
            width: 33,
            height: 19,
            bgra: vec![0; 33 * 19 * 4],
        };
        let (_, w, h, _) = preprocess_det(&tiny);
        assert_eq!((w, h), (64, 32));
    }

    #[test]
    fn spaces_require_unambiguous_visible_gaps_without_changing_letters() {
        let ink = [(0, 5), (6, 11), (20, 25), (26, 31)];
        assert_eq!(restore_spaces("O1C8", &ink, 14), "O1 C8");
        assert_eq!(restore_spaces("O1 C8", &ink, 14), "O1 C8");
        assert_eq!(restore_spaces("O1C", &ink, 14), "O1C");
        assert_eq!(restore_spaces("停止", &ink, 14), "停止");
    }

    #[test]
    fn repeated_ctc_steps_use_the_strongest_glyph_position_and_confidence() {
        let (text, conf, peaks) = ctc_decode_with_peaks(&[0.3, 0.7, 0.02, 0.98], 2, 2, &['2']);
        assert_eq!(text, "2");
        assert_eq!(peaks.len(), 1);
        assert_eq!(peaks[0].step, 1);
        assert!((conf - 0.98).abs() < 1e-5);
    }

    #[test]
    fn ctc_decodes_and_collapses_repeats() {
        // 3 classes: blank, 'a', 'b'; 4 steps.
        let chars = vec!['a', 'b'];
        let logits = vec![
            0.9, 0.1, 0.0, // blank
            0.1, 0.8, 0.1, // a
            0.1, 0.8, 0.1, // a (repeat → collapse)
            0.1, 0.1, 0.9, // b
        ];
        let (text, conf) = ctc_decode(&logits, 4, 3, &chars);
        assert_eq!(text, "ab");
        assert!(conf > 0.0 && conf <= 1.0);
    }

    #[test]
    fn ctc_ignores_blanks() {
        let chars = vec!['x'];
        let logits = vec![0.9, 0.1, 0.9, 0.1, 0.9, 0.1];
        let (text, _) = ctc_decode(&logits, 3, 2, &chars);
        assert_eq!(text, "");
    }

    #[test]
    fn probability_map_becomes_boxes() {
        // 8×8 map with one bright 3×3 blob at (2..5, 2..5).
        let mut prob = vec![0f32; 64];
        for y in 2..5 {
            for x in 2..5 {
                prob[y * 8 + x] = 0.9;
            }
        }
        let boxes = boxes_from_prob(&prob, 8, 8, 0.3, 1.0);
        assert_eq!(boxes.len(), 1);
        let b = boxes[0];
        assert!(b.x <= 2 && b.y <= 2);
        assert!(b.w >= 2 && b.h >= 2);
        assert!(b.score > 0.5);
    }

    #[test]
    fn ctc_peaks_report_where_each_character_hit() {
        // 4 steps: blank, 'a', blank, 'b' — the peaks carry the positions.
        let chars = vec!['a', 'b'];
        let logits = vec![
            0.9, 0.1, 0.0, // blank
            0.1, 0.8, 0.1, // a
            0.9, 0.1, 0.0, // blank
            0.1, 0.1, 0.9, // b
        ];
        let (text, conf, peaks) = ctc_decode_with_peaks(&logits, 4, 3, &chars);
        assert_eq!(text, "ab");
        assert!(conf > 0.0);
        assert_eq!(peaks.len(), 2);
        assert_eq!(peaks[0].ch, 'a');
        assert_eq!(peaks[0].step, 1);
        assert_eq!(peaks[1].ch, 'b');
        assert_eq!(peaks[1].step, 3);
    }

    #[test]
    fn glyph_width_follows_the_script() {
        // CJK glyphs are square, latin ones about half the line height.
        assert_eq!(char_width('数', 24), 24);
        assert_eq!(char_width('M', 24), 13);
    }

    #[test]
    fn noise_pixels_do_not_become_boxes() {
        // A single bright pixel is noise, not a text box.
        let mut prob = vec![0f32; 64];
        prob[10] = 0.9;
        assert!(boxes_from_prob(&prob, 8, 8, 0.3, 1.0).is_empty());
    }
}
