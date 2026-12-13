use super::{package, portable, BackupManifest};
use crate::db::AexusDatabase;
use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::{
    params, params_from_iter,
    types::{Value, ValueRef},
    Connection, OpenFlags, OptionalExtension, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;
mod graph;
use graph::Copies;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActiveRestoreMode {
    Merge,
    Replace,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRestorePreview {
    pub mode: ActiveRestoreMode,
    pub current_digest: String,
    pub package_digest: String,
    pub counts: HashMap<String, usize>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRestoreReport {
    pub mode: ActiveRestoreMode,
    pub database_path: PathBuf,
    pub previous_database_path: PathBuf,
    pub package_digest: String,
    #[serde(rename = "studyIDs")]
    pub study_ids: BTreeMap<String, String>,
    #[serde(rename = "documentIDs")]
    pub document_ids: BTreeMap<String, String>,
    #[serde(rename = "folderIDs")]
    pub folder_ids: BTreeMap<String, String>,
    #[serde(rename = "versionIDs")]
    pub version_ids: BTreeMap<String, String>,
}
const ROWS: &[&str] = &[
    "folders",
    "documents",
    "document_pages",
    "study_sets",
    "study_mind_maps",
    "excerpts",
    "virtual_excerpt_pages",
    "virtual_excerpt_members",
    "page_annotations",
    "pdf_extended_notes",
    "mindmap_nodes",
    "mindmap_frames",
    "cross_links",
    "flashcards",
    "review_logs",
    "card_link_origins",
    "review_undo",
    "native_geometry",
    "aexus_fts",
];
const HISTORY: &[&str] = &[
    "notebook_version_objects",
    "notebook_versions",
    "notebook_version_refs",
];
const LOCAL: &[&str] = &["cli_history_entries", "cli_history_rows"];

fn exists(c: &Connection, table: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)",
        [table],
        |r| r.get(0),
    )?)
}
fn identifier(s: &str) -> Result<String> {
    ensure!(
        !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'),
        "无效资料表列名"
    );
    Ok(format!("\"{s}\""))
}
fn field(h: &mut Sha256, marker: u8, bytes: &[u8]) {
    h.update([marker]);
    h.update((bytes.len() as u64).to_be_bytes());
    h.update(bytes);
}
fn state(c: &Connection) -> Result<String> {
    let mut h = Sha256::new();
    for &table in ROWS.iter().chain(HISTORY).chain(&["app_kv"]).chain(LOCAL) {
        if !exists(c, table)? {
            continue;
        }
        field(&mut h, 0, table.as_bytes());
        let mut q = c.prepare(&format!(
            "SELECT * FROM {} ORDER BY rowid",
            identifier(table)?
        ))?;
        let n = q.column_count();
        for name in q.column_names() {
            field(&mut h, 1, name.as_bytes());
        }
        let mut rows = q.query([])?;
        while let Some(r) = rows.next()? {
            h.update([2]);
            for i in 0..n {
                match r.get_ref(i)? {
                    ValueRef::Null => field(&mut h, 3, &[]),
                    ValueRef::Integer(v) => field(&mut h, 4, &v.to_be_bytes()),
                    ValueRef::Real(v) => field(&mut h, 5, &v.to_bits().to_be_bytes()),
                    ValueRef::Text(v) => field(&mut h, 6, v),
                    ValueRef::Blob(v) => field(&mut h, 7, v),
                }
            }
        }
    }
    Ok(hex::encode(h.finalize()))
}
pub(super) fn inspect(
    bundle: &Path,
    stage: Option<&Path>,
) -> Result<(BackupManifest, Option<package::Inventory>, String)> {
    package::recover(bundle)?;
    let first = package::transfer(&bundle.join("manifest.json"), None)?.1;
    let (manifest, inventory) = package::inspect(bundle, stage)?;
    ensure!(
        first == package::transfer(&bundle.join("manifest.json"), None)?.1,
        "备份包在校验期间被修改"
    );
    Ok((manifest, inventory, first))
}
pub fn preview_active_restore(
    db: &AexusDatabase,
    bundle: &Path,
    mode: ActiveRestoreMode,
) -> Result<ActiveRestorePreview> {
    let (manifest, _, package_digest) = inspect(bundle, None)?;
    let current_digest = db.with_conn(|c| {
        let tx = c.transaction()?;
        let d = state(&tx)?;
        tx.commit()?;
        Ok(d)
    })?;
    Ok(ActiveRestorePreview {
        mode,
        current_digest,
        package_digest,
        counts: manifest.counts,
    })
}

fn ensure_cas(actual: &str, expected: Option<&str>, subject: &str) -> Result<()> {
    if let Some(wanted) = expected {
        ensure!(
            wanted == actual,
            "restore conflict: {subject} digest changed (expected {wanted}, current {actual})"
        );
    }
    Ok(())
}
fn clear(c: &Connection) -> Result<()> {
    for &table in LOCAL
        .iter()
        .rev()
        .chain(&["notebook_version_file_cache"])
        .chain(HISTORY.iter().rev())
        .chain(ROWS.iter().rev())
    {
        if exists(c, table)? {
            c.execute(&format!("DELETE FROM {}", identifier(table)?), [])?;
        }
    }
    if exists(c, "margin_fts")? {
        c.execute("DELETE FROM margin_fts", [])?;
    }
    c.execute(
        "DELETE FROM app_kv WHERE key <> 'backup.schedule.v1' AND key NOT LIKE 'migration.cross-platform-asset-root%'",
        [],
    )?;
    Ok(())
}

// The UI and other open clients retain compare-and-swap tokens for the same
// database path. A replacement must invalidate those tokens even for equal revisions.
fn advance_revisions(previous: &Connection, live: &Connection) -> Result<()> {
    crate::db::remember_paper_revisions(previous, live, None, None)?;
    crate::db::advance_paper_revisions(live, None, None)?;
    let mut rows = previous.prepare("SELECT study_set_id,revision FROM study_mind_maps")?;
    let mut current = live.prepare("SELECT revision FROM study_mind_maps WHERE study_set_id=?")?;
    let mut update = live.prepare("UPDATE study_mind_maps SET revision=? WHERE study_set_id=?")?;
    for row in rows.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
        let (id, before) = row?;
        if let Some(revision) = current.query_row([&id], |r| r.get::<_, i64>(0)).optional()? {
            let next = revision.max(before).checked_add(1).context("工作簿版本超出范围")?;
            update.execute(params![next, id])?;
        }
    }
    Ok(())
}
fn columns(c: &Connection, t: &str) -> Result<Vec<String>> {
    let s = c.prepare(&format!("SELECT * FROM {} LIMIT 0", identifier(t)?))?;
    Ok(s.column_names().into_iter().map(str::to_owned).collect())
}
fn copy_table(src: &Connection, dst: &Connection, t: &str, graph: Option<&Copies>) -> Result<()> {
    let fields = columns(src, t)?;
    let target = columns(dst, t)?;
    ensure!(
        fields.len() == target.len() && fields.iter().all(|k| target.contains(k)),
        "不兼容的资料表列 {t}"
    );
    let names = fields
        .iter()
        .map(|s| identifier(s))
        .collect::<Result<Vec<_>>>()?
        .join(",");
    let mut get = src.prepare(&format!("SELECT {names} FROM {}", identifier(t)?))?;
    let mut insert = dst.prepare(&format!(
        "INSERT INTO {} ({names}) VALUES ({})",
        identifier(t)?,
        vec!["?"; fields.len()].join(",")
    ))?;
    let mut rows = get.query([])?;
    while let Some(row) = rows.next()? {
        let mut values = (0..fields.len())
            .map(|i| row.get::<_, Value>(i))
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if let Some(g) = graph {
            g.row(t, &fields, &mut values)?;
        }
        insert
            .execute(params_from_iter(values.iter()))
            .with_context(|| format!("写入资料表 {t}"))?;
    }
    Ok(())
}
// Source assets are retained under ManagedDocuments/RestoredLibraries in the live library.
fn retained_relative(src:&Connection,dst:&Connection,relative:&str)->Result<String>{
    let mapped=portable::portable_member_path(relative)?;
    ensure!(mapped.starts_with("ManagedDocuments/")||mapped.starts_with("Media/"),"invalid historical source");
    let source=Path::new(src.path().context("incoming database has no path")?).parent().context("missing incoming directory")?.canonicalize()?;
    let target=Path::new(dst.path().context("live database has no path")?).parent().context("missing library directory")?.canonicalize()?;
    let retained=source.strip_prefix(&target).context("restored assets are outside the library")?.join(mapped);
    let value=retained.to_str().context("invalid restored path")?.replace(std::path::MAIN_SEPARATOR,"/");
    super::package::checked_path(&value)?;
    ensure!(value.starts_with("ManagedDocuments/RestoredLibraries/"),"invalid restored asset root");Ok(value)
}
fn settings(src: &Connection, dst: &Connection, g: Option<&Copies>) -> Result<()> {
    let mut get = src.prepare("SELECT key,value FROM app_kv")?;
    let mut rows = get.query([])?;
    while let Some(r) = rows.next()? {
        let mut key: String = r.get(0)?;
        let mut value: String = r.get(1)?;
        if key == "backup.schedule.v1"
            || key.starts_with("migration.cross-platform-asset-root")
            || key.starts_with("library.backup.") && !key.starts_with("library.backup.locator/")
        {
            continue;
        }
        if key.starts_with("library.backup.locator/"){
            if g.is_some(){continue;} // Merged document-ref records receive their own locators.
            value=retained_relative(src,dst,&value)?;
        }
        if let Some(g) = g {
            if key == "review.starred.cardIDs" {
                let mut starred: std::collections::BTreeSet<String> =
                    serde_json::from_str(&dst.query_row(
                        "SELECT COALESCE((SELECT value FROM app_kv WHERE key=?),'[]')",
                        [&key],
                        |r| r.get::<_, String>(0),
                    )?)?;
                starred.extend(
                    serde_json::from_str::<Vec<String>>(&value)?
                        .iter()
                        .map(|k| g.id("card", k)),
                );
                dst.execute(
                    "INSERT OR REPLACE INTO app_kv VALUES(?,?)",
                    params![key, serde_json::to_string(&starred)?],
                )?;
                continue;
            }
            if !g.setting(&mut key, &mut value)? {
                continue;
            }
        }
        dst.execute(
            "INSERT INTO app_kv(key,value) VALUES(?,?)",
            params![key, value],
        )?;
    }
    // Older packages can lack aliases. Bind their references at replacement
    // time, leaving later imports free to use the normal library root.
    if g.is_none() {
        let mut insert = dst.prepare("INSERT OR IGNORE INTO app_kv(key,value) VALUES(?,?)")?;
        for (_, token) in portable::snapshot_sources(src)? {
            let relative = portable::managed_reference(&token).context("invalid snapshot source")?;
            insert.execute(params![portable::alias_key(&token), retained_relative(src, dst, &relative)?])?;
        }
    }
    Ok(())
}
fn ids(
    src: &Connection,
    table: &str,
    kind: &str,
    graph: Option<&Copies>,
) -> Result<BTreeMap<String, String>> {
    let mut q = src.prepare(&format!("SELECT id FROM {}", identifier(table)?))?;
    let values = q
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(values
        .into_iter()
        .map(|k| {
            let out = graph.map_or_else(|| k.clone(), |g| g.id(kind, &k));
            (k, out)
        })
        .collect())
}
pub fn apply_active_restore(
    db: &AexusDatabase,
    bundle: &Path,
    mode: ActiveRestoreMode,
    expected_current: Option<&str>,
    expected_package: Option<&str>,
) -> Result<ActiveRestoreReport> {
    ensure!(
        db.db_path != Path::new(":memory:"),
        "活动恢复需要有可保留恢复副本的磁盘资料库"
    );
    let root = crate::portable_path::canonicalize_portable(&db.storage_root())?;
    let asset_root = root.join("ManagedDocuments").join("RestoredLibraries");
    let source_bundle = crate::portable_path::canonicalize_portable(bundle)?;
    ensure!(
        !asset_root.starts_with(&source_bundle),
        "备份与目标文库资产路径重合"
    );
    fs::create_dir_all(&asset_root)?;
    let stage = tempfile::Builder::new()
        .prefix("Library-")
        .tempdir_in(&asset_root)?;
    let (_m, inventory, package_digest) = inspect(&source_bundle, Some(stage.path()))?;
    ensure_cas(&package_digest, expected_package, "package")?;
    let incoming = stage.path().join("reader.sqlite");
    let mut raw = Connection::open(&incoming)?;
    raw.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA trusted_schema=OFF;")?;
    let triggers: i64 = raw.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type IN ('trigger','view')",
        [],
        |r| r.get(0),
    )?;
    ensure!(triggers == 0, "备份数据库含未支持的触发器或视图");
    portable::relocate(&mut raw, stage.path(), stage.path(), inventory.as_ref())?;
    drop(raw);
    // Apply native schema migrations and resolve coordinates against the retained files.
    drop(AexusDatabase::open(&incoming)?);
    let src = Connection::open_with_flags(&incoming, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    src.execute_batch("PRAGMA query_only=ON; BEGIN")?;
    let graph = (mode == ActiveRestoreMode::Merge).then(Copies::new);
    let g = graph.as_ref();
    let previous = root.join(format!("Aexus-before-restore-{}.sqlite", Uuid::new_v4()));
    let report = ActiveRestoreReport {
        mode,
        database_path: db.db_path.clone(),
        previous_database_path: previous.clone(),
        package_digest,
        study_ids: ids(&src, "study_sets", "study", g)?,
        document_ids: ids(&src, "documents", "doc", g)?,
        folder_ids: ids(&src, "folders", "folder", g)?,
        version_ids: ids(&src, "notebook_versions", "version", g)?,
    };
    // The active write reservation excludes other writers while a separate reader
    // backs up the last committed image. Existing files remain owned by that image.
    let result = db.with_conn(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_cas(&state(&tx)?, expected_current, "current")?;
        let backup_source =
            Connection::open_with_flags(&db.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let safety=tempfile::NamedTempFile::new_in(&root)?;
        let mut saved=Connection::open(safety.path())?;
        rusqlite::backup::Backup::new(&backup_source, &mut saved)?.run_to_completion(
            256,
            Duration::from_millis(2),
            None,
        )?;
        saved.execute_batch("PRAGMA journal_mode=DELETE")?;
        // The safety database shares its asset directory with the live library.
        // Keep an earlier replacement root or scope this original library to its own references.
        saved.execute(
            "INSERT OR IGNORE INTO app_kv(key,value) VALUES(?,'')",
            [portable::REPLACEMENT_ROOT],
        )?;
        let checked: String = saved.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        ensure!(checked == "ok", "恢复前副本校验失败 {checked}");
        drop(saved);
        safety.as_file().sync_all()?;
        crate::portable_path::persist_noclobber_portable(safety, &previous)?;
        if mode == ActiveRestoreMode::Replace {
            clear(&tx)?;
            let replacement_rel = stage
                .path()
                .strip_prefix(&root)?
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/");
            tx.execute(
                "INSERT INTO app_kv(key,value) VALUES(?,?)",
                params![portable::REPLACEMENT_ROOT, replacement_rel],
            )?;
        } else {
            // Read the existing category names before imported item tags are visible.
            crate::db::categories::merge(&src, &tx)?;
        }
        let first_imported_fts:i64=tx.query_row("SELECT coalesce(max(rowid),0) FROM aexus_fts",[],|r|r.get(0))?;
        for &t in ROWS {
            copy_table(&src, &tx, t, g)?;
        }
        settings(&src, &tx, g)?;
        crate::db::projected_root::repair(&tx, None, first_imported_fts)?;
        crate::db::page_titles::repair(&tx, first_imported_fts)?;
        if exists(&tx,"margin_fts")? {
            tx.execute("INSERT INTO margin_fts(entity_kind,entity_id,study_set_id,document_id,page_index,title,body,tags) SELECT entity_kind,entity_id,study_set_id,document_id,page_index,title,body,tags FROM aexus_fts WHERE rowid>?",[first_imported_fts])?;
            tx.execute("INSERT OR REPLACE INTO app_kv(key,value) VALUES('migration.swift-v3-index-v1','1')",[])?;
        }
        if let Some(g) = g {
            g.history(&src, &tx)?;
        } else {
            advance_revisions(&backup_source, &tx)?;
            for &t in HISTORY {
                copy_table(&src, &tx, t, None)?;
            }
        }
        for id in report.version_ids.values() {
            crate::versions::verify_stored_version(&tx, id)?;
        }
        let mut fk = tx.prepare("PRAGMA foreign_key_check")?;
        ensure!(fk.query([])?.next()?.is_none(), "恢复产生无效外键");
        drop(fk);
        tx.commit()?;
        Ok(())
    });
    result?;
    let _retained = stage.keep();
    drop(src);
    // Remove only the private staging database. Assets are already durable at their final paths.
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let _ = fs::remove_file(incoming.with_file_name(format!("reader.sqlite{suffix}")));
    }
    Ok(report)
}
