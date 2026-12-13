use crate::db::{read_study, rows as data_rows, snapshot_study_workbook, topic_index};
use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use std::collections::BTreeSet;

pub(in crate::db) fn update(
    conn: &Connection, table: &str, key: &str, row: Option<&Value>,
    expected: Option<&str>, studies: &mut BTreeSet<String>,
) -> Result<()> {
    let key: Value = serde_json::from_str(key)?;
    let id = key["id"].as_str().unwrap_or("");
    let payload = row.and_then(|row| row["payload_json"].as_str());
    match table {
        "documents" => {
            if let Some(title) = row.and_then(|row| row["title"].as_str()) {
                let prior: Option<Value> = expected.map(serde_json::from_str).transpose()?;
                let previous = prior.as_ref().and_then(|row| row["title"].as_str());
                if previous != Some(title) {
                    crate::db::metadata::retitle_pages(conn, id, title, previous)?;
                }
            }
        }
        "study_mind_maps" => {
            if let Some(id) = key["study_set_id"].as_str() { studies.insert(id.to_owned()); }
        }
        "mindmap_nodes" => {
            let prior: Option<Value> = expected.map(serde_json::from_str).transpose()?;
            for record in row.into_iter().chain(prior.as_ref()) {
                if let Some(id) = record["study_set_id"].as_str() { studies.insert(id.to_owned()); }
            }
        }
        "excerpts" | "flashcards" => {
            if let Some(raw) = payload {
                // Each indexer already reconciles the prior row in this transaction.
                if table == "excerpts" { data_rows::index_excerpt(conn, &serde_json::from_str(raw)?)?; }
                else { data_rows::index_card(conn, &serde_json::from_str(raw)?)?; }
            } else if table == "excerpts" {
                data_rows::clear_excerpt(conn, id)?;
            } else {
                data_rows::clear_card(conn, id)?;
            }
        }
        "document_pages" => {
            let doc = key["document_id"].as_str().context("缺少文档ID")?;
            let page = key["page_index"].as_i64().context("缺少页码")? as i32;
            let title: Option<String> = conn.query_row(
                "SELECT title FROM documents WHERE id=?1", [doc], |row| row.get(0),
            ).optional()?;
            let raw = row.and_then(|row| row["raw_text"].as_str()).unwrap_or("");
            let ocr = row.and_then(|row| row["ocr_text"].as_str()).unwrap_or("");
            data_rows::index_page(conn, doc, page, title.as_deref().unwrap_or(""), raw, ocr)?;
        }
        _ => {}
    }
    Ok(())
}

pub(in crate::db) fn rebuild_studies(conn: &Connection, studies: &BTreeSet<String>) -> Result<()> {
    for study in studies {
        if let Some(record) = read_study(conn, study)? {
            let book = snapshot_study_workbook(conn, &record)?;
            topic_index::sync(conn, study, &book)?;
        } else {
            conn.execute("DELETE FROM aexus_fts WHERE entity_kind='mindMapNode' AND study_set_id=?1", [study])?;
        }
    }
    Ok(())
}
