pub mod edit;

use super::{catalog, invalid, Page, SignalRow};
use crate::dto::{signal_value_json, IpcError, SignalValueJson};
use crate::state::{AppDocs, DbcCatalog};
use lumelog_can::dbc::Signal;
use lumelog_can::decode::{extract_raw, MessageDecoder, Unavailable};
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
    Compared,
    Changed,
    Modified,
    Gained,
    Lost,
    Status,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Change {
    Same,
    Modified,
    Gained,
    Lost,
    Status,
}

#[derive(Serialize, Default)]
struct Differences {
    modified: usize,
    gained: usize,
    lost: usize,
    status: usize,
}

impl Differences {
    fn count(&mut self, change: Change) {
        match change {
            Change::Modified => self.modified += 1,
            Change::Gained => self.gained += 1,
            Change::Lost => self.lost += 1,
            Change::Status => self.status += 1,
            Change::Same => (),
        }
    }
}

impl Category {
    fn comparison(self) -> bool {
        !matches!(
            self,
            Self::All | Self::Active | Self::Inactive | Self::Short
        )
    }

    fn matches(self, change: Change) -> bool {
        match self {
            Self::Compared => true,
            Self::Changed => change != Change::Same,
            Self::Modified => change == Change::Modified,
            Self::Gained => change == Change::Gained,
            Self::Lost => change == Change::Lost,
            Self::Status => change == Change::Status,
            _ => false,
        }
    }
}

/// Compare actual codes, including distinct NaN payloads and signed zeros.
/// Inactive branches that stay inactive do not all change when the selector moves.
fn difference(
    sig: &Signal,
    base: &[u8],
    data: &[u8],
    before: Option<Unavailable>,
    after: Option<Unavailable>,
) -> Change {
    match (before, after) {
        (None, None) if extract_raw(base, sig) != extract_raw(data, sig) => Change::Modified,
        (None, Some(_)) => Change::Lost,
        (Some(_), None) => Change::Gained,
        (Some(a), Some(b)) if std::mem::discriminant(&a) != std::mem::discriminant(&b) => {
            Change::Status
        }
        _ => Change::Same,
    }
}

#[derive(Serialize)]
struct Before {
    change: Change,
    value: Option<SignalValueJson>,
    issue: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrialQuery {
    message: usize,
    data: Vec<u8>,
    baseline: Option<Vec<u8>>,
    #[serde(default)]
    text: String,
    #[serde(default)]
    category: Category,
    #[serde(default)]
    offset: usize,
}

#[derive(Serialize)]
pub struct TrialRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<Before>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    differences: Option<Differences>,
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
    scan(catalog, query, None)
}

/// Interactive pages count every declaration. Clipboard batches already know
/// the total, so start at a declaration cursor and stop once a page is full.
fn scan(
    catalog: &DbcCatalog,
    query: TrialQuery,
    cursor: Option<usize>,
) -> Result<TrialPage, IpcError> {
    let i = query.message;
    let msg = catalog
        .database
        .messages
        .get(i)
        .ok_or_else(|| invalid("找不到报文定义"))?;
    if query.data.len() > 64 || query.baseline.as_ref().is_some_and(|v| v.len() > 64) {
        return Err(invalid("CAN 载荷最多 64 字节"));
    }
    if query.text.len() > 1024 {
        return Err(invalid("检索条件过长"));
    }
    let text = query.text.to_lowercase();
    let terms: Vec<_> = text.split_whitespace().collect();
    let decoder = MessageDecoder::new(msg, &query.data);
    let mut differences = None;
    let base = if query.category.comparison() {
        let bytes = query
            .baseline
            .as_deref()
            .ok_or_else(|| invalid("对照需要基准载荷"))?;
        differences = Some(Differences::default());
        Some((MessageDecoder::new(msg, bytes), bytes))
    } else {
        None
    };
    let mut page = Page::new(if cursor.is_some() { 0 } else { query.offset });
    let mut counts = Counts::default();
    for (position, sig) in msg
        .signals
        .iter()
        .enumerate()
        .skip(cursor.unwrap_or_default())
    {
        if cursor.is_some() && page.rows.len() == page.limit {
            break;
        }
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
        let comparison = match (&base, &mut differences) {
            (Some((old, bytes)), Some(totals)) => {
                let was = old.check(sig).err();
                let change = difference(sig, bytes, &query.data, was, issue);
                totals.count(change);
                if !query.category.matches(change) {
                    continue;
                }
                Some((old, change, was))
            }
            _ if query.category != Category::All && kind != query.category => continue,
            _ => None,
        };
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
            before: comparison.map(|(old, change, was)| Before {
                change,
                value: old
                    .decode(sig)
                    .ok()
                    .map(|v| signal_value_json((position, (position, v)))),
                issue: was.map(reason),
            }),
            signal: SignalRow::new(i, position, &catalog.lines[i].signals[position], sig, None),
            value: decoder
                .decode(sig)
                .ok()
                .map(|v| signal_value_json((position, (position, v)))),
            issue: issue.map(reason),
        });
    }
    Ok(TrialPage {
        counts,
        page,
        differences,
    })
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

#[tauri::command]
pub async fn dbc_trial_chunk(
    state: State<'_, AppDocs>,
    dbc_id: u64,
    query: TrialQuery,
    cursor: usize,
) -> Result<Vec<TrialRow>, IpcError> {
    let data = catalog(&state, dbc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        scan(&data, query, Some(cursor)).map(|result| result.page.rows)
    })
    .await
    .map_err(|_| invalid("读取试算信号失败"))?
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
            path: Default::default(),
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
    fn comparing_a_selector_only_counts_real_transitions_including_short_frames() {
        let c = fixture(concat!(
            "BO_ 1 Motor: 3 H\n",
            " SG_ Mux M : 0|8@1+ (1,0) [0|255] \"\" X\n",
            " SG_ Speed m0 : 8|8@1+ (1,0) [0|255] \"\" X\n",
            " SG_ Speed m1 : 8|8@1+ (1,0) [0|255] \"\" X\n",
            " SG_ Other m2 : 8|8@1+ (1,0) [0|255] \"\" X\n",
            " SG_ Tail m0 : 16|8@1+ (1,0) [0|255] \"\" X\n"
        ));
        let run = |category, text: &str| {
            inspect(
                &c,
                TrialQuery {
                    category,
                    baseline: Some(vec![1, 42]),
                    data: vec![0, 42],
                    text: text.into(),
                    ..Default::default()
                },
            )
            .unwrap()
        };
        let all = run(Category::Compared, "");
        let d = all.differences.unwrap();
        assert_eq!((d.modified, d.gained, d.lost, d.status), (1, 1, 1, 1));
        let rows = all.page.rows;
        assert_eq!(rows.len(), 5);
        let before = |i: usize| rows[i].before.as_ref().unwrap();
        assert_eq!(before(0).value.as_ref().unwrap().raw, 1);
        assert_eq!(before(1).change, Change::Gained);
        assert_eq!(before(1).issue.as_deref(), Some("选择器为 1，需 0"));
        assert_eq!(before(2).change, Change::Lost);
        assert_eq!(before(2).value.as_ref().unwrap().raw, 42);
        assert_eq!(before(3).change, Change::Same);
        assert_eq!(before(4).change, Change::Status);
        assert_eq!(rows[4].issue.as_deref(), Some("至少需要 3 字节"));
        assert_eq!(run(Category::Changed, "").page.count, 4);
        assert_eq!(run(Category::Changed, "speed").page.count, 2);
        for (category, pos) in [
            (Category::Modified, 0),
            (Category::Gained, 1),
            (Category::Lost, 2),
            (Category::Status, 4),
        ] {
            let p = run(category, "");
            assert_eq!(p.page.count, 1);
            assert_eq!(p.page.rows[0].signal.position, pos);
        }
    }

    #[test]
    fn comparisons_keep_distinct_ieee_bits_and_large_integers_with_equal_display_values() {
        let c = fixture(concat!(
            "BO_ 1 Readings: 16 Lab\n",
            " SG_ Tick : 0|64@1+ (1,0) [0|0] \"\" H\n",
            " SG_ V : 71|32@0+ (1,0) [0|0] \"\" H\n",
            " SG_ Z : 96|32@1+ (1,0) [0|0] \"\" H\n",
            "SIG_VALTYPE_ 1 V : 1;\nSIG_VALTYPE_ 1 Z : 1;\n",
        ));
        let mut b = u64::MAX.to_le_bytes().to_vec();
        b.extend([0x7f, 0xc0, 0, 1, 0, 0, 0, 0]);
        let mut data = b.clone();
        data[0] -= 1;
        data[11] += 1;
        data[15] = 128;
        let query = |baseline| TrialQuery {
            data: data.clone(),
            category: Category::Changed,
            baseline,
            ..Default::default()
        };
        let result = inspect(&c, query(Some(b))).unwrap();
        assert_eq!(result.differences.unwrap().modified, 3);
        let json = serde_json::to_value(&result.page).unwrap();
        assert_eq!(
            json["rows"][0]["before"]["value"]["rawExact"],
            u64::MAX.to_string()
        );
        assert_eq!(
            json["rows"][0]["value"]["rawExact"],
            (u64::MAX - 1).to_string()
        );
        assert_eq!(json["rows"][1]["before"]["change"], "modified");
        assert_eq!(json["rows"][2]["value"]["rawFloat"], "-0.0");
        assert_eq!(
            inspect(&c, query(Some(data.clone()))).unwrap().page.count,
            0
        );
        assert_eq!(
            inspect(&c, query(Some(vec![])))
                .unwrap()
                .differences
                .unwrap()
                .gained,
            3
        );
        assert!(inspect(&c, query(Some(vec![0; 65]))).is_err());
        assert!(inspect(&c, query(None)).is_err());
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
        let changes = inspect(
            &c,
            TrialQuery {
                baseline: Some(vec![0; 16]),
                data: vec![255; 16],
                offset: 120,
                category: Category::Changed,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(changes.differences.unwrap().modified, 127);
        assert_eq!(changes.page.count, 127);
        assert_eq!(changes.page.rows.len(), 7);
        assert_eq!(changes.page.rows[0].signal.position, 120);
        let chunk = |cursor| {
            scan(
                &c,
                TrialQuery {
                    baseline: Some(vec![0; 16]),
                    data: vec![0x55; 16],
                    offset: 60,
                    category: Category::Changed,
                    ..Default::default()
                },
                Some(cursor),
            )
            .unwrap()
            .page
            .rows
        };
        let first = chunk(0);
        assert_eq!(first.len(), 60);
        assert_eq!(first.last().unwrap().signal.position, 118);
        let next = chunk(119);
        assert_eq!(
            next.iter().map(|r| r.signal.position).collect::<Vec<_>>(),
            [120, 122, 124, 126]
        );
        assert!(chunk(127).is_empty());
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
