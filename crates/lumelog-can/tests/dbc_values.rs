//! DBC identity and enumeration regressions. Labels must not be guessed.
use lumelog_can::dbc::{parse, parse_lenient, parse_lenient_with_lines};
use lumelog_can::decode::decode_signals;
use lumelog_can::error::CanError;

fn warnings(errors: &[CanError]) -> Vec<(usize, &str)> {
    errors
        .iter()
        .map(|e| match e {
            CanError::DbcSyntax { line, kind, .. } => (*line, kind.as_str()),
            _ => panic!("unexpected {e}"),
        })
        .collect()
}

#[test]
fn reserved_id_bits_cannot_redirect_a_valid_frame() {
    let mut src = String::new();
    for mask in [
        0x2000_0000,
        0x4000_0000,
        0x6000_0000,
        0xa000_0000,
        0xc000_0000,
        0xe000_0000u32,
    ] {
        src.push_str(&format!(
            "BO_ {} Wrong: 1 N\n SG_ Ghost : 0|8@1+ (1,0) [0|255] \"\" N\n",
            mask | 291
        ));
    }
    src.push_str("BO_ 291 Real: 8 N\nBO_ 2147483939 Ext: 1 N\nBO_ 2684354559 Max: 64 N\n");
    assert!(parse(&src).is_err());
    let (out, lines) = parse_lenient_with_lines(&src);
    assert_eq!(out.errors.len(), 12);
    assert_eq!(out.database.messages.len(), 3);
    assert_eq!(lines[0].message, 13);
    assert_eq!(out.database.messages[0].name, "Real");
    assert!(out.database.messages[1].is_extended);
    assert_eq!(out.database.messages[2].id, 0x1fff_ffff);
    assert!(out.database.messages.iter().all(|m| m.signals.is_empty()));
}

#[test]
fn repeated_tables_merge_in_order_without_guessing_conflicting_labels() {
    let src = concat!(
        "VAL_ 11 Mode 1 \"Ready\" 2 \"On\" 3 \"Stop\" ;\n",
        "BO_ 11 Bus: 1 ECU\n",
        " SG_ Mode : 0|8@1+ (1,0) [0|255] \"\" R\n",
        "VAL_ 11 Mode 2 \"Off\" 3 \"Stop\" 4 \"Ready\" ;\n",
        "VAL_ 11 Mode 2 \"On\" 5 \"Text; // label\" ; // ok\n",
    );
    assert!(parse(src).is_err());
    let out = parse_lenient(src);
    let msg = &out.database.messages[0];
    assert_eq!(warnings(&out.errors)[0].0, 4);
    assert!(warnings(&out.errors)[0].1.contains("conflicting VAL_"));
    assert_eq!(
        msg.signals[0].value_table,
        vec![
            (1, "Ready".into()),
            (3, "Stop".into()),
            (4, "Ready".into()),
            (5, "Text; // label".into()),
        ]
    );
    assert_eq!(decode_signals(msg, &[2])[0].enum_text, None);
    assert_eq!(
        decode_signals(msg, &[5])[0].enum_text.as_deref(),
        Some("Text; // label")
    );
    let same = src.replace("\"Off\"", "\"On\"");
    assert_eq!(
        parse(&same).unwrap().messages[0].signals[0]
            .value_table
            .len(),
        5
    );
}

#[test]
fn ambiguous_targets_are_reported_at_the_table_and_never_attach_to_a_branch() {
    let src = concat!(
        "VAL_ 100 Speed 3 \"A\" ;\n",
        "BO_ 100 Dual: 2 N\n",
        " SG_ State M : 0|8@1+ (1,0) [0|1] \"\" R\n",
        " SG_ Speed m0 : 8|8@1+ (1,0) [0|255] \"\" R\n",
        " SG_ Speed m1 : 8|8@1+ (2,0) [0|510] \"\" R\n",
        "VAL_ 100 State 0 \"Stop\" ;\n",
        "VAL_ 101 Unknown 1 \"None\" ;\n",
        "SG_ Invalid\n",
        "SIG_VALTYPE_ 101 Unknown : 1;\n",
    );
    assert!(parse(src).is_err());
    let out = parse_lenient(src);
    let errs = warnings(&out.errors);
    assert_eq!(errs.iter().map(|w| w.0).collect::<Vec<_>>(), [1, 7, 8, 9]);
    assert!(errs[0].1.contains("ambiguous VAL_"));
    assert!(errs[1].1.contains("unknown signal"));
    let msg = &out.database.messages[0];
    for state in [0, 1] {
        let v = decode_signals(msg, &[state, 3]);
        assert_eq!(v.len(), 2);
        assert_eq!(v[1].enum_text, None);
        assert_eq!(v[0].enum_text.as_deref(), (state == 0).then_some("Stop"));
    }
}

#[test]
fn duplicated_headers_cannot_send_a_table_to_an_unrelated_signal() {
    let src = concat!(
        "BO_ 100 Bus: 1 N\n",
        " SG_ X : 0|8@1+ (1,0) [0|255] \"\" N\n",
        "BO_ 100 Bus2: 1 N\n",
        " SG_ X : 0|8@1+ (1,0) [0|255] \"\" N\n",
        "VAL_ 100 X 1 \"Text\" ;\n",
    );
    let out = parse_lenient(src);
    assert_eq!(out.errors.len(), 1);
    assert!(out
        .database
        .messages
        .iter()
        .all(|m| m.signals[0].value_table.is_empty()));
}

#[test]
fn one_diagnostic_per_malformed_table_keeps_valid_pairs_without_copying_a_long_line_per_pair() {
    let bad = "18446744073709551616 \"Too large\" ".repeat(128);
    let src = format!(
        "BO_ 100 Bus: 1 N\n SG_ X : 0|8@1+ (1,0) [0|255] \"\" N\nVAL_ 100 X {bad}1 \"OK\" ;\n"
    );
    let out = parse_lenient(&src);
    assert_eq!(out.errors.len(), 1);
    assert_eq!(
        out.database.messages[0].signals[0].value_table,
        [(1, "OK".to_string())]
    );
}
