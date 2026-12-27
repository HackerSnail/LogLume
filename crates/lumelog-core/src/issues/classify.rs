//! Conservative candidate detection. Prefer an explicit severity over a
//! failure word in the message. Never infer the cause of an incident.
use super::{Grouping, Level};
use regex::Regex;
use std::borrow::Cow;
use std::sync::LazyLock;

static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i-u:\b(?:fatal|critical|crit|panic(?:ked)?|emerg(?:ency)?|error|err|warn(?:ing)?|",
        r"fail(?:s|ed|ure|ures)?|fault|timeout|timed[ \t]+out|refused|unreachable|",
        r"bus[-_ ]?off|connection[ \t]+reset|segmentation[ \t]+fault)\b|(?:exception|error)\b)",
        r"|致命|崩溃|严重错误|紧急|错误|失败|故障|异常|超时|告警|警告|警报|总线关闭|拒绝连接"
    ))
    .unwrap()
});

static STAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^[ \t]*[\[(]?[ \t]*(?:",
        r"(?:(?:[0-9]{4}[-/])?[0-9]{2}[-/][0-9]{2}[ T])?[0-9]{2}:[0-9]{2}:[0-9]{2}",
        r"(?:[.,][0-9]{1,9})?(?:[Zz]|[+-][0-9]{2}:?[0-9]{2})?",
        r"|[0-9]{10}(?:[.][0-9]{1,9})?|[0-9]{13}|[0-9]{16}|[0-9]{19}",
        r")(?:[\])]|[ \t]+|$)[ \t]*"
    ))
    .unwrap()
});

// Only these named fields are volatile. Preserve addresses, device ids, DTCs,
// CAN identifiers, status codes and all other numbers as separate group keys.
static VOLATILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
    r#"(?i-u:\b(pid|tid|thread[_-]?id|request[_-]?id|req[_-]?id|trace[_-]?id|seq(?:uence)?|elapsed|latency|duration|cost)\b"#,
    r#"(["']?[ \t]*[:=][ \t]*["']?)(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|0x[0-9a-f]+|[0-9a-f]{8,}|[0-9]+(?:[.][0-9]+)?)(ms|us|ns|s)?\b)"#
)).unwrap()
});

#[derive(Debug, Clone, Copy)]
pub struct Candidate {
    pub level: Level,
    pub start: usize,
    pub end: usize,
}

fn ignored(before: &str, token: &str, after: &str) -> bool {
    let before = before.trim_end();
    if ["no", "without", "zero"].iter().any(|word| {
        let Some(at) = before.len().checked_sub(word.len()) else {
            return false;
        };
        before
            .get(at..)
            .is_some_and(|s| s.eq_ignore_ascii_case(word))
            && (at == 0 || !before.as_bytes()[at - 1].is_ascii_alphanumeric())
    }) || before.ends_with(['无', '未'])
        && matches!(token, "错误" | "故障" | "异常" | "超时" | "告警" | "失败")
    {
        return true;
    }
    let after = after.trim_start_matches([' ', '\t', '"', '\'']);
    if after.starts_with([':', '=']) {
        let value = after[1..].trim_start_matches([' ', '\t', '"', '\'']);
        if token.eq_ignore_ascii_case("timeout") && value.starts_with(|c: char| c.is_ascii_digit())
        {
            // A timeout setting is not by itself a failed request.
            return true;
        }
        let word = value
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '_')
            .next()
            .unwrap_or("");
        if ["false", "null", "none", "0", "0x0", "ok"]
            .iter()
            .any(|x| word.eq_ignore_ascii_case(x))
        {
            return true;
        }
    }
    false
}

fn level(token: &str) -> Level {
    if [
        "fatal",
        "critical",
        "crit",
        "panic",
        "panicked",
        "emerg",
        "emergency",
        "segmentation fault",
    ]
    .iter()
    .any(|name| token.eq_ignore_ascii_case(name))
        || matches!(token, "致命" | "崩溃" | "严重错误" | "紧急")
    {
        Level::Fatal
    } else if token.eq_ignore_ascii_case("warn")
        || token.eq_ignore_ascii_case("warning")
        || matches!(token, "告警" | "警告" | "警报")
    {
        Level::Warn
    } else {
        Level::Error
    }
}

pub fn classify(line: &str) -> Option<Candidate> {
    let mut best = None;
    for hit in TOKEN.find_iter(line) {
        let token = hit.as_str();
        let before = &line[..hit.start()];
        let after = &line[hit.end()..];
        if ignored(before, token, after) {
            continue;
        }
        // Avoid counting the suffix of arbitrary identifiers as a severity.
        if token.eq_ignore_ascii_case("error")
            && before.ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
            && !token.starts_with('E')
        {
            continue;
        }
        let level = level(token);
        let cand = Candidate {
            level,
            start: hit.start(),
            end: hit.end(),
        };
        if level == Level::Fatal {
            return Some(cand);
        }
        let explicit = matches!(token, "警告" | "告警" | "警报" | "错误")
            || ["err", "error", "warning", "warn"]
                .iter()
                .any(|v| token.eq_ignore_ascii_case(v));
        if explicit
            && (before.ends_with(['[', '(', '<', '"', '\'', '='])
                || before.is_empty()
                || (before.ends_with(char::is_whitespace)
                    && token.starts_with(|c: char| c.is_ascii_uppercase())))
        {
            return Some(cand);
        }
        if best.is_none_or(|old: Candidate| old.level < level) {
            best = Some(cand);
        }
    }
    best
}

pub(super) fn parts(text: &str, grouping: Grouping) -> (&str, Cow<'_, str>) {
    let stamp = STAMP.find(text).map_or("", |m| m.as_str());
    let label = stamp.trim().trim_matches(['(', ')', '[', ']']).trim();
    let rest = text[stamp.len()..].trim();
    let key = match grouping {
        Grouping::Exact => Cow::Borrowed(text),
        Grouping::Message => Cow::Borrowed(rest),
        Grouping::Fold => VOLATILE.replace_all(rest, "$1$2*$3"),
    };
    (label, key)
}
