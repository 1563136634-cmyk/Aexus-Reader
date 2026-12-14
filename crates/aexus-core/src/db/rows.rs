use super::*;
use super::node_projection::{NodeProjection, WriteMode};

mod fts;
pub(crate) use fts::clear_excerpt;
pub(super) use fts::{clear_card, index_card};

/// Metadata updates can originate from an older window. Only the reorganization
/// transaction may publish a new physical PDF or change an existing occurrence order.
pub(super) fn write_typed_document(conn:&Connection,doc:&AexusDocument)->Result<()> {
    let previous:Option<String>=conn.query_row("SELECT payload_json FROM documents WHERE id=?",[&doc.id],|r|r.get(0)).optional()?;
    if let Some(raw)=previous{
        let previous:AexusDocument=serde_json::from_str(&raw)?;
        if let Some(old)=previous.virtual_pdf.as_ref(){
            let fresh=doc.virtual_pdf.as_ref().is_some_and(|layout|
                layout.pages.len()==old.pages.len()&&old.pages.iter().zip(&layout.pages).all(|(a,b)|
                a.id.eq_ignore_ascii_case(&b.id) && a.document_id==b.document_id && a.page_index==b.page_index));
            anyhow::ensure!(fresh&&doc.file_path==previous.file_path&&doc.page_count==previous.page_count&&doc.format==previous.format,
                "虚拟文档已重新发布；请刷新后再修改笔记或书签");
        }
    }
    write_document(conn,doc)
}

pub(crate) fn write_document(conn: &Connection, doc: &AexusDocument) -> Result<()> {
    let previous_title: Option<String> = conn.query_row("SELECT title FROM documents WHERE id=?", [&doc.id], |row| row.get(0)).optional()?;
    let json = stored_payload(conn, "documents", &doc.id, doc)?;
    conn.execute(
        "INSERT OR REPLACE INTO documents (id, folder_id, title, file_path, format, is_trashed, updated_at, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            doc.id,
            doc.folder_id,
            doc.title,
            doc.file_path,
            doc.format.as_str(),
            if doc.is_trashed { 1 } else { 0 },
            doc.updated_at,
            json
        ],
    )?;
    if let Some(previous) = previous_title.as_deref().filter(|previous| *previous != doc.title) {
        super::metadata::retitle_pages(conn, &doc.id, &doc.title, Some(previous))?;
    }
    Ok(())
}

pub(crate) fn write_page(
    conn: &Connection, document_id: &str, page_index: i32, title: &str, raw_text: &str, ocr_text: &str,
) -> Result<()> {
    write_labeled_page(conn, document_id, page_index, super::page_titles::Label::Imported(title), raw_text, ocr_text)
}

pub(super) fn write_labeled_page(
    conn: &Connection, document_id: &str, page_index: i32, label: super::page_titles::Label<'_>,
    raw_text: &str, ocr_text: &str,
) -> Result<()> {
    conn.prepare_cached(
        "INSERT OR REPLACE INTO document_pages (document_id, page_index, raw_text, ocr_text)
         VALUES (?1, ?2, ?3, ?4)",
    )?.execute(params![document_id, page_index, raw_text, ocr_text])?;
    replace_page_index(conn, document_id, page_index, label, raw_text, ocr_text)
}

pub(super) fn index_page(
    conn: &Connection, document_id: &str, page_index: i32, title: &str, raw_text: &str, ocr_text: &str,
) -> Result<()> {
    replace_page_index(conn, document_id, page_index, super::page_titles::Label::Document(title), raw_text, ocr_text)
}

fn replace_page_index(
    conn: &Connection, document_id: &str, page_index: i32, label: super::page_titles::Label<'_>,
    raw_text: &str, ocr_text: &str,
) -> Result<()> {
    let entity_id = format!("{document_id}:p{page_index}");
    fts::clear_page(conn, document_id, page_index, &entity_id)?;
    let combined = format!("{raw_text}\n{ocr_text}");
    if !combined.trim().is_empty() {
        super::page_titles::insert(conn, document_id, &entity_id, page_index, label, &combined)?;
    }
    Ok(())
}

pub(crate) fn write_study(conn: &Connection, study: &StudySet) -> Result<()> {
    let json = stored_payload(conn, "study_sets", &study.id, study)?;
    conn.execute(
        "INSERT OR REPLACE INTO study_sets (id, folder_id, title, is_trashed, updated_at, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            study.id,
            study.folder_id,
            study.title,
            if study.is_trashed { 1 } else { 0 },
            study.updated_at,
            json
        ],
    )?;
    Ok(())
}

/// Restore the archive's graph and searchable topics without applying an edit
/// to the native rows that were just restored from that same package.
pub(crate) fn restore_workbook_record(conn: &Connection, study: &str, raw: &serde_json::Value) -> Result<()> {
    let workbook: Workbook = serde_json::from_value(raw.clone())?;
    anyhow::ensure!(!workbook.sheets.is_empty(), "工作簿至少包含一张工作表");
    conn.execute(
        "INSERT INTO study_mind_maps(study_set_id,revision,payload_json) VALUES(?1,1,?2)",
        params![study, serde_json::to_string(raw)?],
    )?;
    topic_index::sync(conn, study, &workbook)
}

pub fn write_workbook(
    conn: &Connection,
    study_set_id: &str,
    workbook: &Workbook,
    expected_revision: Option<i64>,
) -> Result<i64> {
    write_graph_workbook(conn, study_set_id, workbook, expected_revision, None, None)
}

#[derive(Clone, Copy)]
pub enum GraphAnnotationEdit<'a> {
    CreateFrame(&'a str, CodableRect),
    DeleteFrame(&'a str),
    DeleteLink(&'a str),
}

/// A CLI edit can start from a projected, unmaterialized native graph. The first
/// snapshot supplies its relationship baseline without adding a synthetic revision.
pub fn write_graph_workbook(
    conn: &Connection,
    study_set_id: &str,
    workbook: &Workbook,
    expected_revision: Option<i64>,
    first_snapshot: Option<&Workbook>,
    edit: Option<GraphAnnotationEdit<'_>>,
) -> Result<i64> {
    persist_workbook(conn, study_set_id, workbook, expected_revision, first_snapshot, edit, WriteMode::Ordinary)
}

pub(super) fn write_review_workbook(
    conn: &Connection, study: &str, book: &Workbook, expected: i64,
) -> Result<i64> {
    persist_workbook(conn, study, book, Some(expected), None, None, WriteMode::Review)
}

pub(super) fn write_recorded_workbook(
    conn: &Connection, study: &str, book: &Workbook, expected: i64,
) -> Result<i64> {
    persist_workbook(conn, study, book, Some(expected), None, None, WriteMode::Recorded)
}

fn persist_workbook(
    conn: &Connection, study_set_id: &str, workbook: &Workbook, expected_revision: Option<i64>,
    first_snapshot: Option<&Workbook>, edit: Option<GraphAnnotationEdit<'_>>, mode: WriteMode,
) -> Result<i64> {
    let current: Option<i64> = conn
        .query_row(
            "SELECT revision FROM study_mind_maps WHERE study_set_id = ?1",
            params![study_set_id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(exp) = expected_revision {
        let cur = current.unwrap_or(0);
        if cur != exp {
            return Err(anyhow!(
                "revision conflict: expected {exp}, actual {cur}"
            ));
        }
    }
    anyhow::ensure!(!workbook.sheets.is_empty(), "工作簿至少包含一张工作表");
    let next_rev = current
        .unwrap_or(0)
        .checked_add(1)
        .context("工作簿版本超出范围")?;
    let previous = read_stored_workbook(conn, study_set_id)?;
    let previous_book = previous.as_ref().map(|(_, w)| w);
    let mut projection = NodeProjection::new(conn, study_set_id, mode);
    projection.index_forest(workbook);
    let mut merged = super::rich_cards::mirror::persist(&mut projection, current, previous_book, workbook)?;
    let detached = match edit { Some(GraphAnnotationEdit::DeleteLink(id)) => Some(id), _ => None };
    super::native::links::mirror(&mut projection, previous_book.or(first_snapshot), &mut merged, detached)?;
    projection.finish(&mut merged)?;
    let workbook=merged.as_ref();
    let json=serde_json::to_string(workbook)?;
    super::native::frames::mirror(conn,study_set_id,previous_book,workbook,edit)?;
    let links = source_links(workbook);
    sync_excerpt_links(conn, study_set_id, previous_book, &links)?;
    sync_card_sources(conn, study_set_id, previous_book, workbook, &links)?;
    conn.execute(
        "INSERT OR REPLACE INTO study_mind_maps (study_set_id, revision, payload_json) VALUES (?1, ?2, ?3)",
        params![study_set_id, next_rev, json],
    )?;
    topic_index::sync(conn, study_set_id, workbook)?;
    Ok(next_rev)
}

pub(crate) fn write_excerpt(conn: &Connection, excerpt: &Excerpt) -> Result<()> {
    write_excerpt_row(conn, excerpt)?;
    crate::document_ops::sync_virtual_excerpt_in(conn, excerpt)
}

pub(crate) fn write_excerpt_row(conn: &Connection, excerpt: &Excerpt) -> Result<()> {
    let json = stored_payload(conn, "excerpts", &excerpt.id, excerpt)?;
    conn.execute(
        "INSERT OR REPLACE INTO excerpts (id, study_set_id, document_id, page_index, color_index, created_at, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            excerpt.id,
            excerpt.study_set_id,
            excerpt.document_id,
            excerpt.page_index,
            excerpt.color_index,
            excerpt.created_at,
            json
        ],
    )?;
    index_excerpt(conn, excerpt)
}

pub(super) fn index_excerpt(conn: &Connection, excerpt: &Excerpt) -> Result<()> {
    clear_excerpt(conn, &excerpt.id)?;
    let body = format!(
        "{} {} {}",
        excerpt.text,
        excerpt.ocr_text.as_deref().unwrap_or(""),
        excerpt.comment_text.as_deref().unwrap_or("")
    );
    conn.execute(
        "INSERT INTO aexus_fts (entity_kind, entity_id, study_set_id, document_id, page_index, title, body, tags)
         VALUES ('excerpt', ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            excerpt.id,
            excerpt.study_set_id,
            excerpt.document_id,
            excerpt.page_index,
            excerpt.text.chars().take(60).collect::<String>(),
            body,
            excerpt.tags.join(" ")
        ],
    )?;
    Ok(())
}

pub(crate) fn write_annotation(conn: &Connection, ann: &PageAnnotation) -> Result<()> {
    let json = stored_payload(conn, "page_annotations", &ann.id, ann)?;
    conn.execute(
        "INSERT OR REPLACE INTO page_annotations (id, study_set_id, document_id, page_index, created_at, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            ann.id,
            ann.study_set_id,
            ann.document_id,
            ann.page_index,
            ann.created_at,
            json
        ],
    )?;
    Ok(())
}

pub(crate) fn write_note(conn: &Connection, note: &PdfExtendedNote) -> Result<()> {
    let prepared = super::extended_notes::prepare(conn,note)?;
    let json = stored_payload(conn, "pdf_extended_notes", &note.id, &prepared)?;
    conn.execute(
        "INSERT OR REPLACE INTO pdf_extended_notes (id, document_id, study_set_id, page_index, revision, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            note.id,
            note.document_id,
            note.study_set_id,
            note.page_index,
            note.revision,
            json
        ],
    )?;
    Ok(())
}

pub(crate) fn write_card(conn: &Connection, card: &Flashcard) -> Result<()> {
    let json = stored_payload(conn, "flashcards", &card.id, card)?;
    conn.execute(
        "INSERT OR REPLACE INTO flashcards (id, study_set_id, deck_name, due_at, state, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            card.id,
            card.study_set_id,
            card.deck_name,
            card.due_at,
            card.state.raw_value(),
            json
        ],
    )?;
    index_card(conn, card)
}

pub(crate) fn write_log(conn: &Connection, log: &ReviewLog) -> Result<()> {
    let json = stored_payload(conn, "review_logs", &log.id, log)?;
    conn.execute(
        "INSERT OR REPLACE INTO review_logs (id, card_id, study_set_id, reviewed_at, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![log.id, log.card_id, log.study_set_id, log.reviewed_at, json],
    )?;
    Ok(())
}

pub(crate) fn read_workbook(conn: &Connection, study_set_id: &str) -> Result<Option<(i64, Workbook)>> {
    let mut result=read_stored_workbook(conn,study_set_id)?;
    if let Some((revision,book))=result.as_mut(){super::rich_cards::mirror::hydrate(conn,study_set_id,*revision,book)?;}
    Ok(result)
}

/// Omit only the top-level resources map before transferring JSON to Rust.
/// Inline images and SQLite's JSON parsing still consume memory.
pub(super) fn read_text_workbook(conn: &Connection, study_set_id: &str) -> Result<Option<(i64, Workbook)>> {
    let row: Option<(i64, String)> = conn.query_row(
        "SELECT revision,json_remove(payload_json,'$.resources') FROM study_mind_maps WHERE study_set_id=?1",
        params![study_set_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?;
    let mut result = hydrate_workbook_row(conn, study_set_id, row)?;
    if let Some((revision, book)) = result.as_mut() {
        super::rich_cards::mirror::hydrate(conn, study_set_id, *revision, book)?;
    }
    Ok(result)
}

fn read_stored_workbook(conn: &Connection, study_set_id: &str) -> Result<Option<(i64, Workbook)>> {
    let row: Option<(i64, String)> = conn
        .query_row(
            "SELECT revision, payload_json FROM study_mind_maps WHERE study_set_id = ?1",
            params![study_set_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    hydrate_workbook_row(conn, study_set_id, row)
}

fn hydrate_workbook_row(
    conn: &Connection,
    study_set_id: &str,
    row: Option<(i64, String)>,
) -> Result<Option<(i64, Workbook)>> {
    match row {
        Some((rev, s)) => {
            let mut book=serde_json::from_str(&s)?;
            super::native::frames::hydrate(conn,study_set_id,&mut book)?;
            super::native::links::hydrate(conn,study_set_id,&mut book)?;
            Ok(Some((rev,book)))
        },
        None => Ok(None),
    }
}

pub(crate) fn read_study(conn: &Connection, id: &str) -> Result<Option<StudySet>> {
    single_payload(conn, "SELECT payload_json FROM study_sets WHERE id=?1", id)
}

pub(crate) fn read_card(conn: &Connection, id: &str) -> Result<Option<Flashcard>> {
    single_payload(conn, "SELECT payload_json FROM flashcards WHERE id=?1", id)
}

pub(crate) fn read_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT value FROM app_kv WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()?)
}

fn source_links(workbook: &Workbook) -> HashMap<String, Vec<String>> {
    let mut by_excerpt: HashMap<String, Vec<String>> = HashMap::new();
    for sheet in &workbook.sheets {
        let mut topics = vec![&sheet.root];
        topics.extend(&sheet.floating);
        while let Some(topic) = topics.pop() {
            for id in super::review_sync::node_source_ids(topic) {
                let targets = by_excerpt.entry(id.to_owned()).or_default();
                if !targets.contains(&topic.id) { targets.push(topic.id.clone()); }
            }
            topics.extend(topic.children.iter().rev());
        }
    }
    by_excerpt
}

fn sync_excerpt_links(conn: &Connection, study: &str, before: Option<&Workbook>, new: &HashMap<String, Vec<String>>) -> Result<()> {
    let old = before.map(source_links).unwrap_or_default();
    let ids: std::collections::BTreeSet<_> = old.keys().chain(new.keys()).collect();
    let mut lookup = conn.prepare("SELECT json_extract(payload_json,'$.linkedNodeID') FROM excerpts WHERE id=?1 AND study_set_id=?2")?;
    let mut save = conn.prepare("UPDATE excerpts SET payload_json=json_set(payload_json,'$.linkedNodeID',?1,'$.updatedAt',
        max(COALESCE(json_extract(payload_json,'$.updatedAt'),0)+1,?4)) WHERE id=?2 AND study_set_id=?3")?;
    let mut remove = conn.prepare("DELETE FROM excerpts WHERE id=?1 AND study_set_id=?2")?;
    for id in ids {
        if old.get(id) == new.get(id) { continue; }
        let Some(current) = lookup.query_row(params![id, study], |r| r.get::<_, Option<String>>(0)).optional()? else { continue; };
        let targets = new.get(id);
        if targets.is_none() && old.contains_key(id) {
            // Bidirectional sync: deleting the last mind map node owning this excerpt
            // removes the excerpt from the study document too. Because `excerpts` is in
            // `graph_history::capture::TABLES`, Undo/Redo cleanly restores/re-deletes both.
            remove.execute(params![id, study])?;
            clear_excerpt(conn, id)?;
            continue;
        }
        // Copies can still carry foreign source IDs. Prefer the live owner when it survives.
        let next = targets.and_then(|nodes| current.as_ref().filter(|old| nodes.contains(old)).or_else(|| nodes.first()));
        if next != current.as_ref() {
            save.execute(params![next, id, study, now_millis()])?;
        }
    }
    Ok(())
}

fn topic_aliases(workbook: &Workbook) -> HashMap<String, String> {
    let mut aliases = HashMap::new();
    for sheet in &workbook.sheets {
        let mut pending = vec![&sheet.root];
        pending.extend(&sheet.floating);
        while let Some(topic) = pending.pop() {
            aliases.insert(topic.id.clone(), topic.id.clone());
            for alias in [topic.foreign_id.as_deref(),topic.extras.get("aexus.margin.legacyNodeID").and_then(|v| v.as_str())].into_iter().flatten() {
                aliases.entry(alias.into()).or_insert_with(|| topic.id.clone());
            }
            for merged in topic.extras.get("aexusMergedTopics").and_then(|v| v.as_array()).into_iter().flatten() {
                for field in [merged.get("id"),merged.get("foreignID"),merged.pointer("/extras/aexus.margin.legacyNodeID")].into_iter().flatten() {
                    if let Some(id) = field.as_str() { aliases.entry(id.into()).or_insert_with(|| topic.id.clone()); }
                }
            }
            pending.extend(&topic.children);
        }
    }
    aliases
}

fn sync_card_sources(conn: &Connection, study: &str, previous: Option<&Workbook>, book: &Workbook, links: &HashMap<String, Vec<String>>) -> Result<()> {
    let old = previous.map(topic_aliases).unwrap_or_default();
    let owners = topic_aliases(book);
    let mut q = conn.prepare("SELECT c.id,json_extract(c.payload_json,'$.sourceNodeID'),json_extract(c.payload_json,'$.sourceExcerptID'),o.original_node_id
        FROM flashcards c LEFT JOIN card_link_origins o ON o.card_id=c.id AND o.study_set_id=c.study_set_id WHERE c.study_set_id=?1")?;
    let rows = q.query_map([study], |r| Ok((r.get::<_,String>(0)?, r.get::<_,Option<String>>(1)?, r.get::<_,Option<String>>(2)?, r.get::<_,Option<String>>(3)?)))?;
    for row in rows {
        let (id, current, excerpt, origin) = row?;
        let original = origin.as_ref().or(current.as_ref());
        let by_excerpt = excerpt.as_ref().and_then(|id| links.get(id)).and_then(|nodes|
            current.as_ref().filter(|c| nodes.contains(c)).or_else(|| nodes.first()));
        let by_node = original.and_then(|tid| owners.get(tid));
        let next = by_excerpt.or(by_node);
        if next == current.as_ref() { continue; }
        if next.is_none() && !current.as_ref().is_some_and(|id| old.contains_key(id)) { continue; }
        if let Some(original) = original {
            conn.execute("INSERT OR IGNORE INTO card_link_origins(card_id,study_set_id,original_node_id) VALUES (?1,?2,?3)",params![id,study,original])?;
        }
        conn.execute("UPDATE flashcards SET payload_json=json_set(payload_json,'$.sourceNodeID',?1) WHERE id=?2 AND study_set_id=?3",params![next,id,study])?;
    }
    Ok(())
}

fn stored_payload<T: serde::Serialize>(conn: &Connection, table: &'static str, id: &str, record: &T) -> Result<String> {
    let old: Option<String> = conn.query_row(&format!("SELECT payload_json FROM {table} WHERE id=?1"), [id], |r| r.get::<_,Option<String>>(0)).optional()?.flatten();
    let mut next = serde_json::to_value(record)?;
    let old=old.as_deref().map(serde_json::from_str::<serde_json::Value>).transpose()?;
    if table=="documents"{
        validate_virtual_occurrences(old.as_ref().unwrap_or(&serde_json::Value::Null),&next)?;
    }
    if let Some(old)=old.as_ref(){
        if matches!(table,"excerpts"|"page_annotations")
            && next.get("textGeometryAnchor").is_none() && old.get("textGeometryAnchor").is_some()
            && ["documentID","pageIndex","kind","points","rect","rects"].iter().any(|key|old.get(*key)!=next.get(*key)) {
            // A legacy writer changed the geometry without supplying a replacement text anchor.
            next["textGeometryAnchor"]=serde_json::Value::Null;
        }
        retain_extension_fields(old,&mut next);
    }
    if table == "study_sets" { super::prune_unmounted_pairs(&mut next); }
    if matches!(table, "excerpts" | "page_annotations") {
        super::attached_notebooks::update_anchor(conn, &mut next)?;
    }
    if matches!(table, "documents" | "study_sets" | "excerpts") {
        crate::models::native_reader_fields(&mut next);
    }
    Ok(serde_json::to_string(&next)?)
}

fn record_id(id:&str)->std::borrow::Cow<'_,str>{
    // Swift UUIDs are commonly uppercase. App-defined identifiers stay case-sensitive.
    match uuid::Uuid::parse_str(id){
        Ok(uuid)=>std::borrow::Cow::Owned(uuid.hyphenated().to_string()),
        Err(_)=>std::borrow::Cow::Borrowed(id),
    }
}
fn validate_virtual_occurrences(old:&serde_json::Value,new:&serde_json::Value)->Result<()> {
    let Some(incoming)=new.pointer("/virtualPDF/pages").and_then(serde_json::Value::as_array)else{return Ok(())};
    let mut existing=HashMap::new();
    for page in old.pointer("/virtualPDF/pages").and_then(serde_json::Value::as_array).into_iter().flatten(){
        let id=page["id"].as_str().context("虚拟页缺少 occurrence ID")?;
        anyhow::ensure!(existing.insert(record_id(id),page).is_none(),"已存虚拟页标识重复");
    }
    let mut seen=std::collections::HashSet::new();
    for page in incoming{
        let id=record_id(page["id"].as_str().context("虚拟页缺少 occurrence ID")?);
        anyhow::ensure!(seen.insert(id.clone()),"虚拟页标识重复");
        if let Some(previous)=existing.get(&id){
            anyhow::ensure!(page["documentID"]==previous["documentID"]&&page["pageIndex"]==previous["pageIndex"],
                "同一虚拟 occurrence 不可替换其物理原页");
        }
    }
    Ok(())
}
pub(super) fn retain_extension_fields(previous: &serde_json::Value, next: &mut serde_json::Value) {
    use serde_json::Value;
    match (previous,next) {
        (Value::Object(old),Value::Object(new)) => {
            for (key, value) in old {
                if let Some(current) = new.get_mut(key) {
                    retain_extension_fields(value, current);
                } else {
                    // Preserve native fields beyond the v4 editing schema; omit historical
                    // aliases where the canonical key was already emitted by Serde.
                    let canonical = match key.as_str() {
                        "autoOCR" => "autoOcr", "startMilliseconds" => "startMs",
                        "endMilliseconds" => "endMs", "displayMode" => "mode", _ => "",
                    };
                    if canonical.is_empty() || !new.contains_key(canonical) {
                        new.insert(key.clone(), value.clone());
                    }
                }
            }
        }
        (Value::Array(old),Value::Array(new)) => {
            let by_id: HashMap<_,_> = old.iter().filter_map(|v| Some((record_id(v.get("id")?.as_str()?),v))).collect();
            for (index,item) in new.iter_mut().enumerate() {
                if let Some(id) = item.get("id").and_then(Value::as_str) {
                    if let Some(previous)=by_id.get(&record_id(id)){
                        retain_extension_fields(previous,item);
                    }
                } else if let Some(previous)=old.get(index).filter(|p|p.get("id").is_none()) {
                    // Swift geometry arrays have no IDs. Retain extra point attributes on unchanged paths.
                    if (item.is_array() && previous.is_array()) || (item.get("x").is_some() && item.get("y").is_some()
                        && item.get("x")==previous.get("x") && item.get("y")==previous.get("y")) {
                        retain_extension_fields(previous,item);
                    }
                }
            }
        }
        _ => {}
    }
}
