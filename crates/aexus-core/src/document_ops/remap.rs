use super::*;
pub fn mapped(page: i64, inverse: &[usize]) -> Result<usize> {
    usize::try_from(page)
        .ok()
        .and_then(|i| inverse.get(i).copied())
        .filter(|&i| i != usize::MAX)
        .ok_or_else(|| anyhow!("stored anchor points outside the old page order: {page}"))
}

pub fn map_page(value: &mut Value, inverse: &[usize]) -> Result<()> {
    if !value.is_null() {
        *value = json!(mapped(
            value
                .as_i64()
                .ok_or_else(|| anyhow!("invalid stored page index"))?,
            inverse
        )?);
    }
    Ok(())
}

// The workbook stores both old documentID/pageIndex keys and v4 aexus-prefixed keys.
// Merged topics retain individual source objects. Only change anchors owned by this document.
pub fn move_references(value: &mut Value, doc: Option<&str>, inverse: &[usize]) -> Result<()> {
    match value {
        Value::Object(obj) => {
            let applies = |key: &str| {
                doc.is_none_or(|id| {
                    obj.get(key)
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.eq_ignore_ascii_case(id))
                })
            };
            let regular = applies("documentID");
            let prefixed = applies("aexusDocumentID");
            let source = doc.is_some() && applies("sourceDocumentID");
            let margin = doc.is_some() && applies("aexus.margin.documentID");
            for (key, change) in [
                ("pageIndex", regular),
                ("aexusPageIndex", prefixed),
                ("sourcePageIndex", source),
                ("aexus.margin.pageIndex", margin),
            ] {
                if change {
                    if let Some(page) = obj.get_mut(key) {
                        map_page(page, inverse)?;
                    }
                }
            }
            for child in obj.values_mut() {
                move_references(child, doc, inverse)?;
            }
        }
        Value::Array(items) => {
            for child in items {
                move_references(child, doc, inverse)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn move_preferences(
    conn: &Connection,
    id: &str,
    inverse: &[usize],
    remap_toc: impl Fn(&mut Value) -> Result<()>,
) -> Result<()> {
    let prefix = format!("bookmark_note.{id}.");
    let mut query = conn.prepare(
        "SELECT key,value FROM app_kv WHERE substr(key,1,length(?1))=?1 OR key IN (?2,?3)",
    )?;
    let rows = query
        .query_map(
            params![
                prefix,
                format!("custom_toc.{id}"),
                format!("virtual_toc.v1.{id}")
            ],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut notes = Vec::new();
    for (key, payload) in rows {
        if let Some(index) = key.strip_prefix(&prefix) {
            let previous = index.parse::<i64>()?;
            let next = mapped(previous, inverse)?;
            if next as i64 != previous {
                conn.execute("DELETE FROM app_kv WHERE key=?1", [&key])?;
                notes.push((format!("{prefix}{next}"), payload));
            }
        } else {
            let mut items: Value = serde_json::from_str(&payload)?;
            remap_toc(&mut items)?;
            if serde_json::from_str::<Value>(&payload)? != items {
                conn.execute(
                    "UPDATE app_kv SET value=?2 WHERE key=?1",
                    params![key, items.to_string()],
                )?;
            }
        }
    }
    for (key, text) in notes {
        conn.execute(
            "INSERT INTO app_kv(key,value) VALUES(?1,?2)",
            params![key, text],
        )?;
    }
    Ok(())
}

fn move_graph(conn: &Connection, id: &str, inverse: &[usize]) -> Result<()> {
    for (table, key) in [
        ("study_mind_maps", "study_set_id"),
        ("mindmap_nodes", "id"),
        ("flashcards", "id"),
    ] {
        // instr filters candidates without interpreting user text as a SQL pattern.
        let mut query = conn.prepare(&format!(
            "SELECT {key},payload_json FROM {table} WHERE instr(lower(payload_json),lower(?1))>0"
        ))?;
        let rows = query.query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut updates = Vec::new();
        for row in rows {
            let (key, payload) = row?;
            let before: Value = serde_json::from_str(&payload)?;
            let mut after = before.clone();
            move_references(&mut after, Some(id), inverse)?;
            if before != after {
                updates.push((key, after));
            }
        }
        drop(query);
        let revision = if table == "study_mind_maps" {
            ", revision=revision+1"
        } else {
            ""
        };
        for (row, after) in updates {
            conn.execute(
                &format!("UPDATE {table} SET payload_json=?2{revision} WHERE {key}=?1"),
                params![row, after.to_string()],
            )?;
        }
    }
    Ok(())
}

pub(super) fn anchors(
    c: &Connection,
    id: &str,
    doc: &mut Value,
    inverse: &[usize],
    count: usize,
) -> Result<()> {
    if inverse.iter().enumerate().all(|(i, &j)| i == j) {
        return Ok(());
    }
    c.execute_batch(
        "CREATE TEMP TABLE reorg_positions(old INTEGER PRIMARY KEY,new INTEGER NOT NULL)",
    )?;
    for (old, &new) in inverse
        .iter()
        .enumerate()
        .filter(|(_, n)| **n != usize::MAX)
    {
        c.execute(
            "INSERT INTO reorg_positions VALUES(?1,?2)",
            params![old as i64, new as i64],
        )?;
    }
    super::retire::retire(c, id, inverse)?;
    for (table, owner, col) in [
        ("excerpts", "document_id", "page_index"),
        ("page_annotations", "document_id", "page_index"),
        ("pdf_extended_notes", "document_id", "page_index"),
        ("virtual_excerpt_members", "document_id", "page_index"),
        ("virtual_excerpt_pages", "source_doc", "source_page"),
        (
            "virtual_excerpt_pages",
            "destination_doc",
            "destination_page",
        ),
    ] {
        let live = if table == "pdf_extended_notes" {
            " AND payload_json IS NOT NULL"
        } else {
            ""
        };
        let referenced:bool=c.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE {owner}=?1 AND {col} NOT IN (SELECT old FROM reorg_positions){live})"),[id],|r|r.get(0))?;
        ensure!(!referenced, "removed page owns {table} records");
        let extra=match table {
            "pdf_extended_notes"=>",payload_json=json_set(payload_json,'$.pageIndex',n.new,'$.revision',revision+1),revision=revision+1",
            "excerpts"|"page_annotations"=>",payload_json=json_set(payload_json,'$.pageIndex',n.new)",_=>""};
        c.execute(&format!("UPDATE {table} SET {col}=n.new{extra} FROM reorg_positions n WHERE {owner}=?1 AND {col}=n.old AND n.old<>n.new{live}"),[id])?;
    }
    c.execute(
        "UPDATE aexus_fts SET page_index=(SELECT new FROM reorg_positions WHERE old=CAST(aexus_fts.page_index AS INTEGER))
         WHERE document_id=?1 AND page_index IS NOT NULL
         AND entity_kind<>'documentPage'
         AND NOT (entity_kind='ocrText' AND coalesce(study_set_id,'')='' AND entity_id=(document_id||'#ocr'||page_index))",
        [id],
    )?;
    move_graph(c, id, inverse)?;
    move_preferences(c, id, inverse, |items| match items.as_array_mut() {
        Some(array) => move_toc(array, inverse),
        None => move_references(items, None, inverse),
    })?;
    if let Some(arr) = doc["bookmarks"].as_array_mut() {
        for i in arr.iter_mut() {
            map_page(i, inverse)?;
        }
        arr.sort_by_key(Value::as_i64);
    }
    if let Some(items) = doc["customToc"].as_array_mut() {
        move_toc(items, inverse)?;
    }
    if let Some(folds) = doc["pdfReadingFolds"].as_array_mut() {
        for fold in folds.iter_mut() {
            if let Some(bands) = fold["bands"].as_array_mut() {
                bands.retain_mut(|band| {
                    if let Ok(new) = mapped(band["pageIndex"].as_i64().unwrap_or(-1), inverse) {
                        band["pageIndex"] = json!(new);
                        true
                    } else {
                        false
                    }
                });
            }
        }
        folds.retain(|f| f["bands"].as_array().is_some_and(|x| !x.is_empty()));
    }
    let old = doc["currentPage"].as_i64().unwrap_or(0).max(0) as usize;
    doc["currentPage"] = json!(inverse
        .get(old)
        .copied()
        .filter(|v| *v != usize::MAX)
        .unwrap_or(old.min(count - 1)));
    c.execute_batch("DROP TABLE reorg_positions")?;
    Ok(())
}
fn move_toc(entries: &mut Vec<Value>, inverse: &[usize]) -> Result<()> {
    let mut moved = vec![];
    for mut e in entries.drain(..) {
        let mut children = e["children"]
            .as_array_mut()
            .map(std::mem::take)
            .unwrap_or_default();
        move_toc(&mut children, inverse)?;
        if let Ok(page) = mapped(e["pageIndex"].as_i64().unwrap_or(-1), inverse) {
            e["pageIndex"] = json!(page);
            e["children"] = json!(children);
            moved.push(e);
        } else {
            moved.extend(children);
        }
    }
    *entries = moved;
    Ok(())
}

/// Reorder stored graph anchors and preferences for a bijection of existing pages.
/// The caller publishes the new physical PDF and document rows in the same transaction.
pub fn reorder_references(conn: &Connection, id: &str, inverse: &[usize]) -> Result<()> {
    move_graph(conn, id, inverse)?;
    move_preferences(conn, id, inverse, |items| move_references(items, None, inverse))
}
