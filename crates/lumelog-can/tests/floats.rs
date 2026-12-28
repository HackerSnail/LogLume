//! Fixed reference values independently decoded with cantools 39.4.5.
//! Choose messages by name in that reference to disambiguate the two 0x123s.
use lumelog_can::dbc::{parse, parse_lenient, SignalType};
use lumelog_can::decode::decode_signals;
use lumelog_can::error::CanError;
use std::io::Write;
use std::process::{Command, Stdio};

const DBC: &str = include_str!("data/floats.dbc");

#[test]
fn little_and_big_endian_measurements_reinterpret_bits_before_scaling() {
    let db = parse(DBC).unwrap();
    let m = &db.messages[0];
    let data = [0x00, 0x00, 0x48, 0xc1, 0x42, 0x13, 0x00, 0x00];
    let v = decode_signals(m, &data);
    assert_eq!(v[0].float_info(), Some(("f32", "-12.5".to_owned())));
    assert_eq!((v[0].raw, v[0].physical), (3242721280, -5.25));
    assert_eq!(v[1].float_info(), Some(("f32", "36.75".to_owned())));
    assert_eq!((v[1].raw, v[1].physical), (1108541440, 68.5));
    assert_eq!(decode_signals(m, &data[..4]), v[..1]);
    assert!(decode_signals(m, &data[..3]).is_empty());

    let value = decode_signals(&db.messages[1], &(-1234.125f64).to_be_bytes());
    assert_eq!(value[0].value_type, SignalType::Float64);
    assert_eq!(value[0].physical, -318.53125);
    assert_eq!(
        value[0].raw_exact().as_deref(),
        Some("13876514591451643904")
    );
    let value = decode_signals(&db.messages[2], &(1e-12f64).to_le_bytes());
    assert_eq!(value[0].physical, 1e-12);
    assert_eq!(value[0].float_info().unwrap().0, "f64");
}

#[test]
fn float_mux_branch_does_not_change_the_same_bits_on_the_integer_branch() {
    let db = parse(DBC).unwrap();
    let msg = &db.messages[3];
    let mut payload = [1, 0, 0, 0xa1, 0xc1, 0, 0, 0];
    let v = decode_signals(msg, &payload);
    assert_eq!((v[1].name.as_str(), v[1].physical), ("Angle", -20.125));
    assert!(v[0].float_info().is_none());
    payload[0] = 2;
    let v = decode_signals(msg, &payload);
    assert_eq!((v[1].name.as_str(), v[1].raw), ("Counter", 3248553984));
    assert!(v[1].float_info().is_none());
    payload[0] = 7;
    assert_eq!(decode_signals(msg, &payload).len(), 1);
}

#[test]
fn finite_subnormals_signed_zero_infinities_and_nan_keep_their_wire_bits() {
    let db = parse(DBC).unwrap();
    let msg = &db.messages[2];
    for bits in [
        0,
        1,
        0x8000000000000000,
        0x8000000000000001,
        0x7ff0000000000000,
        0xfff0000000000000,
        0x7ff8000000000001u64,
    ] {
        let sig = &decode_signals(msg, &bits.to_le_bytes())[0];
        assert_eq!(sig.raw, bits as i128);
        assert_eq!(sig.physical.to_bits(), bits);
        let (_, text) = sig.float_info().unwrap();
        let n = text.parse::<f64>().unwrap();
        assert!(n.is_nan() && sig.physical.is_nan() || n.to_bits() == bits);
    }
}

#[test]
fn declarations_before_messages_support_non_byte_alignment_and_numeric_enums() {
    let src = concat!(
        "SIG_VALTYPE_ 444 Offset : 1;\n",
        "VAL_ 444 Offset 1 \"One\" 1065353216 \"Bits\" ;\n",
        "BO_ 444 X: 8 ECU\n",
        " SG_ Offset : 3|32@1- (2,-1) [-10|10] \"\" N\n",
        "SIG_VALTYPE_ 444 Offset:1; // repeated but equivalent\n",
    );
    let db = parse(src).unwrap();
    let decode = |v: f32| {
        decode_signals(
            &db.messages[0],
            &(u64::from(v.to_bits()) << 3).to_le_bytes(),
        )
        .remove(0)
    };
    assert_eq!(decode(1.0).enum_text.as_deref(), Some("One"));
    assert_eq!(decode(1.5).enum_text, None);
    assert_eq!(decode(-2.5).physical, -6.0);
    assert_eq!(decode(f32::NAN).enum_text, None);
}

#[test]
fn tolerant_import_never_presents_an_invalid_floating_signal_as_an_integer() {
    let base = concat!(
        "BO_ 1 Bus: 8 ECU\n",
        " SG_ Bad : 0|32@1+ (1,0) [0|0] \"\" N\n",
        " SG_ Good : 32|8@1+ (1,0) [0|255] \"\" N\n",
    );
    for tail in [
        "SIG_VALTYPE_ 1 Bad : 2;",
        "SIG_VALTYPE_ 1 Bad : 9;",
        "SIG_VALTYPE_ 1 Bad : 1",
        "SIG_VALTYPE_ 1 Bad : 1;\nSIG_VALTYPE_ 1 Bad : 0;",
        " SG_ Bad : 0|32@1+ (1,0) [0|0] \"\" N\nSIG_VALTYPE_ 1 Bad : 1;",
    ] {
        let src = format!("{base}{tail}");
        let CanError::DbcSyntax { line, .. } = parse(&src).unwrap_err() else {
            panic!()
        };
        assert_eq!(line, src.lines().count());
        let out = parse_lenient(&src);
        assert_eq!(out.errors.len(), 1);
        let sigs = &out.database.messages[0].signals;
        assert_eq!(sigs.len(), 1);
        assert_eq!(sigs[0].name, "Good");
    }
    let selector = base.replace("Bad :", "Bad M :");
    assert!(parse(&format!("{selector}SIG_VALTYPE_ 1 Bad : 1;")).is_err());
    assert!(parse(&format!("{base}SIG_VALTYPE_ 9 Bad : 1;")).is_err());
    assert!(parse(&format!("{base}SIG_VALTYPE_ 1 Absent : 1;")).is_err());
}

#[test]
fn cli_preserves_integer_json_and_reports_invalid_measurements_as_null() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
        .args([
            "decode",
            "--dbc",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/data/floats.dbc"),
            "--log",
            "-",
            "--format",
            "candump",
            "--out",
            "jsonl",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"can0 123#0100C07F7F800000\ncan0 00000123#C093488000000000\ncan0 125#0201943577000000\n").unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let body = String::from_utf8(out.stdout).unwrap();
    let lines: Vec<_> = body.lines().collect();
    assert_eq!(lines[0].matches(r#""physical":null"#).count(), 2);
    assert!(lines[0].contains(r#""raw_float":"NaN""#));
    assert!(lines[0].contains(r#""raw_float":"inf""#));
    assert!(lines[1].contains(r#""physical":-318.53125"#));
    assert!(lines[1].contains(r#""float_type":"f64","raw_float":"-1234.125""#));
    assert!(lines[1].contains(r#""raw_exact":"13876514591451643904""#));
    assert!(!lines[2].contains("raw_float"));
}

#[test]
fn source_lines_follow_retained_signals_after_tolerant_type_validation() {
    use lumelog_can::dbc::parse_lenient_with_lines;
    let src = concat!(
        "\u{feff}VERSION \"test\"\r\n",
        "BO_ 1 First: 8 ECU\r\n",
        " SG_ Left : 0|8@1+ (1,0) [0|10] \"\" R\r\n",
        " SG_ Bad : 8|8@1+ (1,0) [0|10] \"\" R\r\n",
        " SG_ invalid\r\n",
        " SG_ Right : 16|8@1+ (1,0) [0|10] \"\" R\r\n",
        "BO_ invalid\r\n",
        " SG_ Outside : 0|8@1+ (1,0) [0|10] \"\" R\r\n",
        "BO_ 2 Second: 8 ECU\r\n",
        " SG_ X : 0|8@1+ (1,0) [0|10] \"\" R\r\n",
        "SIG_VALTYPE_ 1 Bad : 2;\r\n",
    );
    let (result, lines) = parse_lenient_with_lines(src);
    assert_eq!(result.errors.len(), 4);
    assert_eq!(result.database, lumelog_can::dbc::parse_lenient(src).database);
    assert_eq!(lines.len(), 2);
    assert_eq!((lines[0].message, lines[1].message), (2, 9));
    let sources = |i: usize| lines[i].signals.iter().map(|s| s.line).collect::<Vec<_>>();
    assert_eq!(sources(0), [3, 6]);
    assert_eq!(sources(1), [10]);
}
