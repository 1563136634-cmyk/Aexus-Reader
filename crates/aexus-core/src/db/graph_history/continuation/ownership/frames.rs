use super::{at, json_eq, native, native_conflict, node_id, record_id, Protection};
use crate::db::graph_history::continuation::{invalid, model};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

const LEGACY: &str = "aexus.margin.legacyFrameID";
const COLOR: &str = "aexus.margin.colorIndex";
const RECT: &str = "aexus.margin.frameRect";

fn owners(model: &Value) -> Result<HashMap<&str, Option<&Value>>> {
    let mut owners = HashMap::new();
    for sheet in model::collection(model, "sheets")?.values() {
        for id in model::strings(&sheet["boundaries"])? {
            owners.insert(id, at(sheet, &["extras", "aexus.margin.childMapID"]));
        }
    }
    Ok(owners)
}

fn guard(actual: &Value, current: &Value, model: &Value, owner: Option<&Value>, id: &str) -> Result<()> {
    let members = model::strings(&current["topics"])?.into_iter().map(|id| {
        model::collection(model, "topics")?.get(id).ok_or_else(|| invalid("分组框节点不存在"))
            .and_then(node_id).map(str::to_owned)
    }).collect::<Result<Vec<_>>>()?;
    let owner = owner.cloned().unwrap_or(Value::Null);
    if !json_eq(&actual["title"], &current["title"]) || !json_eq(&actual["nodeIDs"], &json!(members))
        || !json_eq(&actual["childMindMapOwnerID"], &owner)
        || current.get(COLOR).is_some_and(|color| !actual.get("colorIndex").is_some_and(|a| json_eq(a, color)))
    {
        return Err(native_conflict("mindmap_frames", id));
    }
    // A member frame replaces or removes its entire pinned object on any write.
    // Its preimage includes extension keys, nested values and the object's presence.
    if !members.is_empty() || actual.get(RECT).is_some() {
        let same_rect = match (actual.get(RECT), current.get(RECT)) {
            (Some(a), Some(b)) => json_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        if !same_rect {
            return Err(native_conflict("mindmap_frames", id));
        }
    } else if let Some(rect) = current.get(RECT) {
        // A free frame stores its geometry in the ordinary rect. That writer already
        // preserves native extensions which are absent from the projected rectangle.
        if GEOMETRY.iter().any(|key| match (actual["rect"].get(*key), rect.get(*key)) {
            (Some(a), Some(b)) => !json_eq(a, b),
            (None, None) => false,
            _ => true,
        }) {
            return Err(native_conflict("mindmap_frames", id));
        }
    }
    Ok(())
}

const GEOMETRY: [&str; 4] = ["x", "y", "width", "height"];

/// A resize submits a new four-coordinate box. Retain omitted source extensions
/// in the intent so three-way composition keeps their canonical values. Explicit
/// unpinning still removes the whole object.
fn preserve_extensions(id: &str, old: &Value, wanted: &Value) -> Option<Protection> {
    let source = old.get(RECT)?.as_object()?;
    let submitted = wanted.get(RECT)?.as_object()?;
    let mut rect = None;
    for (key, value) in source {
        if !GEOMETRY.contains(&key.as_str()) && !submitted.contains_key(key) {
            rect.get_or_insert_with(|| submitted.clone()).insert(key.clone(), value.clone());
        }
    }
    Some(Protection {
        kind: "boundaries", id: id.to_owned(), path: vec![RECT],
        value: Some(Value::Object(rect?)), submitted_only: true,
    })
}

pub(super) fn plan(
    conn: &Connection, study: &str, source: &Value, submitted: &Value, current: &Value,
) -> Result<Vec<Protection>> {
    let before = model::collection(source, "boundaries")?;
    let next = model::collection(submitted, "boundaries")?;
    let now = model::collection(current, "boundaries")?;
    let before_owners = owners(source)?;
    let next_owners = owners(submitted)?;
    let current_owners = owners(current)?;
    let ids: BTreeSet<_> = before.keys().chain(next.keys()).chain(now.keys()).collect();
    let mut protections = Vec::new();
    let mut identities = HashMap::new();
    for id in ids {
        let old = before.get(id);
        let wanted = next.get(id);
        let existing = now.get(id);
        let Some(reference) = existing.or(wanted).or(old) else { continue; };
        if ![old, wanted, existing].into_iter().flatten()
            .any(|value| [LEGACY, COLOR, RECT].iter().any(|key| value.get(*key).is_some())) { continue; }
        let key = record_id(reference, LEGACY)?;
        if identities.insert(key, id).is_some() {
            return Err(invalid("多个分组框不能映射同一个原生记录"));
        }
        for value in old.into_iter().chain(wanted) {
            if record_id(value, LEGACY)? != key { return Err(native_conflict("mindmap_frames", key)); }
        }
        let actual = native(conn, "mindmap_frames", study, key)?;
        let previously_native = old.into_iter().chain(existing)
            .any(|value| [LEGACY, COLOR, RECT].iter().any(|key| value.get(*key).is_some()));
        if !previously_native && actual.is_some() {
            return Err(native_conflict("mindmap_frames", key));
        }
        // frames::mirror skips only equal complete boundaries with the same sheet owner.
        // A style-only or owner-only change also writes the pinned rectangle.
        let same_boundary = match (old, wanted) {
            (Some(a), Some(b)) => json_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        let same_owner = match (
            before_owners.get(id.as_str()).copied().flatten(),
            next_owners.get(id.as_str()).copied().flatten(),
        ) {
            (Some(a), Some(b)) => json_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        let touched = !same_boundary || !same_owner;
        if let Some(extension) = old.zip(wanted)
            .and_then(|(old, wanted)| preserve_extensions(id, old, wanted))
        {
            protections.push(extension);
        }
        // Unlike links, the frame writer inserts a missing previously tagged row.
        // An existing identity alone cannot prove permission to recreate it.
        if touched && previously_native && actual.is_none() {
            return Err(native_conflict("mindmap_frames", key));
        }
        if let (Some(actual), Some(existing)) = (actual.as_ref(), existing) {
            if touched {
                guard(actual, existing, current, current_owners.get(id.as_str()).copied().flatten(), key)?;
            }
            protections.push(Protection::new("boundaries", id, &[LEGACY], existing));
        }
    }
    Ok(protections)
}
