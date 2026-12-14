use super::{
    at, json_eq, native, native_conflict, node_id, record_id, Protection, DETAILS, LEGACY_LINK,
    LINK_RECORD,
};
use crate::db::graph_history::continuation::{invalid, model};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};

mod adjacency;
mod guard;

pub(super) struct LinkPlan {
    pub(super) protections: Vec<Protection>,
    pub(super) requests: Vec<(String, String)>,
}

fn positions(model: &Value) -> Result<HashMap<&str, &str>> {
    let mut result = HashMap::new();
    for (sheet_id, sheet) in model::collection(model, "sheets")? {
        for id in model::strings(&sheet["relationships"])? { result.insert(id, sheet_id.as_str()); }
    }
    Ok(result)
}

fn endpoints<'a>(model: &'a Value, relationship: &Value) -> Result<(&'a Value, &'a Value)> {
    let topics = model::collection(model, "topics")?;
    let read = |key| relationship.get(key).and_then(Value::as_str)
        .and_then(|id| topics.get(id)).ok_or_else(|| invalid("关系端点不存在"));
    Ok((read("source")?, read("target")?))
}

fn pair(model: &Value, relationship: &Value) -> Result<(String, String)> {
    let (left, right) = endpoints(model, relationship)?;
    let (left, right) = (node_id(left)?, node_id(right)?);
    if left == right { return Err(invalid("原生关系端点不能相同")); }
    Ok(if left < right { (left.into(), right.into()) } else { (right.into(), left.into()) })
}

fn requests(model: &Value, study: &str, relationship: &Value) -> Result<bool> {
    if relationship.get(LEGACY_LINK).is_some() { return Ok(true); }
    if relationship.get("aexus.margin.colorIndex").is_none() { return Ok(false); }
    let (left, right) = endpoints(model, relationship)?;
    for (topic, peer) in [(left, right), (right, left)] {
        let Some(details) = at(topic, &["extras", DETAILS]) else { return Ok(false); };
        let peer = node_id(peer)?;
        if details["studySetID"].as_str() != Some(study)
            || !details["linkedNodeIDs"].as_array().is_some_and(|ids| {
                ids.iter().any(|id| id.as_str() == Some(peer))
            })
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn business(value: &Value) -> Result<Value> {
    let mut object = model::object(value)?.clone();
    object.remove(LEGACY_LINK);
    object.remove(LINK_RECORD);
    Ok(Value::Object(object))
}

pub(super) fn plan(
    conn: &Connection, study: &str, source: &Value, submitted: &Value, current: &Value,
) -> Result<LinkPlan> {
    let source_links = model::collection(source, "relationships")?;
    let next_links = model::collection(submitted, "relationships")?;
    let current_links = model::collection(current, "relationships")?;
    let source_places = positions(source)?;
    let next_places = positions(submitted)?;
    let ids: BTreeSet<_> = source_links.keys().chain(next_links.keys()).chain(current_links.keys()).collect();
    let mut plan = LinkPlan { protections: Vec::new(), requests: Vec::new() };
    let mut affected = BTreeSet::new();
    let mut final_pairs = BTreeSet::new();
    let mut identities = HashMap::new();
    for id in ids {
        let before = source_links.get(id);
        let next = next_links.get(id);
        let now = current_links.get(id);
        let managed = before.into_iter().chain(now).any(|value| value.get(LEGACY_LINK).is_some());
        if before.is_some() && !managed && next.is_some_and(|value| value.get(LEGACY_LINK).is_some()) {
            let key = record_id(next.ok_or_else(|| invalid("关系身份不存在"))?, LEGACY_LINK)?;
            return Err(native_conflict("cross_links", key));
        }
        let requested = next.map(|value| requests(submitted, study, value)).transpose()?.unwrap_or(false);
        let added_native = before.is_none() && requested;
        if !managed && !added_native { continue; }
        let reference = now.or(next).or(before).ok_or_else(|| invalid("关系身份不存在"))?;
        let key = record_id(reference, LEGACY_LINK)?;
        if identities.insert(key, id).is_some() {
            return Err(invalid("多个关系不能映射同一个原生记录"));
        }
        for value in before.into_iter().chain(next) {
            if record_id(value, LEGACY_LINK)? != key { return Err(native_conflict("cross_links", key)); }
        }
        let actual = native(conn, "cross_links", study, key)?;
        if before.is_none() && now.is_none() && actual.is_some() {
            return Err(native_conflict("cross_links", key));
        }
        let before_business = before.map(business).transpose()?;
        let next_business = next.map(business).transpose()?;
        let same_business = match (before_business.as_ref(), next_business.as_ref()) {
            (Some(a), Some(b)) => json_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        let touched = !same_business
            || source_places.get(id.as_str()) != next_places.get(id.as_str());
        if let Some(actual) = actual.as_ref() {
            if touched { guard::existing(conn, key, current, now, actual)?; }
            if let Some(now) = now {
                for field in [LEGACY_LINK, LINK_RECORD] {
                    plan.protections.push(Protection::new("relationships", id, &[field], now));
                }
            }
        } else if added_native {
            if let Some(record) = next.and_then(|value| value.get(LINK_RECORD)) {
                if record["id"].as_str() != Some(key) || record["studySetID"].as_str() != Some(study) {
                    return Err(native_conflict("cross_links", key));
                }
            }
        } else if touched {
            guard::missing(key, current, now, next)?;
        }
        // A pre-existing imported legacy edge without a SQL row stays portable:
        // the ordinary writer's old+missing branch cannot recreate that native record.
        if touched {
            if let Some(before) = before { affected.insert(pair(source, before)?); }
            if let Some(next) = next { affected.insert(pair(submitted, next)?); }
        }
        if let Some(next) = next { final_pairs.insert(pair(submitted, next)?); }
        if added_native {
            let next = next.ok_or_else(|| invalid("新关系不存在"))?;
            let left = next["source"].as_str().ok_or_else(|| invalid("关系源节点不存在"))?;
            let right = next["target"].as_str().ok_or_else(|| invalid("关系目标节点不存在"))?;
            plan.requests.push((left.to_owned(), right.to_owned()));
        }
    }
    adjacency::validate(source, submitted, &affected, &final_pairs)?;
    Ok(plan)
}
