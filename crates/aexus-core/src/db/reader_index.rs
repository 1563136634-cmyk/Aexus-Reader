//! Stable reader search rows, captured with document validation in one snapshot.

use super::{single_payload, AexusDatabase};
use crate::models::AexusDocument;
use anyhow::{Context, Result};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedReaderPage {
    pub page_index: i32,
    pub raw_text: String,
    pub ocr_text: String,
}

impl AexusDatabase {
    pub fn get_document_search_index(&self, document_id: &str) -> Result<Vec<IndexedReaderPage>> {
        self.get_document_search_index_filtered(document_id, false)
    }

    pub fn get_document_search_index_filtered(
        &self,
        document_id: &str,
        ocr_only: bool,
    ) -> Result<Vec<IndexedReaderPage>> {
        self.with_conn(|conn| {
            let snapshot = conn.transaction()?;
            single_payload::<AexusDocument>(
                &snapshot,
                "SELECT payload_json FROM documents WHERE id=?1",
                document_id,
            )?
            .context("document not found")?;
            let pages = if ocr_only {
                let mut statement = snapshot.prepare_cached(
                    "SELECT page_index, ocr_text FROM document_pages
                     WHERE document_id=?1 AND page_index>=0 AND ocr_text<>'' ORDER BY page_index",
                )?;
                let rows = statement.query_map([document_id], |row| {
                    Ok(IndexedReaderPage {
                        page_index: row.get(0)?,
                        raw_text: String::new(),
                        ocr_text: row.get(1)?,
                    })
                })?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            } else {
                let mut statement = snapshot.prepare_cached(
                    "SELECT page_index, raw_text, ocr_text FROM document_pages
                     WHERE document_id=?1 AND page_index>=0 ORDER BY page_index",
                )?;
                let rows = statement.query_map([document_id], |row| {
                    Ok(IndexedReaderPage {
                        page_index: row.get(0)?,
                        raw_text: row.get(1)?,
                        ocr_text: row.get(2)?,
                    })
                })?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            snapshot.commit()?;
            Ok(pages)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::DocumentFormat;
    use serde_json::json;

    #[test]
    fn index_keeps_page_order_and_wire_contract_without_sentinel_rows() -> anyhow::Result<()> {
        let db = AexusDatabase::open_in_memory()?;
        let document = AexusDocument::new("Index", "/test/source.pdf", DocumentFormat::Pdf, 3, 0);
        db.upsert_document(&document)?;
        db.with_transaction(|conn| {
            for (page, raw, ocr) in [(2, "第三页", "OCR"), (-1, "sentinel", ""), (0, "第一页", "")] {
                super::super::rows::write_page(conn, &document.id, page, &document.title, raw, ocr)?;
            }
            Ok(())
        })?;
        let pages = db.get_document_search_index(&document.id)?;
        assert_eq!(
            serde_json::to_value(&pages)?,
            json!([
                {"pageIndex": 0, "rawText": "第一页", "ocrText": ""},
                {"pageIndex": 2, "rawText": "第三页", "ocrText": "OCR"}
            ]),
        );
        let error = db.get_document_search_index("missing").expect_err("missing document");
        assert_eq!(error.to_string(), "document not found");
        Ok(())
    }
}
