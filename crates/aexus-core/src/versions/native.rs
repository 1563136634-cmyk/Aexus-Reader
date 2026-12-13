pub(super) mod document;
use super::*;
use crate::db;
use crate::models::{AexusDocument, MindMapNode};
use anyhow::{ensure, Context};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use serde_json::{json, Value as Json};
use std::collections::BTreeSet;
use std::io::Write;
use std::path::Path;

#[derive(Deserialize)]
struct Owner {
    kind: String,
    id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeInfo {
    id: String,
    owner: Owner,
    title: String,
    created_at: f64,
    reason: String,
    label: Option<String>,
    digest: String,
    record_count: usize,
    logical_bytes: usize,
}

pub(super) fn parse_info(raw: &str) -> Result<NotebookVersionInfo> {
    let value: Json = serde_json::from_str(raw)?;
    if value.get("owner").is_none() {
        return Ok(serde_json::from_value(value)?);
    }
    let s: NativeInfo = serde_json::from_value(value)?;
    ensure!(
        s.owner.kind == "study" || s.owner.kind == "document",
        "无效版本归属"
    );
    Ok(NotebookVersionInfo {
        id: s.id,
        owner_kind: s.owner.kind,
        owner_id: s.owner.id,
        owner_title: s.title,
        reason: s.reason,
        note: s.label.unwrap_or_default(),
        created_at: s.created_at,
        digest: s.digest,
        record_count: s.record_count,
        size_bytes: s.logical_bytes,
    })
}

pub(super) struct Graph {
    records: BTreeMap<String, Vec<u8>>,
    assets: BTreeMap<String, (String, String, Vec<u8>)>,
}

pub(super) fn load_graph(conn: &Connection, id: &str) -> Result<(NotebookVersionInfo, Graph)> {
    let (kind, owner, raw): (String, String, String) = conn.query_row(
        "SELECT owner_kind,owner_id,info_json FROM notebook_versions WHERE id=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let meta: Json = serde_json::from_str(&raw)?;
    let info = parse_info(&raw)?;
    ensure!(
        info.id == id && info.owner_id == owner && info.owner_kind == kind,
        "版本身份信息不一致"
    );
    let mut graph = Graph {
        records: BTreeMap::new(),
        assets: BTreeMap::new(),
    };
    let mut records = BTreeMap::new();
    let mut assets = BTreeMap::new();
    let mut stmt=conn.prepare("SELECT r.role,r.name,r.hash,r.extension,o.bytes FROM notebook_version_refs r LEFT JOIN notebook_version_objects o ON r.hash=o.hash WHERE r.version_id=?")?;
    let mut rows = stmt.query([id])?;
    while let Some(row) = rows.next()? {
        let role: String = row.get(0)?;
        let name: String = row.get(1)?;
        let hash: String = row.get(2)?;
        let ext: String = row.get(3)?;
        let bytes: Vec<u8> = row.get(4)?;
        ensure!(
            hex::encode(Sha256::digest(&bytes)) == hash,
            "历史对象校验失败 {name}"
        );
        match role.as_str() {
            "record" => {
                records.insert(name.clone(), hash);
                graph.records.insert(name, bytes);
            }
            "asset" => {
                ensure!(
                    ext.len() <= 32 && ext.chars().all(|c| c.is_ascii_alphanumeric()),
                    "历史资产扩展名无效"
                );
                assets.insert(name.clone(), json!({"hash":hash,"fileExtension":ext}));
                graph.assets.insert(name, (hash, ext, bytes));
            }
            _ => return Err(anyhow!("未知的历史引用角色 {role}")),
        }
    }
    let mut descriptor =
        json!({"owner":meta["owner"],"title":info.owner_title,"records":records,"assets":assets});
    if let Some(rev) = meta.get("sourceRevisionSHA256").filter(|v| !v.is_null()) {
        descriptor["sourceRevisionSHA256"] = rev.clone();
    }
    descriptor.sort_all_objects();
    ensure!(
        info.record_count == graph.records.len()
            && meta["assetCount"].as_u64() == Some(graph.assets.len() as u64)
            && graph.records.get("format").map(Vec::as_slice) == Some(b"1".as_slice())
            && hex::encode(Sha256::digest(serde_json::to_vec(&descriptor)?)) == info.digest,
        "版本清单摘要不符"
    );
    Ok((info, graph))
}

fn owned_settings(key: &str, id: &str) -> bool {
    key == format!("custom_toc.{id}")
        || key == format!("virtual_toc.v1.{id}")
        || key
            .strip_prefix(&format!("bookmark_note.{id}."))
            .is_some_and(|p| p.parse::<u32>().is_ok())
}

const DOC_TABLES:&[(&str,&str)]=&[
    ("documents","id=?1"),("excerpts","study_set_id='' AND document_id=?1"),
    ("page_annotations","study_set_id='' AND document_id=?1"),("pdf_extended_notes","study_set_id='' AND document_id=?1"),
    ("virtual_excerpt_members","study_set_id='' AND document_id=?1"),("virtual_excerpt_pages","study_set_id='' AND destination_doc=?1"),
    ("aexus_fts","study_set_id='' AND document_id=?1 AND entity_kind IN ('excerpt','ocrText') AND entity_id IN (SELECT id FROM excerpts WHERE study_set_id='' AND document_id=?1)"),
    ("app_kv","key='custom_toc.'||?1 OR key='virtual_toc.v1.'||?1 OR (substr(key,1,length('bookmark_note.'||?1||'.'))='bookmark_note.'||?1||'.' AND length(substr(key,length('bookmark_note.'||?1||'.')+1))>0 AND substr(key,length('bookmark_note.'||?1||'.')+1) NOT GLOB '*[^0-9]*')"),
];

fn column(t: &TableImage, key: &str) -> Result<usize> {
    t.columns
        .iter()
        .position(|c| c == key)
        .with_context(|| format!("历史快照缺少列 {key}"))
}
fn string_cell<'a>(t: &TableImage, row: &'a [Cell], key: &str) -> Result<&'a str> {
    match row.get(column(t, key)?) {
        Some(Cell::Text(s)) => Ok(s),
        _ => Err(anyhow!("历史快照字段无效 {key}")),
    }
}
fn index_cell(t: &TableImage, row: &[Cell], key: &str) -> Result<i64> {
    match row.get(column(t, key)?) {
        Some(Cell::Integer(i)) => Ok(*i),
        Some(Cell::Text(s)) => Ok(s.parse()?),
        _ => Err(anyhow!("历史页码列无效 {key}")),
    }
}

pub(super) fn capture_document(conn: &Connection, id: &str) -> Result<DatabaseImage> {
    let metadata = document::projected(conn, id)?;
    let mut tables = BTreeMap::new();
    for &(name, predicate) in DOC_TABLES {
        if name == "documents" {
            tables.insert(
                name.to_owned(),
                TableImage {
                    columns: vec!["id".into(), "payload_json".into()],
                    rows: vec![vec![
                        Cell::Text(id.into()),
                        Cell::Text(serde_json::to_string(&metadata)?),
                    ]],
                },
            );
            continue;
        }
        let order = match name {
            "app_kv" => "key",
            "virtual_excerpt_pages" => "occurrence_id",
            "virtual_excerpt_members" => "excerpt_id",
            "aexus_fts" => "entity_kind,entity_id,page_index,body",
            _ => "id",
        };
        let mut stmt = conn.prepare(&format!(
            "SELECT * FROM {name} WHERE {predicate} ORDER BY {order}"
        ))?;
        let columns: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let mut t = TableImage {
            columns,
            rows: Vec::new(),
        };
        let mut cursor = stmt.query([id])?;
        while let Some(data) = cursor.next()? {
            let mut row = (0..t.columns.len())
                .map(|i| Cell::from_sql(data.get_ref(i)?))
                .collect::<Result<Vec<_>>>()?;
            if name == "pdf_extended_notes" && matches!(row[column(&t,"payload_json")?], Cell::Null) { continue; }
            if name == "app_kv" {
                let key = string_cell(&t, &row, "key")?;
                if !owned_settings(key, id) {
                    continue;
                }
                if let Some(raw) = key.strip_prefix(&format!("bookmark_note.{id}.")) {
                    let page = raw.parse::<i64>()?;
                    if !metadata["bookmarks"]
                        .as_array()
                        .is_some_and(|p| p.iter().any(|v| v.as_i64() == Some(page)))
                    {
                        continue;
                    }
                }
            }
            if matches!(name, "excerpts" | "pdf_extended_notes") {
                let col = column(&t, "payload_json")?;
                if let Cell::Text(raw) = &row[col] {
                    let mut v: Json = serde_json::from_str(raw)?;
                    if name == "excerpts" {
                        v["updatedAt"] = v["createdAt"].clone();
                    } else {
                        v["revision"] = json!(0);
                        row[column(&t, "revision")?] = Cell::Integer(0);
                    }
                    row[col] = Cell::Text(serde_json::to_string(&v)?);
                }
            }
            t.rows.push(row);
        }
        tables.insert(name.to_owned(), t);
    }
    let mut image = DatabaseImage {
        format: 2,
        study_sources: Vec::new(),
        owner: id.into(),
        tables,
        media: BTreeMap::new(),
        native_pending: Vec::new(),
        cover: None,
    };
    gather_flags(conn, &mut image)?;
    Ok(image)
}

fn clear_document(conn: &Connection, id: &str) -> Result<()> {
    for table in [
        "aexus_fts",
        "app_kv",
        "virtual_excerpt_members",
        "virtual_excerpt_pages",
        "page_annotations",
        "pdf_extended_notes",
        "excerpts",
    ] {
        let (_, predicate) = DOC_TABLES
            .iter()
            .find(|(t, _)| *t == table)
            .context("文档快照表无效")?;
        conn.execute(&format!("DELETE FROM {table} WHERE {predicate}"), [id])?;
    }
    Ok(())
}

fn document_payload(image: &DatabaseImage) -> Result<Json> {
    let table = image.tables.get("documents").context("版本缺少文档记录")?;
    ensure!(table.rows.len() == 1, "历史版本须有一个文档归属");
    let row = &table.rows[0];
    ensure!(
        string_cell(table, row, "id")? == image.owner,
        "快照文档归属不同"
    );
    let saved: Json = serde_json::from_str(string_cell(table, row, "payload_json")?)?;
    ensure!(saved["id"] == image.owner, "快照文档标识不同");
    Ok(saved)
}

pub(super) fn prepare_image_sources(conn: &Connection, image: &DatabaseImage) -> Result<()> {
    document::Sources::image(conn, &document_payload(image)?)?;
    Ok(())
}

pub(super) fn restore_document_image(conn: &Connection, image: &DatabaseImage) -> Result<()> {
    let id = &image.owner;
    let mut saved = document_payload(image)?;
    let source = document::Sources::image(conn, &saved)?;
    let live = capture_document(conn, id)?;
    ensure!(live.tables.keys().eq(image.tables.keys()), "文档版本表不全");
    let mut current = read_json(conn, "documents", id)?;
    let layers = document::merge_layers(&saved["inkLayers"], &current["inkLayers"]);
    source.note(id, &mut saved)?;
    let bookmarks = saved["bookmarks"].as_array().cloned().unwrap_or_default();
    let groups = document::Groups::from_image(image)?;
    groups.guard(conn, id, &source)?;
    clear_document(conn, id)?;
    for key in ["bookmarks", "pdfReadingFolds"] {
        set_optional(&mut current, key, saved.get(key));
    }
    let owner = saved["documentRefs"].get(id).unwrap_or(&saved);
    if let Some(title) = owner["title"].as_str() {
        current["title"] = json!(title);
    }
    current["inkLayers"] = layers;
    current["isTrashed"] = json!(false);
    db::write_document(conn, &serde_json::from_value(current.clone())?)?;
    preserve(conn, "documents", id, &current)?;
    for &(name, _) in DOC_TABLES {
        if name == "documents" {
            continue;
        }
        let t = &image.tables[name];
        ensure!(
            t.columns == live.tables[name].columns,
            "文档版本数据结构不同 {name}"
        );
        let sql = format!(
            "INSERT INTO {name}({}) VALUES({})",
            t.columns.join(","),
            vec!["?"; t.columns.len()].join(",")
        );
        for original in &t.rows {
            ensure!(original.len() == t.columns.len(), "历史行长度无效");
            let mut row = original.clone();
            if name == "app_kv" {
                let key = string_cell(t, &row, "key")?.to_owned();
                ensure!(owned_settings(&key, id), "配置不属于该文档");
                if let Some(raw) = key.strip_prefix(&format!("bookmark_note.{id}.")) {
                    let new = source.page(id, raw.parse()?)?;
                    if !bookmarks.iter().any(|v| v.as_i64() == Some(new)) {
                        continue;
                    }
                    row[column(t, "key")?] = Cell::Text(format!("bookmark_note.{id}.{new}"));
                } else {
                    let mut toc: Json = serde_json::from_str(string_cell(t, &row, "value")?)?;
                    source.tree(id, &mut toc)?;
                    row[column(t, "value")?] = Cell::Text(serde_json::to_string(&toc)?);
                }
            } else {
                let key = if name == "virtual_excerpt_pages" {
                    "destination_doc"
                } else {
                    "document_id"
                };
                ensure!(
                    string_cell(t, &row, key)? == id
                        && string_cell(t, &row, "study_set_id")?.is_empty(),
                    "快照含其他笔记本记录"
                );
                if name == "virtual_excerpt_pages" {
                    let dest = source.page(id, index_cell(t, &row, "destination_page")?)?;
                    source.occurrence(id, dest, string_cell(t, &row, "occurrence_id")?)?;
                    let src = source.page(
                        string_cell(t, &row, "source_doc")?,
                        index_cell(t, &row, "source_page")?,
                    )?;
                    row[column(t, "source_page")?] = Cell::Integer(src);
                    row[column(t, "destination_page")?] = Cell::Integer(dest);
                } else {
                    let old = index_cell(t, &row, "page_index")?;
                    row[column(t, "page_index")?] = Cell::Integer(source.page(id, old)?);
                    if let Some(col) = t.columns.iter().position(|c| c == "payload_json") {
                        if let Cell::Text(raw) = &row[col] {
                            let mut v: Json = serde_json::from_str(raw)?;
                            ensure!(
                                v["documentID"] == *id
                                    && v["studySetID"] == ""
                                    && v["pageIndex"].as_i64() == Some(old)
                                    && v["id"] == string_cell(t, &row, "id")?,
                                "历史行与实际归属不一致"
                            );
                            source.apply_record(id, &mut v)?;
                            row[col] = Cell::Text(serde_json::to_string(&v)?);
                        }
                    }
                }
            }
            conn.execute(&sql, params_from_iter(row.iter().map(Cell::as_sql)))?;
        }
    }
    Ok(())
}

fn read_json(conn: &Connection, table: &str, id: &str) -> Result<Json> {
    let s: String = conn.query_row(
        &format!("SELECT payload_json FROM {table} WHERE id=?"),
        [id],
        |r| r.get(0),
    )?;
    Ok(serde_json::from_str(&s)?)
}
fn preserve(conn: &Connection, table: &str, id: &str, v: &Json) -> Result<()> {
    conn.execute(
        &format!("UPDATE {table} SET payload_json=? WHERE id=?"),
        params![serde_json::to_string(v)?, id],
    )?;
    Ok(())
}
fn set_optional(v: &mut Json, key: &str, value: Option<&Json>) {
    if let Some(x) = value {
        v[key] = x.clone();
    } else if let Some(m) = v.as_object_mut() {
        m.remove(key);
    }
}

fn topic_images(v: &mut Json, graph: &Graph) -> Result<()> {
    if let Some(s) = v.get("id").and_then(Json::as_str) {
        let key = format!("xmind-image/{}", URL_SAFE_NO_PAD.encode(s.as_bytes()));
        if let Some(bytes) = graph.records.get(&key) {
            v["image"] = Json::String(STANDARD.encode(bytes));
        }
    }
    match v {
        Json::Object(m) => {
            for x in m.values_mut() {
                topic_images(x, graph)?;
            }
        }
        Json::Array(a) => {
            for x in a {
                topic_images(x, graph)?;
            }
        }
        _ => (),
    }
    Ok(())
}

impl Graph {
    pub(super) fn prepare_document_sources(&self, conn: &Connection, id: &str) -> Result<()> {
        let mut sources = document::Sources::default();
        let mut owner = false;
        for (key, bytes) in &self.records {
            if let Some(code) = key.strip_prefix("document-ref/") {
                let r: Json = serde_json::from_slice(bytes)?;
                let sid = r["id"].as_str().context("缺少源文档标识")?;
                ensure!(URL_SAFE_NO_PAD.encode(sid) == code, "源文档记录名不同");
                owner |= sid == id;
                sources.add(conn, &r)?;
            }
        }
        ensure!(owner, "历史缺少归属文档");
        Ok(())
    }
    fn value(&self, key: &str) -> Result<Json> {
        Ok(serde_json::from_slice(
            self.records
                .get(key)
                .ok_or_else(|| anyhow!("缺少原生历史记录 {key}"))?,
        )?)
    }
    fn workbook(&self) -> Result<Option<Json>> {
        if !self.records.contains_key("xmind") {
            return Ok(None);
        }
        let mut w = self.value("xmind")?;
        if self.records.contains_key("xmind-resource-names") {
            let names: Vec<String> = serde_json::from_value(self.value("xmind-resource-names")?)?;
            let mut resources = BTreeMap::new();
            for name in names {
                let key = format!("xmind-resource/{}", URL_SAFE_NO_PAD.encode(name.as_bytes()));
                resources.insert(
                    name,
                    STANDARD.encode(self.records.get(&key).context("脑图资源不完整")?),
                );
            }
            w["resources"] = json!(resources);
        }
        topic_images(&mut w, self)?;
        Ok(Some(w))
    }

    pub(super) fn preview(&self, current: &DatabaseImage) -> Result<(usize, usize, bool)> {
        let ex = self
            .records
            .keys()
            .filter(|k| k.starts_with("excerpt/"))
            .count();
        let cards = self
            .records
            .keys()
            .filter(|k| k.starts_with("card/"))
            .count();
        let book = self.workbook()?;
        let raw = current
            .tables
            .get("study_mind_maps")
            .and_then(|t| {
                t.rows.first().and_then(|r| {
                    let pos = t.columns.iter().position(|c| c == "payload_json")?;
                    match r.get(pos)? {
                        Cell::Text(s) => Some(s),
                        _ => None,
                    }
                })
            })
            .map(|s| serde_json::from_str::<Json>(s))
            .transpose()?;
        Ok((ex, cards, book != raw))
    }

    fn file(&self, name: &str, root: &Path) -> Result<String> {
        let (hash, extension, bytes) = self
            .assets
            .get(name)
            .ok_or_else(|| anyhow!("缺少版本媒体 {name}"))?;
        let path = root.join("Media").join("VersionAssets");
        fs_create_private(root, &path)?;
        let mut out = path.join(hash);
        if !extension.is_empty() {
            out.set_extension(extension);
        }
        if !out.try_exists()? {
            let mut tmp = tempfile::NamedTempFile::new_in(&path)?;
            tmp.write_all(bytes)?;
            tmp.as_file().sync_all()?;
            if let Err(e) = crate::portable_path::persist_noclobber_portable(tmp, &out) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e.into());
                }
            }
        }
        ensure!(
            std::fs::symlink_metadata(&out)?.is_file()
                && hex::encode(Sha256::digest(std::fs::read(&out)?)) == *hash,
            "版本资产路径冲突"
        );
        Ok(out.to_string_lossy().into_owned())
    }

    fn paths(&self, v: &mut Json, root: &Path) -> Result<()> {
        match v {
            Json::Object(m) => {
                for (k, x) in m {
                    if k == "imagePath" {
                        if let Some(s) = x.as_str().filter(|s| !s.is_empty()) {
                            let role = s
                                .strip_prefix("aexus-version-asset:")
                                .context("版本媒体引用格式错误")?;
                            *x = Json::String(self.file(role, root)?);
                        }
                    } else {
                        self.paths(x, root)?;
                    }
                }
            }
            Json::Array(a) => {
                for x in a {
                    self.paths(x, root)?;
                }
            }
            _ => (),
        }
        Ok(())
    }

    pub(super) fn restore(
        &self,
        conn: &Connection,
        info: &NotebookVersionInfo,
        root: &Path,
    ) -> Result<()> {
        let study = info.owner_kind == "study";
        let id = &info.owner_id;
        let scope = if study { id.as_str() } else { "" };
        let mut docs = BTreeMap::new();
        let mut sources = document::Sources::default();
        for (k, bytes) in &self.records {
            if let Some(code) = k.strip_prefix("document-ref/") {
                let data: Json = serde_json::from_slice(bytes)?;
                let doc = data["id"].as_str().context("版本源文档标识无效")?;
                ensure!(
                    URL_SAFE_NO_PAD.encode(doc.as_bytes()) == code,
                    "版本源文档标识错误"
                );
                if !study {
                    sources.add(conn, &data)?;
                    let mut live = read_json(conn, "documents", doc)?;
                    if let Some(title) = data["title"].as_str().filter(|_| doc == id) {
                        live["title"] = json!(title);
                    }
                    docs.insert(doc.to_string(), live);
                    continue;
                }
                let live = read_json(conn, "documents", doc)
                    .with_context(|| format!("请先恢复该笔记本引用的源文档 {doc}"))?;
                ensure!(
                    live["format"] == data["format"] && live["pageCount"] == data["pageCount"],
                    "源文档格式或分页已改变 {doc}"
                );
                if let Some(pages) = data["occurrences"].as_array() {
                    let actual = live
                        .pointer("/virtualPDF/pages")
                        .and_then(Json::as_array)
                        .context("虚拟页清单已被替换")?;
                    ensure!(
                        pages.len() == actual.len()
                            && pages.iter().zip(actual).all(|(a, b)| a["id"] == b["id"]
                                && a["documentID"] == b["documentID"]
                                && a["pageIndex"] == b["pageIndex"]),
                        "源文档虚拟页已更改，无法按原页码恢复"
                    );
                } else {
                    ensure!(live.pointer("/virtualPDF/pages").is_none(), "原文已重组，无法按原页码恢复");
                }
                docs.insert(doc.to_string(), live);
            }
        }
        if study {
            let mut saved = self.value("study")?;
            ensure!(saved["id"] == *id, "版本学习集标识不一致");
            super::study::resolve(conn, id, &mut saved)?;
            let doc_ids = saved["documentIDs"].as_array().context("学习集文档无效")?;
            ensure!(
                doc_ids
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| docs.contains_key(s))),
                "学习集缺少源文档"
            );
            db::write_study(conn, &serde_json::from_value(saved.clone())?)?;
            preserve(conn, "study_sets", id, &saved)?;
            let key = format!("reader.studySet.coverPaletteIndex.{id}");
            conn.execute("DELETE FROM app_kv WHERE key=?", [&key])?;
            if self.records.contains_key("study-cover") {
                let val = self.value("study-cover")?;
                conn.execute(
                    "INSERT INTO app_kv(key,value) VALUES(?,?)",
                    params![key, val.as_str().context("学习集封面数据无效")?],
                )?;
            }
            for table in STUDY_TABLES
                .iter()
                .copied()
                .filter(|t| *t != "study_sets" && *t != "study_mind_maps")
                .chain(std::iter::once("aexus_fts"))
            {
                conn.execute(&format!("DELETE FROM {table} WHERE study_set_id=?"), [id])?;
            }
            if let Some(mut w) = self.workbook()? {
                self.paths(&mut w, root)?;
                let book: Workbook = serde_json::from_value(w.clone())?;
                db::write_workbook(conn, id, &book, None)?;
                conn.execute(
                    "UPDATE study_mind_maps SET payload_json=? WHERE study_set_id=?",
                    params![serde_json::to_string(&w)?, id],
                )?;
            } else {
                conn.execute("DELETE FROM study_mind_maps WHERE study_set_id=?", [id])?;
            }
        } else {
            let mut note = self.value("document")?;
            sources.note(id, &mut note)?;
            document::Groups::graph(self, id, root)?.guard(conn, id, &sources)?;
            let mut doc = docs.get(id).context("未知源文档")?.clone();
            let layers = document::merge_layers(&note["layers"], &doc["inkLayers"]);
            clear_document(conn, id)?;
            for (from, to) in [("bookmarks", "bookmarks"), ("folds", "pdfReadingFolds")] {
                set_optional(&mut doc, to, note.get(from));
            }
            doc["isTrashed"] = json!(false);
            doc["inkLayers"] = layers;
            db::write_document(conn, &serde_json::from_value::<AexusDocument>(doc.clone())?)?;
            preserve(conn, "documents", id, &doc)?;
            for key in ["customTOC", "virtualTOC"] {
                if let Some(toc) = note.get(key).filter(|v| !v.is_null()) {
                    let target = format!(
                        "{}.{id}",
                        if key == "customTOC" {
                            "custom_toc"
                        } else {
                            "virtual_toc.v1"
                        }
                    );
                    conn.execute(
                        "INSERT INTO app_kv(key,value) VALUES(?,?)",
                        params![target, serde_json::to_string(toc)?],
                    )?;
                }
            }
            if let Some(notes) = note["bookmarkNotes"].as_object() {
                for (p, text) in notes {
                    let page = p.parse::<u32>()?;
                    conn.execute(
                        "INSERT INTO app_kv(key,value) VALUES(?,?)",
                        params![
                            format!("bookmark_note.{id}.{page}"),
                            text.as_str().context("书签备注格式无效")?
                        ],
                    )?;
                }
            }
        }
        for (k, bytes) in &self.records {
            let Some((kind, encoded)) = k.split_once('/') else {
                continue;
            };
            let table = match kind {
                "excerpt" => "excerpts",
                "annotation" => "page_annotations",
                "paper" => "pdf_extended_notes",
                "node" => "mindmap_nodes",
                "frame" => "mindmap_frames",
                "link" => "cross_links",
                "card" => "flashcards",
                "log" => "review_logs",
                "document-ref" | "xmind-resource" | "xmind-image" => continue,
                _ => return Err(anyhow!("无法无损恢复未识别的版本记录 {k}")),
            };
            let mut value: Json = serde_json::from_slice(bytes)?;
            let row_id = value["id"]
                .as_str()
                .context("版本记录缺少标识")?
                .to_string();
            ensure!(
                URL_SAFE_NO_PAD.encode(row_id.as_bytes()) == encoded
                    && value["studySetID"] == scope,
                "版本记录归属不符"
            );
            ensure!(
                study
                    || (matches!(kind, "excerpt" | "annotation" | "paper")
                        && value["documentID"] == *id),
                "单文档版本含其他范围记录"
            );
            if let Some(doc) = value["documentID"].as_str() {
                ensure!(docs.contains_key(doc), "缺少所引用的源文档");
            }
            ensure!(
                !conn.query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?)"),
                    [&row_id],
                    |r| r.get::<_, bool>(0)
                )?,
                "历史标识已属于其他笔记本"
            );
            self.paths(&mut value, root)?;
            if !study {
                sources.apply_record(id, &mut value)?;
            }
            if !study && kind == "excerpt" {
                db::write_excerpt_row(conn, &serde_json::from_value(value.clone())?)?;
            } else {
                write_record(conn, kind, &value)?;
            }
            preserve(conn, table, &row_id, &value)?;
            if matches!(kind, "excerpt" | "node" | "card" | "annotation")
                && value["documentID"]
                    .as_str()
                    .and_then(|s| docs.get(s))
                    .is_some_and(|doc| doc["format"] == "pdf")
            {
                conn.execute(
                    "INSERT OR IGNORE INTO native_geometry(table_name,row_id) VALUES(?,?)",
                    params![table, row_id],
                )?;
            }
        }
        if self.records.contains_key("virtual-links") {
            self.restore_links(
                conn,
                &{
                    let mut links = self.value("virtual-links")?;
                    if !study {
                        for p in links["pages"].as_array_mut().into_iter().flatten() {
                            let old = p["destinationPage"].as_i64().context("缺少目标页")?;
                            let dest = sources.page(id, old)?;
                            sources.occurrence(
                                id,
                                dest,
                                p["occurrence"].as_str().context("缺少目标虚拟页")?,
                            )?;
                            let from = sources.page(
                                p["source"].as_str().context("缺少来源文档")?,
                                p["sourcePage"].as_i64().context("缺少原页")?,
                            )?;
                            p["sourcePage"] = json!(from);
                            p["destinationPage"] = json!(dest);
                        }
                        for m in links["members"].as_array_mut().into_iter().flatten() {
                            m["pageIndex"] = json!(sources
                                .page(id, m["pageIndex"].as_i64().context("缺少关联摘录页")?)?);
                        }
                    }
                    links
                },
                scope,
                if study { None } else { Some(id) },
            )?;
        }
        Ok(())
    }

    fn restore_links(
        &self,
        conn: &Connection,
        data: &Json,
        scope: &str,
        doc: Option<&String>,
    ) -> Result<()> {
        if let Some(pages) = data["pages"].as_array() {
            for p in pages {
                ensure!(
                    p["scope"] == scope && doc.is_none_or(|id| p["destination"] == *id),
                    "虚拟页归属不符"
                );
                let mut filters = p["filters"].clone();
                if let Some(groups) = filters.as_array_mut() {
                    for f in groups {
                        if let Some(m) = f.as_object_mut() {
                            if let Some(ids) = m.remove("ids") {
                                m.insert("excerptIDs".to_string(), ids);
                            }
                        }
                    }
                }
                conn.execute("INSERT INTO virtual_excerpt_pages(study_set_id,source_doc,source_page,destination_doc,destination_page,occurrence_id,filters_json) VALUES(?,?,?,?,?,?,?)",
                params![scope,p["source"].as_str(),p["sourcePage"].as_i64(),p["destination"].as_str(),p["destinationPage"].as_i64(),p["occurrence"].as_str(),serde_json::to_string(&filters)?])?;
            }
        }
        if let Some(members) = data["members"].as_array() {
            for m in members {
                ensure!(
                    m["studySetID"] == scope && doc.is_none_or(|id| m["documentID"] == *id),
                    "虚拟摘录归属不符"
                );
                conn.execute("INSERT INTO virtual_excerpt_members(excerpt_id,group_id,study_set_id,document_id,page_index,is_origin,linked_node_id) VALUES(?,?,?,?,?,?,?)",
                params![m["excerptID"].as_str(),m["groupID"].as_str(),scope,m["documentID"].as_str(),m["pageIndex"].as_i64(),m["isOrigin"].as_bool(),m["linkedNodeID"].as_str().unwrap_or("")])?;
            }
        }
        Ok(())
    }
}

fn fs_create_private(root: &Path, path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)?;
    ensure!(
        std::fs::canonicalize(path)?.starts_with(std::fs::canonicalize(root)?),
        "媒体目录超出资料库范围"
    );
    Ok(())
}
fn write_record(conn: &Connection, kind: &str, v: &Json) -> Result<()> {
    match kind {
        "excerpt" => db::write_excerpt(conn, &serde_json::from_value(v.clone())?)?,
        "annotation" => db::write_annotation(conn, &serde_json::from_value(v.clone())?)?,
        "paper" => db::write_note(conn, &serde_json::from_value(v.clone())?)?,
        "card" => db::write_card(conn, &serde_json::from_value(v.clone())?)?,
        "log" => db::write_log(conn, &serde_json::from_value(v.clone())?)?,
        "node" => {
            let n: MindMapNode = serde_json::from_value(v.clone())?;
            conn.execute("INSERT INTO mindmap_nodes(id,study_set_id,parent_id,sort_order,x,y,width,height,updated_at,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)",
            params![n.id,n.study_set_id,n.parent_id,n.sort_order,n.x,n.y,n.width,n.height,n.updated_at,serde_json::to_string(v)?])?;
        }
        "frame" => {
            conn.execute(
                "INSERT INTO mindmap_frames(id,study_set_id,payload_json) VALUES(?,?,?)",
                params![
                    v["id"].as_str(),
                    v["studySetID"].as_str(),
                    serde_json::to_string(v)?
                ],
            )?;
        }
        "link" => {
            conn.execute("INSERT INTO cross_links(id,study_set_id,source_node_id,target_node_id,payload_json) VALUES(?,?,?,?,?)",params![v["id"].as_str(),v["studySetID"].as_str(),v["sourceNodeID"].as_str(),v["targetNodeID"].as_str(),serde_json::to_string(v)?])?;
        }
        _ => return Err(anyhow!("未知版本记录类型")),
    }
    Ok(())
}
