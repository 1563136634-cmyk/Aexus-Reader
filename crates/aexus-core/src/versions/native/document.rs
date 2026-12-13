use super::*;
use std::path::{Component, PathBuf};

pub(super) fn library_root(conn: &Connection) -> PathBuf {
    conn.path()
        .and_then(|p| Path::new(p).parent())
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .to_owned()
}
fn text<'a>(v: &'a Json, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("历史来源缺少 {key}"))
}

fn locator(p: &str, root: &Path) -> String {
    // SQLite can return /private/var for a library opened through /var, and Windows
    // canonicalize returns \\?\ prefixes unless stripped via canonicalize_portable.
    let canonical_root = crate::portable_path::canonicalize_portable(root);
    let root_ref = canonical_root.as_deref().unwrap_or(root);
    let path = Path::new(p);
    let canonical;
    let path = if path.starts_with(root_ref) {
        path
    } else {
        canonical = crate::portable_path::canonicalize_portable(path).ok();
        canonical.as_deref().unwrap_or(path)
    };
    for (folder, prefix) in [("ManagedDocuments", "managed:"), ("Media", "media:")] {
        if let Ok(rel) = path.strip_prefix(root_ref.join(folder)) {
            return format!(
                "{prefix}{}",
                rel.to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/")
            );
        }
    }
    format!("file:{p}")
}

fn resolve(conn: &Connection, value: &Json) -> Result<Option<PathBuf>> {
    let Some(raw) = value.as_str().filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let alias = format!(
        "library.backup.locator/{}",
        hex::encode(Sha256::digest(raw.as_bytes()))
    );
    let alias: Option<String> = conn
        .query_row("SELECT value FROM app_kv WHERE key=?", [alias], |r| {
            r.get(0)
        })
        .optional()?;
    let root = library_root(conn);
    let (folder, suffix) = if let Some(ref rel) = alias {
        let (folder, suffix) = rel.split_once('/').context("历史源路径别名无效")?;
        ensure!(
            matches!(folder, "ManagedDocuments" | "Media"),
            "历史源路径别名越界"
        );
        (folder, suffix)
    } else if let Some(s) = raw.strip_prefix("managed:") {
        ("ManagedDocuments", s)
    } else if let Some(s) = raw.strip_prefix("media:") {
        ("Media", s)
    } else if raw.starts_with("file:") {
        // An absolute path in an old snapshot does not identify a file on
        // this machine. Only a packaged alias above can bind it to this library.
        return Ok(None);
    } else {
        return Err(anyhow!("未知的历史源位置 {raw}"));
    };
    ensure!(
        suffix.split('/').all(|x| !x.is_empty()
            && x != "."
            && x != ".."
            && !x.contains(['\\', ':'])
            && !x.chars().any(char::is_control))
            && Path::new(suffix)
                .components()
                .all(|x| matches!(x, Component::Normal(_))),
        "历史源路径越界"
    );
    let folder = root.join(folder);
    let path = crate::portable_path::join_portable(&folder, suffix);
    if path.exists() {
        ensure!(
            crate::portable_path::canonicalize_portable(&path)?
                .starts_with(crate::portable_path::canonicalize_portable(&folder)?),
            "历史源路径越界"
        );
    }
    Ok(Some(path))
}

fn reference(doc: &Json, root: &Path, owned: Option<&BTreeSet<String>>) -> Result<Json> {
    let mut out = json!({"id":text(doc,"id")?,"format":text(doc,"format")?,"title":doc["title"],"pageCount":doc["pageCount"],"file":locator(doc["filePath"].as_str().unwrap_or(""),root),"mediaInfo":doc["mediaInfo"]});
    for (pointer, key) in [
        ("/originalFilePath", "original"),
        ("/virtualPDF/basePDFPath", "base"),
    ] {
        if let Some(path) = doc.pointer(pointer).and_then(Json::as_str) {
            out[key] = json!(locator(path, root));
        }
    }
    // An import's external original may later name an unrelated file.
    // The managed reading copy (or the base of a virtual PDF) is stable.
    if out["original"].as_str().is_some_and(|s| s.starts_with("file:")) {
        out["original"] = out.get("base").unwrap_or(&out["file"]).clone();
    }
    if let Some(pages) = doc.pointer("/virtualPDF/pages").and_then(Json::as_array) {
        let mut list = Vec::new();
        for p in pages {
            let mut selection = p["sourceSelection"].clone();
            if let (Some(ids), Some(allowed)) = (
                selection.get_mut("excerptIDs").and_then(Json::as_array_mut),
                owned,
            ) {
                ids.retain(|v| v.as_str().is_some_and(|s| allowed.contains(s)));
            }
            let mut folds = p["recoveredFoldIDs"].clone();
            if let Some(ids) = folds.as_array_mut() {
                ids.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
            }
            list.push(json!({"id":p["id"],"documentID":p["documentID"],"pageIndex":p["pageIndex"],"selection":selection,"sourceOccurrence":p["sourceOccurrenceID"],"recovered":p["recoveredSourceNotes"],"recoveredFolds":folds}));
        }
        out["occurrences"] = Json::Array(list);
    }
    Ok(out)
}

// A restore keeps the live document files. Compare the title and page
// identities, without treating a move to another library as a page edit.
pub(in crate::versions) fn preview_metadata(image: &DatabaseImage) -> Result<Json> {
    let mut data = document_payload(image)?;
    if let Some(refs) = data["documentRefs"].as_object_mut() {
        for fields in refs.values_mut().filter_map(Json::as_object_mut) {
            for key in ["file", "original", "base"] {
                fields.remove(key);
            }
        }
    }
    Ok(data)
}

pub(super) fn projected(conn: &Connection, id: &str) -> Result<Json> {
    let owner = read_json(conn, "documents", id)?;
    let mut pending = vec![id.to_string()];
    let mut owned = BTreeSet::new();
    for table in ["excerpts", "page_annotations"] {
        let mut q=conn.prepare(&format!("SELECT id,json_extract(payload_json,'$.attachedNotebookAnchor.sourceDocumentID') FROM {table} WHERE study_set_id='' AND document_id=?"))?;
        for row in q.query_map([id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })? {
            let (row, source) = row?;
            if table == "excerpts" {
                owned.insert(row);
            }
            if let Some(source) = source {
                pending.push(source);
            }
        }
    }
    let mut q=conn.prepare("SELECT DISTINCT source_doc FROM virtual_excerpt_pages WHERE study_set_id='' AND destination_doc=?")?;
    for row in q.query_map([id], |r| r.get::<_, String>(0))? {
        pending.push(row?);
    }
    let root = library_root(conn);
    let mut refs = BTreeMap::new();
    while let Some(doc) = pending.pop() {
        if refs.contains_key(&doc) {
            continue;
        }
        let live =
            read_json(conn, "documents", &doc).with_context(|| format!("历史来源缺失 {doc}"))?;
        let item = reference(&live, &root, Some(&owned))?;
        if let Some(pages) = item["occurrences"].as_array() {
            for p in pages {
                pending.push(text(p, "documentID")?.to_owned());
                if let Some(source) = p.pointer("/selection/documentID").and_then(Json::as_str) {
                    pending.push(source.to_owned());
                }
            }
        }
        refs.insert(doc, item);
    }
    let mut out = json!({"id":id,"documentRefs":refs,"bookmarks":owner["bookmarks"],"inkLayers":owner["inkLayers"],"pdfReadingFolds":owner["pdfReadingFolds"]});
    if let Some(layer) = out.get_mut("inkLayers").filter(|v| v.is_object()) {
        layer["activeID"] = json!("default");
        layer["referenceID"] = Json::Null;
        layer["bindsTextboxes"] = json!(false);
    }
    Ok(out)
}

fn attach(conn: &Connection, r: &Json) -> Result<Json> {
    let id = text(r, "id")?;
    let fmt: crate::models::DocumentFormat = serde_json::from_value(r["format"].clone())?;
    let file = resolve(conn, &r["file"])?;
    let original = resolve(conn, &r["original"])?;
    let file = file
        .as_ref()
        .filter(|p| p.is_file())
        .or_else(|| {
            original
                .as_ref()
                .filter(|p| r["occurrences"].is_null() && p.is_file())
        })
        .with_context(|| format!("找不到历史源文档 {id}"))?;
    let count = i32::try_from(r["pageCount"].as_i64().context("历史文档分页无效")?)?;
    let size = i64::try_from(std::fs::metadata(file)?.len())?;
    let mut doc = AexusDocument::new(
        text(r, "title")?,
        file.to_string_lossy().into_owned(),
        fmt,
        count,
        size,
    );
    doc.id = id.into();
    doc.original_file_path = original.as_ref().map(|p| p.to_string_lossy().into_owned());
    doc.media_info = serde_json::from_value(r["mediaInfo"].clone())?;
    let pages = match fmt {
        crate::models::DocumentFormat::Image | crate::models::DocumentFormat::Media => Vec::new(),
        _ => crate::import::inspect_source(&mut doc, None)?,
    };
    ensure!(doc.page_count == count, "历史文档分页不同：{id}");
    let mut doc = serde_json::to_value(doc)?;
    if let Some(pages) = r["occurrences"].as_array() {
        ensure!(pages.len() == usize::try_from(count)?, "历史虚拟页数不匹配");
        doc["virtualPDF"] = json!({"pages":pages.iter().map(|p|json!({"id":p["id"],"documentID":p["documentID"],"pageIndex":p["pageIndex"],"sourceSelection":p["selection"],"sourceOccurrenceID":p["sourceOccurrence"],"recoveredSourceNotes":p["recovered"],"recoveredFoldIDs":p["recoveredFolds"]})).collect::<Vec<_>>(),"basePDFPath":resolve(conn,&r["base"])?.map(|p|p.to_string_lossy().into_owned())});
    }
    db::write_document(conn, &serde_json::from_value(doc.clone())?)?;
    preserve(conn, "documents", id, &doc)?;
    for (index, title, body) in pages {
        db::write_page(conn, id, index, &title, &body, "")?;
    }
    Ok(doc)
}

struct Source {
    live: Json,
    captured: i64,
    positions: Option<BTreeMap<i64, i64>>,
}

// Share virtual-page identity checks with standalone document history. A study
// snapshot stores page identity only and cannot recreate a missing document.
pub(in crate::versions) fn study_positions(conn: &Connection, saved: &Json) -> Result<Option<Vec<usize>>> {
    let mut sources = Sources::default();
    sources.add(conn, saved)?;
    let source = &sources.entries[text(saved, "id")?];
    let Some(positions) = &source.positions else {
        return Ok(None);
    };
    let inverse: Vec<_> = (0..source.captured)
        .map(|old| positions.get(&old).map_or(usize::MAX, |&new| new as usize))
        .collect();
    Ok((!inverse.iter().copied().eq(0..inverse.len())).then_some(inverse))
}

#[derive(Default)]
pub(super) struct Sources {
    entries: BTreeMap<String, Source>,
    legacy: bool,
}
impl Sources {
    pub(super) fn add(&mut self, conn: &Connection, r: &Json) -> Result<()> {
        let id = text(r, "id")?;
        let saved = r["pageCount"]
            .as_i64()
            .filter(|n| *n >= 0)
            .context("历史源分页无效")?;
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM documents WHERE id=?)",
            [id],
            |row| row.get(0),
        )?;
        let live = if exists {
            read_json(conn, "documents", id)?
        } else {
            attach(conn, r)?
        };
        ensure!(live["format"] == r["format"], "历史源文件格式已改变 {id}");
        let actual = live.pointer("/virtualPDF/pages").and_then(Json::as_array);
        let mut positions = None;
        if let Some(old) = r["occurrences"].as_array() {
            let actual = actual.context("历史虚拟页被替换")?;
            ensure!(old.len() == usize::try_from(saved)?, "历史虚拟页数无效");
            let mut by_id = BTreeMap::new();
            for (i, p) in actual.iter().enumerate() {
                ensure!(
                    by_id
                        .insert(text(p, "id")?.to_ascii_lowercase(), (i, p))
                        .is_none(),
                    "当前虚拟页标识重复"
                );
            }
            let mut map = BTreeMap::new();
            let mut seen = BTreeSet::new();
            for (i, p) in old.iter().enumerate() {
                let key = text(p, "id")?.to_ascii_lowercase();
                ensure!(seen.insert(key.clone()), "历史虚拟页标识重复");
                if let Some((n, v)) = by_id.get(&key) {
                    if v["documentID"] == p["documentID"] && v["pageIndex"] == p["pageIndex"] {
                        map.insert(i as i64, *n as i64);
                    }
                }
            }
            positions = Some(map);
        } else if let Some(pages) = actual {
            let mut map = BTreeMap::new();
            for (i, p) in pages.iter().enumerate() {
                if p["documentID"] == id && p["sourceSelection"].is_null() {
                    let old = p["pageIndex"].as_i64().context("虚拟来源页无效")?;
                    map.entry(old).or_insert(i as i64);
                }
            }
            positions = Some(map);
        } else {
            ensure!(
                live["pageCount"].as_i64() == Some(saved),
                "历史源文件分页不同 {id}"
            );
        }
        ensure!(
            self.entries
                .insert(
                    id.to_owned(),
                    Source {
                        live,
                        captured: saved,
                        positions
                    }
                )
                .is_none(),
            "历史源标识重复"
        );
        Ok(())
    }
    pub(super) fn image(conn: &Connection, saved: &Json) -> Result<Self> {
        let mut result = Self::default();
        if let Some(entries) = saved["documentRefs"].as_object() {
            for (key, r) in entries {
                ensure!(text(r, "id")? == key, "历史来源标识不符");
                result.add(conn, r)?;
            }
        } else {
            result.legacy = true;
            result.add(conn, &reference(saved, &library_root(conn), None)?)?;
        }
        ensure!(
            result.entries.contains_key(text(saved, "id")?),
            "历史缺少归属来源"
        );
        Ok(result)
    }
    pub(super) fn page(&self, doc: &str, old: i64) -> Result<i64> {
        let Some(s) = self.entries.get(doc) else {
            if self.legacy && old >= 0 {
                return Ok(old);
            }
            return Err(anyhow!("历史缺少原文 {doc}"));
        };
        ensure!((0..s.captured).contains(&old), "历史页码越界 {doc} · {old}");
        let n = match &s.positions {
            Some(map) => *map
                .get(&old)
                .with_context(|| format!("历史引用的原页已移除或替换 {doc} · {}", old + 1))?,
            None => old,
        };
        ensure!(
            (0..s.live["pageCount"].as_i64().context("原文页数无效")?).contains(&n),
            "当前页码越界 {doc}"
        );
        Ok(n)
    }
    pub(super) fn apply_record(&self, doc: &str, v: &mut Json) -> Result<()> {
        let n = self.page(doc, v["pageIndex"].as_i64().context("记录页码无效")?)?;
        v["pageIndex"] = json!(n);
        if let Some(anchor) = v.get_mut("textGeometryAnchor").filter(|a| a.is_object()) {
            anchor["sectionIndex"] = json!(n);
        }
        if let Some(a) = v
            .get_mut("attachedNotebookAnchor")
            .filter(|a| a.is_object())
        {
            let src = text(a, "sourceDocumentID")?;
            let new = self.page(
                src,
                a["sourcePageIndex"].as_i64().context("附属笔记原页无效")?,
            )?;
            if let (Some(occ), Some(entry)) = (a["virtualPageID"].as_str(), self.entries.get(src)) {
                ensure!(
                    entry
                        .live
                        .pointer("/virtualPDF/pages")
                        .and_then(Json::as_array)
                        .and_then(|p| p.get(new as usize))
                        .and_then(|p| p["id"].as_str())
                        .is_some_and(|id| id.eq_ignore_ascii_case(occ)),
                    "附属笔记的原页已替换"
                );
            }
            a["sourcePageIndex"] = json!(new);
        }
        Ok(())
    }
    pub(super) fn tree(&self, doc: &str, v: &mut Json) -> Result<()> {
        if let Some(page) = v.get_mut("pageIndex") {
            *page = json!(self.page(doc, page.as_i64().context("目录/折叠页索引无效")?)?);
        }
        if let Some(items) = v.as_array_mut() {
            for item in items {
                self.tree(doc, item)?;
            }
        } else if let Some(map) = v.as_object_mut() {
            for key in ["items", "children", "bands"] {
                if let Some(child) = map.get_mut(key) {
                    self.tree(doc, child)?;
                }
            }
        }
        Ok(())
    }
    pub(super) fn note(&self, doc: &str, v: &mut Json) -> Result<()> {
        if let Some(pages) = v.get_mut("bookmarks").and_then(Json::as_array_mut) {
            for p in pages {
                *p = json!(self.page(doc, p.as_i64().context("书签页无效")?)?);
            }
        }
        for key in ["customTOC", "virtualTOC", "folds", "pdfReadingFolds"] {
            if let Some(tree) = v.get_mut(key) {
                self.tree(doc, tree)?;
            }
        }
        if let Some(notes) = v.get_mut("bookmarkNotes").and_then(Json::as_object_mut) {
            for (k, text) in std::mem::take(notes) {
                let key = self.page(doc, k.parse()?)?.to_string();
                ensure!(notes.insert(key, text).is_none(), "书签备注目标重复");
            }
        }
        Ok(())
    }
    pub(super) fn occurrence(&self, doc: &str, page: i64, occ: &str) -> Result<()> {
        if let Some(s) = self.entries.get(doc) {
            ensure!(
                s.live
                    .pointer("/virtualPDF/pages")
                    .and_then(Json::as_array)
                    .and_then(|p| p.get(page as usize))
                    .and_then(|p| p["id"].as_str())
                    .is_some_and(|id| id.eq_ignore_ascii_case(occ)),
                "关联摘录的目标虚拟页已替换"
            );
        }
        Ok(())
    }
}

pub(super) fn merge_layers(old: &Json, live: &Json) -> Json {
    if !old.is_object() {
        return old.clone();
    }
    let valid = |id: &str| {
        id == "default"
            || old["customLayers"]
                .as_array()
                .is_some_and(|layers| layers.iter().any(|l| l["id"] == id))
    };
    let mut layers = old.clone();
    if let Some(active) = live["activeID"].as_str().filter(|s| valid(s)) {
        layers["activeID"] = json!(active);
    }
    let reference = live["referenceID"]
        .as_str()
        .filter(|r| valid(r) && layers["activeID"].as_str() != Some(*r));
    layers["referenceID"] = json!(reference);
    if let Some(binds) = live["bindsTextboxes"].as_bool() {
        layers["bindsTextboxes"] = json!(binds);
    }
    layers
}

/// Cross-document synchronization groups belong to every participating notebook.
/// A restore can replace this notebook's membership only while other notebooks agree.
#[derive(Default)]
pub(super) struct Groups {
    members: BTreeMap<String, Vec<(String, bool)>>,
    excerpts: BTreeMap<String, Json>,
    native: BTreeSet<String>,
}

impl Groups {
    pub(super) fn from_image(image: &DatabaseImage) -> Result<Self> {
        let mut out = Self::default();
        out.native.extend(
            image
                .native_pending
                .iter()
                .filter(|(t, _)| t == "excerpts")
                .map(|(_, id)| id.clone()),
        );
        for (name, members) in [("excerpts", false), ("virtual_excerpt_members", true)] {
            let t = image.tables.get(name).context("缺少关联摘录快照")?;
            for row in &t.rows {
                if members {
                    out.members
                        .entry(string_cell(t, row, "group_id")?.to_owned())
                        .or_default()
                        .push((
                            string_cell(t, row, "excerpt_id")?.to_owned(),
                            index_cell(t, row, "is_origin")? != 0,
                        ));
                } else {
                    out.excerpts.insert(
                        string_cell(t, row, "id")?.to_owned(),
                        serde_json::from_str(string_cell(t, row, "payload_json")?)?,
                    );
                }
            }
        }
        Ok(out)
    }
    pub(super) fn graph(graph: &Graph, scope: &str, root: &Path) -> Result<Self> {
        let mut out = Self::default();
        if graph.records.contains_key("virtual-links") {
            let links = graph.value("virtual-links")?;
            for m in links["members"].as_array().into_iter().flatten() {
                ensure!(
                    m["studySetID"] == "" && m["documentID"] == scope,
                    "关联摘录归属错误"
                );
                out.members
                    .entry(text(m, "groupID")?.to_owned())
                    .or_default()
                    .push((
                        text(m, "excerptID")?.to_owned(),
                        m["isOrigin"].as_bool().context("关联来源类型无效")?,
                    ));
            }
        }
        for (key, raw) in graph
            .records
            .iter()
            .filter(|(key, _)| key.starts_with("excerpt/"))
        {
            let mut v: Json = serde_json::from_slice(raw)?;
            graph.paths(&mut v, root)?;
            let id = text(&v, "id")?.to_owned();
            ensure!(
                key == &format!("excerpt/{}", URL_SAFE_NO_PAD.encode(&id)),
                "关联摘录标识无效"
            );
            out.native.insert(id.clone());
            out.excerpts.insert(id, v);
        }
        Ok(out)
    }
    pub(super) fn guard(&self, conn: &Connection, doc: &str, sources: &Sources) -> Result<()> {
        let mut groups: BTreeSet<_> = self.members.keys().cloned().collect();
        let mut q=conn.prepare("SELECT DISTINCT group_id FROM virtual_excerpt_members WHERE study_set_id='' AND document_id=?")?;
        for g in q.query_map([doc], |r| r.get::<_, String>(0))? {
            groups.insert(g?);
        }
        for g in groups {
            let owned = self.members.get(&g).map(Vec::as_slice).unwrap_or_default();
            let mut q=conn.prepare("SELECT m.is_origin,e.payload_json,EXISTS(SELECT 1 FROM native_geometry n WHERE n.table_name='excerpts' AND n.row_id=e.id) FROM virtual_excerpt_members m LEFT JOIN excerpts e ON e.id=m.excerpt_id AND e.study_set_id='' AND e.document_id=m.document_id WHERE m.study_set_id='' AND m.group_id=? AND m.document_id<>?")?;
            let foreign = q
                .query_map(params![g, doc], |r| {
                    Ok((
                        r.get::<_, bool>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let home_origin = owned.iter().any(|(_, o)| *o);
            if foreign.is_empty() {
                ensure!(
                    owned.is_empty() || home_origin,
                    "关联摘录的原笔记本不可用 {g}"
                );
                continue;
            }
            ensure!(
                foreign.iter().any(|(o, _, _)| *o) != home_origin,
                "其他笔记本的摘录归属已改变 {g}"
            );
            for (id, _) in owned {
                let v = self.excerpts.get(id).context("关联摘录缺失")?;
                let target_page =
                    sources.page(doc, v["pageIndex"].as_i64().context("关联摘录页无效")?)?;
                for (_, raw, native) in &foreign {
                    let other: Json = serde_json::from_str(raw)?;
                    ensure!(
                        same_shared(
                            conn,
                            v,
                            target_page,
                            self.native.contains(id),
                            &other,
                            *native
                        )?,
                        "其他文档的关联摘录已修改 {g}"
                    );
                }
            }
        }
        Ok(())
    }
}
fn normalized_rects(
    conn: &Connection,
    doc: &str,
    page: i64,
    rects: &[crate::models::CodableRect],
    native: bool,
) -> Result<Vec<crate::models::CodableRect>> {
    if !native || rects.is_empty() {
        return Ok(rects.to_vec());
    }
    let d = read_json(conn, "documents", doc)?;
    if d["format"] != "pdf" {
        return Ok(rects.to_vec());
    }
    crate::pdf_engine::normalize_native_pdf_rects(
        Path::new(text(&d, "filePath")?),
        i32::try_from(page)?,
        rects,
    )
}
fn same_shared(
    conn: &Connection,
    a: &Json,
    target_page: i64,
    a_native: bool,
    b: &Json,
    b_native: bool,
) -> Result<bool> {
    let left: Excerpt = serde_json::from_value(a.clone())?;
    let right: Excerpt = serde_json::from_value(b.clone())?;
    if left.kind != right.kind
        || left.text != right.text
        || left.ocr_text != right.ocr_text
        || left.color_index != right.color_index
        || left.cloze_spans != right.cloze_spans
        || left.tags != right.tags
        || left.is_emphasis != right.is_emphasis
        || left.comment_text != right.comment_text
        || left.media_range != right.media_range
        || left.rects.len() != right.rects.len()
    {
        return Ok(false);
    }
    if a_native != b_native || left.rects != right.rects {
        let l = normalized_rects(conn, &left.document_id, target_page, &left.rects, a_native)?;
        let r = normalized_rects(
            conn,
            &right.document_id,
            i64::from(right.page_index),
            &right.rects,
            b_native,
        )?;
        if !l.iter().zip(&r).all(|(x, y)| {
            [
                (x.x, y.x),
                (x.y, y.y),
                (x.width, y.width),
                (x.height, y.height),
            ]
            .iter()
            .all(|(u, v)| (u - v).abs() <= 0.000002)
        }) {
            return Ok(false);
        }
    }
    if left.image_path == right.image_path {
        return Ok(true);
    }
    match (left.image_path, right.image_path) {
        (Some(x), Some(y)) => Ok(std::fs::read(x)? == std::fs::read(y)?),
        _ => Ok(false),
    }
}
