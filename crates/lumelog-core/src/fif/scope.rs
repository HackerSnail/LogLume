//! Shell-style file masks. A mask without '/' tests just the final name.
//! Masks containing '/' are relative to the directory selected by the user.
use crate::error::CoreError;
use regex::{RegexSet, RegexSetBuilder};

#[derive(Debug, Default, Clone)]
pub struct Masks {
    include: Set,
    exclude: Set,
}

#[derive(Debug, Default, Clone)]
struct Set {
    names: Option<RegexSet>,
    paths: Option<RegexSet>,
}

impl Masks {
    pub fn new(include: &[String], exclude: &[String]) -> Result<Self, CoreError> {
        Ok(Self {
            include: Set::new(include)?,
            exclude: Set::new(exclude)?,
        })
    }

    pub(super) fn excluded(&self, name: &str, path: &str, dir: bool) -> bool {
        self.exclude.matches(name, path)
            || (dir
                && self
                    .exclude
                    .paths
                    .as_ref()
                    .is_some_and(|set| set.is_match(&format!("{path}/"))))
    }

    pub(super) fn included(&self, name: &str, path: &str) -> bool {
        (self.include.names.is_none() && self.include.paths.is_none())
            || self.include.matches(name, path)
    }
}

impl Set {
    fn new(items: &[String]) -> Result<Self, CoreError> {
        let mut names = Vec::new();
        let mut paths = Vec::new();
        for p in items
            .iter()
            .flat_map(|s| s.split(';'))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let normalized = p.replace('\\', "/");
            let scoped = normalized.contains('/');
            let p = normalized.strip_prefix("./").unwrap_or(&normalized);
            if p.is_empty() || p.starts_with('/') || p.split('/').any(|s| s == "..") {
                return Err(CoreError::InvalidPattern(format!(
                    "请输入相对目录或文件名通配符：{p}"
                )));
            }
            if scoped {
                paths.push(glob(p));
            } else {
                names.push(glob(p));
            }
        }
        let build = |patterns: Vec<String>| {
            if patterns.is_empty() {
                return Ok(None);
            }
            RegexSetBuilder::new(patterns)
                .case_insensitive(true)
                .dot_matches_new_line(true)
                .build()
                .map(Some)
                .map_err(|e| CoreError::InvalidPattern(format!("文件名条件无效：{e}")))
        };
        Ok(Self {
            names: build(names)?,
            paths: build(paths)?,
        })
    }

    fn matches(&self, name: &str, path: &str) -> bool {
        self.names.as_ref().is_some_and(|r| r.is_match(name))
            || self.paths.as_ref().is_some_and(|r| r.is_match(path))
    }
}

fn glob(pattern: &str) -> String {
    let mut result = String::from(r"\A");
    let mut chars = pattern.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '*' if chars.next_if_eq(&'*').is_some() => {
                if chars.next_if_eq(&'/').is_some() {
                    result.push_str("(?:[^/]+/)*");
                } else {
                    result.push_str(".*");
                }
            }
            '*' => result.push_str("[^/]*"),
            '?' => result.push_str("[^/]"),
            _ => result.push_str(&regex::escape(&c.to_string())),
        }
    }
    result.push_str(r"\z");
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn star_is_local_double_star_includes_zero_directories_and_punctuation_is_literal() {
        let set = Masks::new(
            &[r"台架\**\run-?.LOG; *.asc;src/*.rs;./root.txt".into()],
            &["**/cache/**; *_bak.*; [tmp];bin/".into()],
        )
        .unwrap();
        assert!(set.included("run-1.log", "台架/run-1.log"));
        assert!(set.included("run-甲.log", "台架/test/sub/run-甲.log"));
        assert!(set.included("file.ASC", "nested/file.ASC"));
        assert!(!set.included("run-12.log", "台架/run-12.log"));
        assert!(set.included("main.rs", "src/main.rs"));
        assert!(!set.included("main.rs", "src/sub/main.rs"));
        assert!(set.included("root.txt", "root.txt"));
        assert!(!set.included("root.txt", "sub/root.txt"));
        assert!(set.excluded("cache", "x/cache", true));
        assert!(set.excluded("bin", "bin", true));
        assert!(set.excluded("data_bak.LOG", "x/data_bak.LOG", false));
        assert!(set.excluded("[tmp]", "[tmp]", true));
        assert!(!set.excluded("m", "m", true));
        assert!(Masks::new(&["../error".into()], &[]).is_err());
    }
}
