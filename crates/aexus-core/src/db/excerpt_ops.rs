use super::*;
use aexus_mind::Topic;
use serde_json::Value;

fn remove_source(topic: &mut Topic, id: &str) -> bool {
    let primary = topic.excerpt_id() == Some(id);
    let mut changed = primary;
    if primary {
        topic.extras.remove("aexusExcerptID");
        topic.extras.remove("excerptID");
    }
    for key in ["aexus.margin.excerptIDs", "aexusMergedExcerptIDs", "aexusSources"] {
        if let Some(items) = topic.extras.get_mut(key).and_then(Value::as_array_mut) {
            let old_len = items.len();
            items.retain(|v| v.as_str() != Some(id) && v.get("excerptID").and_then(Value::as_str) != Some(id));
            changed |= items.len() != old_len;
        }
    }
    if primary {
        let replacement = topic.extras.get("aexus.margin.excerptIDs").and_then(Value::as_array)
            .and_then(|v| v.first()).and_then(Value::as_str).map(str::to_owned)
            .or_else(|| topic.extras.get("aexusMergedExcerptIDs").and_then(Value::as_array).and_then(|a| a.first()?.as_str()).map(str::to_owned))
            .or_else(|| topic.extras.get("aexusSources").and_then(Value::as_array)
                .and_then(|v| v.iter().find_map(|s| s.get("excerptID").and_then(Value::as_str))).map(str::to_owned));
        if let Some(replacement) = replacement { topic.set_source_metadata(Some(&replacement),None,None,None); }
    }
    changed
}

pub(super) fn delete(conn: &Connection, id: &str) -> Result<()> {
    let mut q = conn.prepare("SELECT m.excerpt_id FROM virtual_excerpt_members m JOIN virtual_excerpt_members origin
        ON m.group_id=origin.group_id AND m.study_set_id=origin.study_set_id WHERE origin.excerpt_id=?1")?;
    let ids = q.query_map([id], |r| r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    for member in ids { if member != id { delete_one(conn,&member)?; } }
    delete_one(conn,id)
}

fn delete_one(conn: &Connection, id: &str) -> Result<()> {
    let raw: Option<String> = conn.query_row("SELECT payload_json FROM excerpts WHERE id=?1", [id], |r| r.get(0)).optional()?;
    let Some(raw) = raw else { return Ok(()); };
    let ex: Excerpt = serde_json::from_str(&raw)?;
    if let Some((rev, mut wb)) = read_workbook(conn, &ex.study_set_id)? {
        let mut changed = false;
        for sheet in &mut wb.sheets {
            let mut nodes = Vec::new();
            {
                let mut stack = vec![&sheet.root];
                stack.extend(&sheet.floating);
                while let Some(topic) = stack.pop() {
                    nodes.push(topic.id.clone());
                    stack.extend(&topic.children);
                }
            }
            let root_id = sheet.root.id.clone();
            for tid in nodes {
                let Some(topic) = sheet.find_mut(&tid) else { continue; };
                let primary = topic.excerpt_id() == Some(id);
                if remove_source(topic, id) {
                    changed = true;
                    if primary && tid != root_id && topic.children.is_empty() && topic.excerpt_id().is_none() {
                        sheet.remove_topic(&tid);
                    } else {
                        let mut promoted: Option<Excerpt> = None;
                        if primary {
                            if let Some(next_id) = topic.excerpt_id().map(str::to_owned) {
                                let raw: Option<String> = conn.query_row("SELECT payload_json FROM excerpts WHERE id=?1 AND study_set_id=?2",
                                    params![next_id, ex.study_set_id], |r| r.get(0)).optional()?;
                                if let Some(raw) = raw {
                                    let next: Excerpt = serde_json::from_str(&raw)?;
                                    topic.set_source_metadata(Some(&next.id),Some(&next.document_id),Some(next.page_index),Some(next.color_index));
                                    promoted = Some(next);
                                }
                            }
                        }
                        // Keep rich nodeDetails synchronized with mindmap_nodes so later
                        // card edits/deletions never hit RowConflict on stale source fields.
                        if let Some(details) = topic.extras.get_mut("aexus.margin.nodeDetails").and_then(Value::as_object_mut) {
                            let mut merged = details.get("mergedExcerptIDs")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            merged.retain(|v| v.as_str() != Some(id));
                            if primary {
                                if let Some(next) = promoted.as_ref() {
                                    merged.retain(|v| v.as_str() != Some(next.id.as_str()));
                                    details.insert("excerptID".into(), Value::String(next.id.clone()));
                                    details.insert("documentID".into(), Value::String(next.document_id.clone()));
                                    details.insert("pageIndex".into(), Value::from(next.page_index));
                                    details.insert(
                                        "highlightRect".into(),
                                        next.rects.first().and_then(|r| serde_json::to_value(r).ok()).unwrap_or(Value::Null),
                                    );
                                } else {
                                    details.insert("excerptID".into(), Value::Null);
                                }
                            }
                            details.insert("mergedExcerptIDs".into(), Value::Array(merged));
                        }
                    }
                }
            }
        }
        if changed { write_workbook(conn, &ex.study_set_id, &wb, Some(rev))?; }
    }
    conn.execute("UPDATE pdf_extended_notes SET revision=revision+1, payload_json=json_set(payload_json,'$.sourceExcerptID',NULL,'$.revision',revision+1)
                  WHERE json_extract(payload_json,'$.sourceExcerptID')=?1",[id])?;
    conn.execute("UPDATE flashcards SET payload_json=json_set(payload_json,'$.sourceExcerptID',NULL)
                  WHERE study_set_id=?1 AND json_extract(payload_json,'$.sourceExcerptID')=?2",params![ex.study_set_id,id])?;
    // Keep the legacy projection readable for native consumers after removing a merged source.
    let mut q = conn.prepare("SELECT id,payload_json FROM mindmap_nodes WHERE study_set_id=?1 AND
        (json_extract(payload_json,'$.excerptID')=?2 OR EXISTS (SELECT 1 FROM json_each(payload_json,'$.mergedExcerptIDs') WHERE value=?2))")?;
    let nodes = q.query_map(params![ex.study_set_id,id], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    for (node_id,raw) in nodes {
        let mut node: Value = serde_json::from_str(&raw)?;
        let was_primary = node["excerptID"].as_str()==Some(id);
        let mut merged = node["mergedExcerptIDs"].as_array().cloned().unwrap_or_default();
        merged.retain(|v| v.as_str()!=Some(id));
        if was_primary {
            node["excerptID"] = Value::Null;
            for i in 0..merged.len() {
                let Some(eid) = merged[i].as_str() else { continue; };
                let data: Option<String> = conn.query_row("SELECT payload_json FROM excerpts WHERE id=?1 AND study_set_id=?2",params![eid,ex.study_set_id],|r|r.get(0)).optional()?;
                if let Some(data) = data {
                    let other: Value = serde_json::from_str(&data)?;
                    node["documentID"] = other["documentID"].clone();
                    node["pageIndex"] = other["pageIndex"].clone();
                    node["highlightRect"] = other["rects"].get(0).cloned().unwrap_or(Value::Null);
                    conn.execute("UPDATE excerpts SET payload_json=json_set(payload_json,'$.linkedNodeID',?1) WHERE id=?2",params![node_id,eid])?;
                    node["excerptID"] = merged.remove(i);
                    break;
                }
            }
        }
        node["mergedExcerptIDs"] = Value::Array(merged);
        conn.execute("UPDATE mindmap_nodes SET payload_json=?1 WHERE id=?2",params![node.to_string(),node_id])?;
    }
    conn.execute("DELETE FROM virtual_excerpt_members WHERE excerpt_id=?1", [id])?;
    conn.execute("DELETE FROM excerpts WHERE id=?1", [id])?;
    conn.execute("DELETE FROM native_geometry WHERE table_name='excerpts' AND row_id=?1", [id])?;
    rows::clear_excerpt(conn, id)?;
    Ok(())
}

pub(super) fn edit(conn: &Connection, next: &Excerpt, expected: Option<&Excerpt>, stamp: Option<f64>) -> Result<Excerpt> {
    let raw: String = conn.query_row("SELECT payload_json FROM excerpts WHERE id=?1", [&next.id], |r| r.get(0))?;
    let old: Excerpt = serde_json::from_str(&raw)?;
    anyhow::ensure!(expected.is_none_or(|prior| prior == &old) && stamp.is_none_or(|time| time == old.updated_at), "摘录已被其他操作修改，请刷新后重试");
    let mut next = next.clone();
    next.updated_at = now_millis().max(old.updated_at + 1.0);
    anyhow::ensure!(old.document_id == next.document_id && old.study_set_id == next.study_set_id, "摘录归属发生变化");
    anyhow::ensure!((0..16).contains(&next.color_index), "摘录颜色超出范围");
    if let (Some(tid),Some((rev, mut wb))) = (old.linked_node_id.as_deref(), read_workbook(conn,&next.study_set_id)?) {
        let target = wb.sheets.iter_mut().find_map(|sheet| sheet.find_mut(tid));
        if let Some(topic) = target {
            let mut changed = false;
            if old.color_index != next.color_index {
                let colors = crate::tokens::highlight_palette();
                topic.style.fill = Some(colors[next.color_index as usize].card_header.into());
                topic.set_source_metadata(None,None,None,Some(next.color_index));
                conn.execute("UPDATE flashcards SET payload_json=json_set(payload_json,'$.colorIndex',?1)
                    WHERE study_set_id=?2 AND (json_extract(payload_json,'$.sourceExcerptID')=?3 OR json_extract(payload_json,'$.sourceNodeID')=?4)",
                    params![next.color_index,next.study_set_id,next.id,tid])?;
                changed = true;
            }
            if old.text != next.text || old.cloze_spans != next.cloze_spans {
                let former = old.effective_cloze_markup();
                // Handwritten topic notes must survive edits to an attached excerpt.
                if topic.notes == old.text || topic.notes == former {
                    topic.notes = next.effective_cloze_markup();
                    changed = true;
                }
            }
            if changed { write_workbook(conn,&next.study_set_id,&wb,Some(rev))?; }
        }
    }
    write_excerpt(conn,&next)?;
    Ok(next)
}
