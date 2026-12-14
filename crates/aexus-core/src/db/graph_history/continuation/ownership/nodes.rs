use super::{at, json_eq, native, native_conflict, node_id, Protection, BASE, DETAILS, LEGACY_NODE};
use crate::db::graph_history::continuation::{invalid, model};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

mod delete;

const FIELDS: [&str; 5] = ["title", "bodyText", "comments", "tags", "colorIndex"];

fn field(topic: &Value, key: &str) -> Value {
    if let Some(value) = at(topic, &["extras", DETAILS, key]) { return value.clone(); }
    match key {
        "title" => topic["title"].clone(),
        "bodyText" => topic["notes"].clone(),
        "tags" => topic["labels"].clone(),
        "colorIndex" => at(topic, &["extras", "aexusColorIndex"])
            .or_else(|| at(topic, &["extras", "colorIndex"])).cloned().unwrap_or_else(|| json!(0)),
        _ => json!([]),
    }
}

/// The ordinary writer preserves unknown members in native objects. Match the same
/// known-value boundary here before any freshly read BASE reaches that writer.
fn known(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => expected.iter().all(|(key, value)| {
            actual.get(key).is_some_and(|actual| known(actual, value))
                || value.is_null() && !actual.contains_key(key)
        }),
        (Value::Array(actual), Value::Array(expected)) =>
            actual.len() == expected.len() && actual.iter().zip(expected).all(|(a, b)| known(a, b)),
        _ => json_eq(actual, expected),
    }
}

pub(super) fn unique(model: &Value) -> Result<()> {
    let mut native = HashMap::new();
    for (id, topic) in model::collection(model, "topics")? {
        if native.insert(node_id(topic)?, id).is_some() {
            return Err(invalid("多个主题不能映射同一个原生节点"));
        }
    }
    Ok(())
}

pub(super) fn plan(
    conn: &Connection, study: &str, source: &Value, submitted: &Value, current: &Value,
) -> Result<Vec<Protection>> {
    for model in [source, submitted, current] { unique(model)?; }
    let source = model::collection(source, "topics")?;
    let submitted = model::collection(submitted, "topics")?;
    let current = model::collection(current, "topics")?;
    let ids: BTreeSet<_> = source.keys().chain(submitted.keys()).chain(current.keys()).collect();
    let mut result = Vec::new();
    for id in ids {
        let before = source.get(id);
        let next = submitted.get(id);
        let now = current.get(id);
        let Some(reference) = now.or(next).or(before) else { continue; };
        let key = node_id(reference)?;
        for value in before.into_iter().chain(next) {
            if node_id(value)? != key { return Err(native_conflict("mindmap_nodes", key)); }
        }
        let row = native(conn, "mindmap_nodes", study, key)?;
        if before.is_none() && now.is_none() && row.is_some() {
            return Err(native_conflict("mindmap_nodes", key));
        }
        if before.is_some() && next.is_none() {
            if let (Some(now), Some(row)) = (now, row.as_ref()) {
                delete::guard(now, row, key)?;
            }
        }
        if let Some(next) = next {
            if let Some(details) = at(next, &["extras", DETAILS]) {
                let details = details.as_object().ok_or_else(|| invalid("富卡片内容必须为对象"))?;
                if details.get("id").is_some_and(|value| value.as_str() != Some(key))
                    || details.get("studySetID").is_some_and(|value| value.as_str() != Some(study))
                {
                    return Err(native_conflict("mindmap_nodes", key));
                }
            }
        }
        if let (Some(before), Some(next)) = (before, next) {
            let promotion = now.filter(|value| at(value, &["extras", DETAILS]).is_none())
                .filter(|_| at(next, &["extras", DETAILS]).is_some());
            for key_name in FIELDS {
                let old = field(before, key_name);
                let wanted = field(next, key_name);
                if let Some(portable) = promotion {
                    // Adding a descriptor makes its fields authoritative even if the
                    // caller merely copied them. The mirror skips a field equal to the
                    // stored portable value, so the SQL value must already agree then.
                    let current = field(portable, key_name);
                    if !json_eq(&current, &old) && !json_eq(&current, &wanted)
                        || json_eq(&current, &wanted) && row.as_ref().is_some_and(|row| {
                            !row.get(key_name).is_some_and(|actual| known(actual, &wanted))
                        })
                    {
                        return Err(native_conflict("mindmap_nodes", key));
                    }
                }
                if !json_eq(&old, &wanted) && row.as_ref().is_some_and(|row| {
                    !row.get(key_name).is_some_and(|actual| known(actual, &old) || known(actual, &wanted))
                }) {
                    return Err(native_conflict("mindmap_nodes", key));
                }
            }
        }
        if row.is_none() && before.is_some_and(|value| at(value, &["extras", LEGACY_NODE]).is_some())
            && before.zip(next).is_some_and(|(before, next)| {
                FIELDS.iter().any(|field_name| !json_eq(&field(before, field_name), &field(next, field_name)))
            })
        {
            return Err(native_conflict("mindmap_nodes", key));
        }
        if let (Some(next), Some(row)) = (next, row.as_ref()) {
            if at(next, &["extras", DETAILS]).is_some()
                && now.is_none_or(|value| at(value, &["extras", DETAILS]).is_none())
            {
                // Promoting a portable topic whose native row already exists does not
                // give the caller's freshly constructed descriptor ownership of its clocks.
                for field_name in ["createdAt", "updatedAt"] {
                    result.push(Protection {
                        kind: "topics", id: id.clone(),
                        path: vec!["extras", DETAILS, field_name],
                        value: row.get(field_name).cloned(), submitted_only: true,
                    });
                }
            }
        }
        if now.is_none() {
            result.push(Protection {
                kind: "topics", id: id.clone(), path: vec!["extras", BASE],
                value: None, submitted_only: true,
            });
        }
        if let Some(now) = now {
            // Identity and BASE never become caller-supplied change authorizations.
            for field in [LEGACY_NODE, BASE] {
                result.push(Protection::new("topics", id, &["extras", field], now));
            }
            if row.is_some() && at(now, &["extras", DETAILS]).is_some() {
                for key in ["createdAt", "updatedAt", "linkedNodeIDs"] {
                    result.push(Protection::new("topics", id, &["extras", DETAILS, key], now));
                }
            }
        }
    }
    Ok(result)
}
