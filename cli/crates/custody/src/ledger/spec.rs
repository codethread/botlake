//! `process.*` payloads: one JSON object with only the known members, as Go's
//! daemon decodes them, then Go's `process.ParseLaunchSpec` rules over the
//! `launch_spec` object. Member names match exactly and may not repeat (a
//! recorded divergence); nested `launch_spec` and `env` maps keep the last
//! duplicate, as a Go map does.
use crate::go;
use serde::Deserialize;
use serde::de::{self, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::mem;

/// Compared structurally: a missing variable differs from an empty one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchSpec {
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub stdin: Option<String>,
}

pub struct Launch {
    pub owner: String,
    pub key: String,
    pub spec: LaunchSpec,
}

pub fn launch(raw: &[u8]) -> Result<Launch, String> {
    let [owner, key, spec] = fields(raw, ["owner", "key", "launch_spec"], Some(2))?;
    Ok(Launch {
        owner: text(owner),
        key: text(key),
        spec: parse_launch_spec(spec)?,
    })
}

pub fn handle(raw: &[u8]) -> Result<String, String> {
    let [handle] = fields(raw, ["handle"], None)?;
    Ok(text(handle))
}

pub fn owner(raw: &[u8]) -> Result<String, String> {
    let [owner] = fields(raw, ["owner"], None)?;
    Ok(text(owner))
}

pub fn owned_handle(raw: &[u8]) -> Result<(String, String), String> {
    let [owner, handle] = fields(raw, ["owner", "handle"], None)?;
    Ok((text(owner), text(handle)))
}

fn text(value: Value) -> String {
    match value {
        Value::String(text) => text,
        _ => String::new(),
    }
}

/// Struct fields are strings except the optional `map[string]any` at
/// `map_field`. Unset fields come back as `Null`. Like the supervisor's wire
/// decoder, member names match exactly and a repeated member is refused.
fn fields<const N: usize>(
    raw: &[u8],
    names: [&'static str; N],
    map_field: Option<usize>,
) -> Result<[Value; N], String> {
    if raw
        .iter()
        .all(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
    {
        return Err("EOF".into());
    }
    let mut decoder = serde_json::Deserializer::from_slice(raw);
    let top = Top::deserialize(&mut decoder).map_err(|e| e.to_string())?;
    if decoder.end().is_err() {
        return Err("expected one JSON value".into());
    }
    let entries = match top {
        Top::Null => Vec::new(),
        Top::Object(entries) => entries,
        Top::Other => return Err("json: expected an object".into()),
    };
    let quoted = |name: &str| Value::from(name).to_string();
    let mut values = [const { Value::Null }; N];
    let mut seen = [false; N];
    for (name, value) in entries {
        let Some(at) = names.iter().position(|field| *field == name) else {
            return Err(format!("json: unknown field {}", quoted(&name)));
        };
        if mem::replace(&mut seen[at], true) {
            return Err(format!("json: duplicate field {}", quoted(&name)));
        }
        let accepted = value.is_null()
            || match map_field == Some(at) {
                true => value.is_object(),
                false => value.is_string(),
            };
        if !accepted {
            let expected = if map_field == Some(at) {
                "an object"
            } else {
                "a string"
            };
            return Err(format!("json: field {} must be {expected}", quoted(&name)));
        }
        values[at] = value;
    }
    Ok(values)
}

fn blank(text: &str) -> bool {
    text.trim().is_empty()
}

fn parse_launch_spec(value: Value) -> Result<LaunchSpec, String> {
    let Value::Object(mut value) = value else {
        return Err("launch_spec must be an object".into());
    };
    if let Some(key) = value
        .keys()
        .find(|key| !matches!(key.as_str(), "argv" | "cwd" | "env" | "stdin"))
    {
        return Err(format!(
            "launch_spec contains unknown field {}",
            go::quote(key)
        ));
    }
    let argv = match value.remove("argv") {
        Some(Value::Array(items)) if !items.is_empty() => items,
        _ => return Err("launch_spec argv must be a non-empty array".into()),
    };
    let argv = argv
        .into_iter()
        .enumerate()
        .map(|(i, item)| match item {
            Value::String(text) if !blank(&text) => Ok(text),
            _ => Err(format!("launch_spec argv[{i}] must be a non-blank string")),
        })
        .collect::<Result<_, _>>()?;
    let cwd = match value.remove("cwd") {
        Some(Value::String(cwd)) if cwd.starts_with('/') => cwd,
        _ => return Err("launch_spec cwd must be an absolute string".into()),
    };
    let env = match value.remove("env") {
        None => BTreeMap::new(),
        Some(Value::Object(entries)) => env(entries)?,
        Some(_) => return Err("launch_spec env must be an object".into()),
    };
    let stdin = match value.remove("stdin") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text),
        Some(_) => return Err("launch_spec stdin must be a string or null".into()),
    };
    Ok(LaunchSpec {
        argv,
        cwd,
        env,
        stdin,
    })
}

fn env(entries: Map<String, Value>) -> Result<BTreeMap<String, String>, String> {
    entries
        .into_iter()
        .map(|(key, value)| {
            if blank(&key) {
                return Err("launch_spec env keys must not be blank".into());
            }
            match value {
                Value::String(text) => Ok((key, text)),
                _ => Err(format!(
                    "launch_spec env[{}] must be a string",
                    go::quote(&key)
                )),
            }
        })
        .collect()
}

/// The top-level value, keeping repeated object members so they can be refused.
enum Top {
    Null,
    Object(Vec<(String, Value)>),
    Other,
}

impl<'de> Deserialize<'de> for Top {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(TopVisitor)
    }
}

struct TopVisitor;

impl<'de> Visitor<'de> for TopVisitor {
    type Value = Top;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> Result<Top, E> {
        Ok(Top::Null)
    }
    fn visit_bool<E>(self, _: bool) -> Result<Top, E> {
        Ok(Top::Other)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Top, E> {
        Ok(Top::Other)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Top, E> {
        Ok(Top::Other)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Top, E> {
        Ok(Top::Other)
    }
    fn visit_str<E>(self, _: &str) -> Result<Top, E> {
        Ok(Top::Other)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Top, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Top::Other)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Top, A::Error> {
        let mut entries = Vec::new();
        while let Some(key) = map.next_key::<String>()? {
            entries.push((key, map.next_value::<Value>()?));
        }
        Ok(Top::Object(entries))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(json: &str) -> Result<LaunchSpec, String> {
        launch(format!(r#"{{"owner":"o","key":"k","launch_spec":{json}}}"#).as_bytes())
            .map(|launch| launch.spec)
    }

    #[test]
    fn decodes_payload_members_strictly() {
        assert_eq!(handle(b"null").unwrap(), "");
        assert_eq!(handle(br#"{"handle":null}"#).unwrap(), "");
        assert_eq!(handle(b" \n").unwrap_err(), "EOF");
        assert_eq!(
            handle(br#"{"handle":"h"} {}"#).unwrap_err(),
            "expected one JSON value"
        );
        for (json, error) in [
            (
                r#"{"handle":1}"#,
                r#"json: field "handle" must be a string"#,
            ),
            (r#"{"Handle":"h"}"#, r#"json: unknown field "Handle""#),
            (
                r#"{"handle":"a","handle":"b"}"#,
                r#"json: duplicate field "handle""#,
            ),
            ("[1]", "json: expected an object"),
        ] {
            assert_eq!(handle(json.as_bytes()).unwrap_err(), error, "{json}");
        }
        assert_eq!(
            launch(br#"{"launch_spec":"x"}"#).err().unwrap(),
            r#"json: field "launch_spec" must be an object"#
        );
        let last = spec(r#"{"argv":["x"],"cwd":"/","env":{"A":"1","A":"2"}}"#).unwrap();
        assert_eq!(last.env["A"], "2");
    }

    #[test]
    fn applies_parse_launch_spec_rules() {
        let parsed =
            spec(r#"{"argv":["/bin/sh","-c"],"cwd":"/tmp","env":{"A":""},"stdin":null}"#).unwrap();
        assert_eq!(parsed.env, BTreeMap::from([("A".into(), String::new())]));
        assert_eq!(parsed.stdin, None);
        assert_eq!(
            spec(r#"{"argv":["x"],"cwd":"/","stdin":""}"#)
                .unwrap()
                .stdin,
            Some("".into())
        );
        for (json, error) in [
            ("null", "launch_spec must be an object"),
            (
                r#"{"argv":["x"],"cwd":"/","shell":true}"#,
                r#"launch_spec contains unknown field "shell""#,
            ),
            (
                r#"{"argv":[],"cwd":"/"}"#,
                "launch_spec argv must be a non-empty array",
            ),
            (
                r#"{"argv":["x"," "],"cwd":"/"}"#,
                "launch_spec argv[1] must be a non-blank string",
            ),
            (
                r#"{"argv":["x"],"cwd":"tmp"}"#,
                "launch_spec cwd must be an absolute string",
            ),
            (
                r#"{"argv":["x"],"cwd":"/","env":null}"#,
                "launch_spec env must be an object",
            ),
            (
                r#"{"argv":["x"],"cwd":"/","env":{" ":"v"}}"#,
                "launch_spec env keys must not be blank",
            ),
            (
                r#"{"argv":["x"],"cwd":"/","env":{"A":1}}"#,
                r#"launch_spec env["A"] must be a string"#,
            ),
            (
                r#"{"argv":["x"],"cwd":"/","stdin":1}"#,
                "launch_spec stdin must be a string or null",
            ),
        ] {
            assert_eq!(spec(json).unwrap_err(), error, "{json}");
        }
        assert_eq!(
            launch(br#"{"owner":"o"}"#).err().unwrap(),
            "launch_spec must be an object"
        );
    }
}
