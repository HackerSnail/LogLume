//! Predicates and stable ordering over decoded cell values. Numeric comparisons
//! retain all digits in timestamps and counters beyond the precision of f64.
use crate::error::CoreError;
use regex::{Regex, RegexBuilder};
use std::cmp::Ordering;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Comparison {
    Contains,
    Excludes,
    Equals,
    Regex,
    NotRegex,
    Empty,
    NonEmpty,
    Less,
    LessEqual,
    Greater,
    GreaterEqual,
    NumberEqual,
}

impl Comparison {
    /// Shared operator names for the CLI and desktop filters.
    pub fn from_code(code: &str) -> Option<Self> {
        use Comparison::*;
        Some(match code {
            "contains" => Contains,
            "excludes" => Excludes,
            "equals" => Equals,
            "regex" => Regex,
            "not-regex" => NotRegex,
            "empty" => Empty,
            "nonempty" => NonEmpty,
            "lt" => Less,
            "le" => LessEqual,
            "gt" => Greater,
            "ge" => GreaterEqual,
            "eq" => NumberEqual,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone)]
pub struct Condition {
    /// Zero-based column, or any column. Negative matches exclude the whole row.
    pub column: Option<usize>,
    pub comparison: Comparison,
    pub value: String,
    pub case_sensitive: bool,
}

pub(super) enum Test {
    Text(Regex),
    Number(Decimal),
    Empty,
}

pub(super) struct Predicate {
    column: Option<usize>,
    comparison: Comparison,
    test: Test,
}

impl Condition {
    pub(super) fn compile(&self) -> Result<Predicate, CoreError> {
        use Comparison::*;
        let test = match self.comparison {
            Less | LessEqual | Greater | GreaterEqual | NumberEqual => {
                let number = Decimal::parse(&self.value)
                    .ok_or_else(|| CoreError::InvalidPattern("比较值须为有效数字".into()))?;
                Test::Number(number)
            }
            Empty | NonEmpty => Test::Empty,
            _ => {
                if self.value.is_empty() {
                    return Err(CoreError::InvalidPattern(
                        "请填写匹配内容，或选择为空条件".into(),
                    ));
                }
                let pattern = match self.comparison {
                    Regex | NotRegex => self.value.clone(),
                    Equals => format!(r"\A{}\z", regex::escape(&self.value)),
                    _ => regex::escape(&self.value),
                };
                Test::Text(
                    RegexBuilder::new(&pattern)
                        .case_insensitive(!self.case_sensitive)
                        .build()
                        .map_err(|e| {
                            CoreError::InvalidPattern(format!("请检查正则表达式（{e}）"))
                        })?,
                )
            }
        };
        Ok(Predicate {
            column: self.column,
            comparison: self.comparison,
            test,
        })
    }
}

impl Predicate {
    pub(super) fn allows(&self, cells: &[String]) -> bool {
        use Comparison::*;
        let matches = |value: &str| match &self.test {
            Test::Text(re) => re.is_match(value),
            Test::Empty => value.is_empty() == (self.comparison == Empty),
            Test::Number(n) => Decimal::parse(value).is_some_and(|v| match self.comparison {
                Less => v < *n,
                LessEqual => v <= *n,
                Greater => v > *n,
                GreaterEqual => v >= *n,
                NumberEqual => v == *n,
                _ => false,
            }),
        };
        let hit = match self.column {
            Some(i) => matches(cells.get(i).map_or("", String::as_str)),
            None => cells.iter().any(|s| matches(s)),
        };
        hit != matches!(self.comparison, Excludes | NotRegex)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortMode {
    /// Numeric cells first, followed by text, then blanks.
    Auto,
    Text,
}

#[derive(Debug, Clone, Copy)]
pub struct Order {
    pub column: usize,
    pub descending: bool,
    pub mode: SortMode,
}

pub(super) enum Key {
    Blank,
    Text(String),
    Number(Decimal),
}

impl Key {
    pub(super) fn new(value: &str, mode: SortMode) -> Self {
        if value.is_empty() {
            return Self::Blank;
        }
        if mode == SortMode::Auto {
            if let Some(n) = Decimal::parse(value) {
                return Self::Number(n);
            }
        }
        Self::Text(value.to_owned())
    }

    pub(super) fn bytes(&self) -> usize {
        match self {
            Self::Text(s) => s.capacity(),
            Self::Number(n) => n.digits.capacity(),
            Self::Blank => 0,
        }
    }

    pub(super) fn compare(&self, other: &Self, descending: bool) -> Ordering {
        use Key::*;
        let within_group = match (self, other) {
            (Blank, Blank) => Ordering::Equal,
            (Number(a), Number(b)) => a.cmp(b),
            (Text(a), Text(b)) => a.cmp(b),
            (Number(_), _) | (_, Blank) => return Ordering::Less,
            (_, Number(_)) | (Blank, _) => return Ordering::Greater,
        };
        if descending {
            within_group.reverse()
        } else {
            within_group
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Decimal {
    sign: i8,
    power: i64,
    digits: String,
}

impl Decimal {
    fn parse(value: &str) -> Option<Self> {
        let raw = value.trim();
        let (sign, unsigned) = if let Some(s) = raw.strip_prefix('-') {
            (-1, s)
        } else {
            (1, raw.strip_prefix('+').unwrap_or(raw))
        };
        let (mantissa, power) = if let Some((s, e)) = unsigned.split_once(['E', 'e']) {
            (s, i64::from(e.parse::<i32>().ok()?))
        } else {
            (unsigned, 0)
        };
        let (whole, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
        if (whole.is_empty() && frac.is_empty())
            || !whole
                .bytes()
                .chain(frac.bytes())
                .all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let mut digits = String::with_capacity(mantissa.len());
        digits.push_str(whole);
        digits.push_str(frac);
        let leading = digits.len() - digits.trim_start_matches('0').len();
        if leading == digits.len() {
            return Some(Self {
                sign: 0,
                power: 0,
                digits: String::new(),
            });
        }
        let power = power + whole.len() as i64 - leading as i64;
        digits.truncate(digits.trim_end_matches('0').len());
        digits.drain(..leading);
        Some(Self {
            sign,
            power,
            digits,
        })
    }
}

impl PartialOrd for Decimal {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Decimal {
    fn cmp(&self, other: &Self) -> Ordering {
        self.sign.cmp(&other.sign).then_with(|| {
            let result = self
                .power
                .cmp(&other.power)
                .then_with(|| self.digits.cmp(&other.digits));
            if self.sign < 0 {
                result.reverse()
            } else {
                result
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_numbers_keep_significant_digits_exponents_and_negative_order() {
        let examples = [
            "-135",
            "-3.005",
            "-3.001",
            "-.000001",
            "0",
            "009.30e-3",
            "0.01",
            "2",
            "2.001",
            "2.1",
            "10",
            "9007199254740992",
            "9007199254740993",
            "1e500",
        ];
        for pair in examples.windows(2) {
            assert!(
                Decimal::parse(pair[0]).unwrap() < Decimal::parse(pair[1]).unwrap(),
                "{pair:?}"
            );
        }
        assert_eq!(Decimal::parse("-0.00"), Decimal::parse("+0"));
        assert_eq!(Decimal::parse(".005"), Decimal::parse(" 50e-4 "));
        for bad in [
            ".", "--2", "+-3", "NaN", "Infinity", "2.3.4", "3e", "5 V", "",
        ] {
            assert!(Decimal::parse(bad).is_none());
        }
    }

    #[test]
    fn global_exclusion_removes_the_entire_record_and_absent_columns_are_empty() {
        let row = ["ok".to_owned(), "Fault".to_owned()];
        let filter = Condition {
            column: None,
            comparison: Comparison::Excludes,
            value: "fault".into(),
            case_sensitive: false,
        };
        assert!(!filter.compile().unwrap().allows(&row));
        assert!(Condition {
            column: Some(2),
            comparison: Comparison::Empty,
            ..filter
        }
        .compile()
        .unwrap()
        .allows(&row));
    }
}
