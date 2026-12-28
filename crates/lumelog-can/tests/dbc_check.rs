use lumelog_can::dbc::{
    check::{check, Kind},
    parse, parse_lenient_with_lines, ByteOrder,
};
use lumelog_can::decode::extract_raw;
use proptest::prelude::*;
use std::sync::OnceLock;

#[test]
fn reports_source_locations_and_distinct_conflict_witnesses() {
    let (result, lines) = parse_lenient_with_lines(include_str!("data/structure.dbc"));
    assert_eq!(result.errors.len(), 1);
    let db = &result.database;
    let before = db.messages[0].signals.len();
    let found = check(db, &lines);
    assert_eq!(
        found
            .iter()
            .map(|i| (i.line, i.related_line, i.kind))
            .collect::<Vec<_>>(),
        vec![
            (5, None, Kind::UnreachableEnum { first: 2, count: 2 }),
            (6, Some(4), Kind::Overlap(15)),
            (7, Some(6), Kind::Overlap(23)),
            (8, Some(5), Kind::UnreachableBranch(2)),
            (
                9,
                None,
                Kind::Overrun {
                    required: 5,
                    available: 4
                }
            ),
            (10, None, Kind::ZeroFactor),
            (11, None, Kind::InvalidRange),
            (14, None, Kind::MissingSelector),
            (15, Some(2), Kind::DuplicateId),
            (17, Some(16), Kind::MultipleSelectors),
            (18, None, Kind::ReversedRange),
            (19, Some(18), Kind::DuplicateName),
            (21, None, Kind::PayloadTooLong(65)),
            (
                22,
                None,
                Kind::Overrun {
                    required: 65,
                    available: 64
                }
            ),
        ]
    );
    for issue in found {
        let line = issue.signal.map_or(lines[issue.message].message, |i| {
            lines[issue.message].signals[i].line
        });
        assert_eq!(line, issue.line);
        assert!(!issue.kind.code().is_empty());
        assert!(!issue.kind.to_string().is_empty());
    }
    assert_eq!(db.messages[0].signals.len(), before);
}

#[test]
fn disjoint_branches_can_reuse_names_and_bits_but_common_fields_apply_to_each() {
    let valid = include_str!("data/branches.dbc");
    let (out, lines) = parse_lenient_with_lines(valid);
    assert!(out.errors.is_empty());
    assert!(check(&out.database, &lines).is_empty());
    let src = valid.replace(
        "VAL_ 291",
        " SG_ Speed : 10|1@1+ (1,0) [0|1] \"\" ECU\nVAL_ 291",
    );
    let (out, lines) = parse_lenient_with_lines(&src);
    let issues = check(&out.database, &lines);
    assert_eq!(issues.len(), 4);
    assert!(issues
        .iter()
        .all(|w| w.related_line == Some(5) && matches!(w.line, 2 | 3)));
    assert_eq!(issues[0].kind, Kind::DuplicateName);
    assert_eq!(issues[1].kind, Kind::Overlap(10));
}

#[test]
fn integer_width_float_precision_and_raw_selector_limits_do_not_use_scale() {
    let src = concat!(
        "BO_ 100 Big: 32 E\n",
        " SG_ Mode M : 0|32@1- (0.5,0) [0|10] \"\" E\n",
        " SG_ X m4294967295 : 32|32@1+ (1,0) [0|0] \"\" E\n",
        " SG_ Float : 64|64@1+ (1,0) [0|0] \"\" E\n",
        " SG_ U : 128|64@1+ (1,0) [0|0] \"\" E\n",
        " SG_ S : 192|64@1- (1,0) [0|0] \"\" E\n",
        "SIG_VALTYPE_ 100 X : 1;\nSIG_VALTYPE_ 100 Float : 2;\n",
        "VAL_ 100 X 16777216 \"A\" 16777217 \"B\" 16777218 \"C\" ;\n",
        "VAL_ 100 Float 9007199254740993 \"A\" 9007199254740994 \"B\" ;\n",
        "VAL_ 100 U 18446744073709551615 \"Max\" ;\n",
        "VAL_ 100 S -9223372036854775808 \"Min\" 9223372036854775807 \"Max\" ;\n",
    );
    let issues = check(&parse(src).unwrap(), &[]);
    assert_eq!(issues.len(), 2);
    assert_eq!(
        issues[0].kind,
        Kind::UnreachableEnum {
            first: 16777217,
            count: 1
        }
    );
    assert_eq!(
        issues[1].kind,
        Kind::UnreachableEnum {
            first: 9007199254740993,
            count: 1
        }
    );
    assert_eq!(issues[0].line, 0);
}

#[test]
fn reports_the_same_key_as_the_decoder_and_handles_extreme_bit_offsets() {
    let src = "BO_ 2048 First: 8 X\nBO_ 2147485696 Second: 64 X\n SG_ X : 4294967295|64@1+ (1,0) [1|1] \"\" X\n";
    let (out, lines) = parse_lenient_with_lines(src);
    let issues = check(&out.database, &lines);
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0].kind, Kind::DuplicateId);
    assert_eq!(issues[0].related_line, Some(1));
    assert!(matches!(
        issues[1].kind,
        Kind::Overrun { available: 64, .. }
    ));
}

proptest! {
    #[test]
    fn overlap_agrees_with_decoding_each_one_hot_bit(
        a in 0u32..512, b in 0u32..512, len_a in 1u32..=64, len_b in 1u32..=64,
        intel_a in any::<bool>(), intel_b in any::<bool>(),
    ) {
        static DB: OnceLock<lumelog_can::dbc::Database> = OnceLock::new();
        let mut db = DB.get_or_init(|| parse(concat!("BO_ 123 Pair: 64 N\n",
            " SG_ A : 0|1@1+ (1,0) [0|1] \"\" N\n",
            " SG_ B : 0|1@1+ (1,0) [0|1] \"\" N\n")).unwrap()).clone();
        let sigs = &mut db.messages[0].signals;
        for (s,(bit,len,intel)) in sigs.iter_mut().zip([(a,len_a,intel_a),(b,len_b,intel_b)]) {
            s.start_bit = bit;
            s.length = len;
            s.byte_order = if intel { ByteOrder::LittleEndian } else { ByteOrder::BigEndian };
        }
        let shared = (0..512usize).filter(|&k| {
            let mut bytes=[0u8;64];
            bytes[k/8]=1<<(k%8);
            sigs.iter().all(|s| extract_raw(&bytes,s)!=0)
        }).collect::<Vec<_>>();
        let found = check(&db,&[]).into_iter().filter_map(|d| match d.kind {
            Kind::Overlap(bit) => Some(bit as usize),
            _ => None,
        }).collect::<Vec<_>>();
        prop_assert_eq!(found.len(),usize::from(!shared.is_empty()));
        if !found.is_empty() { prop_assert!(shared.contains(&found[0])); }
    }
}

fn cli(text: &str, args: &[&str]) -> std::process::Output {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new(env!("CARGO_BIN_EXE_lumelog-can"))
        .args(["dbc", "--file", "-"])
        .args(args)
        .stdout(Stdio::piped())
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if !text.is_empty() {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(text.as_bytes())
            .unwrap();
    }
    child.wait_with_output().unwrap()
}

#[test]
fn check_cli_reports_all_issues_in_source_order_and_limits_only_details() {
    let text = include_str!("data/structure.dbc");
    let out = cli(text, &["--check"]);
    assert_eq!(out.status.code(), Some(3));
    let json = String::from_utf8(out.stdout).unwrap();
    let rows: Vec<_> = json.lines().collect();
    assert_eq!(rows.len(), 16);
    assert!(rows[1].contains(r#""line":6,"related_line":4,"code":"overlap""#));
    assert!(rows[12].contains(r#""line":20,"related_line":null,"code":"syntax""#));
    assert!(rows[13].contains(r#""line":21,"related_line":null,"code":"payload_too_long""#));
    assert!(rows[15].contains(r#""errors":1,"issues":14,"shown":15"#));
    let limited = cli(text, &["--check", "--limit", "0", "--lenient"]);
    assert_eq!(limited.status.code(), Some(3));
    let totals = String::from_utf8(limited.stdout).unwrap();
    assert_eq!(totals.lines().count(), 1);
    assert!(totals.contains(r#""errors":1,"issues":14,"shown":0"#));
    let summary = cli(text, &["--lenient"]);
    assert!(summary.status.success());
    assert_eq!(
        String::from_utf8(summary.stdout).unwrap().trim(),
        r#"{"messages":4,"signals":15,"errors":1}"#
    );
    assert_eq!(cli(text, &[]).status.code(), Some(1));
}

#[test]
fn check_cli_handles_empty_clean_and_syntax_only_and_rejects_bad_arguments() {
    let clean = include_str!("data/branches.dbc");
    let output = cli(clean, &["--check", "--out", "jsonl"]);
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        r#"{"type":"totals","messages":2,"signals":4,"errors":0,"issues":0,"shown":0}"#
    );
    let empty = cli("", &["--check"]);
    assert_eq!(empty.status.code(), Some(3));
    assert!(String::from_utf8(empty.stdout)
        .unwrap()
        .contains(r#""line":null,"related_line":null,"code":"no_messages""#));
    let syntax = cli(
        "BO_ 1 Good: 1 E\n SG_ Bad : 1|X \"bad,label\"\n",
        &["--check", "--out", "csv"],
    );
    assert_eq!(syntax.status.code(), Some(3));
    let csv = String::from_utf8(syntax.stdout).unwrap();
    assert!(csv.starts_with(
        "line,related_line,code,id,format,message,position,signal,detail,source\n2,,syntax,"
    ));
    assert!(csv.contains("\"SG_ Bad : 1|X \"\"bad,label\"\"\""));
    assert!(String::from_utf8(syntax.stderr)
        .unwrap()
        .contains("errors=1 issues=0 shown=1"));
    for args in [
        &["--limit", "1"][..],
        &["--out", "csv"],
        &["--check", "--check"],
        &["--check", "--out", "xml"],
        &["--check", "--limit", "-1"],
        &["--check", "--limit"],
    ] {
        assert_eq!(cli("", args).status.code(), Some(2), "{args:?}");
    }
}
