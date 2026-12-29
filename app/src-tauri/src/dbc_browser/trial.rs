pub mod edit;

use super::{catalog, invalid, Page, SignalRow};
use crate::dto::{signal_value_json, IpcError, SignalValueJson};
use crate::state::{AppDocs, DbcCatalog};
use lumelog_can::decode::{MessageDecoder, Unavailable};
use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Default, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Category {
    #[default]
    All,
    Active,
    Inactive,
    Short,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrialQuery {
    message: usize,
    data: Vec<u8>,
    #[serde(default)]
    text: String,
    #[serde(default)]
    category: Category,
    #[serde(default)]
    offset: usize,
}

#[derive(Serialize)]
pub struct TrialRow {
    signal: SignalRow,
    value: Option<SignalValueJson>,
    issue: Option<String>,
}

#[derive(Serialize, Default)]
pub struct Counts {
    active: usize,
    inactive: usize,
    short: usize,
}

#[derive(Serialize)]
pub struct TrialPage {
    counts: Counts,
    #[serde(flatten)]
    page: Page<TrialRow>,
}

fn reason(issue: Unavailable) -> String {
    match issue {
        Unavailable::NoSelector => "未声明复用选择器".into(),
        Unavailable::MultipleSelectors => "复用选择器不唯一".into(),
        Unavailable::ShortSelector { needed } => format!("选择器至少需要 {needed} 字节"),
        Unavailable::Inactive { actual, required } => format!("选择器为 {actual}，需 {required}"),
        Unavailable::ShortPayload { needed } => format!("至少需要 {needed} 字节"),
    }
}

fn inspect(catalog: &DbcCatalog, query: TrialQuery) -> Result<TrialPage, IpcError> {
    let i = query.message;
    let msg = catalog
        .database
        .messages
        .get(i)
        .ok_or_else(|| invalid("找不到报文定义"))?;
    if query.data.len() > 64 {
        return Err(invalid("CAN 载荷最多 64 字节"));
    }
    if query.text.len() > 1024 {
        return Err(invalid("检索条件过长"));
    }
    let text = query.text.to_lowercase();
    let terms: Vec<_> = text.split_whitespace().collect();
    let decoder = MessageDecoder::new(msg, &query.data);
    let mut page = Page::new(query.offset);
    let mut counts = Counts::default();
    for (position, sig) in msg.signals.iter().enumerate() {
        let issue = decoder.check(sig).err();
        let kind = match issue {
            None => {
                counts.active += 1;
                Category::Active
            }
            Some(Unavailable::ShortSelector { .. } | Unavailable::ShortPayload { .. }) => {
                counts.short += 1;
                Category::Short
            }
            Some(_) => {
                counts.inactive += 1;
                Category::Inactive
            }
        };
        if query.category != Category::All && kind != query.category {
            continue;
        }
        if !terms.is_empty() {
            let name = format!("{} {}", sig.name, sig.unit).to_lowercase();
            if !terms.iter().all(|term| match term.strip_prefix('#') {
                Some(n) => n.parse::<usize>().ok() == Some(position + 1),
                None => name.contains(term),
            }) {
                continue;
            }
        }
        page.add(|| TrialRow {
            signal: SignalRow::new(i, position, &catalog.lines[i].signals[position], sig, None),
            value: decoder
                .decode(sig)
                .ok()
                .map(|v| signal_value_json((position, (position, v)))),
            issue: issue.map(reason),
        });
    }
    Ok(TrialPage { counts, page })
}

/// A local calculation on the imported snapshot, independent of any open
/// document. The caller chooses the declaration, even for repeated IDs.
#[tauri::command]
pub async fn dbc_trial(
    state: State<'_, AppDocs>,
    dbc_id: u64,
    query: TrialQuery,
) -> Result<TrialPage, IpcError> {
    let data = catalog(&state, dbc_id)?;
    tauri::async_runtime::spawn_blocking(move || inspect(&data, query))
        .await
        .map_err(|_| invalid("试算 DBC 载荷失败"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_can::dbc::parse_lenient_with_lines;
    use std::{fmt::Write, sync::Arc};

    fn fixture(s: &str) -> DbcCatalog {
        let (result, lines) = parse_lenient_with_lines(s);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        DbcCatalog {
            database: Arc::new(result.database),
            lines,
            checks: Default::default(),
        }
    }

    #[test]
    fn exact_positions_in_repeated_messages_and_mux_gaps_match_decoded_frames() {
        let c = fixture(concat!(
            "BO_ 291 First: 2 ECU\n",
            " SG_ Speed : 0|8@1+ (1,0) [0|255] \"\" VCU\n",
            "BO_ 291 Drive: 3 ECU\n",
            " SG_ Mode M : 0|8@1+ (2,-1) [0|255] \"\" VCU\n",
            " SG_ Speed m0 : 8|8@1+ (1,0) [0|255] \"\" VCU\n",
            " SG_ Speed m2 : 15|12@0- (0.25,-2) [-100|100] \"rpm\" VCU\n",
            " SG_ Tail : 23|16@0+ (1,0) [0|0] \"\" VCU\n"
        ));
        let read = |data: &[u8]| {
            inspect(
                &c,
                TrialQuery {
                    message: 1,
                    data: data.to_vec(),
                    ..Default::default()
                },
            )
            .unwrap()
        };
        let r = read(&[2, 0xff, 0xe0]);
        assert_eq!(
            (r.counts.active, r.counts.inactive, r.counts.short),
            (2, 1, 1)
        );
        let rows = &r.page.rows;
        assert_eq!(rows[0].value.as_ref().unwrap().physical, 3.0);
        assert_eq!(rows[1].issue.as_deref(), Some("选择器为 2，需 0"));
        assert_eq!(rows[2].signal.position, 2);
        let speed = rows[2].value.as_ref().unwrap();
        assert_eq!(speed.raw, -2);
        assert_eq!(speed.physical, -2.5);
        assert_eq!(rows[3].issue.as_deref(), Some("至少需要 4 字节"));
        let only_selector = read(&[2]);
        assert_eq!(only_selector.counts.active, 1);
        assert_eq!(
            only_selector.page.rows[2].issue.as_deref(),
            Some("至少需要 3 字节")
        );
        let empty = read(&[]);
        assert_eq!(empty.counts.short, 4);
        assert_eq!(
            empty.page.rows[1].issue.as_deref(),
            Some("选择器至少需要 1 字节")
        );
    }

    #[test]
    fn manual_payload_matches_exact_integer_enum_and_nonfinite_ieee_wire_format() {
        let c = fixture(concat!(
            "BO_ 99 Test: 12 Lab\n",
            " SG_ Count : 0|64@1+ (1,0) [0|0] \"\" Test\n",
            " SG_ Volt : 71|32@0+ (1,0) [0|1] \"V\" Test\n",
            "VAL_ 99 Count 18446744073709551615 \"Top\";\n",
            "SIG_VALTYPE_ 99 Volt : 1;\n"
        ));
        let mut data = vec![255; 8];
        data.extend([0x7f, 0x80, 0, 0]);
        let p = inspect(
            &c,
            TrialQuery {
                data,
                ..Default::default()
            },
        )
        .unwrap();
        let json = serde_json::to_value(&p).unwrap();
        assert_eq!(json["count"], 2);
        assert_eq!(json["rows"][0]["value"]["rawExact"], u64::MAX.to_string());
        assert_eq!(json["rows"][0]["value"]["enumText"], "Top");
        assert!(json["rows"][1]["value"]["physical"].is_null());
        assert_eq!(json["rows"][1]["value"]["rawFloat"], "inf");
    }

    #[test]
    fn trial_filters_and_pages_without_changing_the_full_payload_totals() {
        let mut s = String::from("BO_ 1 Large: 64 Lab\n");
        for i in 0..127 {
            writeln!(s, " SG_ Bit{i} : {i}|1@1+ (1,0) [0|1] \"V\" T").unwrap();
        }
        let c = fixture(&s);
        let query = || TrialQuery {
            data: vec![0xa5; 8],
            ..Default::default()
        };
        let p = inspect(
            &c,
            TrialQuery {
                offset: 60,
                category: Category::Short,
                ..query()
            },
        )
        .unwrap();
        assert_eq!(
            (p.counts.active, p.counts.short, p.page.count),
            (64, 63, 63)
        );
        assert_eq!(p.page.rows.len(), 3);
        assert_eq!(p.page.rows[0].signal.position, 124);
        let selected = inspect(
            &c,
            TrialQuery {
                text: "#64 bIt v".into(),
                ..query()
            },
        )
        .unwrap();
        assert_eq!(selected.page.count, 1);
        assert_eq!(selected.page.rows[0].value.as_ref().unwrap().raw, 1);
        assert_eq!(
            inspect(
                &c,
                TrialQuery {
                    data: vec![0; 64],
                    ..query()
                }
            )
            .unwrap()
            .counts
            .active,
            127
        );
        assert!(inspect(
            &c,
            TrialQuery {
                data: vec![0; 65],
                ..query()
            }
        )
        .is_err());
        assert!(inspect(
            &c,
            TrialQuery {
                message: 1,
                ..query()
            }
        )
        .is_err());
        assert!(inspect(
            &c,
            TrialQuery {
                text: "x".repeat(1025),
                ..query()
            }
        )
        .is_err());
    }
}
