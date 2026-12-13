mod anki;
mod outline;
pub use outline::{checked_export_path, export_study_outline_configured, export_study_outline_scoped,
    scoped_study_workbook, write_export, write_export_bytes, ExportTarget};
mod markdown;
mod markdown_media;
mod marginnotes;
mod opml;
mod outline_import;
mod package;
mod native_json;
mod native_clipboard;
pub use native_clipboard::{
    decode_native_clipboard, encode_native_clipboard, NativeClipboardFormat,
    NativeClipboardRepresentations, NativeClipboardSelection,
};
mod workbook_json;
pub use workbook_json::{read as decode_workbook_json, encode as encode_workbook_json};
mod workbook_create;
mod xmind_import;
pub use workbook_create::{create_outline_json,create_workbook_archive,create_workbook_file};
pub use anki::{export_study_apkg, export_study_apkg_with_options, AnkiStudyExportOptions};
pub use package::{export_notebook_package, export_study_opkg_with_options, import_notebook_package, import_notebook_package_with_options, verify_export_package, ImportedNotebookPackage};
use crate::db::AexusDatabase;
use crate::models::{AexusDocument, Excerpt, StudySet};
use aexus_mind::{export_workbook_sheet_svg, write_xmind_bytes, SvgExportOptions, Workbook};
use aexus_review::Flashcard;
use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use sha2::{Digest, Sha256};
use std::fs::OpenOptions;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AexusPackageBundle {
    pub format_version: i32,
    pub exported_at: String,
    pub app_version: String,
    pub study_set: StudySet,
    pub documents: Vec<AexusDocument>,
    pub excerpts: Vec<Excerpt>,
    pub flashcards: Vec<Flashcard>,
    pub workbook: Option<Workbook>,
}

/// Read and hash exactly the bytes decoded, so a concurrently replaced file cannot
/// yield a revision belonging to a different workbook.
pub fn open_workbook_file(path: &Path) -> Result<(Workbook, String)> {
    let bytes = std::fs::read(path).with_context(|| format!("打开 {}", path.display()))?;
    let revision = hex::encode(Sha256::digest(&bytes));
    let workbook = if path.extension().is_some_and(|s|s.eq_ignore_ascii_case("json")) {
        workbook_json::read(&bytes)?
    } else {
        aexus_mind::read_xmind_bytes(&bytes)?
    };
    anyhow::ensure!(!workbook.sheets.is_empty(),"workbook contains no sheets");
    Ok((workbook, revision))
}

pub fn save_workbook_file(path: &Path, workbook: &Workbook, expected_revision: &str) -> Result<String> {
    let canonical = path.canonicalize()?;
    let parent = canonical.parent().context("工作簿目录不可用")?;
    let bytes = if path.extension().is_some_and(|s|s.eq_ignore_ascii_case("json")) {
        workbook_json::encode(workbook)?
    } else {
        write_xmind_bytes(workbook)?
    };
    let new_revision = hex::encode(Sha256::digest(&bytes));
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    staged.write_all(&bytes)?;
    staged.as_file().sync_all()?;
    // An adjacent stable inode also serializes CLI and desktop processes across atomic replacements.
    let mut lock_name = std::ffi::OsString::from(".");
    lock_name.push(canonical.file_name().context("找不到工作簿文件名")?);
    lock_name.push(".aexus-lock");
    let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(parent.join(lock_name))?;
    lock.lock()?;
    let original = std::fs::read(&canonical)?;
    if hex::encode(Sha256::digest(&original)) != expected_revision {
        return Err(anyhow!("revision conflict: 其他窗口或应用已修改此文件"));
    }
    crate::portable_path::copy_permissions_best_effort(&canonical, staged.as_file())?;
    staged.persist(&canonical)?;
    Ok(new_revision)
}

/// Export the study, its source citations and associated media from one consistent snapshot.
pub fn export_study_markdown(db: &AexusDatabase, study_set_id: &str, out_path: &Path) -> Result<()> {
    markdown::export(db, study_set_id, out_path)
}

pub fn export_study_opml(db: &AexusDatabase, study_set_id: &str, out_path: &Path) -> Result<()> {
    opml::export(db, study_set_id, out_path)
}

/// Exports a study set's active mind map sheet as crisp SVG vector graphics.
pub fn export_study_svg(
    db: &AexusDatabase,
    study_set_id: &str,
    out_path: &Path,
    dark_mode: bool,
) -> Result<()> {
    let (_, wb) = db
        .get_study_workbook(study_set_id)?
        .ok_or_else(|| anyhow!("study workbook not found"))?;
    let sheet = wb.sheets.first().ok_or_else(|| anyhow!("empty workbook"))?;
    let svg = export_workbook_sheet_svg(
        &wb, sheet,
        &SvgExportOptions {
            dark_mode,
            ..Default::default()
        },
    );
    let out_path = outline::checked_export_path(db, out_path, ExportTarget::External)?;
    outline::write_export_bytes(&out_path, svg.as_bytes())?;
    Ok(())
}

/// Exports a study set as an Open Study Package (`.opkg`) combining native bundle + `.xmind` + Anki `.apkg` payload.
pub fn export_study_opkg(db: &AexusDatabase, study_set_id: &str, out_path: &Path) -> Result<()> {
    package::export_package(db, study_set_id, out_path)
}

/// Imports a `.opkg` or `.marginpkg` archive into the active library database.
pub fn import_study_package(db: &AexusDatabase, pkg_path: &Path) -> Result<StudySet> {
    package::import_package(db, pkg_path)
}

/// Imports a `.xmind` file directly as a new StudySet in the database.
pub fn import_xmind_as_study(db: &AexusDatabase, xmind_path: &Path) -> Result<StudySet> {
    let wb = aexus_mind::read_xmind_file(xmind_path)?;
    let title = wb
        .sheets
        .first()
        .map(|s| s.root.title.clone())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| {
            xmind_path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("导入脑图")
                .to_string()
        });
    xmind_import::import(db, wb, title)
}

/// Imports a legacy `.marginnotes` SQLite export into a new StudySet.
pub fn import_legacy_marginnotes_sqlite(db: &AexusDatabase, sqlite_path: &Path) -> Result<StudySet> {
    import_legacy_marginnotes_sqlite_with_options(db,sqlite_path,None,None)
}

pub fn import_legacy_marginnotes_sqlite_with_options(
    db:&AexusDatabase,path:&Path,folder_id:Option<&str>,title:Option<&str>
)->Result<StudySet>{
    marginnotes::import(db,path,package::Destination::new(folder_id,title))
}
