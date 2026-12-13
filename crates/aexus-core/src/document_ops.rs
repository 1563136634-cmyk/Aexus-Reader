//! Physical PDF page materialization with stable occurrence and note provenance.
use crate::models::{
    now_millis, AexusDocument, CodableRect, DocumentFormat, TocItem, VirtualPdfLayout,
};
use crate::AexusDatabase;
use anyhow::{anyhow, bail, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tempfile::TempPath;

mod conversion;
pub use conversion::{convert_document, document_formats};
pub(crate) use conversion::{read_image, requires_conversion};
mod inherit;
mod organizer;
pub use organizer::{
    apply_organizer_batch, close_organizer_source, prepare_organizer_source, OrganizerBatch,
    OrganizerDestination, OrganizerError, OrganizerErrorCode, OrganizerPendingRegion,
    OrganizerRegionSource, OrganizerResult, OrganizerSelection, OrganizerSelectionKind,
    OrganizerSourceGuard, OrganizerSourceSnapshot,
};
mod outline;
pub(crate) use outline::{install_source_bookmarks,source_bookmarks,SourceBookmark};
pub mod remap;
mod retire;
mod selection;
mod sync;
pub(crate) use sync::sync_virtual_excerpt_in;

fn string<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("missing {k}"))
}
fn page_count(v: &Value) -> Result<usize> {
    let n = v["pageCount"].as_u64().context("invalid page count")?;
    ensure!(n > 0 && n <= u64::from(u16::MAX), "invalid PDF page count");
    Ok(n as usize)
}
fn new_id() -> String {
    uuid::Uuid::new_v4().to_string().to_uppercase()
}
fn lookup(c: &Connection, table: &'static str, token: &str) -> Result<Value> {
    let title = if table == "folders" { "name" } else { "title" };
    let active = if table == "folders" {
        ""
    } else {
        " AND coalesce(is_trashed,0)=0"
    };
    let mut q=c.prepare(&format!("SELECT payload_json,CASE WHEN lower(id)=lower(?1) THEN 0 WHEN {title}=?1 THEN 1 ELSE 2 END AS importance FROM {table} WHERE (substr(lower(id),1,length(?1))=lower(?1) OR {title}=?1){active} ORDER BY importance,id LIMIT 2"))?;
    let rows = q
        .query_map([token], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i32>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let (record, rank) = rows
        .first()
        .with_context(|| format!("{table} record not found: {token}"))?;
    ensure!(
        rows.get(1).is_none_or(|(_, second)| second != rank),
        "ambiguous {table} record: {token}"
    );
    Ok(serde_json::from_str(record)?)
}
fn save(c: &Connection, v: &Value) -> Result<()> {
    let d: AexusDocument = serde_json::from_value(v.clone())?;
    crate::db::write_document(c, &d)?;
    c.execute(
        "UPDATE documents SET payload_json=? WHERE id=?",
        params![v.to_string(), d.id],
    )?;
    Ok(())
}
fn snapshot(paths: &HashMap<String, PathBuf>) -> Result<Value> {
    let mut versions = serde_json::Map::new();
    for (k, path) in paths {
        let m = std::fs::metadata(path)?;
        ensure!(m.is_file(), "not a source PDF");
        let nanos = m
            .modified()?
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos();
        #[cfg(unix)]
        let key = {
            use std::os::unix::fs::MetadataExt;
            format!("{}:{}", m.dev(), m.ino())
        };
        #[cfg(not(unix))]
        let key = String::new();
        versions.insert(
            k.clone(),
            json!(format!("{}|{}|{}|{}", path.display(), key, m.len(), nanos)),
        );
    }
    Ok(Value::Object(versions))
}
fn scope_attach(c: &Connection, scope: &str, id: &str) -> Result<()> {
    if scope.is_empty() {
        return Ok(());
    }
    let mut study = lookup(c, "study_sets", scope)?;
    let docs = study["documentIDs"]
        .as_array_mut()
        .context("invalid study document list")?;
    if !docs.iter().any(|d| d == id) {
        docs.push(json!(id));
        let stamp = now_millis();
        study["updatedAt"] = json!(stamp);
        c.execute(
            "UPDATE study_sets SET payload_json=?1,updated_at=?2 WHERE id=?3",
            params![study.to_string(), stamp, scope],
        )?;
    }
    Ok(())
}
fn base_pages(id: &str, count: usize) -> Vec<Value> {
    (0..count)
        .map(|p| json!({"id":new_id(),"documentID":id,"pageIndex":p,"sourceExcerptIds":[]}))
        .collect()
}
fn list_info(c: &Connection, doc: &Value, scope: &str) -> Result<Vec<Value>> {
    let id = string(doc, "id")?;
    let layout = doc.pointer("/virtualPDF/pages").and_then(Value::as_array);
    let count = page_count(doc)?;
    if let Some(p) = layout {
        ensure!(p.len() == count, "stale virtual layout");
    }
    let mut result = vec![];
    for i in 0..count {
        let page = layout.and_then(|v| v.get(i));
        let eligible = if let Some(p) = page {
            p["documentID"] != id
                && (p["sourceSelection"].is_null() || p["recoveredSourceNotes"] == true)
                && (scope.is_empty()
                    || lookup(c, "study_sets", scope)?["documentIDs"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|x| x == id))
                && !inherit::missing(c, p, id, scope)?.is_empty()
        } else {
            false
        };
        result.push(json!({"pageIndex":i,"occurrenceID":page.map(|p|&p["id"]),"sourceDocumentID":page.map(|p|&p["documentID"]).unwrap_or(&doc["id"]),
            "sourcePageIndex":page.and_then(|p|p["pageIndex"].as_u64()).unwrap_or(i as u64),"sourceSelection":page.map(|p|&p["sourceSelection"]),
            "sourceOccurrenceID":page.map(|p|&p["sourceOccurrenceID"]),"canInheritSourceNotes":eligible}));
    }
    Ok(result)
}
fn handle(
    c: &Connection,
    managed: &Path,
    action: &str,
    target: Option<&str>,
    o: &Value,
    prepared_pages: Option<Vec<Value>>,
    published: &mut Option<TempPath>,
) -> Result<Value> {
    ensure!(o.is_object(), "expected options object");
    selection::reject_region_source(o)?;
    let scope = if let Some(s) = o["studyset"].as_str() {
        string(&lookup(c, "study_sets", s)?, "id")?.to_owned()
    } else {
        String::new()
    };
    let creating = action == "create";
    let mut doc = if creating {
        ensure!(target.is_none(), "create does not take a target");
        let title = o["title"].as_str().unwrap_or("").trim();
        let mut d = AexusDocument::new(
            if title.is_empty() {
                "重组文档"
            } else {
                title
            },
            "",
            DocumentFormat::Pdf,
            1,
            0,
        );
        if let Some(folder) = o["folder"].as_str() {
            d.folder_id = Some(string(&lookup(c, "folders", folder)?, "id")?.into());
        }
        serde_json::to_value(d)?
    } else {
        let d = lookup(c, "documents", target.context("missing PDF target")?)?;
        ensure!(d["format"] == "pdf", "document is not a PDF");
        d
    };
    let id = string(&doc, "id")?.to_owned();
    let old = doc
        .pointer("/virtualPDF/pages")
        .and_then(Value::as_array)
        .cloned();
    if matches!(action, "list" | "source") {
        let mut items = list_info(c, &doc, &scope)?;
        if action == "list" {
            return Ok(json!(items));
        }
        let i = if let Some(v) = o["occurrence"].as_str() {
            ensure!(o["page"].is_null(), "choose occurrence or page");
            selection::occurrence(old.as_deref().context("no occurrences")?, v)?
        } else {
            ensure!(!o["page"].is_null(), "provide a page");
            selection::indices(o, items.len())?[0]
        };
        return Ok(items.remove(i));
    }
    if !o["ifOrder"].is_null() {
        let expected = selection::tokens(&o["ifOrder"], true)?;
        let orig = old
            .as_deref()
            .context("document has no occurrence layout")?;
        ensure!(
            expected.len() == orig.len()
                && orig
                    .iter()
                    .zip(&expected)
                    .all(|(p, id)| p["id"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(id))),
            "virtual page order changed"
        );
    }
    let mut layout = doc["virtualPDF"].clone();
    if !layout.is_object() {
        layout = json!({});
    }
    let prior = match &old {
        Some(layout) => layout.clone(),
        None if creating => Vec::new(),
        None => base_pages(&id, page_count(&doc)?),
    };
    let mut pages = prior.clone();
    match action {
        "create" | "append" => {
            if !creating && old.is_none() {
                layout["basePDFPath"] = doc["filePath"].clone();
            }
            pages.extend(match prepared_pages {
                Some(verified) => verified,
                None => selection::input(c, o, &scope)?,
            });
        }
        "edit" | "replacePages" => {
            ensure!(
                old.is_some()
                    && o["ifOrder"]
                        .as_array()
                        .is_some_and(|a| a.iter().all(Value::is_string)),
                "edit requires the complete current occurrence ID order"
            );
            pages = selection::edit(c, &o["entries"], &prior)?;
        }
        "refresh" => {
            if old.is_none() {
                return Ok(doc);
            }
        }
        "remove" | "reorder" => {
            ensure!(old.is_some(), "document has no virtual layout");
            if action == "remove" {
                let removed: HashSet<_> = selection::selected(o, &pages)?.into_iter().collect();
                pages = pages
                    .into_iter()
                    .enumerate()
                    .filter(|(i, _)| !removed.contains(i))
                    .map(|(_, p)| p)
                    .collect();
            } else {
                let order = selection::tokens(&o["order"], true)?;
                ensure!(
                    order.len() == pages.len(),
                    "order must contain each occurrence"
                );
                pages = order
                    .iter()
                    .map(|t| Ok(prior[selection::occurrence(&prior, t)?].clone()))
                    .collect::<Result<_>>()?;
            }
        }
        "inherit" => {
            ensure!(old.is_some(), "document has no virtual layout");
            let picked = selection::selected(o, &pages)?;
            if !scope.is_empty() {
                ensure!(
                    lookup(c, "study_sets", &scope)?["documentIDs"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|x| x == id.as_str()),
                    "study does not own target"
                );
            }
            let regions = selection::rects(&o["rect"])?;
            let ex = selection::tokens(&o["excerpt"], true)?;
            let kind = o["kind"]
                .as_str()
                .unwrap_or(if regions.is_empty() && ex.is_empty() {
                    "contents"
                } else {
                    "selection"
                });
            ensure!(
                kind == "selection" || (kind == "contents" && regions.is_empty() && ex.is_empty()),
                "invalid recovery policy"
            );
            let mut ids = vec![];
            for prefix in ex {
                let mut matches = HashSet::new();
                for &i in &picked {
                    let mut q=c.prepare("SELECT id FROM excerpts WHERE document_id=?1 AND page_index=?2 AND study_set_id=?3 AND substr(lower(id),1,length(?4))=lower(?4)")?;
                    let rows = q.query_map(
                        params![
                            string(&pages[i], "documentID")?,
                            pages[i]["pageIndex"].as_i64(),
                            scope,
                            prefix
                        ],
                        |r| r.get::<_, String>(0),
                    )?;
                    for row in rows {
                        matches.insert(row?);
                    }
                }
                ensure!(matches.len() == 1, "unknown or ambiguous excerpt {prefix}");
                ids.extend(matches);
            }
            ids.sort();
            ids.dedup();
            for i in picked {
                let p = &mut pages[i];
                ensure!(
                    p["documentID"] != id
                        && (p["sourceSelection"].is_null() || p["recoveredSourceNotes"] == true),
                    "select legacy occurrences only"
                );
                let s = json!({"documentID":p["documentID"],"firstPage":p["pageIndex"],"lastPage":p["pageIndex"],"kind":kind,"rects":regions,"excerptIDs":ids});
                ensure!(
                    p["sourceSelection"].is_null() || p["sourceSelection"] == s,
                    "recovery policy changed"
                );
                p["sourceSelection"] = s;
                p["recoveredSourceNotes"] = json!(true);
                inherit::copy(c, &mut doc, i, p, &scope, false, true)?;
            }
            layout["pages"] = json!(pages);
            if doc["virtualPDF"] != layout {
                doc["virtualPDF"] = layout;
                doc["updatedAt"] = json!(now_millis());
                save(c, &doc)?;
            }
            return Ok(doc);
        }
        _ => bail!("unknown reorganization action: {action}"),
    }
    ensure!(
        !pages.is_empty() && pages.len() <= u16::MAX as usize,
        "keep at least one PDF page"
    );
    let mut positions = HashMap::new();
    for (i, p) in pages.iter().enumerate() {
        ensure!(
            positions.insert(string(p, "id")?.to_owned(), i).is_none(),
            "duplicate occurrence"
        );
    }
    if matches!(action, "remove" | "reorder" | "edit" | "replacePages") && prior == pages {
        return Ok(doc);
    }
    let mut paths = HashMap::new();
    for pg in &pages {
        let k = string(pg, "documentID")?;
        if paths.contains_key(k) {
            continue;
        }
        let src = if k == id {
            doc.clone()
        } else {
            lookup(c, "documents", k)?
        };
        ensure!(src["format"] == "pdf", "physical PDF unavailable");
        let path = if k == id {
            string(&layout, "basePDFPath")?
        } else if !src["virtualPDF"].is_null() {
            string(&src["virtualPDF"], "basePDFPath")?
        } else {
            string(&src, "filePath")?
        };
        paths.insert(k.to_owned(), PathBuf::from(path));
    }
    let versions = snapshot(&paths)?;
    if action == "refresh"
        && layout["sourceVersions"] == versions
        && Path::new(string(&doc, "filePath")?).is_file()
    {
        return Ok(doc);
    }
    let inverse: Vec<_> = prior
        .iter()
        .map(|p| {
            positions
                .get(p["id"].as_str().unwrap_or(""))
                .copied()
                .unwrap_or(usize::MAX)
        })
        .collect();
    let mut ocr: HashMap<usize, String> = HashMap::new();
    for (i, &j) in inverse
        .iter()
        .enumerate()
        .filter(|(_, v)| **v != usize::MAX)
    {
        let k = string(&pages[j], "documentID")?;
        if old.is_some() && layout["sourceVersions"][k] != versions[k] {
            continue;
        }
        if let Some(s)=c.query_row("SELECT ocr_text FROM document_pages WHERE document_id=?1 AND page_index=?2 AND length(ocr_text)>0",params![id,i as i64],|r|r.get(0)).optional()?{ocr.insert(j,s);}
    }
    std::fs::create_dir_all(managed)?;
    let file = tempfile::Builder::new()
        .prefix("virtual-")
        .suffix(".pdf")
        .tempfile_in(managed)?
        .into_temp_path();
    layout["pages"] = json!(pages);
    layout["sourceVersions"] = versions.clone();
    let flat: VirtualPdfLayout = serde_json::from_value(layout.clone())?;
    let count = crate::pdf_engine::materialize_virtual_pdf(&flat, &paths, &file)?;
    ensure!(count as usize == pages.len(), "incomplete PDF");
    outline::install(c, &file, &pages)?;
    let (count, _, _, raw) = crate::pdf_engine::inspect_pdf(&file)?;
    ensure!(
        count as usize == pages.len() && snapshot(&paths)? == versions,
        "source PDF changed while publishing"
    );
    remap::anchors(c, &id, &mut doc, &inverse, pages.len())?;
    doc["filePath"] = json!(file.to_str().context("non-Unicode managed path")?);
    doc["fileSize"] = json!(std::fs::metadata(&file)?.len());
    doc["pageCount"] = json!(count);
    doc["readingProgress"] =
        json!((doc["currentPage"].as_f64().unwrap_or(0.) + 1.) / f64::from(count));
    doc["coverImagePath"] = Value::Null;
    doc["virtualPDF"] = layout;
    doc["updatedAt"] = json!(now_millis());
    save(c, &doc)?;
    scope_attach(c, &scope, &id)?;
    let retained: HashSet<_> = inverse.into_iter().filter(|&j| j != usize::MAX).collect();
    for (index, entry) in pages.iter_mut().enumerate() {
        if !retained.contains(&index) {
            inherit::copy(c, &mut doc, index, entry, &scope, creating, false)?;
        }
    }
    doc["virtualPDF"]["pages"] = json!(pages);
    save(c, &doc)?;
    c.execute("DELETE FROM document_pages WHERE document_id=?1", [&id])?;
    c.execute(
        "DELETE FROM aexus_fts WHERE document_id=?1
         AND (entity_kind='documentPage'
           OR (entity_kind='ocrText' AND coalesce(study_set_id,'')='' AND entity_id=(document_id||'#ocr'||page_index)))",
        [&id],
    )?;
    for (i, text) in raw.into_iter().enumerate() {
        crate::db::write_page(
            c,
            &id,
            i as i32,
            string(&doc, "title")?,
            &text,
            ocr.get(&i).map(String::as_str).unwrap_or(""),
        )?;
    }
    *published = Some(file);
    Ok(doc)
}
/// Operates under one SQLite snapshot. Failed file production or metadata publication rolls back together.
pub fn reorg_document(
    db: &AexusDatabase,
    action: &str,
    target: Option<&str>,
    options: &Value,
) -> Result<Value> {
    let mut file = None;
    let dir = db.managed_documents_dir();
    let res = if matches!(action, "source" | "list") {
        db.with_conn(|c| {
            let tx = c.transaction()?;
            let v = handle(&tx, &dir, action, target, options, None, &mut file)?;
            tx.commit()?;
            Ok(v)
        })
    } else {
        db.with_transaction(|c| handle(c, &dir, action, target, options, None, &mut file))
    };
    if res.is_ok() {
        if let Some(ref mut f) = file {
            f.disable_cleanup(true);
        }
    }
    res
}
