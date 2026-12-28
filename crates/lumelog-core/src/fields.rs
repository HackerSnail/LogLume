//! Structured, single-line logs. Values stay strings so device counters,
//! decimal timestamps and exponents are never round-tripped through f64.

mod json;
mod pattern;
pub mod stream;
pub use pattern::{Parser, MAX_PATTERN_BYTES};
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;

pub const MAX_FIELDS: usize = 256;
pub const MAX_KEY_BYTES: usize = 256;
pub const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Auto,
    Jsonl,
    Logfmt,
    Text,
}

/// Ordered by first appearance in the source. Keys are unique.
pub type Fields = Vec<(String, String)>;

pub fn valid_key(s: &str) -> bool {
    s.len() <= MAX_KEY_BYTES && !s.trim().is_empty() && !s.chars().any(char::is_control)
}

impl Format {
    /// Blank lines are handled separately by callers to distinguish skipped
    /// separators from malformed records. Diagnostics never quote log values.
    pub fn parse(self, line: &str) -> Result<Fields, &'static str> {
        if line.len() > MAX_RECORD_BYTES {
            return Err("单行超过 16 MiB");
        }
        let line = line.trim();
        let format = match self {
            Self::Auto if line.starts_with('{') => Self::Jsonl,
            Self::Auto if line.contains('=') => Self::Logfmt,
            Self::Auto => Self::Text,
            other => other,
        };
        match format {
            Self::Jsonl => json::parse(line),
            Self::Logfmt => match logfmt(line) {
                Ok(fields) => Ok(fields),
                Err(e) if self == Self::Auto => plain(line).map_err(|_| e),
                Err(e) => Err(e),
            },
            Self::Text => plain(line),
            Self::Auto => unreachable!(),
        }
    }
}

fn logfmt(line: &str) -> Result<Fields, &'static str> {
    let mut fields = Fields::new();
    let mut rest = line;
    let mut seen = HashSet::new();
    while !rest.is_empty() {
        let at = rest.find(['=', ' ', '\t']).ok_or("缺少键值分隔符")?;
        let key = &rest[..at];
        if !rest[at..].starts_with('=') {
            if !fields.is_empty() {
                return Err("键值之间有未加引号的文字");
            }
            rest = rest[at..].trim_start_matches([' ', '\t']);
            continue;
        }
        if key.contains('"') || !valid_key(key) {
            return Err("键名为空、含非法字符或超过 256 字节");
        }
        if fields.is_empty() && rest.len() != line.len() {
            let prefix = line[..line.len() - rest.len()].trim_end();
            fields.push(("@prefix".into(), prefix.into()));
            seen.insert("@prefix");
        }
        if !seen.insert(key) {
            return Err("键名重复");
        }
        if fields.len() >= MAX_FIELDS {
            return Err("单行字段超过 256 个");
        }
        rest = &rest[at + 1..];
        let value = if rest.starts_with('"') {
            let mut quoted = serde_json::Deserializer::from_str(rest).into_iter::<String>();
            let text = quoted
                .next()
                .and_then(Result::ok)
                .ok_or("引号未闭合或转义无效")?;
            rest = &rest[quoted.byte_offset()..];
            if !rest.is_empty() && !rest.starts_with([' ', '\t']) {
                return Err("引号后缺少空格");
            }
            text
        } else {
            let end = rest.find([' ', '\t']).unwrap_or(rest.len());
            let value = &rest[..end];
            if value.contains('"') {
                return Err("值中双引号未转义");
            }
            rest = &rest[end..];
            value.to_owned()
        };
        fields.push((key.into(), value));
        rest = rest.trim_start_matches([' ', '\t']);
    }
    if fields.is_empty() {
        return Err("未找到 key=value 字段");
    }
    Ok(fields)
}

static TIME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:\[|\()?([0-9]{4}[-/][0-9]{2}[-/][0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}",
        r"(?:[.,][0-9]{1,9})?(?:[Zz]|[+-][0-9]{2}:?[0-9]{2})?",
        r"|[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.,][0-9]{1,9})?",
        r"|[0-9]{10}(?:[.][0-9]{1,9})?|[0-9]{13}|[0-9]{16}|[0-9]{19})(?:[\])]|[ \t]|$)",
    ))
    .unwrap()
});
static LEVEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
    r"^(?:\[|<)?((?i-u:trace|debug|info|notice|warn(?:ing)?|error|err|fatal|critical|crit|panic)",
    r"|跟踪|调试|信息|警告|告警|错误|致命|异常)(?:[\]>]|[ \t:：|]|$)"
)).unwrap()
});
static SOURCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[([^\]\r\n]{1,96})\]").unwrap());

fn take<'a>(rest: &mut &'a str, re: &Regex) -> Option<&'a str> {
    let cap = re.captures(rest)?;
    *rest = rest[cap.get(0)?.end()..].trim_start_matches([' ', '\t', '|']);
    Some(cap.get(1)?.as_str())
}

/// Recognise anchored timestamps and explicit severity labels, leaving free
/// text (including colons and drive letters) intact as the message.
fn plain(mut rest: &str) -> Result<Fields, &'static str> {
    let time = take(&mut rest, &TIME);
    let mut level = take(&mut rest, &LEVEL);
    let mut source = None;
    if time.is_some() || level.is_some() {
        source = take(&mut rest, &SOURCE);
        if level.is_none() && source.is_some() {
            level = take(&mut rest, &LEVEL);
        }
    }
    if time.is_none() && level.is_none() {
        return Err("未识别行首时间或日志级别");
    }
    Ok(vec![
        ("time".into(), time.unwrap_or("").into()),
        ("level".into(), level.unwrap_or("").into()),
        ("source".into(), source.unwrap_or("").into()),
        ("message".into(), rest.into()),
    ])
}

#[cfg(test)]
mod tests;
