mod scope;
use crate::db::{query_payloads, read_study, snapshot_study_workbook, AexusDatabase};
use crate::models::{AexusDocument, Excerpt, StudySet};
use aexus_mind::Workbook;
use anyhow::{Context, Result};
use rusqlite::Connection;
pub use scope::{
    export_study_outline_configured, export_study_outline_scoped, scoped_study_workbook,
};
use std::io::Write;
use std::path::{Path, PathBuf};

pub(super) struct StudyOutline {
    pub(super) study: StudySet,
    pub(super) book: Workbook,
    pub(super) documents: Vec<AexusDocument>,
    pub(super) excerpts: Vec<Excerpt>,
    virtual_sources: Vec<(String, String, String)>,
}

fn virtual_sources(
    conn: &Connection,
    study: Option<&str>,
    document: Option<&str>,
) -> Result<Vec<(String, String, String)>> {
    let mut stmt=conn.prepare("SELECT m.excerpt_id,m.group_id,m.document_id FROM virtual_excerpt_members m
        WHERE (?1 IS NULL OR m.study_set_id=?1) AND (?2 IS NULL OR EXISTS(
        SELECT 1 FROM virtual_excerpt_members a WHERE a.group_id=m.group_id AND a.study_set_id=m.study_set_id AND a.document_id=?2))")?;
    let rows = stmt.query_map(rusqlite::params![study, document], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ExportTarget { External, ReaderAsset }

/// Rendered pages and covers can live in Media. Document exports cannot replace library assets.
pub fn checked_export_path(db: &AexusDatabase, out: &Path, kind: ExportTarget) -> Result<PathBuf> {
    output_path(db, out, kind, &[])
}

fn parent_dir(path: &Path) -> &Path {
    path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."))
}

fn output_path(db: &AexusDatabase, out: &Path, kind: ExportTarget, snapshot: &[AexusDocument]) -> Result<PathBuf> {
    let parent = parent_dir(out);
    std::fs::create_dir_all(parent)?;
    let target = if out.try_exists()? { out.canonicalize()? } else {
        parent.canonicalize()?.join(out.file_name().context("missing export filename")?)
    };
    if let Ok(database) = db.db_path.canonicalize() {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let mut protected = database.as_os_str().to_owned();
            protected.push(suffix);
            anyhow::ensure!(target != protected, "output would replace the library or its journal");
        }
    }
    if kind == ExportTarget::External {
        for managed in [db.managed_documents_dir(), db.media_dir()] {
            anyhow::ensure!(!managed.canonicalize().is_ok_and(|p| target.starts_with(p)), "output would replace a managed library asset");
        }
    }
    // Protect every live or trashed source on replacement, plus the snapshot's own source directories.
    let mut sources: std::collections::HashSet<String> = snapshot.iter().flat_map(|d| {
        std::iter::once(&d.file_path).chain(&d.original_file_path).cloned()
    }).collect();
    if target.try_exists()? {
        db.with_conn(|conn| {
            let mut stmt = conn.prepare_cached("SELECT json_extract(payload_json,'$.filePath'),json_extract(payload_json,'$.originalFilePath') FROM documents")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                sources.extend(row.get::<_, Option<String>>(0)?);
                sources.extend(row.get::<_, Option<String>>(1)?);
            }
            Ok(())
        })?;
    }
    let root = db.storage_root();
    for raw in sources.iter().filter(|s| !s.is_empty()) {
        let path = Path::new(raw);
        for candidate in std::iter::once(root.join(path)).chain(path.is_relative().then(|| path.to_owned())) {
            anyhow::ensure!(!candidate.canonicalize().is_ok_and(|p| target.starts_with(p)), "output would replace a source document");
        }
    }
    Ok(target)
}

impl StudyOutline {
    pub(super) fn protect_output(&self, db: &AexusDatabase, out: &Path) -> Result<()> {
        output_path(db, out, ExportTarget::External, &self.documents).map(drop)
    }

    pub(super) fn read(db: &AexusDatabase, id: &str) -> Result<Self> {
        db.with_conn(|conn| {
            let tx = conn.transaction()?;
            let study = read_study(&tx, id)?.context("找不到学习集")?;
            let book = snapshot_study_workbook(&tx, &study)?;
            let excerpts = query_payloads(&tx, "SELECT payload_json FROM excerpts WHERE study_set_id=?1
                ORDER BY document_id,page_index,created_at,id", [id])?;
            let documents = query_payloads(&tx, "SELECT d.payload_json FROM documents d WHERE d.id IN (
                SELECT value FROM study_sets s, json_each(s.payload_json,'$.documentIDs') WHERE s.id=?1
                UNION SELECT document_id FROM excerpts WHERE study_set_id=?1) ORDER BY d.title,d.id", [id])?;
            let virtual_sources=virtual_sources(&tx,Some(id),None)?;
            tx.commit()?;
            Ok(Self { study, book, documents, excerpts,virtual_sources })
        })
    }
}

/// Publish only after a complete write in the destination directory.
pub fn write_export(out: &Path, write: impl FnOnce(&mut std::fs::File) -> Result<()>) -> Result<u64> {
    let parent = parent_dir(out);
    std::fs::create_dir_all(parent)?;
    let mut stage = tempfile::NamedTempFile::new_in(parent)?;
    write(stage.as_file_mut())?;
    crate::portable_path::copy_permissions_best_effort(out, stage.as_file())?;
    stage.as_file().sync_all()?;
    let len = stage.as_file().metadata()?.len();
    stage.persist(out).with_context(|| format!("写入 {}", out.display()))?;
    Ok(len)
}

pub fn write_export_bytes(out: &Path, bytes: &[u8]) -> Result<()> {
    write_export(out, |file| Ok(file.write_all(bytes)?)).map(drop)
}

pub(super) use write_export_bytes as write_file;
