//! Local OCR (spec §8, Phase 1): image → words → rows/columns → text.
//!
//! The engine is pluggable — Windows.Media.Ocr, macOS Vision, PP-ONNX — but all
//! of them report the same thing: word-level boxes. The column reconstruction
//! that turns boxes into a table lives in `lumelog_core::ocr` and is shared by
//! every engine.
//!
//! Nothing here calls a network service: the engines are either the OS built-in
//! one or the PP-ONNX models from the offline component package.

use base64::prelude::{Engine, BASE64_STANDARD};
use image::{ImageDecoder, ImageEncoder};
use lumelog_core::ocr::{grid_from_words, ColumnSpan, Grid, GridOptions, WordBox};
use serde::Serialize;
use std::path::Path;

pub mod columns;
pub mod component;
pub mod onnx;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(any(target_os = "macos", test))]
pub mod vision;

/// Which engine to use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineChoice {
    /// System built-in engine if it supports the language, else the component.
    Auto,
    /// System built-in engine only.
    System,
    /// PP-ONNX from the offline component package only.
    Onnx,
}

/// Which language to recognize.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LanguageChoice {
    /// Follow the system, prefer Chinese.
    Auto,
    /// Simplified Chinese.
    ZhHans,
    /// English.
    English,
}

/// Everything that can go wrong; the kind is what the UI branches on.
#[derive(Debug, Clone, Serialize)]
pub struct OcrError {
    /// Stable machine-readable kind.
    pub kind: String,
    /// Human readable detail (Chinese, shown in a toast).
    pub message: String,
}

impl OcrError {
    fn new(kind: &str, message: impl Into<String>) -> Self {
        OcrError {
            kind: kind.to_string(),
            message: message.into(),
        }
    }

    fn decode(message: impl Into<String>) -> Self {
        OcrError::new("decode_failed", message)
    }

    fn engine(message: impl Into<String>) -> Self {
        OcrError::new("engine_failed", message)
    }
}

impl std::fmt::Display for OcrError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl std::error::Error for OcrError {}

/// Request options.
#[derive(Debug, Clone, Copy)]
pub struct OcrOptions {
    pub engine: EngineChoice,
    pub language: LanguageChoice,
}

impl Default for OcrOptions {
    fn default() -> Self {
        OcrOptions {
            engine: EngineChoice::Auto,
            language: LanguageChoice::Auto,
        }
    }
}

/// The reconstructed table, flattened for the front end.
#[derive(Debug, Clone, Serialize)]
pub struct OcrTable {
    /// Rows of cell texts, top to bottom.
    pub rows: Vec<Vec<String>>,
    /// Original word indices grouped by cell for the review overlay.
    pub word_indices: Vec<Vec<Vec<usize>>>,
    /// Number of detected columns.
    pub column_count: usize,
    /// Space padded table — the text that goes into the new tab.
    pub text: String,
    /// Tab separated table — machine readable variant.
    pub tsv: String,
}

impl OcrTable {
    fn from_grid(g: &Grid) -> Self {
        OcrTable {
            rows: g
                .rows
                .iter()
                .map(|row| row.iter().map(|c| c.text.clone()).collect())
                .collect(),
            word_indices: g
                .rows
                .iter()
                .map(|row| row.iter().map(|cell| cell.words.clone()).collect())
                .collect(),
            column_count: g.column_count(),
            text: g.to_aligned_text(),
            tsv: g.to_tsv(),
        }
    }
}

/// Result of one recognition run.
#[derive(Debug, Clone, Serialize)]
pub struct OcrOutcome {
    /// Which engine actually ran ("windows", "vision", "onnx").
    pub engine: String,
    /// Language the engine used.
    pub language: String,
    /// Decoded image size in pixels.
    pub image_width: u32,
    pub image_height: u32,
    /// EXIF-correct preview, generated from the exact OCR input.
    pub preview: String,
    /// Word boxes in image pixel coordinates.
    pub words: Vec<WordBoxDto>,
    /// The reconstructed table.
    pub table: OcrTable,
}

/// Word box for the front end (the core type is not serializable).
#[derive(Debug, Clone, Serialize)]
pub struct WordBoxDto {
    pub text: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    /// Engine confidence, if the engine reports one.
    pub conf: Option<f32>,
}

/// A decoded image plus the geometry the engines need.
#[derive(Debug)]
pub struct DecodedImage {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// BGRA8 pixels, top-down, 4 bytes per pixel.
    pub bgra: Vec<u8>,
}

/// Decode an image file and normalize its orientation.
///
/// EXIF orientation is applied here (not in the engines) so every engine and
/// every coordinate mapping works on the same pixel grid (spec §4.1).
pub fn decode_image(path: &Path) -> Result<DecodedImage, OcrError> {
    let mut reader = image::ImageReader::open(path)
        .and_then(|r| r.with_guessed_format())
        .map_err(|e| OcrError::decode(format!("打不开图片：{}", e)))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(32_768);
    limits.max_image_height = Some(32_768);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader
        .into_decoder()
        .map_err(|e| OcrError::decode(format!("无法识别图片格式：{}", e)))?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 32 * 1024 * 1024 {
        return Err(OcrError::decode(
            "图片尺寸过大或为空，请裁剪到 3355 万像素以内",
        ));
    }
    // EXIF orientation first (the decoder is consumed by the decode below).
    let orientation = decoder.orientation().ok();
    let mut img = image::DynamicImage::from_decoder(decoder)
        .map_err(|e| OcrError::decode(format!("图片解码失败：{}", e)))?;
    if let Some(o) = orientation {
        img.apply_orientation(o);
    }
    let rgba = img.into_rgba8();
    let (width, height) = rgba.dimensions();
    // Composite transparent pixels against paper, then reuse the allocation.
    let mut bgra = rgba.into_raw();
    for px in bgra.as_chunks_mut::<4>().0 {
        let a = u32::from(px[3]);
        if a != 255 {
            for c in &mut px[..3] {
                *c = ((u32::from(*c) * a + 255 * (255 - a) + 127) / 255) as u8;
            }
            px[3] = 255;
        }
        px.swap(0, 2);
    }
    Ok(DecodedImage {
        width,
        height,
        bgra,
    })
}

/// Bound preview size without giving the webview general filesystem access.
fn preview_data(image: &DecodedImage) -> Result<String, OcrError> {
    let w = image.width;
    let h = image.height;
    let edge = w.max(h);
    let source = image::ImageBuffer::<image::Rgba<u8>, _>::from_raw(w, h, image.bgra.as_slice())
        .ok_or_else(|| OcrError::decode("预览像素不完整"))?;
    let smaller;
    let (pixels, width, height) = if edge > 1920 {
        let width = (w * 1920 / edge).max(1);
        let height = (h * 1920 / edge).max(1);
        smaller = image::imageops::thumbnail(&source, width, height);
        (smaller.as_raw().as_slice(), width, height)
    } else {
        (image.bgra.as_slice(), w, h)
    };
    let bytes = encode_png(pixels, width, height)?;
    Ok(format!(
        "data:image/png;base64,{}",
        BASE64_STANDARD.encode(bytes)
    ))
}

// Reuse the orientation-corrected, opaque pixels for the preview and Vision.
fn encode_png(pixels: &[u8], width: u32, height: u32) -> Result<Vec<u8>, OcrError> {
    if width == 0
        || height == 0
        || !pixels.len().is_multiple_of(4)
        || (pixels.len() / 4) as u64 != u64::from(width) * u64::from(height)
    {
        return Err(OcrError::decode("图片像素不完整"));
    }
    let mut rgb = Vec::with_capacity(width as usize * height as usize * 3);
    for &[b, g, r, _] in pixels.as_chunks::<4>().0 {
        rgb.extend_from_slice(&[r, g, b]);
    }
    let mut bytes = Vec::new();
    image::codecs::png::PngEncoder::new(&mut bytes)
        .write_image(&rgb, width, height, image::ExtendedColorType::Rgb8)
        .map_err(|e| OcrError::decode(format!("无法生成 PNG 图片：{e}")))?;
    Ok(bytes)
}

/// Progress callback: stage name and a 0..100 percentage.
pub type Progress<'a> = &'a mut dyn FnMut(&str, u8) -> Result<(), OcrError>;

/// Recognize an image and rebuild its table.
pub fn recognize(
    path: &Path,
    opts: &OcrOptions,
    progress: Progress<'_>,
) -> Result<OcrOutcome, OcrError> {
    progress("解码图片", 5)?;
    let image = decode_image(path)?;

    progress("选择识别引擎", 15)?;
    let (words, mut bounds, engine, language) = run_engine(&image, opts, progress)?;
    if bounds.is_none() && engine != "onnx" && !words.is_empty() {
        let (strips, rows) = columns::table_layout(&image, &columns::ColumnOptions::default());
        if strips.len() >= 2 && rows.len() >= 2 {
            bounds = Some(columns::column_bounds(&strips));
        }
    }

    progress("还原行列结构", 85)?;
    // In table mode the columns are known from the pixels — the gap based
    // detection would only cut them apart again.
    let grid = grid_from_words(
        &words,
        &GridOptions {
            column_bounds: bounds,
            ..GridOptions::default()
        },
    );
    let table = OcrTable::from_grid(&grid);
    progress("生成预览", 92)?;
    let preview = preview_data(&image)?;
    progress("完成", 100)?;

    Ok(OcrOutcome {
        engine,
        language,
        image_width: image.width,
        image_height: image.height,
        preview,
        words: words
            .into_iter()
            .map(|w| WordBoxDto {
                text: w.text,
                x: w.x,
                y: w.y,
                w: w.w,
                h: w.h,
                conf: w.conf,
            })
            .collect(),
        table,
    })
}

/// Engine selection per spec §3.2, with the fallback chain.
/// Words, the column spans (table mode), the engine name and the language.
pub type EngineResult = (Vec<WordBox>, Option<Vec<ColumnSpan>>, String, String);

fn run_engine(
    image: &DecodedImage,
    opts: &OcrOptions,
    progress: Progress<'_>,
) -> Result<EngineResult, OcrError> {
    match opts.engine {
        EngineChoice::System => {
            let (w, lang) = system_engine(image, opts.language, progress)?;
            Ok((w, None, system_engine_name(), lang))
        }
        EngineChoice::Onnx => {
            let (w, bounds, lang) = onnx::recognize(image, opts.language, progress)?;
            Ok((w, bounds, "onnx".to_string(), lang))
        }
        EngineChoice::Auto => {
            let system = match system_engine(image, opts.language, progress) {
                Err(e) if e.kind == "cancelled" => return Err(e),
                other => other,
            };
            if system.as_ref().is_ok_and(|(words, _)| !words.is_empty()) {
                let (words, lang) = system?;
                return Ok((words, None, system_engine_name(), lang));
            }
            progress("检查离线组件", 18)?;
            let offline = match onnx::recognize(image, opts.language, progress) {
                Ok((w, bounds, lang)) => return Ok((w, bounds, "onnx".to_string(), lang)),
                Err(e) if e.kind == "cancelled" => return Err(e),
                Err(e) => e,
            };
            let os = match system {
                Ok((w, lang)) => return Ok((w, None, system_engine_name(), lang)),
                Err(e) => e,
            };
            if opts.language != LanguageChoice::Auto {
                match system_engine(image, LanguageChoice::Auto, progress) {
                    Ok((w, lang)) => return Ok((w, None, system_engine_name(), lang)),
                    Err(e) if e.kind == "cancelled" => return Err(e),
                    Err(_) => {}
                }
            }
            Err(OcrError::new(
                "no_engine",
                format!("{}。离线组件：{}", os.message, offline.message),
            ))
        }
    }
}

/// Name of the platform engine ("windows" / "vision" / "none").
pub fn system_engine_name() -> String {
    #[cfg(target_os = "windows")]
    {
        "windows".to_string()
    }
    #[cfg(target_os = "macos")]
    {
        "vision".to_string()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        "none".to_string()
    }
}

/// Run the platform's built-in OCR engine.
#[allow(unused_variables)]
fn system_engine(
    image: &DecodedImage,
    language: LanguageChoice,
    progress: Progress<'_>,
) -> Result<(Vec<WordBox>, String), OcrError> {
    #[cfg(target_os = "windows")]
    {
        windows::recognize(image, language, progress)
    }
    #[cfg(target_os = "macos")]
    {
        vision::recognize(image, language, progress)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (image, language, progress);
        Err(OcrError::new(
            "no_engine",
            "本平台没有系统内置 OCR，请安装 OCR 离线组件包",
        ))
    }
}

/// Languages the platform engine can be asked for, in preference order.
pub fn language_candidates(language: LanguageChoice) -> Vec<&'static str> {
    match language {
        LanguageChoice::ZhHans => vec!["zh-Hans", "zh-CN"],
        LanguageChoice::English => vec!["en-US"],
        LanguageChoice::Auto => vec!["zh-Hans", "zh-CN", "en-US"],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_preference_order() {
        assert_eq!(
            language_candidates(LanguageChoice::ZhHans)[0],
            "zh-Hans",
            "Chinese is preferred first"
        );
        assert_eq!(language_candidates(LanguageChoice::English).len(), 1);
        assert_eq!(language_candidates(LanguageChoice::Auto).len(), 3);
    }

    #[test]
    fn table_carries_rows_columns_and_text() {
        let words = vec![
            WordBox {
                text: "ID".into(),
                x: 10,
                y: 0,
                w: 16,
                h: 20,
                conf: Some(0.9),
            },
            WordBox {
                text: "Value".into(),
                x: 120,
                y: 0,
                w: 40,
                h: 20,
                conf: Some(0.9),
            },
            WordBox {
                text: "0x01".into(),
                x: 10,
                y: 24,
                w: 32,
                h: 20,
                conf: Some(0.9),
            },
            WordBox {
                text: "1200".into(),
                x: 120,
                y: 24,
                w: 32,
                h: 20,
                conf: Some(0.9),
            },
        ];
        let g = lumelog_core::ocr::grid(&words);
        let t = OcrTable::from_grid(&g);
        assert_eq!(t.column_count, 2);
        assert_eq!(t.rows.len(), 2);
        assert_eq!(
            t.word_indices,
            vec![vec![vec![0], vec![1]], vec![vec![2], vec![3]]]
        );
        assert!(t.text.contains("1200"));
        assert!(t.tsv.contains("ID\tValue"));
    }

    #[test]
    fn every_picker_format_decodes_and_transparency_has_a_white_background() {
        let dir = tempfile::tempdir().unwrap();
        let rgb = image::RgbImage::from_pixel(8, 4, image::Rgb([12, 34, 56]));
        for ext in ["png", "jpg", "jpeg", "bmp", "webp", "tif", "tiff"] {
            let path = dir.path().join(format!("sample.{ext}"));
            rgb.save(&path).unwrap();
            let image = decode_image(&path).unwrap();
            assert_eq!((image.width, image.height), (8, 4));
            assert_eq!(image.bgra.len(), 128);
        }
        let mut pixels = image::RgbaImage::from_pixel(2, 1, image::Rgba([0, 0, 0, 0]));
        pixels.put_pixel(1, 0, image::Rgba([1, 2, 3, 255]));
        let path = dir.path().join("transparent.bmp");
        pixels
            .save_with_format(&path, image::ImageFormat::Png)
            .unwrap();
        assert_eq!(
            decode_image(&path).unwrap().bgra,
            [255, 255, 255, 255, 3, 2, 1, 255]
        );
    }

    #[test]
    fn full_size_png_reuses_normalized_pixels_and_rejects_partial_input() {
        let pixels = [1, 2, 3, 255, 4, 5, 6, 255];
        let png = encode_png(&pixels, 1, 2).unwrap();
        let decoded = image::load_from_memory(&png).unwrap().to_rgb8();
        assert_eq!(decoded.dimensions(), (1, 2));
        assert_eq!(decoded.into_raw(), [3, 2, 1, 6, 5, 4]);
        assert!(encode_png(&pixels[..7], 1, 2).is_err());
        assert!(encode_png(&pixels, u32::MAX, u32::MAX).is_err());
    }

    #[test]
    fn preview_has_correct_colours_and_is_capped_at_1920_pixels() {
        let image = DecodedImage {
            width: 3840,
            height: 32,
            bgra: [12, 34, 56, 255].repeat(3840 * 32),
        };
        let uri = preview_data(&image).unwrap();
        let png = BASE64_STANDARD
            .decode(uri.strip_prefix("data:image/png;base64,").unwrap())
            .unwrap();
        let decoded = image::load_from_memory(&png).unwrap().to_rgb8();
        assert_eq!(decoded.dimensions(), (1920, 16));
        assert_eq!(decoded.get_pixel(10, 2).0, [56, 34, 12]);
    }

    #[test]
    fn cancelled_job_does_not_start_decoding() {
        let error = recognize(
            Path::new("missing.png"),
            &OcrOptions::default(),
            &mut |_, _| Err(OcrError::new("cancelled", "stop")),
        )
        .unwrap_err();
        assert_eq!(error.kind, "cancelled");
    }

    #[test]
    fn missing_image_is_a_decode_error() {
        let err = decode_image(Path::new("definitely-not-here.png")).unwrap_err();
        assert_eq!(err.kind, "decode_failed");
    }
}
