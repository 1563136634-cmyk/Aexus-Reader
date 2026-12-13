//! Restore validated study records in one database transaction.

use super::archive::{archive_names, read_zip_json};
use super::history::{install_history, read_history};
use super::manifest::{array, dates, hash, string};
use super::snapshot::{capture, ids_in, ROWS};
use super::validation::import_assets;
use super::{standalone, Destination};
use crate::db::{self, AexusDatabase};
use crate::media_paths::walk_paths;
use crate::models::{AexusDocument, MindMapNode, StudySet};
use anyhow::{anyhow, ensure, Result};
use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::path::Path;
use uuid::Uuid;
use zip::ZipArchive;

fn rewrite_ids(v: &mut Value, mapping: &BTreeMap<String, String>, field: &str) {
    match v {
        Value::Object(m) => {
            for (k, x) in m {
                rewrite_ids(x, mapping, k);
            }
        }
        Value::Array(a) => {
            for x in a {
                rewrite_ids(x, mapping, field)
            }
        }
        Value::String(s)
            if field == "id"
                || field.ends_with("ID")
                || field.ends_with("IDs")
                || field.ends_with("Id")
                || field.ends_with("Ids")
                || matches!(field, "end1" | "end2" | "from" | "to" | "range" | "topics") =>
        {
            if let Some(new) = mapping.get(s) {
                *s = new.clone();
            }
        }
        _ => (),
    }
}

fn prepare_ids(conn: &Connection, v: &mut Value, immutable_history: bool) -> Result<()> {
    let id = string(&v["studySet"], "id")?;
    ensure!(!id.trim().is_empty(), "学习集缺少标识");
    let mut remap = BTreeMap::new();
    let occupied = |table: &str, key: &str| -> Result<bool> {
        Ok(conn.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?)"),
            [key],
            |r| r.get(0),
        )?)
    };
    if occupied("study_sets", id)? {
        remap.insert(id.to_owned(), Uuid::new_v4().to_string().to_uppercase());
    }
    for (key, table) in ROWS
        .iter()
        .copied()
        .chain(std::iter::once(("documents", "documents")))
    {
        let mut observed = BTreeSet::new();
        for row in array(v, key)? {
            let row_id = string(row, "id")?;
            ensure!(observed.insert(row_id), "学习包记录标识重复 {key}/{row_id}");
            if key != "documents" {
                ensure!(
                    string(row, "studySetID")? == id,
                    "学习包混入其他学习集的记录 {key}"
                );
            }
            if occupied(table, row_id)? {
                remap
                    .entry(row_id.into())
                    .or_insert_with(|| Uuid::new_v4().to_string().to_uppercase());
            }
        }
    }
    for key in ["pages", "members"] {
        for row in array(&v["virtualExcerptSync"], key)? {
            ensure!(string(row, "studySetID")? == id, "虚拟摘录关系归属错误");
        }
    }
    ensure!(
        !immutable_history || remap.is_empty(),
        "学习包版本引用的实体标识与本库冲突，请恢复到独立资料库以保全历史"
    );
    if !remap.is_empty() {
        for sheet in v.pointer_mut("/workbook/sheets").and_then(Value::as_array_mut).into_iter().flatten() {
            for link in sheet.get_mut("relationships").and_then(Value::as_array_mut).into_iter().flatten() {
                for field in ["source", "target"] {
                    if let Some(replacement) = link[field].as_str().and_then(|id| remap.get(id)) {
                        link[field] = json!(replacement);
                    }
                }
            }
        }
    }
    rewrite_ids(v, &remap, "");
    for doc in v["documents"].as_array_mut().into_iter().flatten() {
        doc["folderID"] = Value::Null;
    }
    v["studySet"]["folderID"] = Value::Null;
    Ok(())
}

fn restore_rows(conn: &Connection, v: &Value) -> Result<StudySet> {
    let study: StudySet = serde_json::from_value(v["studySet"].clone())?;
    let docs: BTreeSet<_> = array(v, "documents")?
        .iter()
        .map(|d| string(d, "id"))
        .collect::<Result<_>>()?;
    let mut referenced = BTreeSet::new();
    ids_in(v, &mut referenced);
    ensure!(
        referenced.iter().all(|id| docs.contains(id.as_str())),
        "学习包缺少被引用的文档"
    );
    for doc in array(v, "documents")? {
        let d: AexusDocument = serde_json::from_value(doc.clone())?;
        db::write_document(conn, &d)?;
        conn.execute(
            "UPDATE documents SET payload_json=? WHERE id=?",
            params![serde_json::to_string(doc)?, d.id],
        )?;
    }
    db::write_study(conn, &study)?;
    conn.execute(
        "UPDATE study_sets SET payload_json=? WHERE id=?",
        params![serde_json::to_string(&v["studySet"])?, study.id],
    )?;
    for p in array(v, "documentPages")? {
        let doc = string(p, "documentID")?;
        ensure!(docs.contains(doc), "页文本所属文档缺失");
        let page = p["pageIndex"]
            .as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .filter(|i| *i >= 0)
            .ok_or_else(|| anyhow!("页号无效"))?;
        let title = conn.query_row("SELECT title FROM documents WHERE id=?", [doc], |r| {
            r.get::<_, String>(0)
        })?;
        db::write_page(
            conn,
            doc,
            page,
            &title,
            p["rawText"].as_str().unwrap_or(""),
            p["ocrText"].as_str().unwrap_or(""),
        )?;
    }
    for (key, table) in ROWS {
        for r in array(v, key)? {
            let id = string(r, "id")?;
            match *key {
                "excerpts" => db::write_excerpt(conn, &serde_json::from_value(r.clone())?)?,
                "annotations" => db::write_annotation(conn, &serde_json::from_value(r.clone())?)?,
                "pdfExtendedNotes" => db::write_note(conn, &serde_json::from_value(r.clone())?)?,
                "flashcards" => db::write_card(conn, &serde_json::from_value(r.clone())?)?,
                "reviewLogs" => db::write_log(conn, &serde_json::from_value(r.clone())?)?,
                "nodes" => {
                    let n: MindMapNode = serde_json::from_value(r.clone())?;
                    conn.execute("INSERT INTO mindmap_nodes(id,study_set_id,parent_id,sort_order,x,y,width,height,updated_at,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)",
                        params![n.id,study.id,n.parent_id,n.sort_order,n.x,n.y,n.width,n.height,n.updated_at,serde_json::to_string(r)?])?;
                }
                "frames" => {
                    conn.execute(
                        "INSERT INTO mindmap_frames(id,study_set_id,payload_json) VALUES(?,?,?)",
                        params![id, study.id, serde_json::to_string(r)?],
                    )?;
                }
                "crossLinks" => {
                    conn.execute("INSERT INTO cross_links(id,study_set_id,source_node_id,target_node_id,payload_json) VALUES(?,?,?,?,?)",
                    params![id,study.id,string(r,"sourceNodeID")?,string(r,"targetNodeID")?,serde_json::to_string(r)?])?;
                }
                _ => return Err(anyhow!("未知学习包记录集合 {key}")),
            }
            conn.execute(
                &format!("UPDATE {table} SET payload_json=? WHERE id=?"),
                params![serde_json::to_string(r)?, id],
            )?;
        }
    }
    if let Some(raw) = v.get("workbook").filter(|value| !value.is_null()) {
        // Native rows above are the archive's authoritative data. Restoring its
        // companion workbook is not a new graph edit and must not regenerate them.
        db::restore_workbook_record(conn, &study.id, raw)?;
    }
    for p in array(&v["virtualExcerptSync"], "pages")? {
        conn.execute("INSERT INTO virtual_excerpt_pages(study_set_id,source_doc,source_page,destination_doc,destination_page,occurrence_id,filters_json) VALUES(?,?,?,?,?,?,?)",
            params![study.id,string(p,"sourceDocumentID")?,p["sourcePageIndex"].as_i64(),string(p,"destinationDocumentID")?,p["destinationPageIndex"].as_i64(),string(p,"occurrenceID")?,serde_json::to_string(&p["filters"])?])?;
    }
    for m in array(&v["virtualExcerptSync"], "members")? {
        conn.execute("INSERT INTO virtual_excerpt_members(excerpt_id,group_id,study_set_id,document_id,page_index,is_origin,linked_node_id) VALUES(?,?,?,?,?,?,?)",
            params![string(m,"excerptID")?,string(m,"groupID")?,study.id,string(m,"documentID")?,m["pageIndex"].as_i64(),m["isOrigin"].as_bool(),m["linkedNodeID"].as_str().unwrap_or("")])?;
    }
    Ok(study)
}

pub(super) fn import_study_archive(
    db: &AexusDatabase,
    mut zip: ZipArchive<File>,
    destination: Destination<'_>,
) -> Result<StudySet> {
    let names = archive_names(&mut zip)?;
    let (mut bundle, bytes) = read_zip_json(&mut zip, "studyset.json")?;
    let manifest = if names.contains("manifest.json") {
        read_zip_json(&mut zip, "manifest.json")?.0
    } else {
        Value::Null
    };
    if !manifest.is_null() {
        ensure!(
            manifest["schema"] == "com.aexus.reader.pkg.v1" && manifest["formatVersion"] == 1,
            "不支持的学习包清单格式"
        );
        ensure!(
            string(&manifest, "payloadSHA256")? == hash(&bytes),
            "学习集校验失败"
        );
    }
    if names.contains("studyset-cross.json") {
        let (cross, raw) = read_zip_json(&mut zip, "studyset-cross.json")?;
        ensure!(
            string(&manifest, "crossPayloadSHA256")? == hash(&raw)
                && cross["studySet"]["id"] == bundle["studySet"]["id"],
            "跨端扩展校验失败"
        );
        bundle = cross;
    }
    ensure!(bundle["formatVersion"] == 1, "无法读取该学习包版本");
    dates(&mut bundle, false)?;
    if bundle.get("workbook").is_none_or(Value::is_null) {
        if let Some(b64) = bundle["xmindWorkbook"].as_str() {
            bundle["workbook"] =
                serde_json::from_slice(&base64::engine::general_purpose::STANDARD.decode(b64)?)?;
        }
    }
    let incoming = string(&bundle["studySet"], "id")?.to_owned();
    if !manifest.is_null() {
        ensure!(manifest["studySetID"] == incoming, "学习包标识不一致");
    }
    let root = db.managed_documents_dir();
    fs::create_dir_all(&root)?;
    let stage = tempfile::Builder::new()
        .prefix("Package-")
        .tempdir_in(crate::portable_path::canonicalize_portable(&root)?)?;
    let allowed = import_assets(&mut zip, &names, &manifest, stage.path())?;
    let receipt = format!(
        "import.package.v2/{}",
        hash(&serde_json::to_vec(&(&manifest, hash(&bytes)))?)
    );
    let history = read_history(stage.path(), &manifest, &incoming)?;
    let(study,keep)=db.with_transaction(|conn|{
        destination.validate(conn)?;
        let finish=|study:StudySet,keep:bool|->Result<(StudySet,bool)>{
            conn.execute("INSERT OR REPLACE INTO app_kv(key,value) VALUES(?,?)",params![receipt,study.id])?;
            Ok((destination.study(conn,study)?,keep))
        };
        let existing:Option<String>=conn.query_row("SELECT value FROM app_kv WHERE key=?",[&receipt],|r|r.get(0)).optional()?;
        if let Some(id)=existing{if let Some(study)=db::read_study(conn,&id)?{return finish(study,false);}}
        if let (Some(expected),Some(study))=(manifest["originDigest"].as_str(),db::read_study(conn,&incoming)?){
            let live=capture(conn,&incoming,manifest["includesSourceDocuments"].as_bool().unwrap_or(true),manifest["includesVersionHistory"].as_bool().unwrap_or(true))?;
            if hash(&serde_json::to_vec(&live)?)==expected{install_history(conn,stage.path(),&history,&incoming)?;return finish(study,false);}
        }
        let mut local=standalone::resolve_references(conn,&bundle,&manifest)?;
        // Old metadata-only v4 packages may resolve only an already registered source document.
        for doc in array(&bundle,"documents")?{
            let id=string(doc,"id")?;
            let known:Option<String>=conn.query_row("SELECT payload_json FROM documents WHERE id=?",[id],|r|r.get(0)).optional()?;
            if let Some(known)=known{
                let d:Value=serde_json::from_str(&known)?;
                if d["format"]==doc["format"] && d["title"]==doc["title"] {
                    for key in ["filePath","originalFilePath","coverImagePath"]{
                        if let (Some(input),Some(trusted))=(doc[key].as_str(),d[key].as_str()){
                            if input==trusted && Path::new(trusted).is_file(){local.insert(input.to_string(),trusted.to_string());}
                        }
                    }
                }
            }
        }
        for(key,table) in ROWS{
            for incoming_row in array(&bundle,key)? {
                let id=string(incoming_row,"id")?;
                let known:Option<String>=conn.query_row(&format!("SELECT payload_json FROM {table} WHERE id=? AND study_set_id=?"),
                    params![id,incoming],|r|r.get(0)).optional()?;
                if let Some(raw)=known{
                    let mut registered:Value=serde_json::from_str(&raw)?;
                    walk_paths(&mut registered,&mut |_,p|{
                        if Path::new(p).is_file(){local.insert(p.into(),p.into());}
                        Ok(p.into())
                    })?;
                }
            }
        }
        walk_paths(&mut bundle,&mut |_,raw|{
            if allowed.contains(raw){return Ok(crate::portable_path::join_portable(stage.path(), raw).to_string_lossy().into_owned());}
            local.get(raw).cloned().ok_or_else(||anyhow!("学习包缺少所需资产 {raw}"))
        })?;
        prepare_ids(conn,&mut bundle,!history.is_empty())?;
        if !history.is_empty(){ensure!(bundle["studySet"]["id"]==incoming,"该版本历史的学习集标识与现有笔记本冲突，请选择独立资料库以保留版本身份");}
        let study=restore_rows(conn,&bundle)?;
        install_history(conn,stage.path(),&history,&incoming)?;
        for item in array(&bundle,"nativeGeometryPending")?{
            let key=string(item,"collection")?;
            let table=match key{"excerpts"=>"excerpts","annotations"=>"page_annotations","nodes"=>"mindmap_nodes","flashcards"=>"flashcards",_=>return Err(anyhow!("无效的坐标归属"))};
            let id=string(item,"rowID")?;
            ensure!(array(&bundle,key)?.iter().any(|r|r["id"]==id),"坐标待办不属于导入记录");
            conn.execute("INSERT OR IGNORE INTO native_geometry(table_name,row_id) VALUES(?,?)",params![table,id])?;
        }
        if !manifest.is_null() && manifest.get("crossGeometry").is_none() {
            for (table,key) in [("excerpts","excerpts"),("mindmap_nodes","nodes"),("flashcards","flashcards"),("page_annotations","annotations")]{
                for r in array(&bundle,key)?{
                    conn.execute("INSERT OR IGNORE INTO native_geometry(table_name,row_id) SELECT ?,? FROM documents WHERE id=? AND format='pdf'",
                        params![table,string(r,"id")?,r["documentID"].as_str()])?;
                }
            }
        }
        finish(study,!allowed.is_empty())
    })?;
    if keep {
        let _ = stage.keep();
    }
    db.normalize_pending_geometry()?;
    Ok(study)
}
