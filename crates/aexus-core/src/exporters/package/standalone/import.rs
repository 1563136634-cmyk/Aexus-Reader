use super::super::archive::{archive_names, options, read_zip_json};
use super::super::history::{install_history, read_indices};
use super::super::manifest::{array, digest_file, hash, string, valid_name};
use super::super::snapshot::json_rows;
use super::super::validation::import_assets;
use super::super::Destination;
use super::{
    fingerprint, map_dates, resolve_references, setting, COCOA_UNIX_EPOCH_SECONDS,
    DOCUMENT_NOTEBOOK_SCHEMA,
};
use crate::db::{self, AexusDatabase};
use crate::models::AexusDocument;
use anyhow::{ensure, Context, Result};
use base64::Engine;
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;
use zip::{ZipArchive, ZipWriter};

pub(in super::super) fn json_zip(path: &Path) -> Result<tempfile::NamedTempFile> {
    let mut f = File::open(path)?;
    let mut magic = [0u8; 4];
    let n = f.read(&mut magic)?;
    let mut temp = tempfile::NamedTempFile::new()?;
    if n == 4 && magic == *b"PK\x03\x04" {
        io::copy(&mut File::open(path)?, temp.as_file_mut())?;
        return Ok(temp);
    }
    let obj: Value = serde_json::from_reader(File::open(path)?)?;
    let mut writer = ZipWriter::new(temp.as_file_mut());
    if obj["schema"] == DOCUMENT_NOTEBOOK_SCHEMA {
        let files = obj["files"].as_object().context("缺少文档包成员")?;
        for (name, item) in files {
            ensure!(valid_name(name), "无效的文档包成员名");
            writer.start_file(name.as_str(), options())?;
            writer.write_all(
                &base64::engine::general_purpose::STANDARD
                    .decode(item.as_str().context("文档成员编码无效")?)?,
            )?;
        }
    } else {
        ensure!(
            obj["formatVersion"] == 1 && obj["studySet"].is_object(),
            "无法识别笔记 JSON 包"
        );
        writer.start_file("studyset.json", options())?;
        serde_json::to_writer(&mut writer, &obj)?;
    }
    writer.finish()?;
    Ok(temp)
}

fn packed_file(stage: &Path, desc: &Value) -> Result<PathBuf> {
    let basename = string(desc, "name")?;
    ensure!(
        valid_name(basename) && !basename.contains('/'),
        "无效原文件名"
    );
    let dir = desc["directory"].as_bool().context("源文件类型无效")?;
    let members = desc["members"].as_object().context("缺少源文件清单")?;
    ensure!(
        dir || members.len() == 1 && members.contains_key(""),
        "普通源文件成员清单不完整"
    );
    let dst = stage
        .join("Sources")
        .join(Uuid::new_v4().to_string())
        .join(basename);
    if dir {
        fs::create_dir_all(&dst)?;
    }
    for (rel, val) in members {
        ensure!(!dir || valid_name(rel), "源目录成员名无效");
        let h = val.as_str().context("文件摘要错误")?;
        ensure!(
            h.len() == 64
                && h.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "无效源文件摘要"
        );
        let source = stage.join("History").join("Objects").join(h);
        let target = if dir { crate::portable_path::join_portable(&dst, rel) } else { dst.clone() };
        fs::create_dir_all(target.parent().context("无效目标")?)?;
        let mut from = File::open(&source)?;
        let mut to = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&target)?;
        io::copy(&mut from, &mut to)?;
        to.sync_all()?;
        ensure!(digest_file(&target)? == h, "包内源文件校验失败");
    }
    Ok(dst)
}
pub(in super::super) fn import(
    db: &AexusDatabase,
    mut zip: ZipArchive<File>,
    destination: Destination<'_>,
) -> Result<AexusDocument> {
    let names = archive_names(&mut zip)?;
    let (permit, _) = read_zip_json(&mut zip, "manifest.json")?;
    let (descriptor, raw) = read_zip_json(&mut zip, "document.json")?;
    ensure!(
        permit["schema"] == DOCUMENT_NOTEBOOK_SCHEMA
            && string(&permit, "payloadSHA256")? == hash(&raw),
        "文档包清单无效"
    );
    let id = string(&descriptor["owner"], "id")?.to_owned();
    ensure!(descriptor["owner"]["kind"] == "document", "文档包归属无效");
    let receipt = format!("import.document.v1/{}", hash(&raw));
    let root = db.managed_documents_dir();
    fs::create_dir_all(&root)?;
    let stage = tempfile::Builder::new()
        .prefix("Notebook-")
        .tempdir_in(crate::portable_path::canonicalize_portable(&root)?)?;
    import_assets(&mut zip, &names, &Value::Null, stage.path())?;
    let (_, current) = read_zip_json(&mut zip, "Notebook/current.json")?;
    ensure!(
        hash(&current) == string(&descriptor, "currentIndexHash")?,
        "当前笔记快照校验错误"
    );
    fs::create_dir(stage.path().join("Notebook"))?;
    fs::write(crate::portable_path::join_portable(stage.path(), "Notebook/current.json"), &current)?;
    for (k, p) in [
        ("historyIndexHash", "History/index.json"),
        ("crossHistoryIndexHash", "History/cross-index.json"),
    ] {
        let h = descriptor[k].as_str();
        ensure!(
            h.is_some() == names.contains(p),
            "文档包历史成员与描述不一致"
        );
        if let Some(sha) = h {
            ensure!(
                digest_file(&crate::portable_path::join_portable(stage.path(), p))? == sha,
                "文档包历史清单无效"
            );
        }
    }
    let current = read_indices(
        stage.path(),
        &Value::Null,
        &id,
        "document",
        &[("Notebook/current.json", true)],
    )?;
    ensure!(current.len() == 1, "文档包当前快照应恰好有一个版本");
    let current_id = current[0].id.clone();
    let hist = read_indices(
        stage.path(),
        &Value::Null,
        &id,
        "document",
        &[
            ("History/index.json", true),
            ("History/cross-index.json", false),
        ],
    )?;
    let mut docs = BTreeMap::new();
    let mut fingerprints = BTreeMap::new();
    for record in array(&descriptor, "documents")? {
        let mut d = record["document"].clone();
        let doc_id = string(&d, "id")?.to_owned();
        ensure!(!docs.contains_key(&doc_id), "重复的文档标识");
        map_dates(&mut d, |seconds| (seconds + COCOA_UNIX_EPOCH_SECONDS) * 1000.0);
        // Package data never grants authority to open a sender-supplied absolute path.
        let mut resolved = BTreeMap::new();
        for (role, pointer) in [
            ("reading", "/filePath"),
            ("original", "/originalFilePath"),
            ("base", "/virtualPDF/basePDFPath"),
        ] {
            if let Some(f) = record.get(role).filter(|v| !v.is_null()) {
                resolved.insert(role.to_string(), packed_file(stage.path(), f)?);
            }
            if let Some(value) = d.pointer_mut(pointer) {
                *value = Value::Null;
            }
        }
        if let Some(fp) = record.get("readingFingerprint").filter(|v| !v.is_null()) {
            fingerprints.insert(doc_id.clone(), fp.clone());
        }
        d["folderID"] = Value::Null;
        d["coverImagePath"] = Value::Null;
        docs.insert(doc_id, (d, resolved));
    }
    ensure!(docs.contains_key(&id), "包内缺少根文档");
    let(document,keep)=db.with_transaction(|conn|{
        destination.validate(conn)?;
        let existing=json_rows(conn,"SELECT payload_json FROM documents WHERE id=?",&id)?.pop();
        if setting(conn,&receipt)?.as_deref()==Some(&id){if let Some(row)=existing.as_ref(){return Ok((destination.document(conn,serde_json::from_value(row.clone())?)?,false));}}
        let typed=existing.is_some();
        for (doc_id,(source,paths)) in &docs{
            let old=json_rows(conn,"SELECT payload_json FROM documents WHERE id=?",doc_id)?.pop();
            if let Some(old)=old.as_ref(){ensure!(old["format"]==source["format"] && old["pageCount"]==source["pageCount"],"目标资料库存在不同文档 {doc_id}");}
            let mut d=old.clone().unwrap_or_else(||source.clone());
            for (role,pointer) in [("reading","/filePath"),("original","/originalFilePath"),("base","/virtualPDF/basePDFPath")]{
                let current=old.as_ref().and_then(|s|s.pointer(pointer)).and_then(Value::as_str).map(Path::new).filter(|p|p.exists());
                let path=if let Some(packed)=paths.get(role){
                    if let Some(current)=current{ensure!(fingerprint(current)?==fingerprint(packed)?,"已有同标识文档的源内容不同 {doc_id}");Some(current.to_owned())}else{Some(packed.clone())}
                }else if role=="reading"{
                    if let Some(fp)=fingerprints.get(doc_id){
                        let lookup=format!("SourceRefs/{}/reading",hash(doc_id.as_bytes()));let matches=resolve_references(conn,&Value::Null,&json!({"crossSourceReferences":{(lookup.clone()):{"kind":"reading","format":d["format"],"fingerprint":fp}}}))?;
                        Some(PathBuf::from(matches.get(&lookup).context("未找到匹配原文")?))
                    } else {Some(current.with_context(||format!("请先导入该笔记本的原文 {doc_id}"))?.to_owned())}
                }else{current.map(Path::to_owned)};
                if let Some(path)=path{let value=json!(path.to_string_lossy());if pointer=="/originalFilePath"{d["originalFilePath"]=value;}else if pointer=="/filePath"{d["filePath"]=value;}else{ensure!(d["virtualPDF"].is_object(),"源文档不是虚拟文档");d["virtualPDF"]["basePDFPath"]=value;}}
            }
            let typed:AexusDocument=serde_json::from_value(d.clone())?;db::write_document(conn,&typed)?;
            conn.execute("UPDATE documents SET payload_json=? WHERE id=?",params![d.to_string(),doc_id])?;
        }
        install_history(conn,stage.path(),&hist,&id)?;
        let had_current:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM notebook_versions WHERE id=?)",[&current_id],|r|r.get(0))?;
        install_history(conn,stage.path(),&current,&id)?;
        crate::versions::apply_packaged_document_current(conn,&current_id,&id,typed,&db.storage_root(),stage.path())?;
        if !had_current{conn.execute("DELETE FROM notebook_versions WHERE id=?",[&current_id])?;}
        conn.execute("INSERT OR REPLACE INTO app_kv(key,value)VALUES(?,?)",params![receipt,id])?;
        let doc=json_rows(conn,"SELECT payload_json FROM documents WHERE id=?",&id)?.pop().context("无法取得还原文档")?;
        Ok((destination.document(conn,serde_json::from_value(doc)?)?,true))
    })?;
    if keep {
        let retained = stage.keep();
        let _ = fs::remove_dir_all(retained.join("History"));
        let _ = fs::remove_dir_all(retained.join("Notebook"));
    }
    db.normalize_pending_geometry()?;
    Ok(document)
}
