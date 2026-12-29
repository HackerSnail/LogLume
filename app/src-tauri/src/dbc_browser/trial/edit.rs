//! Build a new sample in memory. This command has no document or file handle.
use super::{catalog, invalid, reason, AppDocs, DbcCatalog, IpcError, State};
use crate::dto::{signal_value_json, SignalValueJson};
use lumelog_can::dbc::{Signal, SignalType};
use lumelog_can::decode::{extract_raw, MessageDecoder};
use lumelog_can::encode::{encode_signal, EncodeError, Input};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Physical,
    Raw,
    Bits,
}

#[derive(Deserialize)]
pub struct Edit {
    message: usize,
    position: usize,
    data: Vec<u8>,
    mode: Mode,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    data: Vec<u8>,
    value: SignalValueJson,
    bits: String,
    affected: usize,
    examples: Vec<String>,
    warnings: Vec<String>,
}

fn input(s: &Signal, mode: Mode, text: &str) -> Result<Input, IpcError> {
    let text = text.trim();
    if text.is_empty() || text.len() > 128 {
        return Err(invalid("请填写 1–128 个字符的数值"));
    }
    match mode {
        Mode::Bits => {
            let hex = text
                .strip_prefix("0x")
                .or_else(|| text.strip_prefix("0X"))
                .unwrap_or(text);
            if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(invalid("位模式需要无符号十六进制数"));
            }
            u64::from_str_radix(hex, 16)
                .map(Input::Bits)
                .map_err(|_| invalid("请输入不超过 64 位的十六进制位模式"))
        }
        Mode::Raw if s.value_type == SignalType::Integer => text
            .parse::<i128>()
            .map(Input::Integer)
            .map_err(|_| invalid("原始值需要十进制整数")),
        Mode::Raw | Mode::Physical => {
            let value = text
                .parse::<f64>()
                .map_err(|_| invalid("请输入有限十进制数"))?;
            let nonzero = text
                .split(['e', 'E'])
                .next()
                .unwrap_or_default()
                .bytes()
                .any(|b| matches!(b, b'1'..=b'9'));
            if !value.is_finite() || value == 0.0 && nonzero {
                return Err(invalid("数值超出双精度范围，请检查输入或改用位模式"));
            }
            Ok(if matches!(mode, Mode::Physical) {
                Input::Physical(value)
            } else {
                Input::Float(value)
            })
        }
    }
}

fn encode_error(err: EncodeError) -> IpcError {
    invalid(match err {
        EncodeError::InvalidLayout => "信号布局无效或超出 64 字节",
        EncodeError::ShortPayload(_) => "载荷长度不足，请先补齐",
        EncodeError::WrongType => "输入类型与信号不符",
        EncodeError::OutOfRange => "超出信号位宽或数值范围",
        EncodeError::NonFinite => "数值应为有限数，特殊浮点值请使用位模式",
        EncodeError::InvalidScale => "该比例无法反推原始值，请使用原始值或位模式",
        EncodeError::Precision => "超过双精度可连续表示的整数范围，请使用精确原始值或位模式",
    })
}

fn calculate(catalog: &DbcCatalog, edit: Edit) -> Result<Preview, IpcError> {
    let msg = catalog
        .database
        .messages
        .get(edit.message)
        .ok_or_else(|| invalid("找不到报文定义"))?;
    let s = msg
        .signals
        .get(edit.position)
        .ok_or_else(|| invalid("找不到信号定义"))?;
    if edit.data.len() > 64 {
        return Err(invalid("CAN 载荷最多 64 字节"));
    }
    let before = MessageDecoder::new(msg, &edit.data);
    before.check(s).map_err(|issue| invalid(&reason(issue)))?;
    let requested = input(s, edit.mode, &edit.text)?;
    let mut data = edit.data.clone();
    encode_signal(&mut data, s, requested).map_err(encode_error)?;
    let after = MessageDecoder::new(msg, &data);
    let reading = after
        .decode(s)
        .map_err(|_| invalid("写入会改变复用选择器并停用本信号，请先检查位重叠"))?;
    let mut affected = 0;
    let mut examples = Vec::new();
    // A selector edit can change the active set, and an overlapping field
    // can change value even if the message has no selector.
    for (pos, other) in msg.signals.iter().enumerate() {
        if pos == edit.position {
            continue;
        }
        let impact = match (before.check(other).is_ok(), after.check(other).is_ok()) {
            (true, false) => "停用",
            (false, true) => "启用",
            (true, true) if extract_raw(&edit.data, other) != extract_raw(&data, other) => "值变化",
            _ => continue,
        };
        affected += 1;
        if examples.len() < 5 {
            examples.push(format!("#{} {}（{impact}）", pos + 1, other.name));
        }
    }
    let mut warnings = Vec::new();
    let differs = match requested {
        Input::Physical(value) => value.to_bits() != reading.physical.to_bits(),
        Input::Float(value) if s.value_type == SignalType::Float32 => {
            f64::from(f32::from_bits(reading.raw as u32)).to_bits() != value.to_bits()
        }
        _ => false,
    };
    if differs {
        warnings.push("受量化或浮点精度影响，回读值与输入不同".into());
    }
    if !reading.physical.is_finite() {
        warnings.push("回读物理值无效".into());
    } else {
        let source = &catalog.lines[edit.message].signals[edit.position];
        if let (Ok(min), Ok(max)) = (source.minimum.parse::<f64>(), source.maximum.parse::<f64>()) {
            if min.is_finite()
                && max.is_finite()
                && min <= max
                && !(min..=max).contains(&reading.physical)
            {
                warnings.push(format!(
                    "回读物理值超出声明范围 {} ～ {}",
                    source.minimum, source.maximum
                ));
            }
        }
    }
    let bits = format!(
        "0x{:0width$X}",
        extract_raw(&data, s),
        width = s.length.div_ceil(4) as usize
    );
    Ok(Preview {
        data,
        value: signal_value_json((edit.position, (edit.position, reading))),
        bits,
        affected,
        examples,
        warnings,
    })
}

#[tauri::command]
pub async fn dbc_preview_edit(
    state: State<'_, AppDocs>,
    dbc_id: u64,
    edit: Edit,
) -> Result<Preview, IpcError> {
    let data = catalog(&state, dbc_id)?;
    tauri::async_runtime::spawn_blocking(move || calculate(&data, edit))
        .await
        .map_err(|_| invalid("信号试算失败"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_can::dbc::parse_lenient_with_lines;
    use std::sync::Arc;

    fn run(pos: usize, data: &[u8], mode: Mode, text: &str) -> Result<Preview, IpcError> {
        let (out, lines) = parse_lenient_with_lines(concat!(
            "BO_ 1 Motor: 16 Lab\n",
            " SG_ Mode M : 4|4@1+ (1,0) [0|15] \"\" H\n",
            " SG_ Speed m1 : 15|12@0- (0.25,-10) [-100|100] \"rpm\" H\n",
            " SG_ Speed m2 : 8|8@1+ (1,0) [0|255] \"rpm\" H\n",
            " SG_ Alias : 8|8@1+ (1,0) [0|255] \"\" H\n",
            " SG_ Voltage : 24|32@1+ (0.5,1) [0|10] \"V\" H\n",
            " SG_ Clock : 64|64@1+ (1,0) [0|0] \"\" H\n",
            " SG_ Overlap m1 : 4|4@1+ (1,0) [0|10] \"\" H\n",
            " SG_ Ignore : 0|4@1+ (0,3) [0|10] \"\" H\n",
            "SIG_VALTYPE_ 1 Voltage : 1;\n",
            "VAL_ 1 Mode 2 \"Alternating\";\n",
        ));
        assert!(out.errors.is_empty(), "{:?}", out.errors);
        let c = DbcCatalog {
            database: Arc::new(out.database),
            lines,
            path: Default::default(),
            checks: Default::default(),
        };
        calculate(
            &c,
            Edit {
                message: 0,
                position: pos,
                data: data.to_vec(),
                mode,
                text: text.into(),
            },
        )
    }

    #[test]
    fn previews_quantization_and_overlapping_motorola_fields_without_changing_other_bits() {
        let r = run(1, &[0x15, 0x11, 0x0f], Mode::Physical, "-10.42").unwrap();
        assert_eq!(r.data, [0x15, 0xff, 0xef]);
        assert_eq!((r.value.raw, r.value.physical), (-2, -10.5));
        assert_eq!(r.bits, "0xFFE");
        assert_eq!(r.affected, 1);
        assert_eq!(r.examples, ["#4 Alias（值变化）"]);
        assert_eq!(r.warnings.len(), 1);
        let exact = run(1, &[0x15, 0x11, 0x0f], Mode::Bits, "0xFFE").unwrap();
        assert_eq!(r.data, exact.data);
        assert!(exact.warnings.is_empty());
    }

    #[test]
    fn detects_mux_activations_and_rejects_inactive_or_self_disabling_writes() {
        let r = run(0, &[0x15, 0x11, 0x0f], Mode::Raw, "2").unwrap();
        assert_eq!(r.data, [0x25, 0x11, 0x0f]);
        assert_eq!(r.value.enum_text.as_deref(), Some("Alternating"));
        assert_eq!(r.affected, 3);
        assert_eq!(
            r.examples,
            ["#2 Speed（停用）", "#3 Speed（启用）", "#7 Overlap（停用）"]
        );
        assert!(run(2, &[0x15, 0x11, 0x0f], Mode::Raw, "2").is_err());
        assert!(run(6, &[0x15, 0x11, 0x0f], Mode::Raw, "2").is_err());
        assert!(run(1, &[0x15, 0xff], Mode::Raw, "2").is_err());
    }

    #[test]
    fn exact_integer_text_and_ieee_bits_roundtrip_through_the_preview() {
        let r = run(5, &[0; 16], Mode::Raw, "18446744073709551615").unwrap();
        assert_eq!(&r.data[8..], &[255; 8]);
        assert_eq!(r.value.raw_exact.as_deref(), Some("18446744073709551615"));
        assert!(r.warnings[0].contains("声明范围"));
        let f = run(4, &[0; 8], Mode::Bits, "0X7FC00001").unwrap();
        assert_eq!(f.bits, "0x7FC00001");
        assert!(f.value.physical.is_nan());
        assert!(f.warnings[0].contains("无效"));
        let v = run(4, &[0; 8], Mode::Physical, "2.5e0").unwrap();
        assert_eq!(v.bits, "0x40400000");
        assert_eq!(v.value.physical, 2.5);
        let k = run(4, &[0; 8], Mode::Raw, "-0").unwrap();
        assert_eq!(k.bits, "0x80000000");
    }

    #[test]
    fn rejects_bad_input_without_returning_a_partial_preview() {
        for (pos, mode, text) in [
            (0, Mode::Raw, "-1"),
            (0, Mode::Raw, "0.2"),
            (0, Mode::Raw, "+"),
            (0, Mode::Bits, "0x10"),
            (0, Mode::Bits, "-1"),
            (0, Mode::Bits, "+1"),
            (0, Mode::Bits, "0x"),
            (5, Mode::Physical, "1e17"),
            (5, Mode::Physical, "9007199254740993"),
            (5, Mode::Bits, "0x10000000000000000"),
            (5, Mode::Raw, "18446744073709551616"),
            (4, Mode::Physical, "NaN"),
            (4, Mode::Raw, "1e-999"),
            (4, Mode::Raw, "1e40"),
            (7, Mode::Physical, "3"),
            (7, Mode::Raw, ""),
            (99, Mode::Raw, "1"),
        ] {
            assert!(run(pos, &[0; 16], mode, text).is_err(), "{pos} {text}");
        }
        assert!(run(0, &[0; 65], Mode::Raw, "2").is_err());
        assert!(run(0, &[0; 3], Mode::Bits, &"0".repeat(129)).is_err());
    }
}
