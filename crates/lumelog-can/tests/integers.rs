//! Integer boundaries shared by the DBC parser, decoder and decode CLI.
use lumelog_can::dbc::{parse, parse_lenient};
use lumelog_can::decode::decode_signals;
use std::io::Write;
use std::process::{Command, Stdio};

const DBC: &str = include_str!("data/integers.dbc");

#[test]
fn byte_order_sign_and_scaling_are_independent() {
    let db = parse(DBC).unwrap();
    let msg = &db.messages[0];
    for n in [
        0,
        1,
        (1 << 53) - 1,
        1 << 53,
        (1 << 53) + 1,
        1 << 63,
        u64::MAX - 1,
        u64::MAX,
    ] {
        let values = decode_signals(msg, &n.to_le_bytes());
        assert_eq!(values[0].raw, n as i128);
        assert_eq!(values[1].raw, n as i64 as i128);
        assert_eq!(values[2].raw, n.swap_bytes() as i128);
        assert_eq!(values[0].physical, n as f64);
        assert_eq!(values[1].physical, n as i64 as f64 * 0.5);
        assert_eq!(values[2].physical, n.swap_bytes() as f64 * 0.5 + 3.0);
        for v in &values {
            if v.raw.abs() >= 1_i128 << 53 {
                assert_eq!(v.raw_exact(), Some(v.raw.to_string()));
            } else {
                assert_eq!(v.raw_exact(), None);
            }
        }
    }
    let values = decode_signals(msg, &[255; 8]);
    assert_eq!(values[0].enum_text.as_deref(), Some("Maximum"));
    assert_eq!(values[1].enum_text.as_deref(), Some("Negative"));
    let minimum = decode_signals(msg, &i64::MIN.to_le_bytes());
    assert_eq!(minimum[1].enum_text.as_deref(), Some("Minimum"));
    let zeros = decode_signals(msg, &[0; 8]);
    assert_eq!(zeros[0].enum_text.as_deref(), Some("Zero"));
}

#[test]
fn out_of_range_values_never_shadow_zero_or_wrap() {
    for invalid in [
        "18446744073709551616",
        "-9223372036854775809",
        &"9".repeat(75),
    ] {
        let src = DBC.replace(
            "18446744073709551615 \"Maximum\"",
            &format!("{invalid} \"Bad\""),
        );
        assert!(parse(&src).is_err());
        let outcome = parse_lenient(&src);
        assert_eq!(outcome.errors.len(), 1);
        let msg = &outcome.database.messages[0];
        assert_eq!(
            decode_signals(msg, &[0; 8])[0].enum_text.as_deref(),
            Some("Zero")
        );
        assert_eq!(decode_signals(msg, &[255; 8])[0].enum_text, None);
    }
}

#[test]
fn a_bad_label_cannot_start_another_numeric_match_inside_quotes() {
    let src = DBC.replace("18446744073709551615 \"Maximum\"", r#"1.5 "unusable""#);
    assert!(parse(&src).is_err());
    let outcome = parse_lenient(&src);
    assert_eq!(outcome.errors.len(), 1);
    assert!(outcome.database.messages[0].signals[0]
        .value_table
        .is_empty());
    let quoted = parse(&DBC.replace("Maximum", r#"Max \"reading\""#)).unwrap();
    assert_eq!(
        quoted.messages[0].signals[0].value_table[0].1,
        "Max \"reading\""
    );
}

#[test]
fn jsonl_keeps_numeric_tokens_and_exposes_exact_text_and_enums() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
        .args(["decode", "--log", "-", "--format", "candump", "--dbc"])
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/data/integers.dbc"
        ))
        .args(["--out", "jsonl"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"can0 123#FFFFFFFFFFFFFFFF\ncan0 123#0000000000000000\n")
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    let mut lines = text.lines();
    let max = lines.next().unwrap();
    assert!(max.contains(r#""raw":18446744073709551615,"physical":1"#));
    assert!(max.contains(r#""raw_exact":"18446744073709551615","enum_text":"Maximum""#));
    assert!(max.contains(r#""raw":-1,"physical":-0.5"#));
    assert!(max.contains(r#""physical":null"#));
    let zero = lines.next().unwrap();
    assert!(zero.contains(r#""enum_text":"Zero""#));
    assert!(!zero.contains("raw_exact"));
}
