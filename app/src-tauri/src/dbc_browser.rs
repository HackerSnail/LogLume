//! Read-only DBC inspection. Addresses are declaration positions, so duplicate
//! names or a low extended ID cannot redirect a selection to another signal.
pub mod checks;
pub mod trial;

use crate::dto::IpcError;
use crate::state::{AppDocs, DbcCatalog};
use lumelog_can::dbc::{ByteOrder, Database, Message, Mux, Signal, SignalSource, SignalType};
use lumelog_can::decode::signal_required_bytes;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::State;

const PAGE: usize = 60;

fn invalid(message: &str) -> IpcError {
    IpcError::new("invalid_argument", message)
}

fn catalog(docs: &AppDocs, id: u64) -> Result<Arc<DbcCatalog>, IpcError> {
    docs.get_dbc(id)
        .ok_or_else(|| invalid("DBC 已移除，请重新导入"))
}

/// An explicit but expired DBC must never quietly turn into raw-only decoding.
pub(crate) fn requested_dbc(
    docs: &AppDocs,
    id: Option<u64>,
) -> Result<Option<Arc<Database>>, IpcError> {
    id.map(|i| catalog(docs, i).map(|c| c.database.clone()))
        .transpose()
}

#[derive(Deserialize, Default, Debug, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Category {
    #[default]
    All,
    Float,
    Enum,
    Mux,
    Overrun,
}

impl Category {
    fn matches(self, m: &Message, s: &Signal) -> bool {
        match self {
            Self::All => true,
            Self::Float => s.value_type != SignalType::Integer,
            Self::Enum => !s.value_table.is_empty(),
            Self::Mux => s.mux != Mux::NonMuxed,
            Self::Overrun => signal_required_bytes(s) > usize::from(m.dlc),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    message: Option<usize>,
    text: String,
    offset: usize,
    #[serde(default)]
    category: Category,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct EnumRow {
    raw: String,
    label: String,
    reachable: bool,
}

impl EnumRow {
    fn new(signal: &Signal, (raw, label): &(i128, String)) -> Self {
        Self {
            raw: raw.to_string(),
            label: label.clone(),
            reachable: lumelog_can::dbc::check::enum_representable(signal, *raw),
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SignalRow {
    message: usize,
    position: usize,
    line: usize,
    name: String,
    start_bit: u32,
    length: u32,
    required_bytes: usize,
    little_endian: bool,
    kind: &'static str,
    mux: String,
    factor: f64,
    offset: f64,
    minimum: String,
    maximum: String,
    unit: String,
    receivers: Vec<String>,
    enum_count: usize,
    matched: Option<EnumRow>,
}

impl SignalRow {
    fn new(
        message: usize,
        position: usize,
        src: &SignalSource,
        s: &Signal,
        matched: Option<EnumRow>,
    ) -> Self {
        Self {
            message,
            position,
            line: src.line,
            name: s.name.clone(),
            start_bit: s.start_bit,
            length: s.length,
            required_bytes: signal_required_bytes(s),
            little_endian: s.byte_order == ByteOrder::LittleEndian,
            kind: match s.value_type {
                SignalType::Float32 => "f32",
                SignalType::Float64 => "f64",
                SignalType::Integer if s.is_signed => "i",
                SignalType::Integer => "u",
            },
            mux: match s.mux {
                Mux::Selector => "M".into(),
                Mux::Indexed(n) => format!("m{n}"),
                Mux::NonMuxed => String::new(),
            },
            factor: s.factor,
            offset: s.offset,
            minimum: src.minimum.clone(),
            maximum: src.maximum.clone(),
            unit: s.unit.clone(),
            receivers: s.receivers.clone(),
            enum_count: s.value_table.len(),
            matched,
        }
    }
}

#[derive(Serialize, Debug)]
pub struct Page<T> {
    count: usize,
    offset: usize,
    limit: usize,
    rows: Vec<T>,
}

impl<T> Page<T> {
    fn new(offset: usize) -> Self {
        Self {
            count: 0,
            offset,
            limit: PAGE,
            rows: Vec::new(),
        }
    }

    fn add(&mut self, make: impl FnOnce() -> T) {
        if self.count >= self.offset && self.rows.len() < PAGE {
            self.rows.push(make());
        }
        self.count += 1;
    }
}

fn signal_page(catalog: &DbcCatalog, query: Query) -> Result<Page<SignalRow>, IpcError> {
    let db = &catalog.database;
    if query.message.is_some_and(|m| m >= db.messages.len()) {
        return Err(invalid("找不到对应的报文定义"));
    }
    let mut result = Page::new(query.offset);
    let text = query.text.to_lowercase();
    let terms: Vec<_> = text.split_whitespace().collect();
    for (mi, m) in db.messages.iter().enumerate() {
        if query.message.is_some_and(|i| i != mi) {
            continue;
        }
        let message = if terms.is_empty() {
            String::new()
        } else {
            format!(
                "0x{:x} {} {} {} {}",
                m.id,
                m.id,
                m.dbc_id(),
                m.name,
                m.transmitter
            )
            .to_lowercase()
        };
        let remaining: Vec<_> = terms
            .iter()
            .copied()
            .filter(|t| !message.contains(t))
            .collect();
        'signals: for (si, s) in m.signals.iter().enumerate() {
            if !query.category.matches(m, s) {
                continue;
            }
            let mut matched = None;
            if !remaining.is_empty() {
                let fields =
                    format!("{} {} {}", s.name, s.unit, s.receivers.join(" ")).to_lowercase();
                for term in &remaining {
                    if fields.contains(term) {
                        continue;
                    }
                    let Some(entry) = s.value_table.iter().find(|(raw, label)| {
                        label.to_lowercase().contains(term) || raw.to_string() == *term
                    }) else {
                        continue 'signals;
                    };
                    matched = Some(entry);
                }
            }
            result.add(|| {
                SignalRow::new(
                    mi,
                    si,
                    &catalog.lines[mi].signals[si],
                    s,
                    matched.map(|v| EnumRow::new(s, v)),
                )
            });
        }
    }
    Ok(result)
}

fn value_page(
    catalog: &DbcCatalog,
    message: usize,
    position: usize,
    text: &str,
    offset: usize,
) -> Result<Page<EnumRow>, IpcError> {
    let signal = catalog
        .database
        .messages
        .get(message)
        .and_then(|m| m.signals.get(position))
        .ok_or_else(|| invalid("找不到对应的信号定义"))?;
    let needle = text.trim().to_lowercase();
    let mut result = Page::new(offset);
    for v in &signal.value_table {
        if needle.is_empty()
            || v.1.to_lowercase().contains(&needle)
            || v.0.to_string().contains(&needle)
        {
            result.add(|| EnumRow::new(signal, v));
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn dbc_signals(
    state: State<'_, AppDocs>,
    dbc_id: u64,
    query: Query,
) -> Result<Page<SignalRow>, IpcError> {
    let data = catalog(&state, dbc_id)?;
    tauri::async_runtime::spawn_blocking(move || signal_page(&data, query))
        .await
        .map_err(|_| invalid("查询 DBC 信号失败"))?
}

#[tauri::command]
pub async fn dbc_values(
    state: State<'_, AppDocs>,
    dbc_id: u64,
    message: usize,
    position: usize,
    text: String,
    offset: usize,
) -> Result<Page<EnumRow>, IpcError> {
    let data = catalog(&state, dbc_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        value_page(&data, message, position, &text, offset)
    })
    .await
    .map_err(|_| invalid("查询 DBC 枚举失败"))?
}

#[tauri::command]
pub async fn dbc_release(window: tauri::WebviewWindow, dbc_id: u64) -> Result<(), IpcError> {
    crate::workspace::close_asset(&window, crate::workspace::Asset::Dbc(dbc_id));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_can::dbc::parse_lenient_with_lines;
    use std::fmt::Write;

    fn parsed(source: &str) -> DbcCatalog {
        let (result, lines) = parse_lenient_with_lines(source);
        DbcCatalog {
            database: Arc::new(result.database),
            lines,
            path: Default::default(),
            checks: Default::default(),
        }
    }

    fn demo() -> DbcCatalog {
        parsed(concat!(
            "BO_ 291 First: 8 ECU\n",
            " SG_ Counter : 0|64@1+ (1,0) [0|18446744073709551615] \"ticks\" PLC\n",
            "VAL_ 291 Counter 0 \"Stopped\" 18446744073709551615 \"运转\";\n",
            "BO_ 2147483939 Ext: 6 HIL\n",
            " SG_ Mode M : 0|8@1+ (1,0) [0|255] \"\" PLC\n",
            " SG_ Speed m0 : 15|32@0+ (0.5,-2) [-10|10] \"rpm\" VCU,ECU\n",
            " SG_ Speed m1 : 39|32@0- (1,0) [-10|10] \"rpm\" VCU\n",
            "BO_ 292 FloatMsg: 4 DAQ\n",
            " SG_ Volt : 0|32@1+ (1,0) [0|10] \"V\" PLC\n",
            "SIG_VALTYPE_ 292 Volt : 1;\n",
        ))
    }

    #[test]
    fn searches_by_id_name_unit_receiver_and_exact_enum_without_mixing_positions() {
        let c = demo();
        let find = |text: &str| {
            signal_page(
                &c,
                Query {
                    text: text.into(),
                    ..Default::default()
                },
            )
            .unwrap()
        };
        assert_eq!(find("0x123").count, 4);
        assert_eq!(find("First").rows[0].maximum, u64::MAX.to_string());
        assert_eq!(find("2147483939").count, 3);
        let page = find("ExT vcU RPM");
        assert_eq!(page.count, 2);
        let s = &page.rows[0];
        assert_eq!((s.message, s.position, s.line), (1, 1, 6));
        assert_eq!(s.receivers, ["VCU", "ECU"]);
        assert!(!s.little_endian);
        assert_eq!(s.mux, "m0");
        assert_eq!(s.required_bytes, 5);
        assert_eq!(s.offset, -2.0);
        assert_eq!(page.rows[1].line, 7);
        assert_eq!(
            find("first 运转").rows[0].matched.as_ref().unwrap().raw,
            u64::MAX.to_string()
        );
        assert_eq!(find(&u64::MAX.to_string()).count, 1);
        let v = value_page(&c, 0, 0, "转", 0).unwrap();
        assert_eq!(v.count, 1);
        assert_eq!(v.rows[0].raw, "18446744073709551615");
        assert!(v.rows[0].reachable);
        assert!(value_page(&c, 1, 12, "", 0).is_err());
    }

    #[test]
    fn uses_decoder_layout_and_filters_mux_floats_and_overruns() {
        let c = demo();
        let filter = |category| {
            signal_page(
                &c,
                Query {
                    category,
                    ..Default::default()
                },
            )
            .unwrap()
        };
        assert_eq!(filter(Category::Enum).count, 1);
        assert_eq!(filter(Category::Float).rows[0].kind, "f32");
        assert_eq!(filter(Category::Mux).count, 3);
        let p = filter(Category::Overrun);
        assert_eq!(p.count, 1);
        assert_eq!(p.rows[0].required_bytes, 8);
        assert_eq!(p.rows[0].mux, "m1");
        assert_eq!(p.rows[0].kind, "i");
        assert_eq!(
            signal_page(
                &c,
                Query {
                    message: Some(0),
                    ..Default::default()
                }
            )
            .unwrap()
            .count,
            1
        );
        assert!(signal_page(
            &c,
            Query {
                message: Some(9),
                ..Default::default()
            }
        )
        .is_err());
    }

    #[test]
    fn pages_both_definitions_and_large_enums_in_declaration_order() {
        let mut src = "BO_ 1 Big: 64 Node\n".to_string();
        for i in 0..=PAGE {
            writeln!(src, " SG_ S{i} : {i}|1@1+ (1,0) [0|1] \"\" X").unwrap();
        }
        src.push_str("VAL_ 1 S0 ");
        for i in 0..=PAGE {
            write!(src, "{i} \"State{i}\" ").unwrap();
        }
        src.push(';');
        let c = parsed(&src);
        let p = signal_page(&c, Query::default()).unwrap();
        assert_eq!(p.count, PAGE + 1);
        assert_eq!(p.rows.len(), PAGE);
        assert_eq!(p.rows[0].enum_count, PAGE + 1);
        let p = signal_page(
            &c,
            Query {
                offset: PAGE,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(p.rows.len(), 1);
        assert_eq!(p.rows[0].line, PAGE + 2);
        let p = value_page(&c, 0, 0, "STATE", PAGE).unwrap();
        assert_eq!(p.count, PAGE + 1);
        assert_eq!(p.rows.len(), 1);
        assert_eq!(p.rows[0].raw, PAGE.to_string());
        assert!(!p.rows[0].reachable);
    }

    #[test]
    fn enum_pages_flag_impossible_codes_without_discarding_their_labels() {
        let c = parsed(concat!(
            "BO_ 291 Codes: 16 Lab\n",
            " SG_ A : 0|4@1- (1,0) [0|0] \"\" H\n",
            " SG_ B : 8|32@1+ (2,-4) [0|0] \"\" H\n",
            " SG_ C : 40|64@1- (0,0) [0|0] \"\" H\n",
            "SIG_VALTYPE_ 291 B : 1;\n",
            "SIG_VALTYPE_ 291 C : 2;\n",
            "VAL_ 291 A -8 \"Low\" 8 \"Bad\" 7 \"High\";\n",
            "VAL_ 291 B -1 \"Negative\" 16777217 \"Rounded\" 16777218 \"Good\";\n",
            "VAL_ 291 C 9007199254740992 \"Yes\" 9007199254740993 \"No\" 9223372036854775808 \"Yes\";\n",
        ));
        for pos in 0..3 {
            let p = value_page(&c, 0, pos, "", 0).unwrap();
            assert_eq!(
                p.rows.iter().map(|r| r.reachable).collect::<Vec<_>>(),
                [true, false, true]
            );
        }
        let m = signal_page(
            &c,
            Query {
                text: "Rounded".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let row = m.rows[0].matched.as_ref().unwrap();
        assert_eq!(row.raw, "16777217");
        assert!(!row.reachable);
    }

    #[test]
    fn releasing_a_catalog_does_not_revoke_in_flight_reads_or_hide_a_stale_id() {
        let docs = AppDocs::default();
        let (o, lines) = parse_lenient_with_lines("BO_ 7 Speed: 1 Bus\n");
        let id = docs.insert_dbc(o.database, lines, Default::default());
        let db = requested_dbc(&docs, Some(id)).unwrap().unwrap();
        docs.remove_dbc(id);
        assert_eq!(db.messages[0].name, "Speed");
        assert!(requested_dbc(&docs, Some(id)).is_err());
        assert!(requested_dbc(&docs, None).unwrap().is_none());
    }
}
