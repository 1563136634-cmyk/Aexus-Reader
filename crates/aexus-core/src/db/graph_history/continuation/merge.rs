use super::{conflict, ownership::json_eq};
use anyhow::Result;
use serde_json::{Map, Value};
use std::collections::BTreeSet;

fn opt_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => json_eq(x, y),
        (None, None) => true,
        _ => false,
    }
}

/// Only model identity maps are flattened before reaching this function. Every array,
/// including an unknown array of objects with "id" fields, remains one atomic value.
pub(super) fn value(
    source: Option<&Value>,
    submitted: Option<&Value>,
    current: Option<&Value>,
    study: &str,
) -> Result<Option<Value>> {
    if opt_eq(source, submitted) {
        return Ok(current.cloned());
    }
    if opt_eq(current, source) || opt_eq(current, submitted) {
        return Ok(submitted.cloned());
    }
    if let (Some(Value::Object(source)), Some(Value::Object(submitted)), Some(Value::Object(current)))
        = (source, submitted, current)
    {
        let keys: BTreeSet<_> = source.keys().chain(submitted.keys()).chain(current.keys()).collect();
        let mut result = Map::new();
        for key in keys {
            if let Some(merged) = value(source.get(key), submitted.get(key), current.get(key), study)? {
                result.insert(key.clone(), merged);
            }
        }
        return Ok(Some(Value::Object(result)));
    }
    Err(conflict(study))
}
