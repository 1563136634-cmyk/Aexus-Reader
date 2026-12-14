use super::{at, endpoints, json_eq, native_conflict, node_id, DETAILS, LINK_RECORD};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json, Value};

/// An old projection can remember a fresh linkRecord while its typed label/style
/// still describe an older row. The native writer copies these fields as a group.
pub(super) fn existing(
    conn: &Connection, id: &str, model: &Value, current: Option<&Value>, actual: &Value,
) -> Result<()> {
    let conflict = || native_conflict("cross_links", id);
    let link = current.ok_or_else(conflict)?;
    let (source, target) = endpoints(model, link)?;
    let (left, right): (String, String) = conn.prepare_cached(
        "SELECT source_node_id,target_node_id FROM cross_links WHERE id=?1",
    )?.query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let actual_color = actual.get("colorIndex").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!(8));
    if !link.get(LINK_RECORD).is_some_and(|value| json_eq(value, actual))
        || actual["sourceNodeID"].as_str() != Some(left.as_str())
        || actual["targetNodeID"].as_str() != Some(right.as_str())
        || node_id(source)? != left || node_id(target)? != right
        || link["title"].as_str() != Some(actual["label"].as_str().unwrap_or_default())
        || link.get("aexus.margin.colorIndex").is_some_and(|value| !json_eq(value, &actual_color))
    {
        return Err(conflict());
    }
    for key in ["lineStyle", "lineShape", "lineWidth", "lineColor", "startArrow", "endArrow"] {
        if json_eq(&link[key], &actual[key]) { continue; }
        // The relation model decodes lineWidth as f64; legacy JSON may use integers.
        if key == "lineWidth" && link[key].as_f64().is_some_and(|n| actual[key].as_f64() == Some(n)) {
            continue;
        }
        // Native projection derives two display defaults from style when the
        // corresponding explicit field is absent.
        let fallback = match (key, actual["style"].as_str()) {
            ("lineStyle", Some("dashed")) => Some("dashed"),
            ("startArrow", Some("bidirectional")) => Some("arrow"),
            _ => None,
        };
        if !actual[key].is_null() || fallback.is_none() || link[key].as_str() != fallback {
            return Err(conflict());
        }
    }
    Ok(())
}

/// A portable imported edge may have no backing SQL row. In that case the writer
/// cannot refresh its neighbors. Do not silently retain a stale native pair when
/// the requested graph removes it or moves an endpoint.
pub(super) fn missing(
    id: &str, model: &Value, current: Option<&Value>, submitted: Option<&Value>,
) -> Result<()> {
    let Some(link) = current else { return Ok(()); };
    if submitted.is_some_and(|next| {
        next["source"] == link["source"] && next["target"] == link["target"]
    }) {
        return Ok(());
    }
    let (left, right) = endpoints(model, link)?;
    for (topic, peer) in [(left, right), (right, left)] {
        let peer = node_id(peer)?;
        if at(topic, &["extras", DETAILS, "linkedNodeIDs"]).is_some_and(|value| {
            value.as_array().is_none_or(|ids| ids.iter().any(|value| value.as_str() == Some(peer)))
        }) {
            return Err(native_conflict("cross_links", id));
        }
    }
    Ok(())
}
