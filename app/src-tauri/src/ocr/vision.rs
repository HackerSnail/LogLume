//! macOS Vision text recognition. Keep all Objective-C objects on the worker
//! thread; the shared table builder only receives source-pixel word boxes.

use super::LanguageChoice;
use lumelog_core::ocr::WordBox;

fn languages(choice: LanguageChoice, supported: &[String]) -> Vec<&str> {
    let find = |tags: &[&str]| {
        tags.iter().find_map(|tag| {
            supported
                .iter()
                .find(|s| s.eq_ignore_ascii_case(tag))
                .map(String::as_str)
        })
    };
    let zh = find(&["zh-Hans", "zh-CN"]);
    let en = find(&["en-US", "en-GB", "en"]);
    match choice {
        LanguageChoice::ZhHans => zh.into_iter().collect(),
        LanguageChoice::English => en.into_iter().collect(),
        LanguageChoice::Auto => zh.into_iter().chain(en).collect(),
    }
}

// NSString uses UTF-16 offsets. Derive each range from the *untrimmed*
// candidate, including leading whitespace and both units of non-BMP scalars.
fn word_ranges(text: &str) -> Vec<(&str, usize, usize)> {
    let mut words = Vec::new();
    let mut start = None;
    let mut offset = 0;
    for (byte, ch) in text.char_indices() {
        if ch.is_whitespace() {
            if let Some((from, unit)) = start.take() {
                words.push((&text[from..byte], unit, offset - unit));
            }
        } else if start.is_none() {
            start = Some((byte, offset));
        }
        offset += ch.len_utf16();
    }
    if let Some((from, unit)) = start {
        words.push((&text[from..], unit, offset - unit));
    }
    words
}

/// Vision reports normalized coordinates with the origin at bottom left.
fn word_box(
    text: &str,
    confidence: f32,
    [x, y, w, h]: [f64; 4],
    (width, height): (u32, u32),
) -> Option<WordBox> {
    if text.is_empty() || ![x, y, w, h].iter().all(|n| n.is_finite()) || w <= 0.0 || h <= 0.0 {
        return None;
    }
    let span = |start: f64, end: f64, size: u32| {
        let a = start.clamp(0.0, 1.0) * f64::from(size);
        let b = end.clamp(0.0, 1.0) * f64::from(size);
        if b <= a {
            return None;
        }
        let from = (a.round() as i32).min(size as i32 - 1);
        let to = (b.round() as i32).max(from + 1);
        Some((from, to - from))
    };
    let (x, w) = span(x, x + w, width)?;
    let (y, h) = span(1.0 - (y + h), 1.0 - y, height)?;
    Some(WordBox {
        text: text.to_owned(),
        x,
        y,
        w,
        h,
        conf: confidence.is_finite().then(|| confidence.clamp(0.0, 1.0)),
    })
}

fn append_observation(
    out: &mut Vec<WordBox>,
    text: &str,
    confidence: f32,
    bounds: [f64; 4],
    size: (u32, u32),
    mut locate: impl FnMut(usize, usize) -> Option<[f64; 4]>,
) {
    let words = word_ranges(text);
    if words.len() > 1 {
        let start = out.len();
        for (word, offset, len) in words {
            let Some(region) =
                locate(offset, len).and_then(|b| word_box(word, confidence, b, size))
            else {
                // A partially located line would silently drop some fields.
                // Retain the original line once, with the observation's box.
                out.truncate(start);
                break;
            };
            out.push(region);
        }
        if out.len() > start {
            return;
        }
    }
    out.extend(word_box(text.trim(), confidence, bounds, size));
}

#[cfg(target_os = "macos")]
pub fn recognize(
    image: &super::DecodedImage,
    language: LanguageChoice,
    progress: super::Progress<'_>,
) -> Result<(Vec<WordBox>, String), super::OcrError> {
    use super::OcrError;
    use objc2::{available, rc::autoreleasepool, sel, AnyThread};
    use objc2_foundation::{NSArray, NSData, NSDictionary, NSObjectProtocol, NSRange, NSString};
    use objc2_vision::{
        VNImageRequestHandler, VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel,
    };

    if !available!(macos = 10.15) {
        return Err(OcrError::new(
            "no_engine",
            "Vision 文字识别需要 macOS 10.15 或更高版本",
        ));
    }
    autoreleasepool(|_| {
        let request = VNRecognizeTextRequest::new();
        let level = VNRequestTextRecognitionLevel::Accurate;
        request.setRecognitionLevel(level);
        // A dictionary correction can change identifiers, CAN bytes or a voltage.
        request.setUsesLanguageCorrection(false);
        request.setMinimumTextHeight((6.0 / image.height as f32).min(0.03125));
        // SAFETY: the request is local and initialized, and configured with a
        // valid recognition level. Old systems use the original class method
        // with the exact revision of this request.
        let supported = unsafe {
            if request.respondsToSelector(sel!(supportedRecognitionLanguagesAndReturnError:)) {
                request.supportedRecognitionLanguagesAndReturnError()
            } else {
                #[allow(deprecated)]
                VNRecognizeTextRequest::supportedRecognitionLanguagesForTextRecognitionLevel_revision_error(
                    level, request.revision(),
                )
            }
        }.map_err(|e| OcrError::engine(format!("无法读取 Vision 识别语言：{e}")))?;
        let tags: Vec<_> = supported.iter().map(|s| s.to_string()).collect();
        let selected = languages(language, &tags);
        if selected.is_empty() {
            return Err(OcrError::new(
                "no_engine",
                "当前 macOS 的 Vision 不支持所选语言，请切换语言或使用离线组件",
            ));
        }
        let names: Vec<_> = selected.iter().map(|s| NSString::from_str(s)).collect();
        request.setRecognitionLanguages(&NSArray::from_retained_slice(&names));
        progress("准备位图", 25)?;
        let png = super::encode_png(&image.bgra, image.width, image.height)?;
        let data = NSData::with_bytes(&png);
        drop(png);
        let handler = VNImageRequestHandler::initWithData_options(
            VNImageRequestHandler::alloc(),
            &data,
            &NSDictionary::new(),
        );
        progress("识别中", 45)?;
        handler
            .performRequests_error(&NSArray::<VNRequest>::from_slice(&[&request]))
            .map_err(|e| OcrError::engine(format!("Vision 识别失败：{e}")))?;
        progress("定位文字", 75)?;
        let mut words = Vec::new();
        if let Some(results) = request.results() {
            for observation in results.iter() {
                let Some(candidate) = observation.topCandidates(1).firstObject() else {
                    continue;
                };
                let text = candidate.string().to_string();
                // SAFETY: the observation is retained and immutable for this read.
                let b = unsafe { observation.boundingBox() };
                append_observation(
                    &mut words,
                    &text,
                    candidate.confidence(),
                    [b.origin.x, b.origin.y, b.size.width, b.size.height],
                    (image.width, image.height),
                    |offset, length| {
                        // SAFETY: word_ranges supplies UTF-16 scalar boundaries
                        // inside this candidate, with non-empty, in-bounds spans.
                        let b = unsafe {
                            candidate
                                .boundingBoxForRange_error(NSRange::new(offset, length))
                                .ok()?
                                .boundingBox()
                        };
                        Some([b.origin.x, b.origin.y, b.size.width, b.size.height])
                    },
                );
            }
        }
        Ok((words, selected.join("+")))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn choose_only_supported_languages_chinese_first() {
        let all = ["en-US".into(), "zh-Hans".into(), "zh-Hant".into()];
        assert_eq!(languages(LanguageChoice::Auto, &all), ["zh-Hans", "en-US"]);
        assert_eq!(languages(LanguageChoice::English, &all), ["en-US"]);
        assert_eq!(languages(LanguageChoice::Auto, &all[..1]), ["en-US"]);
        assert!(languages(LanguageChoice::ZhHans, &all[..1]).is_empty());
        assert!(languages(LanguageChoice::Auto, &all[2..]).is_empty());
    }

    #[test]
    fn ranges_count_utf16_units_and_all_whitespace() {
        assert_eq!(
            word_ranges("  转速🚗\t12\u{3000}rpm  "),
            [("转速🚗", 2, 4), ("12", 7, 2), ("rpm", 10, 3)]
        );
        assert_eq!(word_ranges("🚗  🚗"), [("🚗", 0, 2), ("🚗", 4, 2)]);
        assert!(word_ranges("  \t").is_empty());
    }

    #[test]
    fn normalized_boxes_flip_y_and_clip_to_the_source() {
        let region = |rect| word_box("CAN", 0.75, rect, (100, 200));
        let b = region([0.1, 0.65, 0.3, 0.2]).unwrap();
        assert_eq!((b.x, b.y, b.w, b.h, b.conf), (10, 30, 30, 40, Some(0.75)));
        let b = region([-0.1, -0.1, 0.3, 1.5]).unwrap();
        assert_eq!((b.x, b.y, b.w, b.h), (0, 0, 20, 200));
        let b = region([0.999, 0.0, 0.02, 0.001]).unwrap();
        assert_eq!((b.x, b.y, b.w, b.h), (99, 199, 1, 1));
        assert!(region([1.1, 0.2, 0.4, 0.3]).is_none());
        assert!(region([0.0, 0.0, -0.2, 0.3]).is_none());
        assert!(region([0.0, f64::NAN, 0.2, 0.3]).is_none());
    }

    #[test]
    fn missing_word_location_retains_one_complete_line_without_duplicates() {
        let mut out = Vec::new();
        let bounds = [0.0, 0.0, 1.0, 1.0];
        append_observation(&mut out, "1 2", 1.2, bounds, (30, 10), |offset, _| {
            Some([offset as f64 / 3.0, 0.0, 1.0 / 3.0, 1.0])
        });
        assert_eq!((out[0].x, out[1].x, out[1].conf), (0, 20, Some(1.0)));
        append_observation(
            &mut out,
            " 3  4 ",
            f32::NAN,
            bounds,
            (30, 10),
            |offset, _| (offset == 1).then_some(bounds),
        );
        assert_eq!(out.len(), 3);
        assert_eq!(out[2].text, "3  4");
        assert_eq!(out[2].conf, None);
    }
}
