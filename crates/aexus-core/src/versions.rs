mod media;
mod native;
mod study;
#[cfg(test)]
mod review_tests;

use media::{capture_media, restore_media, MediaObject};
use crate::db::AexusDatabase;
use crate::models::{
    now_millis, Excerpt, NotebookVersionInfo, PageAnnotation, PdfExtendedNote, StudySet,
};
use aexus_mind::Workbook;
use aexus_review::Flashcard;
use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StudyVersionSnapshot {
    study_set: StudySet,
    workbook: Option<Workbook>,
    excerpts: Vec<Excerpt>,
    annotations: Vec<PageAnnotation>,
    extended_notes: Vec<PdfExtendedNote>,
    flashcards: Vec<Flashcard>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionPreviewDiff {
    pub version_id: String,
    pub current_digest: String,
    pub target_digest: String,
    #[serde(default)]
    pub missing_study: bool,
    #[serde(default)]
    pub missing_document: bool,
    pub excerpt_delta: i64,
    pub flashcard_delta: i64,
    pub workbook_changed: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionStorageStats {
    pub version_count: usize,
    pub unique_object_count: usize,
    pub deduped_bytes: usize,
}

const STUDY_TABLES: &[&str] = &[
    "study_sets",
    "study_mind_maps",
    "excerpts",
    "page_annotations",
    "pdf_extended_notes",
    "virtual_excerpt_pages",
    "virtual_excerpt_members",
    "mindmap_nodes",
    "mindmap_frames",
    "cross_links",
    "flashcards",
    "review_logs",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
enum Cell {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl Cell {
    fn from_sql(value: ValueRef<'_>) -> Result<Self> {
        Ok(match value {
            ValueRef::Null => Self::Null,
            ValueRef::Integer(v) => Self::Integer(v),
            ValueRef::Real(v) if v.is_finite() => Self::Real(v),
            ValueRef::Real(_) => return Err(anyhow!("快照包含无法表示的非有限数值")),
            ValueRef::Text(v) => Self::Text(std::str::from_utf8(v)?.to_owned()),
            ValueRef::Blob(v) => Self::Blob(v.to_vec()),
        })
    }

    fn as_sql(&self) -> Value {
        match self {
            Self::Null => Value::Null,
            Self::Integer(v) => Value::Integer(*v),
            Self::Real(v) => Value::Real(*v),
            Self::Text(v) => Value::Text(v.clone()),
            Self::Blob(v) => Value::Blob(v.clone()),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
struct TableImage {
    columns: Vec<String>,
    rows: Vec<Vec<Cell>>,
}

#[derive(Debug, Serialize, Deserialize)]
struct DatabaseImage {
    format: u8,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    study_sources: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    native_pending: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cover: Option<String>,
    owner: String,
    tables: BTreeMap<String, TableImage>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    media: BTreeMap<String, MediaObject>,
}

fn table_name<'a>(conn: &Connection, name: &'a str) -> Result<&'a str> {
    if name != "search_index" {
        anyhow::ensure!(STUDY_TABLES.contains(&name), "不支持的版本数据表 {name}");
        return Ok(name);
    }
    for table in ["aexus_fts", "margin_fts"] {
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=?1)",
            [table],
            |r| r.get(0),
        )?;
        if exists {
            return Ok(table);
        }
    }
    Err(anyhow!("找不到全文索引表"))
}

fn scope(name: &str) -> &str {
    if name == "study_sets" {
        "id"
    } else {
        "study_set_id"
    }
}

fn names() -> impl Iterator<Item = &'static str> {
    STUDY_TABLES
        .iter()
        .copied()
        .chain(std::iter::once("search_index"))
}

fn capture(conn: &Connection, owner: &str) -> Result<DatabaseImage> {
    let mut tables = BTreeMap::new();
    for name in names() {
        let table = table_name(conn, name)?;
        let key = scope(name);
        let active = if name == "pdf_extended_notes" { " AND payload_json IS NOT NULL" } else { "" };
        let mut stmt = conn.prepare(&format!("SELECT * FROM {table} WHERE {key}=?{active} ORDER BY rowid"))?;
        let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let mut cursor = stmt.query([owner])?;
        let mut rows = Vec::new();
        while let Some(row) = cursor.next()? {
            let mut cells = Vec::with_capacity(columns.len());
            for (i, column) in columns.iter().enumerate() {
                // Revision is a live compare-and-swap token, independent of notebook contents.
                let cell = if matches!(name, "study_mind_maps" | "pdf_extended_notes") && column == "revision" {
                    Cell::Integer(1)
                } else if name == "pdf_extended_notes" && column == "payload_json" {
                    let mut note: serde_json::Value = serde_json::from_str(row.get_ref(i)?.as_str()?)?;
                    note["revision"] = 1.into();
                    Cell::Text(serde_json::to_string(&note)?)
                } else {
                    Cell::from_sql(row.get_ref(i)?)?
                };
                cells.push(cell);
            }
            rows.push(cells);
        }
        let mut table = TableImage { columns, rows };
        if name == "study_sets" { study::project(&mut table, None)?; }
        tables.insert(name.to_string(), table);
    }
    let mut image = DatabaseImage {
        format: 2,
        study_sources: study::capture_sources(conn, &tables)?,
        owner: owner.to_string(),
        tables,
        media: BTreeMap::new(),
        native_pending: Vec::new(),
        cover: None,
    };
    gather_flags(conn, &mut image)?;
    Ok(image)
}

fn missing_study(image: &DatabaseImage) -> bool {
    image.tables.get("study_sets").is_some_and(|table| table.rows.is_empty())
}

// Observe presence before any attempt to reattach archived sources. The
// content digest deliberately ignores trash status, but a restore token must not.
fn owner_status(conn: &Connection, kind: &str, id: &str) -> Result<Option<bool>> {
    let sql = match kind {
        "study" => "SELECT is_trashed FROM study_sets WHERE id=?",
        "document" => "SELECT is_trashed FROM documents WHERE id=?",
        _ => return Err(anyhow!("未知的笔记本类型 {kind}")),
    };
    Ok(conn.query_row(sql, [id], |r| r.get(0)).optional()?)
}

fn current_token(
    status: Option<bool>,
    kind: &str,
    id: &str,
    image: Option<&DatabaseImage>,
) -> Result<String> {
    let Some(trashed) = status else {
        return Ok(hex::encode(Sha256::digest(format!("missing/{kind}/{id}"))));
    };
    let digest = hex::encode(Sha256::digest(serde_json::to_vec(
        image.ok_or_else(|| anyhow!("当前笔记本不可用"))?,
    )?));
    Ok(if trashed {
        hex::encode(Sha256::digest(format!("trash/{digest}")))
    } else {
        digest
    })
}

fn gather_flags(conn: &Connection, image: &mut DatabaseImage) -> Result<()> {
    for name in [
        "excerpts",
        "mindmap_nodes",
        "flashcards",
        "page_annotations",
    ] {
        let Some(t) = image.tables.get(name) else {
            continue;
        };
        let Some(index) = t.columns.iter().position(|c| c == "id") else {
            continue;
        };
        let mut query = conn.prepare(
            "SELECT EXISTS(SELECT 1 FROM native_geometry WHERE table_name=? AND row_id=?)",
        )?;
        for row in &t.rows {
            if let Some(Cell::Text(id)) = row.get(index) {
                if query.query_row(params![name, id], |r| r.get::<_, bool>(0))? {
                    image.native_pending.push((name.to_string(), id.clone()));
                }
            }
        }
    }
    if !image.tables.contains_key("documents") {
        image.cover = conn
            .query_row(
                "SELECT value FROM app_kv WHERE key=?",
                [format!("reader.studySet.coverPaletteIndex.{}", image.owner)],
                |r| r.get(0),
            )
            .optional()?;
    }
    Ok(())
}

fn clear_flags(conn: &Connection, image: &DatabaseImage) -> Result<()> {
    for name in [
        "excerpts",
        "mindmap_nodes",
        "flashcards",
        "page_annotations",
    ] {
        let Some(t) = image.tables.get(name) else {
            continue;
        };
        let Some(index) = t.columns.iter().position(|c| c == "id") else {
            continue;
        };
        for row in &t.rows {
            if let Some(Cell::Text(id)) = row.get(index) {
                conn.execute(
                    "DELETE FROM native_geometry WHERE table_name=? AND row_id=?",
                    params![name, id],
                )?;
            }
        }
    }
    Ok(())
}
fn apply_flags(conn: &Connection, image: &DatabaseImage) -> Result<()> {
    for (name, id) in &image.native_pending {
        anyhow::ensure!(
            matches!(
                name.as_str(),
                "excerpts" | "mindmap_nodes" | "flashcards" | "page_annotations"
            ),
            "版本几何待办索引无效"
        );
        let t = image
            .tables
            .get(name)
            .ok_or_else(|| anyhow!("版本几何记录缺失"))?;
        let i = t
            .columns
            .iter()
            .position(|c| c == "id")
            .ok_or_else(|| anyhow!("记录无标识"))?;
        anyhow::ensure!(
            t.rows
                .iter()
                .any(|r| matches!(r.get(i),Some(Cell::Text(x)) if x==id)),
            "版本几何行越界"
        );
        conn.execute(
            "INSERT OR IGNORE INTO native_geometry(table_name,row_id) VALUES(?,?)",
            params![name, id],
        )?;
    }
    if !image.tables.contains_key("documents") {
        let key = format!("reader.studySet.coverPaletteIndex.{}", image.owner);
        conn.execute("DELETE FROM app_kv WHERE key=?", [&key])?;
        if let Some(color) = &image.cover {
            conn.execute(
                "INSERT INTO app_kv(key,value) VALUES(?,?)",
                params![key, color],
            )?;
        }
    }
    Ok(())
}

fn store_image(
    conn: &Connection,
    image: &DatabaseImage,
    reason: &str,
    note: &str,
) -> Result<NotebookVersionInfo> {
    let bytes = serde_json::to_vec(image)?;
    let hash = hex::encode(Sha256::digest(&bytes));
    let kind = if image.tables.contains_key("documents") {
        "document"
    } else {
        "study"
    };
    let title: String = conn.query_row(
        if kind == "document" {
            "SELECT title FROM documents WHERE id=?"
        } else {
            "SELECT title FROM study_sets WHERE id=?"
        },
        [&image.owner],
        |r| r.get(0),
    )?;
    let info = NotebookVersionInfo {
        id: Uuid::new_v4().to_string().to_uppercase(),
        owner_kind: kind.into(),
        owner_id: image.owner.clone(),
        owner_title: title,
        reason: reason.into(),
        note: note.into(),
        created_at: now_millis(),
        digest: hash.clone(),
        record_count: image
            .tables
            .iter()
            .filter(|(k, _)| k.as_str() != "search_index")
            .map(|(_, t)| t.rows.len())
            .sum(),
        size_bytes: bytes.len(),
    };
    conn.execute(
        "INSERT OR IGNORE INTO notebook_version_objects(hash,bytes) VALUES(?,?)",
        params![hash, bytes],
    )?;
    conn.execute("INSERT INTO notebook_versions(id,owner_kind,owner_id,created_at_us,info_json) VALUES(?,?,?,?,?)",
        params![info.id,kind, image.owner, Utc::now().timestamp_micros(), serde_json::to_string(&info)?])?;
    conn.execute("INSERT INTO notebook_version_refs(version_id,role,name,hash,extension) VALUES(?,'snapshot','study.json',?,'json')",
        params![info.id, hash])?;
    for (key, asset) in &image.media {
        conn.execute("INSERT INTO notebook_version_refs(version_id,role,name,hash,extension) VALUES(?,'media',?,?,?)",params![info.id,key,asset.hash,asset.extension])?;
    }
    Ok(info)
}

fn current_image(
    db: &AexusDatabase, conn: &Connection, kind: &str, id: &str, persist_media: bool,
) -> Result<DatabaseImage> {
    let mut image = match kind {
        "document" => native::capture_document(conn, id)?,
        "study" => capture(conn, id)?,
        _ => return Err(anyhow!("未知的笔记本类型 {kind}")),
    };
    capture_media(conn, &mut image, persist_media, &db.storage_root())?;
    Ok(image)
}

pub fn current_version_digest(db: &AexusDatabase, kind: &str, id: &str) -> Result<String> {
    db.with_conn(|conn| {
        let read = conn.transaction()?;
        let status = owner_status(&read, kind, id)?;
        let image = status.map(|_| current_image(db, &read, kind, id, false)).transpose()?;
        read.commit()?;
        current_token(status, kind, id, image.as_ref())
    })
}

pub fn save_study_version(
    db: &AexusDatabase, study_set_id: &str, reason: &str, note: &str,
) -> Result<NotebookVersionInfo> {
    db.with_transaction(|conn| {
        let image = current_image(db, conn, "study", study_set_id, true)?;
        anyhow::ensure!(!missing_study(&image), "找不到学习集 {study_set_id}");
        store_image(conn, &image, reason, note)
    })
}

pub fn save_document_version(
    db: &AexusDatabase, document_id: &str, reason: &str, note: &str,
) -> Result<NotebookVersionInfo> {
    db.with_transaction(|conn| {
        let image = current_image(db, conn, "document", document_id, true)?;
        store_image(conn,&image,reason,note)
    })
}

pub fn list_versions(
    db: &AexusDatabase,
    owner_id: Option<&str>,
) -> Result<Vec<NotebookVersionInfo>> {
    db.with_conn(|conn| {
        let mut stmt=conn.prepare("SELECT info_json FROM notebook_versions WHERE (?1 IS NULL OR owner_id=?1) ORDER BY created_at_us DESC,id DESC")?;
        let raw = stmt.query_map(params![owner_id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        raw.into_iter().map(|s|native::parse_info(&s)).collect()
    })
}

enum Target {
    Native(native::Graph),
    Full(DatabaseImage),
    Legacy(Box<StudyVersionSnapshot>),
}

fn load(conn: &Connection, id: &str) -> Result<(NotebookVersionInfo, Target)> {
    let native: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM notebook_version_refs WHERE version_id=? AND role='record')",
        [id],
        |r| r.get(0),
    )?;
    if native {
        let (info, graph) = native::load_graph(conn, id)?;
        return Ok((info, Target::Native(graph)));
    }
    let (owner, json, hash, bytes): (String,String,String,Vec<u8>) = conn.query_row(
        "SELECT v.owner_id,v.info_json,r.hash,o.bytes FROM notebook_versions v JOIN notebook_version_refs r ON r.version_id=v.id
         JOIN notebook_version_objects o ON o.hash=r.hash WHERE v.id=? AND r.role='snapshot' AND r.name='study.json'",
        [id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
    let info: NotebookVersionInfo = serde_json::from_str(&json)?;
    anyhow::ensure!(
        info.owner_id == owner
            && info.id == id
            && info.digest == hash
            && hex::encode(Sha256::digest(&bytes)) == hash,
        "版本元数据或内容校验失败"
    );
    let value: serde_json::Value = serde_json::from_slice(&bytes)?;
    let target = if value.get("format").is_some() {
        let image: DatabaseImage = serde_json::from_value(value)?;
        anyhow::ensure!(
            image.owner == owner && image.format == 2,
            "版本所属学习集或格式错误"
        );
        Target::Full(image)
    } else {
        let snap: StudyVersionSnapshot = serde_json::from_value(value)?;
        anyhow::ensure!(
            snap.study_set.id == owner
                && snap.excerpts.iter().all(|v| v.study_set_id == owner)
                && snap.annotations.iter().all(|v| v.study_set_id == owner)
                && snap.extended_notes.iter().all(|v| v.study_set_id == owner)
                && snap.flashcards.iter().all(|v| v.study_set_id == owner),
            "旧版本记录不属于该学习集"
        );
        Target::Legacy(Box::new(snap))
    };
    Ok((info, target))
}

fn prepare_restore(conn:&Connection,info:&NotebookVersionInfo,target:&mut Target)->Result<()>{
    if info.owner_kind=="study" {
        match target {
            Target::Full(image) => {
                study::remap_sources(conn, image)?;
                let table = image.tables.get_mut("study_sets").ok_or_else(|| anyhow!("快照缺少学习集"))?;
                study::project(table, Some((conn, &info.owner_id)))?;
            }
            Target::Legacy(snap) => {
                study::check_legacy_sources(conn, &snap.study_set.document_ids)?;
                let mut saved = serde_json::to_value(&snap.study_set)?;
                study::resolve(conn, &info.owner_id, &mut saved)?;
                snap.study_set = serde_json::from_value(saved)?;
            }
            Target::Native(_) => {}
        }
    }
    if info.owner_kind=="document"{
        match target{
            Target::Native(graph)=>graph.prepare_document_sources(conn,&info.owner_id)?,
            Target::Full(image)=>native::prepare_image_sources(conn,image)?,
            Target::Legacy(_)=>return Err(anyhow!("旧学习集版本不能作为独立文档恢复")),
        }
    }
    Ok(())
}

fn changed_records(current: &DatabaseImage, target: &DatabaseImage) -> Result<Vec<&'static str>> {
    let mut changes = Vec::new();
    if current.tables.contains_key("documents") {
        let now = native::document::preview_metadata(current)?;
        let then = native::document::preview_metadata(target)?;
        for (key, label) in [("bookmarks","书签"), ("inkLayers","手写图层"),
            ("pdfReadingFolds","书页折叠"), ("documentRefs","原文与书页")] {
            if now[key] != then[key] { changes.push(label); }
        }
    }
    for (table, label) in [
        ("app_kv","目录与书签备注"), ("page_annotations","批注"), ("pdf_extended_notes","页边笔记"),
        ("excerpts","摘录"), ("flashcards","复习卡片"), ("review_logs","复习历史"),
        ("study_sets","学习集信息"), ("study_mind_maps","脑图"), ("mindmap_nodes","节点"),
        ("mindmap_frames","外框"), ("cross_links","关联线"), ("virtual_excerpt_pages","虚拟书页"),
        ("virtual_excerpt_members","书页摘录"),
    ] {
        if current.tables.get(table) != target.tables.get(table) { changes.push(label); }
    }
    if current.media != target.media { changes.push("附件"); }
    Ok(changes)
}

pub fn preview_version_restore(db: &AexusDatabase, version_id: &str) -> Result<VersionPreviewDiff> {
    db.with_transaction(|conn| {
        let (info, mut target) = load(conn, version_id)?;
        let status = owner_status(conn, &info.owner_kind, &info.owner_id)?;
        // A preview may locate a detached document; roll those temporary rows back.
        conn.execute_batch("SAVEPOINT version_sources_preview")?;
        prepare_restore(conn,&info,&mut target)?;
        let current = current_image(db, conn, &info.owner_kind, &info.owner_id, false)?;
        conn.execute_batch("ROLLBACK TO version_sources_preview; RELEASE version_sources_preview")?;
        let current_digest = current_token(status, &info.owner_kind, &info.owner_id, Some(&current))?;
        if let Target::Full(image) = &mut target {
            if let Some(table) = image.tables.get_mut("study_sets") { study::project(table, None)?; }
        }
        let summary = if status.is_none() && info.owner_kind == "document" {
            "当前文档已移除，将从此版本重建。".to_owned()
        } else if status.is_none() {
            "当前学习集已移除，将从此版本重建。".to_owned()
        } else if status == Some(true) {
            "笔记本在回收站中，将恢复到资料库并还原此版本。".to_owned()
        } else if current_digest == info.digest {
            "与当前版本一致".to_owned()
        } else if let Target::Full(image) = &target {
            let changes = changed_records(&current, image)?;
            if current.study_sources != image.study_sources && !image.study_sources.is_empty() {
                let details = if changes.is_empty() { "笔记内容".to_owned() } else { changes.join("、") };
                format!("将按当前书页顺序还原{details}")
            } else if !changes.is_empty() {
                format!("将还原{}", changes.join("、"))
            } else if current.cover != image.cover {
                "将还原学习集封面".to_owned()
            } else if current.native_pending != image.native_pending
                || current.tables.get("search_index") != image.tables.get("search_index")
                || current.tables.get("aexus_fts") != image.tables.get("aexus_fts") {
                "其他笔记本数据存在差异".to_owned()
            } else {
                "与当前版本一致".to_owned()
            }
        } else {
            "将从早期版本还原笔记本，已有内容可能被替换。".to_owned()
        };
        let (count_ex, count_fc, workbook_changed) = match target {
            Target::Native(graph) => graph.preview(&current)?,
            Target::Full(image) => {
                let get = |name: &str| {
                    image
                        .tables
                        .get(name)
                        .ok_or_else(|| anyhow!("快照缺少 {name}"))
                };
                let excerpts = get("excerpts")?.rows.len();
                if info.owner_kind == "document" {
                    (excerpts, 0, false)
                } else {
                    (
                        excerpts,
                        get("flashcards")?.rows.len(),
                        get("study_mind_maps")? != &current.tables["study_mind_maps"],
                    )
                }
            }
            Target::Legacy(s) => {
                let wb = conn
                    .query_row(
                        "SELECT payload_json FROM study_mind_maps WHERE study_set_id=?",
                        [&info.owner_id],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                    .map(|s| serde_json::from_str::<Workbook>(&s))
                    .transpose()?;
                (s.excerpts.len(), s.flashcards.len(), wb != s.workbook)
            }
        };
        let excerpt_delta = count_ex as i64 - current.tables["excerpts"].rows.len() as i64;
        let flashcard_delta =
            count_fc as i64 - current.tables.get("flashcards").map_or(0, |v| v.rows.len()) as i64;
        Ok(VersionPreviewDiff {
            version_id: info.id,
            current_digest,
            target_digest: info.digest,
            missing_study: status.is_none() && info.owner_kind == "study",
            missing_document: status.is_none() && info.owner_kind == "document",
            excerpt_delta,
            flashcard_delta,
            workbook_changed,
            summary,
        })
    })
}

fn restore_image(conn: &Connection, image: &DatabaseImage) -> Result<()> {
    anyhow::ensure!(image.tables.len() == names().count(), "版本数据表数量不符");
    let previous_revision: Option<i64> = conn
        .query_row(
            "SELECT revision FROM study_mind_maps WHERE study_set_id=?",
            [&image.owner],
            |r| r.get(0),
        )
        .optional()?;
    for name in names() {
        let data = image
            .tables
            .get(name)
            .ok_or_else(|| anyhow!("缺少版本表 {name}"))?;
        let table = table_name(conn, name)?;
        let actual_stmt = conn.prepare(&format!("SELECT * FROM {table} LIMIT 0"))?;
        let actual = actual_stmt.column_names();
        anyhow::ensure!(
            data.columns.iter().all(|c| actual.contains(&c.as_str())
                && c.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')),
            "版本包含不兼容字段"
        );
        let key = scope(name);
        let key_pos = data
            .columns
            .iter()
            .position(|c| c == key)
            .ok_or_else(|| anyhow!("缺少所属标识"))?;
        if name == "study_sets" {
            anyhow::ensure!(data.rows.len() == 1, "版本中缺少学习集");
        }
        let columns = data.columns.join(",");
        let placeholders = vec!["?"; data.columns.len()].join(",");
        let query = format!("INSERT INTO {table}({columns}) VALUES({placeholders})");
        conn.execute(
            &format!("DELETE FROM {table} WHERE {key}=?"),
            [&image.owner],
        )?;
        let mut insert = conn.prepare(&query)?;
        for row in &data.rows {
            anyhow::ensure!(
                row.len() == data.columns.len()
                    && matches!(&row[key_pos], Cell::Text(s) if s == &image.owner),
                "版本行不属于该学习集"
            );
            insert.execute(params_from_iter(row.iter().map(Cell::as_sql)))?;
        }
    }
    if let Some(previous) = previous_revision {
        let restored: Option<i64> = conn
            .query_row(
                "SELECT revision FROM study_mind_maps WHERE study_set_id=?",
                [&image.owner],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(restored) = restored {
            let revision = previous
                .max(restored)
                .checked_add(1)
                .ok_or_else(|| anyhow!("脑图版本号溢出"))?;
            conn.execute(
                "UPDATE study_mind_maps SET revision=? WHERE study_set_id=?",
                params![revision, image.owner],
            )?;
        }
    }
    crate::db::projected_root::repair(conn, Some(&image.owner), 0)
}

fn restore_legacy(conn: &Connection, snap: &StudyVersionSnapshot) -> Result<()> {
    use crate::db::{
        write_annotation, write_card, write_excerpt, write_note, write_study, write_workbook,
    };
    let owner = &snap.study_set.id;
    write_study(conn, &snap.study_set)?;
    let fts = table_name(conn, "search_index")?;
    if let Some(wb) = &snap.workbook {
        write_workbook(conn, owner, wb, None)?;
    } else {
        for table in ["study_mind_maps", "mindmap_nodes", "mindmap_frames", "cross_links"] {
            conn.execute(&format!("DELETE FROM {table} WHERE study_set_id=?"), [owner])?;
        }
        conn.execute(
            &format!("DELETE FROM {fts} WHERE study_set_id=? AND entity_kind='mindMapNode'"),
            [owner],
        )?;
    }
    // Swift indexes OCR excerpts under their study, while page OCR has no
    // study owner. Omitted excerpts will never reach write_excerpt below.
    conn.execute(
        &format!(
            "DELETE FROM {fts} WHERE study_set_id=? AND (entity_kind IN ('excerpt','flashcard')
             OR (entity_kind='ocrText' AND study_set_id<>''))"
        ),
        [owner],
    )?;
    for table in [
        "excerpts",
        "page_annotations",
        "pdf_extended_notes",
        "flashcards",
    ] {
        conn.execute(
            &format!("DELETE FROM {table} WHERE study_set_id=?"),
            [owner],
        )?;
    }
    // Legacy writers upsert by primary key. Refuse a record that now belongs to another study.
    for (table, ids) in [
        (
            "excerpts",
            snap.excerpts
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
        ),
        (
            "page_annotations",
            snap.annotations.iter().map(|r| r.id.as_str()).collect(),
        ),
        (
            "pdf_extended_notes",
            snap.extended_notes.iter().map(|r| r.id.as_str()).collect(),
        ),
        (
            "flashcards",
            snap.flashcards.iter().map(|r| r.id.as_str()).collect(),
        ),
    ] {
        let mut exists =
            conn.prepare(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?)"))?;
        for id in ids {
            anyhow::ensure!(
                !exists.query_row([id], |r| r.get::<_, bool>(0))?,
                "还原记录与其他学习集冲突"
            );
        }
    }
    for e in &snap.excerpts {
        write_excerpt(conn, e)?;
    }
    for e in &snap.annotations {
        write_annotation(conn, e)?;
    }
    for e in &snap.extended_notes {
        write_note(conn, e)?;
    }
    for e in &snap.flashcards {
        write_card(conn, e)?;
    }
    Ok(())
}

pub fn restore_version(db: &AexusDatabase, version_id: &str) -> Result<NotebookVersionInfo> {
    restore_version_if_current(db, version_id, None)
}

pub fn restore_version_if_current(
    db: &AexusDatabase,
    version_id: &str,
    expected: Option<&str>,
) -> Result<NotebookVersionInfo> {
    let info = db.with_transaction(|conn| {
        let (info, mut target) = load(conn, version_id)?;
        let status = owner_status(conn, &info.owner_kind, &info.owner_id)?;
        let current = status.map(|_| current_image(db, conn, &info.owner_kind, &info.owner_id, true)).transpose()?;
        if let Some(expected) = expected {
            anyhow::ensure!(
                current_token(status, &info.owner_kind, &info.owner_id, current.as_ref())? == expected,
                "当前笔记本已更改，请重新预览"
            );
        }
        prepare_restore(conn,&info,&mut target)?;
        if let Some(current) = current {
            store_image(conn, &current, "beforeRestore", "恢复前自动保护快照")?;
            clear_flags(conn, &current)?;
        }
        let (study_id, doc_id) = if info.owner_kind == "study" {
            (Some(info.owner_id.as_str()), None)
        } else {
            (Some(""), Some(info.owner_id.as_str()))
        };
        crate::db::remember_paper_revisions(conn, conn, study_id, doc_id)?;
        if info.owner_kind == "study" {
            // Undo snapshots belong to the live grading history. A version restores
            // cards and logs without their undo rows, even when IDs are reused.
            conn.execute(
                "DELETE FROM review_undo
                 WHERE card_id IN (SELECT id FROM flashcards WHERE study_set_id=?1)
                    OR log_id IN (SELECT id FROM review_logs WHERE study_set_id=?1)",
                [&info.owner_id],
            )?;
        }
        match target {
            Target::Native(graph) => graph.restore(conn, &info, &db.storage_root())?,
            Target::Full(mut s) => {
                restore_media(conn, &mut s, version_id, &db.storage_root())?;
                if info.owner_kind == "document" {
                    native::restore_document_image(conn, &s)?;
                } else {
                    restore_image(conn, &s)?;
                }
                apply_flags(conn, &s)?;
            }
            Target::Legacy(s) => restore_legacy(conn, &s)?,
        }
        crate::db::advance_paper_revisions(conn, study_id, doc_id)?;
        Ok(info)
    })?;
    db.normalize_pending_geometry()?;
    Ok(info)
}
pub fn delete_version(db: &AexusDatabase, version_id: &str) -> Result<()> {
    db.with_transaction(|conn| {
        conn.execute("DELETE FROM notebook_versions WHERE id = ?1", params![version_id])?;
        conn.execute(
            "DELETE FROM notebook_version_objects WHERE hash NOT IN (SELECT hash FROM notebook_version_refs)",
            [],
        )?;
        Ok(())
    })
}

pub fn version_storage_stats(db: &AexusDatabase) -> Result<VersionStorageStats> {
    db.with_conn(|conn| {
        let vc: i64 = conn.query_row("SELECT COUNT(*) FROM notebook_versions", [], |r| r.get(0))?;
        let oc: i64 = conn.query_row("SELECT COUNT(*) FROM notebook_version_objects", [], |r| {
            r.get(0)
        })?;
        let bytes: i64 = conn.query_row(
            "SELECT COALESCE(SUM(LENGTH(bytes)), 0) FROM notebook_version_objects",
            [],
            |r| r.get(0),
        )?;
        Ok(VersionStorageStats {
            version_count: vc as usize,
            unique_object_count: oc as usize,
            deduped_bytes: bytes as usize,
        })
    })
}

pub fn compact_versions(db: &AexusDatabase) -> Result<VersionStorageStats> {
    db.with_conn(|conn| {
        conn.execute(
            "DELETE FROM notebook_version_objects WHERE hash NOT IN (SELECT hash FROM notebook_version_refs)",
            [],
        )?;
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")?;
        Ok(())
    })?;
    version_storage_stats(db)
}

pub(crate) fn verify_stored_version(conn: &Connection, id: &str) -> Result<()> {
    load(conn, id).map(|_| ())
}

pub(crate) fn apply_packaged_document_current(
    conn: &Connection,
    version_id: &str,
    owner: &str,
    protect_existing: bool,
    library_root: &std::path::Path,
    asset_root: &std::path::Path,
) -> Result<()> {
    let (info, graph) = native::load_graph(conn, version_id)?;
    anyhow::ensure!(
        info.owner_kind == "document" && info.owner_id == owner,
        "文档笔记包归属不一致"
    );
    let mut previous = native::capture_document(conn, owner)?;
    if protect_existing {
        capture_media(conn, &mut previous, true, library_root)?;
        store_image(
            conn,
            &previous,
            "beforeRestore",
            "导入文档笔记包前自动保护快照",
        )?;
    }
    clear_flags(conn, &previous)?;
    crate::db::remember_paper_revisions(conn, conn, Some(""), Some(owner))?;
    graph.restore(conn, &info, asset_root)?;
    crate::db::advance_paper_revisions(conn, Some(""), Some(owner))
}
