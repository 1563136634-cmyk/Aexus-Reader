use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::OptionalExtension;
use serde_json::{json, Value as Json};
pub(super) struct Copies {
    namespace: Uuid,
}
fn table_kind(t: &str) -> &str {
    match t {
        "folders" => "folder",
        "documents" => "doc",
        "study_sets" => "study",
        "excerpts" => "excerpt",
        "page_annotations" => "annotation",
        "pdf_extended_notes" => "paper",
        "mindmap_nodes" => "node",
        "mindmap_frames" => "frame",
        "cross_links" => "link",
        "flashcards" => "card",
        "review_logs" => "log",
        _ => "",
    }
}
fn record_kind(k: &str) -> Option<&'static str> {
    Some(match k {
        "document-ref" => "doc",
        "topic" | "xmind-image" | "node" => "node",
        "frame" => "frame",
        "link" => "link",
        "excerpt" => "excerpt",
        "paper" => "paper",
        "card" => "card",
        "annotation" => "annotation",
        "log" => "log",
        _ => return None,
    })
}
fn entity_field(k: &str) -> Option<&'static str> {
    Some(match k {
        "documentID" | "documentId" | "aexusDocumentID" | "aexus.margin.documentID" | "documentIDs" | "activeDocumentID"
        | "sourceDocumentID" | "notebookDocumentID" | "sourceDocumentId" => "doc",
        "studySetID" | "studySetId" => "study",
        "folderID" | "folderId" => "folder",
        "excerptID"
        | "aexusExcerptID"
        | "excerptId"
        | "sourceExcerptID"
        | "mergedExcerptIDs"
        | "excerptIDs"
        | "groupID"
        | "aexus.margin.excerptIDs"
        | "aexus.margin.seenCaptures" => "excerpt",
        "nodeID"
        | "nodeIDs"
        | "sourceNodeID"
        | "targetNodeID"
        | "linkedNodeID"
        | "linkedNodeIDs"
        | "childMindMapOwnerID"
        | "aexus.margin.childMapID"
        | "aexus.margin.legacyNodeID" => "node",
        "cardID" | "cardId" => "card",
        _ => return None,
    })
}
fn string_cell(v: &Value) -> Option<&str> {
    match v {
        Value::Text(s) => Some(s),
        _ => None,
    }
}
impl Copies {
    pub(super) fn new() -> Self {
        Self {
            namespace: Uuid::new_v4(),
        }
    }
    pub(super) fn id(&self, kind: &str, old: &str) -> String {
        if old.is_empty() {
            return String::new();
        }
        if kind == "card" {
            if let Some((base, ordinal)) = old.rsplit_once("#c") {
                if !ordinal.is_empty() && ordinal.bytes().all(|b| b.is_ascii_digit()) {
                    return format!("{}#c{ordinal}", self.id(kind, base));
                }
            }
        }
        let seed = if matches!(kind, "node" | "frame" | "link") {
            Uuid::parse_str(old)
                .unwrap_or_else(|_| {
                    let d = Sha256::digest(old.as_bytes());
                    let mut a = [0; 16];
                    a.copy_from_slice(&d[..16]);
                    Uuid::from_bytes(a)
                })
                .to_string()
                .to_uppercase()
        } else {
            old.into()
        };
        let d = Sha256::digest(
            format!("aexus-library-copy-v1\0{}\0{kind}\0{seed}", self.namespace).as_bytes(),
        );
        let mut bytes = [0; 16];
        bytes.copy_from_slice(&d[..16]);
        bytes[6] = bytes[6] & 15 | 128;
        bytes[8] = bytes[8] & 63 | 128;
        Uuid::from_bytes(bytes).to_string().to_uppercase()
    }
    fn map_value(&self, v: &mut Json, kind: &str) {
        match v {
            Json::String(s) => *s = self.id(kind, s),
            Json::Array(xs) => {
                for x in xs {
                    self.map_value(x, kind)
                }
            }
            _ => (),
        }
    }
    fn role(&self, role: &str) -> Result<String> {
        let mut p = role.splitn(3, '/');
        let group = p.next().unwrap_or_default();
        let Some(kind) = record_kind(group) else {
            return Ok(role.to_owned());
        };
        let key = p.next().context("历史记录名缺少标识")?;
        let decoded = String::from_utf8(URL_SAFE_NO_PAD.decode(key)?)?;
        ensure!(!decoded.is_empty(), "版本记录标识为空");
        let mut out = format!(
            "{group}/{}",
            URL_SAFE_NO_PAD.encode(self.id(kind, &decoded))
        );
        if let Some(suffix) = p.next() {
            out.push('/');
            out.push_str(suffix);
        }
        Ok(out)
    }
    fn json(&self, v: &mut Json, kind: &str) -> Result<()> {
        if let Some(items) = v.as_array_mut() {
            for x in items {
                self.json(x, kind)?;
            }
            return Ok(());
        }
        let Some(obj) = v.as_object_mut() else {
            return Ok(());
        };
        for (k, x) in obj {
            let k = k.as_str();
            if k == "id" && !kind.is_empty() {
                self.map_value(x, kind);
                continue;
            }
            if let Some(entity) = entity_field(k) {
                self.map_value(x, entity);
                continue;
            }
            match k {
                "parentID" | "parentId" if matches!(kind, "folder" | "node") => {
                    self.map_value(x, kind)
                }
                "source" | "target" | "end1" | "end2" if kind == "link" => {
                    self.map_value(x, "node")
                }
                "scope" if kind == "virtualPage" => self.map_value(x, "study"),
                "source" | "destination" if kind == "virtualPage" => self.map_value(x, "doc"),
                "topics" if matches!(kind, "frame" | "summary") => self.map_value(x, "node"),
                "ids" if kind == "filter" => self.map_value(x, "excerpt"),
                "root" | "floating" | "children" | "aexus.margin.nodeDetails" => {
                    self.json(x, "node")?
                }
                "relationships" => self.json(x, "link")?,
                "boundaries" => self.json(x, "frame")?,
                "summaries" => self.json(x, "summary")?,
                "filters" => self.json(x, "filter")?,
                "pages" if kind == "virtual-links" => self.json(x, "virtualPage")?,
                "topics" if kind == "clone" => {
                    if let Some(values) = x.as_object_mut() {
                        let prior = std::mem::take(values);
                        for (key, mut val) in prior {
                            self.map_value(&mut val, "node");
                            values.insert(self.id("node", &key), val);
                        }
                    }
                }
                "__aexusCloneProvenance" => self.json(x, "clone")?,
                "sourceVersions" | "inkLayersByDocument" | "documentRefs" => {
                    if let Some(values) = x.as_object_mut() {
                        let prior = std::mem::take(values);
                        for (key, mut val) in prior {
                            if k == "documentRefs" {
                                self.json(&mut val, "doc")?;
                            }
                            values.insert(self.id("doc", &key), val);
                        }
                    }
                }
                "imagePath" | "mediaPath" | "audioPath" => {
                    if let Some(role) = x
                        .as_str()
                        .and_then(|s| s.strip_prefix("aexus-version-asset:"))
                    {
                        *x = Json::String(format!("aexus-version-asset:{}", self.role(role)?));
                    }
                }
                "link" if kind == "node" => {
                    if let Some(s) = x.as_str().and_then(|s| s.strip_prefix("xmind:#")) {
                        if Uuid::parse_str(s).is_ok() {
                            *x = Json::String(format!("xmind:#{}", self.id("node", s)));
                        }
                    }
                }
                // These dictionaries are opaque user content, including binary workbook resources.
                "resources" | "style" | "styles" | "data" | "attributes" | "userInfo" => (),
                _ => self.json(x, "")?,
            }
        }
        Ok(())
    }
    pub(super) fn setting(&self, key: &mut String, value: &mut String) -> Result<bool> {
        for (prefix, kind) in [
            ("virtual_toc.v1.", "doc"),
            ("custom_toc.", "doc"),
            ("reader.image.source.", "doc"),
            ("reader.studySet.coverPaletteIndex.", "study"),
            ("study.map.revision-floor.", "study"),
            ("notebook.restore/document/", "doc"),
            ("notebook.restore/study/", "study"),
            ("focused_branch_", "study"),
            ("focused_node_", "study"),
        ] {
            if let Some(id) = key.strip_prefix(prefix) {
                *key = format!("{prefix}{}", self.id(kind, id));
                if prefix.starts_with("focused_") {
                    *value = self.id("node", value);
                }
                return Ok(true);
            }
        }
        if let Some((id, p)) = key
            .strip_prefix("bookmark_note.")
            .and_then(|s| s.rsplit_once('.'))
        {
            if p.parse::<u32>().is_ok() {
                *key = format!("bookmark_note.{}.{p}", self.id("doc", id));
                return Ok(true);
            }
        }
        Ok(false)
    }
    pub(super) fn row(&self, t: &str, fields: &[String], values: &mut [Value]) -> Result<()> {
        let get = |name: &str| {
            fields
                .iter()
                .position(|x| x == name)
                .and_then(|i| values.get(i))
                .and_then(string_cell)
                .unwrap_or_default()
                .to_string()
        };
        let doc = get("document_id");
        let entity = get("entity_kind");
        let marked = get("table_name");
        let old_key = get("key");
        let kind = table_kind(t);
        for (key, cell) in fields.iter().zip(values) {
            let Value::Text(s) = cell else { continue };
            let col = key.as_str();
            let idkind = match col {
                "id" => kind,
                "parent_id" if t == "folders" => "folder",
                "parent_id" => "node",
                "folder_id" => "folder",
                "document_id" | "source_doc" | "destination_doc" => "doc",
                "study_set_id" => "study",
                "excerpt_id" | "group_id" => "excerpt",
                "linked_node_id" | "original_node_id" | "source_node_id" | "target_node_id" => {
                    "node"
                }
                "card_id" => "card",
                "log_id" => "log",
                "row_id" if t == "native_geometry" => table_kind(&marked),
                _ => "",
            };
            if !idkind.is_empty() {
                *s = self.id(idkind, s);
                continue;
            }
            if col == "entity_id" {
                let document = self.id("doc", &doc);
                if matches!(entity.as_str(), "documentPage" | "ocrText") && !doc.is_empty() {
                    if let Some(tail) = s.strip_prefix(&doc).filter(|p| {
                        p.starts_with(":p") || p.starts_with("#p") || p.starts_with("#ocr")
                    }) {
                        *s = format!("{document}{tail}");
                        continue;
                    }
                }
                let e = match entity.as_str() {
                    "excerpt" | "ocrText" => "excerpt",
                    "mindMapNode" => "node",
                    "flashcard" => "card",
                    "comment" => "",
                    "documentPage" => return Err(anyhow!("未识别的文档页索引 {s}")),
                    _ => return Err(anyhow!("未识别的索引记录 {entity}")),
                };
                if !e.is_empty() {
                    *s = self.id(e, s);
                }
            } else if matches!(
                col,
                "payload_json" | "before_json" | "after_json" | "filters_json"
            ) {
                let mut v: Json = serde_json::from_str(s)?;
                let root_kind = if col == "filters_json" {
                    "filter"
                } else if t == "review_undo" {
                    "card"
                } else {
                    kind
                };
                self.json(&mut v, root_kind)?;
                *s = serde_json::to_string(&v)?;
            } else if t == "app_kv" && col == "key" {
                let mut ignored = String::new();
                ensure!(
                    self.setting(s, &mut ignored)?,
                    "未识别的文档版本配置 {old_key}"
                );
            }
        }
        Ok(())
    }
    fn image(&self, src: &Connection, dst: &Connection, v: &mut Json, kind: &str) -> Result<()> {
        if v.get("format").is_none() {
            for (k, t) in [
                ("studySet", "study"),
                ("workbook", ""),
                ("excerpts", "excerpt"),
                ("annotations", "annotation"),
                ("extendedNotes", "paper"),
                ("flashcards", "card"),
            ] {
                if let Some(x) = v.get_mut(k) {
                    self.json(x, t)?;
                }
            }
            return Ok(());
        }
        self.map_value(&mut v["owner"], kind);
        if let Some(sources) = v.get_mut("study_sources").and_then(Json::as_array_mut) {
            for source in sources.iter_mut() { self.json(source, "doc")?; }
            sources.sort_by(|a,b| a["id"].as_str().cmp(&b["id"].as_str()));
        }
        if let Some(rows) = v.get_mut("native_pending").and_then(Json::as_array_mut) {
            for row in rows {
                let t = table_kind(row[0].as_str().context("版本几何行无类型")?).to_owned();
                self.map_value(&mut row[1], &t);
            }
        }
        let tabs = v
            .get_mut("tables")
            .and_then(Json::as_object_mut)
            .context("版本表无效")?;
        for (t, table) in tabs {
            let fields: Vec<String> = serde_json::from_value(table["columns"].clone())?;
            let rows = table["rows"].as_array_mut().context("版本行无效")?;
            for cells in rows {
                let cells = cells.as_array_mut().context("版本内容无效")?;
                ensure!(cells.len() == fields.len(), "版本行列数不同");
                let mut vals = cells
                    .iter()
                    .map(|c| {
                        c.get("Text")
                            .and_then(Json::as_str)
                            .map(|s| Value::Text(s.to_owned()))
                            .unwrap_or(Value::Null)
                    })
                    .collect::<Vec<_>>();
                self.row(t, &fields, &mut vals)?;
                if t == "documents" {
                    if let Some(Value::Text(raw)) = fields
                        .iter()
                        .position(|k| k == "payload_json")
                        .and_then(|i| vals.get_mut(i))
                    {
                        let mut doc: Json = serde_json::from_str(raw)?;
                        if let Some(refs) = doc["documentRefs"].as_object_mut() {
                            for reference in refs.values_mut() {
                                Self::retain_source(src, dst, reference)?;
                            }
                            *raw = serde_json::to_string(&doc)?;
                        }
                    }
                }
                for (cell, new) in cells.iter_mut().zip(vals) {
                    if let Value::Text(s) = new {
                        cell["Text"] = s.into();
                    }
                }
            }
        }
        Ok(())
    }
    fn record(
        &self,
        src: &Connection,
        dst: &Connection,
        name: &str,
        data: Vec<u8>,
    ) -> Result<Vec<u8>> {
        let group = name.split('/').next().unwrap_or_default();
        if matches!(
            group,
            "xmind-resource"
                | "xmind-image"
                | "format"
                | "xmind-resource-names"
                | "study-cover"
                | "document"
        ) {
            return Ok(data);
        }
        let kind = match group {
            "xmind" => "",
            "study" => "study",
            "virtual-links" => "virtual-links",
            _ => record_kind(group).with_context(|| format!("未知的历史记录 {name}"))?,
        };
        let mut val: Json = serde_json::from_slice(&data)?;
        self.json(&mut val, kind)?;
        if group == "document-ref" {
            Self::retain_source(src, dst, &mut val)?;
        }
        val.sort_all_objects();
        Ok(serde_json::to_vec(&val)?)
    }
    fn retain_source(src: &Connection, dst: &Connection, val: &mut Json) -> Result<()> {
        for key in ["file", "original", "base"] {
            let Some(token) = val[key].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let alias: Option<String> = src
                .query_row(
                    "SELECT value FROM app_kv WHERE key=?",
                    [portable::alias_key(token)],
                    |row| row.get(0),
                )
                .optional()?;
            let rel = alias.or_else(|| portable::managed_reference(token));
            if let Some(rel) = rel {
                let retained = retained_relative(src, dst, &rel)?;
                val[key] = format!(
                    "managed:{}",
                    retained
                        .strip_prefix("ManagedDocuments/")
                        .context("invalid retained locator")?
                )
                .into();
            } else if token.starts_with("file:") {
                // A sender's path is not a source. Reuse the remapped
                // reading copy for older snapshots with an external original.
                val[key] = if key == "original" { val["file"].clone() } else { Json::Null };
            }
        }
        Ok(())
    }
    pub(super) fn history(&self, src: &Connection, dst: &Connection) -> Result<()> {
        let mut versions=src.prepare("SELECT id,owner_kind,owner_id,created_at_us,info_json FROM notebook_versions ORDER BY created_at_us,id")?;
        let mut rows = versions.query([])?;
        while let Some(row) = rows.next()? {
            let old: String = row.get(0)?;
            crate::versions::verify_stored_version(src, &old)?;
            let new = self.id("version", &old);
            let scope: String = row.get(1)?;
            let old_owner: String = row.get(2)?;
            let created: i64 = row.get(3)?;
            let owner_kind = match scope.as_str() {
                "study" => "study",
                "document" => "doc",
                _ => return Err(anyhow!("历史归属无效")),
            };
            let owner = self.id(owner_kind, &old_owner);
            let mut meta: Json = serde_json::from_str(&row.get::<_, String>(4)?)?;
            let native = meta.get("owner").is_some();
            meta["id"] = new.clone().into();
            if native {
                meta["owner"]["id"] = owner.clone().into();
            } else {
                meta["ownerId"] = owner.clone().into();
            }
            dst.execute("INSERT INTO notebook_versions(id,owner_kind,owner_id,created_at_us,info_json) VALUES(?,?,?,?,?)",params![new,scope,owner,created,meta.to_string()])?;
            let mut refs=src.prepare("SELECT r.role,r.name,r.hash,r.extension,o.bytes FROM notebook_version_refs r JOIN notebook_version_objects o ON o.hash=r.hash WHERE r.version_id=? ORDER BY r.role,r.name")?;
            let mut items = refs.query([&old])?;
            let mut records = BTreeMap::new();
            let mut assets = BTreeMap::new();
            let mut size = 0u64;
            while let Some(r) = items.next()? {
                let role: String = r.get(0)?;
                let name: String = r.get(1)?;
                let hash: String = r.get(2)?;
                let ext: String = r.get(3)?;
                let bytes: Vec<u8> = r.get(4)?;
                ensure!(
                    hex::encode(Sha256::digest(&bytes)) == hash,
                    "版本对象校验失败"
                );
                let (label, data) = match role.as_str() {
                    "record" if native => (self.role(&name)?, self.record(src, dst, &name, bytes)?),
                    "asset" if native => (self.role(&name)?, bytes),
                    "snapshot" if !native => {
                        let mut value: Json = serde_json::from_slice(&bytes)?;
                        self.image(src, dst, &mut value, owner_kind)?;
                        (name, serde_json::to_vec(&value)?)
                    }
                    "media" if !native => (name, bytes),
                    _ => return Err(anyhow!("无法处理版本引用 {role}")),
                };
                let hash = hex::encode(Sha256::digest(&data));
                size += data.len() as u64;
                match role.as_str() {
                    "asset" => {
                        assets.insert(label.clone(), json!({"hash":hash,"fileExtension":ext}));
                    }
                    "record" => {
                        records.insert(label.clone(), hash.clone());
                    }
                    "snapshot" => {
                        meta["digest"] = hash.clone().into();
                        meta["sizeBytes"] = (data.len() as u64).into();
                    }
                    _ => (),
                }
                dst.execute(
                    "INSERT OR IGNORE INTO notebook_version_objects(hash,bytes) VALUES(?,?)",
                    params![hash, data],
                )?;
                let equal: bool = dst.query_row(
                    "SELECT bytes=? FROM notebook_version_objects WHERE hash=?",
                    params![data, hash],
                    |r| r.get(0),
                )?;
                ensure!(equal, "目标资料库已有不同版本对象");
                dst.execute("INSERT INTO notebook_version_refs(version_id,role,name,hash,extension) VALUES(?,?,?,?,?)",params![new,role,label,hash,ext])?;
            }
            if native {
                let mut desc = json!({"owner":meta["owner"],"title":meta["title"],"records":records,"assets":assets});
                if !meta["sourceRevisionSHA256"].is_null() {
                    desc["sourceRevisionSHA256"] = meta["sourceRevisionSHA256"].clone();
                }
                desc.sort_all_objects();
                meta["digest"] = hex::encode(Sha256::digest(serde_json::to_vec(&desc)?)).into();
                meta["logicalBytes"] = size.into();
            }
            dst.execute(
                "UPDATE notebook_versions SET info_json=? WHERE id=?",
                params![meta.to_string(), new],
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::Copies;

    #[test]
    fn copies_id_preserves_split_cloze_suffix_for_cards() {
        let copies = Copies::new();
        let mapped = copies.id("card", "abc-123#c2");
        assert!(mapped.ends_with("#c2"), "expected #c2 suffix, got {mapped}");
        assert_ne!(mapped, "abc-123#c2");
        // Deterministic mapping for the same source ID + suffix
        assert_eq!(copies.id("card", "abc-123#c2"), mapped);
        // Non-numeric suffix is not misidentified as split cloze
        let plain = copies.id("card", "abc-123#notes");
        assert!(!plain.ends_with("#notes"));
    }
}
