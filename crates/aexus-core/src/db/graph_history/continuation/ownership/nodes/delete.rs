use super::{at, json_eq, native_conflict, DETAILS};
use anyhow::Result;
use serde_json::Value;

const OWNED: &str = "aexus.margin.richCardCreated";

/// Default fields synthesized by `NodeProjection::node` when materializing a rich card.
const PROJECTED_DEFAULTS: &[&str] = &[
    "id",
    "studySetID",
    "parentID",
    "childMindMapOwnerID",
    "hasChildMindMap",
    "title",
    "bodyText",
    "excerptID",
    "mergedExcerptIDs",
    "documentID",
    "pageIndex",
    "comments",
    "tags",
    "colorIndex",
    "x",
    "y",
    "width",
    "height",
    "isCollapsed",
    "sortOrder",
    "linkedNodeIDs",
    "createdAt",
    "updatedAt",
];

/// Only these rows are actually deleted by rich_cards::mirror. An incomplete
/// descriptor cannot prove their full native preimage: reject rather than infer
/// geometry, parentage, neighbor lists or newly added vendor fields from defaults.
///
/// Legacy partial descriptors written by older `WriteMode::Ordinary` captures lack
/// `id`/`studySetID`; for those we still verify every descriptor key and reject any
/// non-default vendor field added externally to `mindmap_nodes`.
pub(super) fn guard(current: &Value, native: &Value, id: &str) -> Result<()> {
    let owned = native.get(OWNED).is_some_and(|value| match value {
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() == Some(1.0),
        _ => false,
    });
    if !owned { return Ok(()); }
    let expected = at(current, &["extras", DETAILS]).and_then(Value::as_object)
        .ok_or_else(|| native_conflict("mindmap_nodes", id))?;
    let actual = native.as_object().ok_or_else(|| native_conflict("mindmap_nodes", id))?;
    let is_partial_legacy = !expected.contains_key("id") || !expected.contains_key("studySetID");
    // Compare both directions: an independently removed native extension matters
    // just as much as an added one. Only the private ownership flag and writer clock
    // are absent from the user's business preimage.
    for key in actual.keys().chain(expected.keys()) {
        if key == OWNED || key == "updatedAt" {
            continue;
        }
        if is_partial_legacy
            && !expected.contains_key(key)
            && (PROJECTED_DEFAULTS.contains(&key.as_str()) || actual.get(key) == Some(&Value::Null))
        {
            continue;
        }
        if !expected
            .get(key)
            .zip(actual.get(key))
            .is_some_and(|(e, a)| json_eq(e, a))
            && (expected.contains_key(key) || actual.contains_key(key))
        {
            return Err(native_conflict("mindmap_nodes", id));
        }
    }
    Ok(())
}
