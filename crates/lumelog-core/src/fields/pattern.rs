//! One match per physical line. Compile once and reuse the capture slots.
//! Keep exact source spelling, including leading and trailing spaces.
use super::{valid_key, Fields, Format, MAX_FIELDS, MAX_RECORD_BYTES};
use regex::{CaptureLocations, Regex, RegexBuilder};

pub const MAX_PATTERN_BYTES: usize = 8192;

pub enum Parser {
    Builtin(Format),
    Regex(Box<FieldPattern>),
}

pub struct FieldPattern {
    regex: Regex,
    locations: CaptureLocations,
    columns: Vec<(usize, String)>,
}

impl Parser {
    pub fn regex(pattern: &str, ignore_case: bool) -> Result<Self, String> {
        if pattern.is_empty() || pattern.len() > MAX_PATTERN_BYTES || pattern.contains(['\r', '\n'])
        {
            return Err("请填写一行正则表达式，最多 8192 字节".into());
        }
        let regex = RegexBuilder::new(pattern)
            .case_insensitive(ignore_case)
            .build()
            .map_err(|e| {
                let detail = e.to_string();
                let reason = detail
                    .lines()
                    .last()
                    .unwrap_or("")
                    .trim_start_matches("error: ");
                let reason: String = reason.chars().take(180).collect();
                format!("正则表达式无效，{reason}")
            })?;
        if regex.captures_len() > MAX_FIELDS + 1 {
            return Err("捕获组超过 256 个，分组但不取值请用 (?:...)".into());
        }
        let mut columns = Vec::new();
        for (slot, name) in regex.capture_names().enumerate() {
            let Some(key) = name else { continue };
            if !valid_key(key) {
                return Err("命名组名称无效或超过 256 字节".into());
            }
            columns.push((slot, key.to_owned()));
        }
        if columns.is_empty() {
            return Err(r"请至少设置一个命名捕获组，例如 (?<rpm>[0-9]+)".into());
        }
        let locations = regex.capture_locations();
        Ok(Self::Regex(Box::new(FieldPattern {
            regex,
            locations,
            columns,
        })))
    }

    /// Fixed columns can be used before reading a log, even if some groups
    /// are optional or the selected slice has no matching lines.
    pub fn fixed_keys(&self) -> Option<Vec<String>> {
        match self {
            Self::Builtin(_) => None,
            Self::Regex(p) => Some(p.columns.iter().map(|(_, key)| key.clone()).collect()),
        }
    }

    pub fn parse(&mut self, line: &str) -> Result<Fields, &'static str> {
        match self {
            Self::Builtin(fmt) => fmt.parse(line),
            Self::Regex(p) => p.parse(line, MAX_RECORD_BYTES),
        }
    }
}

impl FieldPattern {
    fn parse(&mut self, line: &str, limit: usize) -> Result<Fields, &'static str> {
        if line.len() > MAX_RECORD_BYTES {
            return Err("单行超过 16 MiB");
        }
        let hit = self
            .regex
            .captures_read(&mut self.locations, line)
            .ok_or("未匹配正则表达式")?;
        if hit.is_empty() {
            return Err("首个正则匹配为空，请调整表达式");
        }
        // Nested groups can capture the same long substring many times.
        // Count their combined length before cloning any values.
        let mut remaining = limit;
        for (slot, _) in &self.columns {
            if let Some((start, end)) = self.locations.get(*slot) {
                remaining = remaining
                    .checked_sub(end - start)
                    .ok_or("单行捕获内容总计超过 16 MiB")?;
            }
        }
        Ok(self
            .columns
            .iter()
            .map(|(slot, key)| {
                let value = self.locations.get(*slot).map_or("", |(a, b)| &line[a..b]);
                (key.clone(), value.to_owned())
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_original_spacing_first_match_and_group_order() {
        let mut parser = Parser::regex(
            r"(?<label> +[A-Z]+)(-)(?P<序号>\d+)(?:\[(?<note>[^]]*)\])?",
            true,
        )
        .unwrap();
        assert_eq!(parser.fixed_keys().unwrap(), ["label", "序号", "note"]);
        let row = parser.parse("  eCu-000123[台架 🚗 ] OK-4").unwrap();
        assert_eq!(
            row,
            [("label", "  eCu"), ("序号", "000123"), ("note", "台架 🚗 ")]
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
        );
        assert!(parser.parse("no match").is_err());
        let next = parser.parse(" CAN-12").unwrap();
        assert_eq!(next[2].1, "");
        let mut exact = Parser::regex(r"^(?<value>\S+) $", false).unwrap();
        assert_eq!(exact.parse("0.00050 ").unwrap()[0].1, "0.00050");
        assert!(exact.parse(" 0.00050 ").is_err());
    }

    #[test]
    fn rejects_invalid_patterns_names_and_unbounded_capture_counts() {
        for expression in [
            "",
            "abc",
            "(.)",
            "(?:abc)",
            "(?<bad>",
            "(?<x>1)(?<x>2)",
            "(?<v>.)\n",
            "(?=a)(?<a>.)",
        ] {
            assert!(Parser::regex(expression, false).is_err(), "{expression}");
        }
        assert!(Parser::regex(&format!("(?<{}>a)", "x".repeat(257)), false).is_err());
        assert!(
            Parser::regex(&format!("(?<x>.){}", " ".repeat(MAX_PATTERN_BYTES)), false).is_err()
        );
        let max = format!("(?<x>.){}", "()".repeat(255));
        assert!(Parser::regex(&max, false).is_ok());
        assert!(Parser::regex(&(max + "()"), false).is_err());
    }

    #[test]
    fn limits_nested_captures_and_rejects_an_empty_first_match() {
        let Parser::Regex(mut p) = Parser::regex(r"(?<outer>(?<inner>.*))", false).unwrap() else {
            unreachable!()
        };
        assert!(p.parse("电机", 11).is_err());
        assert_eq!(p.parse("电机", 12).unwrap().len(), 2);
        let mut p = Parser::regex("(?<id>[0-9]*)", false).unwrap();
        assert!(p.parse("text 123").is_err());
        assert_eq!(p.parse("0007").unwrap()[0].1, "0007");
    }
}
