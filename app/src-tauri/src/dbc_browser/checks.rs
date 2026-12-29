//! Inspect the immutable imported snapshot on demand. Only one page crosses
//! IPC, even when a report contains thousands of findings.
use super::{catalog, invalid, AppDocs, ByteOrder, DbcCatalog, IpcError, Page, Signal, State};
use lumelog_can::dbc::check::{check, Issue, Kind};
use serde::{Deserialize, Serialize};
use std::fmt::Write;

#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum Category {
    #[default]
    All,
    Identity,
    Layout,
    Mux,
    Value,
}

impl Category {
    fn includes(self, kind: Kind) -> bool {
        match self {
            Self::All => true,
            Self::Identity => matches!(kind, Kind::DuplicateId | Kind::DuplicateName),
            Self::Layout => matches!(
                kind,
                Kind::PayloadTooLong(_) | Kind::Overrun { .. } | Kind::Overlap(_)
            ),
            Self::Mux => matches!(
                kind,
                Kind::MissingSelector | Kind::MultipleSelectors | Kind::UnreachableBranch(_)
            ),
            Self::Value => matches!(
                kind,
                Kind::ZeroFactor
                    | Kind::InvalidRange
                    | Kind::ReversedRange
                    | Kind::UnreachableEnum { .. }
            ),
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckQuery {
    #[serde(default)]
    category: Category,
    text: String,
    offset: usize,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Field {
    start_bit: u32,
    length: u32,
    little_endian: bool,
}

impl From<&Signal> for Field {
    fn from(s: &Signal) -> Self {
        Self {
            start_bit: s.start_bit,
            length: s.length,
            little_endian: s.byte_order == ByteOrder::LittleEndian,
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CheckRow {
    message: usize,
    signal: Option<String>,
    position: Option<usize>,
    line: usize,
    related_line: Option<usize>,
    related_name: Option<String>,
    code: &'static str,
    title: &'static str,
    detail: String,
    overlap: Option<[Field; 2]>,
}

#[derive(Serialize)]
pub struct CheckPage {
    total: usize,
    #[serde(flatten)]
    page: Page<CheckRow>,
}

fn describe(kind: Kind) -> (&'static str, String) {
    match kind {
        Kind::DuplicateId => ("报文 ID 重复", "同一总线 ID 和帧格式已有定义，解码使用第一条报文。请核对 ID 和是否为扩展帧。".into()),
        Kind::PayloadTooLong(n) => ("载荷超过 64 字节", format!("报文声明了 {n} 字节，当前 CAN FD 解码最多读取 64 字节。")),
        Kind::Overrun { required, available } => ("信号超出载荷", format!("完整读取需要 {required} 字节，声明范围内最多可用 {available} 字节。请核对起始位、长度和字节序。")),
        Kind::Overlap(bit) => ("信号位重叠", format!("这两个信号可以同时解码，共用了 DBC 位 {bit}。请核对位序和复用条件。")),
        Kind::DuplicateName => ("信号名称重复", "同一报文中存在可同时解码的同名信号，按名称指定的类型或枚举可能有歧义。".into()),
        Kind::MissingSelector => ("缺少复用选择器", "该分支没有对应的 M 选择器，解码时不会激活。".into()),
        Kind::MultipleSelectors => ("复用选择器重复", "简单复用只支持一个 M 选择器。存在多个时分支不会激活。".into()),
        Kind::UnreachableBranch(n) => ("复用分支不可达", format!("选择器的原始位宽无法表示 m{n}，该分支不会激活。请核对编号和选择器长度。")),
        Kind::InvalidRange => ("声明范围无效", "信号上下限为空、无法解析或超出有限数值范围。请核对方括号内的两个数值。".into()),
        Kind::ReversedRange => ("声明上下限颠倒", "信号的最小值大于最大值。请核对方括号内的数值和单位。".into()),
        Kind::ZeroFactor => ("缩放比例为零", "所有有限读数缩放后都等于偏移值。请确认该信号应为常量。".into()),
        Kind::UnreachableEnum { first, count } => ("枚举代码不可达", format!("共有 {count} 个代码无法用该信号类型精确表示，首个为 {first}。请核对位宽、符号或浮点精度。")),
    }
}

impl CheckRow {
    fn new(c: &DbcCatalog, issue: &Issue) -> Self {
        let m = &c.database.messages[issue.message];
        let current = issue.signal.map(|i| &m.signals[i]);
        let related = issue.related_line.and_then(|line| {
            let i = c.lines[issue.message]
                .signals
                .binary_search_by_key(&line, |s| s.line)
                .ok()?;
            m.signals.get(i)
        });
        let related_name = related.map(|s| s.name.clone()).or_else(|| {
            let line = issue.related_line?;
            let i = c.lines.binary_search_by_key(&line, |m| m.message).ok()?;
            Some(c.database.messages[i].name.clone())
        });
        let overlap = match (issue.kind, current, related) {
            (Kind::Overlap(_), Some(a), Some(b)) => Some([a.into(), b.into()]),
            _ => None,
        };
        let (title, detail) = describe(issue.kind);
        Self {
            message: issue.message,
            signal: current.map(|s| s.name.clone()),
            position: issue.signal,
            line: issue.line,
            related_line: issue.related_line,
            related_name,
            code: issue.kind.code(),
            title,
            detail,
            overlap,
        }
    }

    fn record(&self, c: &DbcCatalog) -> String {
        let m = &c.database.messages[self.message];
        let fmt = if m.is_extended || m.id > 0x7ff {
            "扩展"
        } else {
            "标准"
        };
        // Names come from the parser's word-only capture. All free text is
        // generated here. No source fragments or arbitrary cells are copied.
        format!(
            "{}\t{}\t0x{:X}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            self.line,
            self.title,
            m.id,
            fmt,
            m.name,
            self.position
                .map(|v| (v + 1).to_string())
                .unwrap_or_default(),
            self.signal.as_deref().unwrap_or_default(),
            self.related_line.map(|v| v.to_string()).unwrap_or_default(),
            self.related_name.as_deref().unwrap_or_default(),
            self.code,
            self.detail
        )
    }
}

fn findings(c: &DbcCatalog) -> &[Issue] {
    c.checks.get_or_init(|| check(&c.database, &c.lines))
}

fn matching<'a>(c: &'a DbcCatalog, q: &CheckQuery) -> impl Iterator<Item = &'a Issue> {
    let terms = q
        .text
        .split_whitespace()
        .map(str::to_lowercase)
        .collect::<Vec<_>>();
    let category = q.category;
    findings(c).iter().filter(move |issue| {
        if !category.includes(issue.kind) {
            return false;
        }
        if terms.is_empty() {
            return true;
        }
        let m = &c.database.messages[issue.message];
        let row = CheckRow::new(c, issue);
        let haystack = format!(
            "{} {} {} {}",
            row.record(c),
            m.id,
            m.dbc_id(),
            m.transmitter
        )
        .to_lowercase();
        terms.iter().all(|t| haystack.contains(t))
    })
}

fn page(c: &DbcCatalog, q: &CheckQuery) -> CheckPage {
    let mut page = Page::new(q.offset);
    let all = findings(c);
    if matches!(q.category, Category::All) && q.text.trim().is_empty() {
        page.count = all.len();
        page.rows.extend(
            all.iter()
                .skip(q.offset)
                .take(super::PAGE)
                .map(|i| CheckRow::new(c, i)),
        );
    } else {
        for i in matching(c, q) {
            page.add(|| CheckRow::new(c, i));
        }
    }
    CheckPage {
        total: all.len(),
        page,
    }
}

fn report(c: &DbcCatalog, q: &CheckQuery, max_bytes: usize) -> Result<String, IpcError> {
    let mut text = String::from(
        "行号\t问题\tID\t帧格式\t报文\t信号定义序号\t信号\t关联行号\t关联定义\t代码\t说明",
    );
    for i in matching(c, q) {
        write!(&mut text, "\n{}", CheckRow::new(c, i).record(c)).unwrap();
        if text.len() > max_bytes {
            return Err(invalid("内容超过 16 MiB，请缩小范围"));
        }
    }
    Ok(text)
}

#[tauri::command]
pub async fn dbc_checks(
    state: State<'_, AppDocs>,
    dbc_id: u64,
    query: CheckQuery,
) -> Result<CheckPage, IpcError> {
    let data = catalog(&state, dbc_id)?;
    tauri::async_runtime::spawn_blocking(move || page(&data, &query))
        .await
        .map_err(|_| invalid("DBC 结构检查失败"))
}

#[tauri::command]
pub async fn dbc_check_text(
    state: State<'_, AppDocs>,
    dbc_id: u64,
    query: CheckQuery,
) -> Result<String, IpcError> {
    let data = catalog(&state, dbc_id)?;
    tauri::async_runtime::spawn_blocking(move || report(&data, &query, 16 * 1024 * 1024))
        .await
        .map_err(|_| invalid("生成 DBC 检查报告失败"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_can::dbc::parse_lenient_with_lines;

    fn parsed(src: &str) -> DbcCatalog {
        let (out, lines) = parse_lenient_with_lines(src);
        DbcCatalog {
            database: out.database.into(),
            lines,
            path: Default::default(),
            checks: Default::default(),
        }
    }

    #[test]
    fn caches_only_on_demand_and_keeps_precise_witnesses_and_categories() {
        let c = parsed(include_str!(
            "../../../../crates/lumelog-can/tests/data/structure.dbc"
        ));
        assert!(c.checks.get().is_none());
        let all = page(&c, &CheckQuery::default());
        assert_eq!(all.total, 14);
        assert!(c.checks.get().is_some());
        let json = serde_json::to_value(&all).unwrap();
        assert_eq!(json["count"], 14);
        assert_eq!(json["rows"][1]["line"], 6);
        assert_eq!(json["rows"][1]["relatedLine"], 4);
        assert_eq!(json["rows"][1]["relatedName"], "Speed");
        assert_eq!(json["rows"][1]["overlap"][0]["littleEndian"], false);
        assert_eq!(json["rows"][1]["overlap"][1]["startBit"], 8);
        let dup = &all.page.rows[8];
        assert_eq!(dup.related_name.as_deref(), Some("Mix"));
        assert_eq!(dup.related_line, Some(2));
        assert_eq!(dup.position, None);
        for (category, count) in [
            (Category::Identity, 2),
            (Category::Layout, 5),
            (Category::Mux, 3),
            (Category::Value, 4),
        ] {
            let found = page(
                &c,
                &CheckQuery {
                    category,
                    ..Default::default()
                },
            );
            assert_eq!(found.page.count, count);
            assert_eq!(found.total, 14);
        }
        let out = page(
            &c,
            &CheckQuery {
                text: "0X123 mix Speed Series 重叠".into(),
                ..Default::default()
            },
        );
        assert_eq!(out.page.count, 1);
        assert_eq!(out.page.rows[0].position, Some(3));
    }

    #[test]
    fn all_matching_pages_copy_once_with_one_based_positions_and_a_byte_cap() {
        let mut src = String::from("BO_ 291 Msg: 8 E\n");
        for n in 0..125 {
            writeln!(src, " SG_ S{n} : 0|1@1+ (1,0) [0|1] \"\" E").unwrap();
        }
        let c = parsed(&src);
        let q = CheckQuery {
            offset: 120,
            category: Category::Layout,
            text: "重叠".into(),
        };
        let last = page(&c, &q);
        assert_eq!(last.page.count, 124);
        assert_eq!(last.page.rows.len(), 4);
        assert_eq!(last.page.rows[3].line, 126);
        let text = report(&c, &q, 100_000).unwrap();
        assert_eq!(text.lines().count(), 125);
        assert!(text.contains("3\t信号位重叠\t0x123\t标准\tMsg\t2\tS1\t2\tS0\toverlap"));
        assert!(text.lines().all(|s| s.split('\t').count() == 11));
        assert!(report(&c, &q, text.len() - 1).is_err());
        assert_eq!(report(&c, &q, text.len()).unwrap(), text);
        let off = page(
            &c,
            &CheckQuery {
                offset: usize::MAX,
                ..Default::default()
            },
        );
        assert!(off.page.rows.is_empty());
        assert_eq!(off.page.count, 124);
    }
}
