//! Narrow point writes with FTS5, but always check the actual key and owner.
//! Punctuation, case and diacritics can collapse to the same token sequence.
use anyhow::Result;
use rusqlite::{params, Connection};

fn entity_scope(conn: &Connection, ids: &[&str]) -> Result<(&'static str, Option<String>)> {
    // Older or imported schemas may not index entity_id. Use an exact scan for
    // unfamiliar definitions and identifiers without a guaranteed token.
    let scan = ("?1 IS NULL", None);
    if ids.iter().any(|id| id.len() > 1024 || id.contains('\0') || !id.bytes().any(|b| b.is_ascii_alphanumeric())) {
        return Ok(scan);
    }
    let indexed = conn.prepare_cached(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='aexus_fts' COLLATE NOCASE",
    )?.query_row([], |row| {
        let sql: String = row.get(0)?;
        Ok(sql.contains("USING fts5(") && sql.contains("tokenize='unicode61'")
            && sql.split(',').nth(1).is_some_and(|col| col.trim() == "entity_id"))
    })?;
    if !indexed {
        return Ok(scan);
    }
    let terms = ids.iter().map(|id| format!("entity_id:\"{}\"", id.replace('"', "\"\"")))
        .collect::<Vec<_>>().join(" OR ");
    Ok(("aexus_fts MATCH ?1", Some(terms)))
}

pub(super) fn clear_page(conn: &Connection, doc: &str, page: i32, entity: &str) -> Result<()> {
    let native_page = format!("{doc}#p{page}");
    let native_ocr = format!("{doc}#ocr{page}");
    let (scope, query) = entity_scope(conn, &[entity, &native_page, &native_ocr])?;
    // v3 generated separate page and OCR entries. Do not touch user OCR
    // excerpts, study-owned rows or unrelated rows imported with the same ID.
    conn.prepare_cached(&format!(
        "DELETE FROM aexus_fts WHERE {scope} AND document_id=?2
         AND coalesce(study_set_id,'')='' AND CAST(page_index AS TEXT)=CAST(?3 AS TEXT)
         AND ((entity_kind='documentPage' AND entity_id IN (?4,?5))
           OR (entity_kind='ocrText' AND entity_id=?6))",
    ))?.execute(params![query, doc, page, entity, native_page, native_ocr])?;
    Ok(())
}

pub(crate) fn clear_excerpt(conn: &Connection, id: &str) -> Result<()> {
    let (scope, query) = entity_scope(conn, &[id])?;
    conn.prepare_cached(&format!(
        "DELETE FROM aexus_fts WHERE {scope} AND entity_id=?2
         AND (entity_kind='excerpt' OR (entity_kind='ocrText' AND
              (coalesce(study_set_id,'')<>'' OR entity_id IS NOT (document_id||'#ocr'||page_index))))",
    ))?.execute(params![query, id])?;
    Ok(())
}

pub(in crate::db) fn clear_card(conn: &Connection, id: &str) -> Result<()> {
    let (scope, query) = entity_scope(conn, &[id])?;
    conn.prepare_cached(&format!(
        "DELETE FROM aexus_fts WHERE {scope} AND entity_kind='flashcard' AND entity_id=?2",
    ))?.execute(params![query, id])?;
    Ok(())
}

pub(in crate::db) fn index_card(conn: &Connection, card: &aexus_review::Flashcard) -> Result<()> {
    let (scope, query) = entity_scope(conn, &[&card.id])?;
    let body = format!("{} {} {}", card.front_prompt, card.back_content, card.cloze_markup);
    let tags = card.tags.join(" ");
    let doc = card.document_id.as_deref().unwrap_or("");
    let page = card.page_index.unwrap_or(0);
    let predicate = format!("{scope} AND entity_kind='flashcard' AND entity_id=?2");
    // Rating and undo usually only change scheduling. Preserve the existing
    // search row in that case, while still repairing missing or duplicate hits.
    let (count, unchanged): (i64, bool) = conn.prepare_cached(&format!(
        "SELECT count(*), count(*) FILTER (WHERE study_set_id=?3 AND document_id=?4
         AND page_index=?5 AND title=?6 AND body=?7 AND tags=?8)=1
         FROM aexus_fts WHERE {predicate}",
    ))?.query_row(
        params![query, card.id, card.study_set_id, doc, page, card.front_title, body, tags],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if count == 1 && unchanged {
        return Ok(());
    }
    if count != 0 {
        conn.prepare_cached(&format!("DELETE FROM aexus_fts WHERE {predicate}"))?
            .execute(params![query, card.id])?;
    }
    conn.prepare_cached(
        "INSERT INTO aexus_fts (entity_kind, entity_id, study_set_id, document_id, page_index, title, body, tags)
         VALUES ('flashcard', ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?.execute(params![card.id, card.study_set_id, doc, page, card.front_title, body, tags])?;
    Ok(())
}

#[cfg(test)]
mod tests;
