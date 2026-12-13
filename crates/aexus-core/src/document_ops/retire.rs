use super::*;
type Site = (String, i32);
#[derive(Clone)]
struct Edge {
    owner: String,
    src: Site,
    dst: Site,
    occ: String,
    filters: Vec<Value>,
}
fn move_sources(c: &Connection, scope: &str, old: &str, next: &Value) -> Result<()> {
    if scope.is_empty() {
        return Ok(());
    }
    fn rewrite(v: &mut Value, old: &str, next: &Value) {
        match v {
            Value::Object(o) => {
                for (ex, doc, page) in [
                    ("excerptID", "documentID", "pageIndex"),
                    ("sourceExcerptID", "documentID", "pageIndex"),
                    ("aexusExcerptID", "aexusDocumentID", "aexusPageIndex"),
                    (
                        "aexus.margin.excerptID",
                        "aexus.margin.documentID",
                        "aexus.margin.pageIndex",
                    ),
                ] {
                    if o.get(ex).is_some_and(|x| x == old) {
                        o.insert(ex.into(), next["id"].clone());
                        o.insert(doc.into(), next["documentID"].clone());
                        o.insert(page.into(), next["pageIndex"].clone());
                        if o.contains_key("highlightRect") {
                            o.insert(
                                "highlightRect".into(),
                                next["rects"].get(0).cloned().unwrap_or(Value::Null),
                            );
                        }
                    }
                }
                for (key, child) in o.iter_mut() {
                    if matches!(
                        key.as_str(),
                        "mergedExcerptIDs"
                            | "aexusMergedExcerptIDs"
                            | "aexus.margin.excerptIDs"
                            | "aexus.margin.captureIDs"
                            | "aexusCaptureIDs"
                    ) {
                        if let Some(ids) = child.as_array_mut() {
                            for id in ids {
                                if *id == old {
                                    *id = next["id"].clone();
                                }
                            }
                        }
                    } else {
                        rewrite(child, old, next);
                    }
                }
            }
            Value::Array(a) => {
                for item in a {
                    rewrite(item, old, next);
                }
            }
            _ => {}
        }
    }
    for (table, key) in [
        ("study_mind_maps", "study_set_id"),
        ("mindmap_nodes", "id"),
        ("flashcards", "id"),
    ] {
        let mut q=c.prepare(&format!("SELECT {key},payload_json FROM {table} WHERE study_set_id=?1 AND instr(payload_json,?2)>0"))?;
        let rows = q
            .query_map(params![scope, old], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (id, p) in rows {
            let mut v: Value = serde_json::from_str(&p)?;
            let before = v.clone();
            rewrite(&mut v, old, next);
            if before != v {
                let extra = if table == "study_mind_maps" {
                    ",revision=revision+1"
                } else {
                    ""
                };
                c.execute(
                    &format!("UPDATE {table} SET payload_json=?1{extra} WHERE {key}=?2"),
                    params![v.to_string(), id],
                )?;
            }
        }
    }
    Ok(())
}
pub(super) fn retire(c: &Connection, doc: &str, positions: &[usize]) -> Result<()> {
    let keep = |k: &Site| {
        k.0 != doc
            || usize::try_from(k.1)
                .ok()
                .and_then(|p| positions.get(p))
                .is_some_and(|n| *n != usize::MAX)
    };
    let mut q=c.prepare("SELECT study_set_id,source_doc,source_page,destination_doc,destination_page,occurrence_id,filters_json FROM virtual_excerpt_pages WHERE source_doc=? OR destination_doc=?")?;
    let rows = q.query_map([doc, doc], |r| {
        Ok((
            r.get(0)?,
            (r.get(1)?, r.get(2)?),
            (r.get(3)?, r.get(4)?),
            r.get(5)?,
            r.get::<_, String>(6)?,
        ))
    })?;
    let mut edges = vec![];
    for row in rows {
        let (owner, src, dst, occ, v) = row?;
        edges.push(Edge {
            owner,
            src,
            dst,
            occ,
            filters: serde_json::from_str(&v)?,
        });
    }
    drop(q);
    let incoming: HashMap<_, _> = edges
        .iter()
        .map(|e| ((e.owner.clone(), e.dst.clone()), e.clone()))
        .collect();
    for mut e in edges {
        if keep(&e.src) && keep(&e.dst) {
            continue;
        }
        c.execute("DELETE FROM virtual_excerpt_pages WHERE study_set_id=? AND destination_doc=? AND occurrence_id=?",params![e.owner,e.dst.0,e.occ])?;
        if !keep(&e.dst) {
            continue;
        }
        let mut seen = HashSet::new();
        while !keep(&e.src) && seen.insert(e.src.clone()) {
            let Some(up) = incoming.get(&(e.owner.clone(), e.src.clone())) else {
                break;
            };
            let mut filters = up.filters.clone();
            filters.extend(e.filters);
            e.filters = filters;
            e.src = up.src.clone();
        }
        if keep(&e.src) {
            c.execute(
                "INSERT INTO virtual_excerpt_pages VALUES(?,?,?,?,?,?,?)",
                params![
                    e.owner,
                    e.src.0,
                    e.src.1,
                    e.dst.0,
                    e.dst.1,
                    e.occ,
                    json!(e.filters).to_string()
                ],
            )?;
        }
    }
    let mut q=c.prepare("SELECT excerpt_id,group_id,study_set_id,page_index,is_origin,linked_node_id FROM virtual_excerpt_members WHERE document_id=?1 AND page_index NOT IN (SELECT old FROM reorg_positions)")?;
    let removed = q
        .query_map([doc], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i32>(3)?,
                r.get::<_, bool>(4)?,
                r.get::<_, String>(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    for (id, group, owner, page, origin, link) in removed {
        if origin {
            let prefer = incoming
                .get(&(owner.clone(), (doc.into(), page)))
                .map(|e| &e.src);
            let mut q=c.prepare("SELECT m.excerpt_id,e.payload_json FROM virtual_excerpt_members m JOIN excerpts e ON e.id=m.excerpt_id WHERE m.group_id=?1 AND m.study_set_id=?2 AND (m.document_id<>?3 OR m.page_index IN(SELECT old FROM reorg_positions)) ORDER BY CASE WHEN m.document_id=?4 AND m.page_index=?5 THEN 0 ELSE 1 END,m.excerpt_id LIMIT 1")?;
            let next: Option<(String, String)> = q
                .query_row(
                    params![group, owner, doc, prefer.map(|v| &v.0), prefer.map(|v| v.1)],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((new, payload)) = next {
                let mut v: Value = serde_json::from_str(&payload)?;
                v["linkedNodeID"] = if link.is_empty() {
                    Value::Null
                } else {
                    json!(link)
                };
                c.execute(
                    "UPDATE excerpts SET payload_json=?1 WHERE id=?2",
                    params![v.to_string(), new],
                )?;
                c.execute("UPDATE virtual_excerpt_members SET is_origin=1,linked_node_id=?1 WHERE excerpt_id=?2",params![link,new])?;
                move_sources(c, &owner, &id, &v)?;
            } else {
                let live: bool = c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM excerpts WHERE id=?1)",
                    [&id],
                    |r| r.get(0),
                )?;
                ensure!(!live, "removed page contains the only copy of an excerpt");
            }
        }
        c.execute(
            "DELETE FROM virtual_excerpt_members WHERE excerpt_id=?",
            [&id],
        )?;
        c.execute("DELETE FROM excerpts WHERE id=?", [&id])?;
        crate::db::clear_excerpt(c, &id)?;
        c.execute(
            "DELETE FROM native_geometry WHERE table_name='excerpts' AND row_id=?",
            [&id],
        )?;
    }
    Ok(())
}
