//! Use raw JSON tokens for every number, including values beyond u64 and
//! decimals with trailing zeroes. Arrays remain a single JSON-valued cell.

use super::{valid_key, Fields, MAX_FIELDS};
use serde::de::{Error, MapAccess, Visitor};
use serde::Deserializer;
use serde_json::value::RawValue;
use std::collections::HashSet;

struct Object<'a> {
    parent: &'a str,
    depth: usize,
    fields: &'a mut Fields,
}

impl<'de> Visitor<'de> for Object<'_> {
    type Value = ();
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
        let mut keys = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if self.fields.len() >= MAX_FIELDS {
                return Err(M::Error::custom("too many fields"));
            }
            // A literal "a.b" is distinct from the nested path a → b.
            let mut path = String::new();
            if !self.parent.is_empty() {
                path.push_str(self.parent);
                path.push('.');
            }
            for ch in key.chars() {
                if matches!(ch, '.' | '\\') {
                    path.push('\\');
                }
                path.push(ch);
            }
            if !valid_key(&key) || !valid_key(&path) || !keys.insert(key) {
                return Err(M::Error::custom("invalid or duplicate key"));
            }
            let raw: &RawValue = map.next_value()?;
            let text = raw.get();
            if text.starts_with('{') && self.depth < 12 {
                let before = self.fields.len();
                let mut de = serde_json::Deserializer::from_str(text);
                de.deserialize_map(Object {
                    parent: &path,
                    depth: self.depth + 1,
                    fields: self.fields,
                })
                .map_err(M::Error::custom)?;
                if self.fields.len() != before {
                    continue;
                }
            }
            let cell = if text.starts_with('"') {
                serde_json::from_str::<String>(text).map_err(M::Error::custom)?
            } else {
                text.to_owned()
            };
            self.fields.push((path, cell));
        }
        Ok(())
    }
}

pub(super) fn parse(line: &str) -> Result<Fields, &'static str> {
    let mut fields = Fields::new();
    let mut de = serde_json::Deserializer::from_str(line);
    de.deserialize_map(Object {
        parent: "",
        depth: 1,
        fields: &mut fields,
    })
    .and_then(|()| de.end())
    .map_err(|e| match e.classify() {
        serde_json::error::Category::Data => "需要 JSON 对象，键须唯一有效，字段不超过 256 个",
        _ => "JSON 对象或转义格式无效",
    })?;
    if fields.is_empty() {
        return Err("JSON 对象没有字段");
    }
    Ok(fields)
}
