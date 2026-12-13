use crate::db::{self, AexusDatabase};
use crate::models::{AexusDocument, DocumentFormat};
use anyhow::{ensure, Context, Result};
use rusqlite::{types::ValueRef, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tempfile::TempDir;

#[derive(Clone)]
pub(super) struct Medium {
    pub path: String,
    pub image: bool,
    pub audio: bool,
}

pub(super) struct Assets {
    pub documents: BTreeMap<String, AexusDocument>,
    pub media: BTreeMap<String, Medium>,
    originals: BTreeMap<String, Document>,
    media_directory: Option<TempDir>,
}

struct Document {
    value: AexusDocument,
    previous: Option<AexusDocument>,
    directory: Option<TempDir>,
    texts: Vec<String>,
    copied: Cell<bool>,
}
fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}
fn digest(path: &Path) -> Result<[u8; 32]> {
    let mut file = fs::File::open(path)?;
    let mut bytes = [0; 65536];
    let mut h = Sha256::new();
    loop {
        let n = file.read(&mut bytes)?;
        if n == 0 {
            break;
        }
        h.update(&bytes[..n]);
    }
    Ok(h.finalize().into())
}
fn same_file(left: &Path, right: &Path) -> Result<bool> {
    Ok(regular(left)
        && regular(right)
        && fs::metadata(left)?.len() == fs::metadata(right)?.len()
        && digest(left)? == digest(right)?)
}
impl Assets {
    pub(super) fn write_documents(&self, target: &Connection) -> Result<()> {
        for prepared in self.originals.values() {
            prepared.copied.set(false);
        }
        for (id, prepared) in &self.originals {
            let doc = &prepared.value;
            let present: Option<String> = target
                .query_row("SELECT payload_json FROM documents WHERE id=?", [id], |r| {
                    r.get(0)
                })
                .optional()?;
            let mut actual = doc.clone();
            if let Some(raw) = present {
                let live: AexusDocument = serde_json::from_str(&raw)?;
                if prepared.directory.is_none() {
                    // Existing metadata is authoritative, including edits made while the archive was read.
                    ensure!(
                        live.format == DocumentFormat::Pdf,
                        ".marginnotes 来源标识已属于其他格式 {id}"
                    );
                    continue;
                }
                if regular(Path::new(&live.file_path)) {
                    ensure!(
                        live.format == DocumentFormat::Pdf
                            && same_file(Path::new(&live.file_path), Path::new(&doc.file_path))?,
                        ".marginnotes 来源标识已有不同的文件 {id}"
                    );
                    continue;
                }
                ensure!(
                    prepared
                        .previous
                        .as_ref()
                        .is_some_and(|old| old.file_path == live.file_path)
                        && live.format == DocumentFormat::Pdf
                        && live.virtual_pdf.is_none(),
                    ".marginnotes 关联文档在导入期间已被替换 {id}"
                );
                actual = live;
                actual.file_path.clone_from(&doc.file_path);
                actual
                    .original_file_path
                    .clone_from(&doc.original_file_path);
                actual.page_count = doc.page_count;
                actual.file_size = doc.file_size;
                actual.cover_image_path.clone_from(&doc.cover_image_path);
                if actual.custom_toc.is_none() {
                    actual.custom_toc.clone_from(&doc.custom_toc);
                }
                actual.current_page = actual.current_page.clamp(0, actual.page_count - 1);
                actual.updated_at = crate::models::now_millis();
            } else {
                ensure!(prepared.previous.is_none(), ".marginnotes 关联文档在导入期间已被移除 {id}");
            }
            db::write_document(target, &actual)?;
            if prepared.directory.is_some() {
                let mut q=target.prepare("SELECT page_index,ocr_text FROM document_pages WHERE document_id=? AND ocr_text<>''")?;
                let existing_ocr = q
                    .query_map([id], |r| Ok((r.get::<_, i32>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
                target.execute("DELETE FROM document_pages WHERE document_id=?", [id])?;
                target.execute(
                    "DELETE FROM aexus_fts WHERE document_id=?1
                     AND (entity_kind='documentPage'
                       OR (entity_kind='ocrText' AND coalesce(study_set_id,'')='' AND entity_id=(document_id||'#ocr'||page_index)))",
                    [id],
                )?;
                for (i, text) in prepared.texts.iter().enumerate() {
                    let index = i32::try_from(i)?;
                    db::write_page(
                        target,
                        id,
                        index,
                        &actual.title,
                        text,
                        existing_ocr.get(&index).map(String::as_str).unwrap_or(""),
                    )?;
                }
                prepared.copied.set(true);
            }
        }
        Ok(())
    }
    /// Call only after the destination transaction committed. Keeping a TempDir is infallible.
    pub(super) fn commit(self) {
        for doc in self.originals.into_values() {
            if doc.copied.get() {
                if let Some(dir) = doc.directory {
                    let _ = dir.keep();
                }
            }
        }
        if let Some(dir) = self.media_directory {
            let _ = dir.keep();
        }
    }
}
fn cols(conn: &Connection, table: &str) -> Result<BTreeSet<String>> {
    let mut q = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let found = q.query_map([], |r| r.get::<_, String>(1))?;
    Ok(found
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(|s| s.to_ascii_uppercase())
        .collect())
}

fn sniff(payload: &[u8]) -> Option<(&'static str, bool, bool)> {
    if payload.len() < 4 {
        return None;
    }
    let image = if payload.starts_with(b"\x89PNG") {
        Some("png")
    } else if payload.starts_with(&[255, 216, 255]) {
        Some("jpg")
    } else if payload.starts_with(b"GIF8") {
        Some("gif")
    } else if payload.starts_with(b"II*\0") || payload.starts_with(b"MM\0*") {
        Some("tiff")
    } else {
        None
    };
    if let Some(ext) = image {
        return Some((ext, true, false));
    }
    let audio = if payload.get(4..8) == Some(b"ftyp") && payload.len() >= 12 {
        let brand = payload[8..12].to_ascii_uppercase();
        Some(if brand.starts_with(b"M4A") || brand.starts_with(b"M4B") {
            "m4a"
        } else {
            "mp4"
        })
    } else if payload.starts_with(b"caff") {
        Some("caf")
    } else if payload.starts_with(b"RIFF") && payload.get(8..12) == Some(b"WAVE") {
        Some("wav")
    } else if payload.starts_with(b"ID3")
        || (payload[0] == 255 && matches!(payload[1], 251 | 243 | 242))
    {
        Some("mp3")
    } else {
        None
    };
    audio.map(|ext| (ext, false, true))
}

fn find_payload(value: &plist::Value) -> Option<(&'static str, bool, bool, &[u8])> {
    // Do not instantiate keyed archive classes. Only embedded byte data has a media interpretation.
    let mut pending = vec![value];
    while let Some(next) = pending.pop() {
        match next {
            plist::Value::Data(data) => {
                if let Some((ext, i, a)) = sniff(data) {
                    return Some((ext, i, a, data));
                }
            }
            plist::Value::Array(a) => pending.extend(a.iter().rev()),
            plist::Value::Dictionary(d) => {
                for (key, v) in d.iter() {
                    if key != "NS.data" && key != "$objects" {
                        pending.push(v);
                    }
                }
                if let Some(v) = d.get("$objects") {
                    pending.push(v);
                }
                if let Some(v) = d.get("NS.data") {
                    pending.push(v);
                }
            }
            _ => {}
        }
    }
    None
}
fn install_media(
    root: &Path,
    assets: &mut Assets,
    bytes: &[u8],
    ext: &str,
    image: bool,
    audio: bool,
) -> Result<Medium> {
    if assets.media_directory.is_none() {
        fs::create_dir_all(root)?;
        assets.media_directory = Some(tempfile::Builder::new().prefix("mn4-").tempdir_in(root)?);
    }
    let path = assets
        .media_directory
        .as_ref()
        .context("缺少媒体暂存目录")?
        .path()
        .join(format!("{}.{}", hex::encode(Sha256::digest(bytes)), ext));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(mut file) => {
            file.write_all(bytes)?;
            file.sync_all()?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            ensure!(fs::read(&path)? == bytes, "暂存媒体冲突")
        }
        Err(e) => return Err(e.into()),
    }
    Ok(Medium {
        path: path.to_str().context("不可表示的媒体路径")?.into(),
        image,
        audio,
    })
}
fn extract_media(conn: &Connection, db: &AexusDatabase, assets: &mut Assets) -> Result<()> {
    let schema = cols(conn, "ZMEDIA")?;
    if !schema.contains("ZMD5") || (!schema.contains("ZDATA") && !schema.contains("ZTHUMBNAIL")) {
        return Ok(());
    }
    let column = |s: &'static str| if schema.contains(s) { s } else { "NULL" };
    let mut q = conn.prepare(&format!(
        "SELECT ZMD5,{},{} FROM ZMEDIA WHERE ZMD5 IS NOT NULL ORDER BY rowid",
        column("ZDATA"),
        column("ZTHUMBNAIL")
    ))?;
    let mut rows = q.query([])?;
    while let Some(row) = rows.next()? {
        let key = row.get::<_, String>(0)?;
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        for i in [1, 2] {
            let ValueRef::Blob(bytes) = row.get_ref(i)? else {
                continue;
            };
            let plist = bytes
                .starts_with(b"bplist00")
                .then(|| plist::Value::from_reader(std::io::Cursor::new(bytes)).ok())
                .flatten();
            let value = plist
                .as_ref()
                .and_then(find_payload)
                .or_else(|| sniff(bytes).map(|(e, i, a)| (e, i, a, bytes)));
            if let Some((ext, image, audio, data)) = value {
                let m = install_media(&db.media_dir(), assets, data, ext, image, audio)?;
                if let Some(old) = assets.media.get(key) {
                    ensure!(old.path == m.path, ".marginnotes 文件包含重复的附件标识 {key}");
                }
                assets.media.insert(key.into(), m);
                break;
            }
        }
    }
    Ok(())
}
fn pdf_candidates(input: &Path, sqlite: &Path) -> Result<Vec<PathBuf>> {
    let mut dirs = Vec::new();
    if input.is_dir() {
        dirs.push((input.to_owned(), true));
    }
    for p in [input.parent(), sqlite.parent()].into_iter().flatten() {
        dirs.push((p.to_owned(), false));
    }
    let mut output = Vec::new();
    let mut names = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for (base, down) in dirs {
        let mut pending = vec![base];
        while let Some(dir) = pending.pop() {
            // A folder may be both the package and the SQLite parent.
            if !seen.insert((dir.clone(), down)) {
                continue;
            }
            let search = if dir.as_os_str().is_empty() {
                Path::new(".")
            } else {
                dir.as_path()
            };
            let mut entries = fs::read_dir(search)?.collect::<std::io::Result<Vec<_>>>()?;
            entries.sort_by_key(|x| x.file_name());
            let mut children = Vec::new();
            for entry in entries {
                let path = entry.path();
                let ty = entry.file_type()?;
                if ty.is_dir() && down && !entry.file_name().to_string_lossy().starts_with('.') {
                    children.push(path);
                } else if ty.is_file()
                    && path
                        .extension()
                        .and_then(|s| s.to_str())
                        .is_some_and(|s| s.eq_ignore_ascii_case("pdf"))
                    && names.insert(path.clone())
                {
                    output.push(path);
                }
            }
            pending.extend(children.into_iter().rev());
        }
    }
    Ok(output)
}
fn compare(s: &str) -> String {
    s.to_lowercase()
}
fn companion<'a>(pdfs: &'a [PathBuf], title: &str, keys: &[&str]) -> Result<Option<&'a PathBuf>> {
    let mut best = 0;
    let mut found = None;
    let mut ambiguous = false;
    let want = compare(title);
    for file in pdfs {
        let Some(name) = file.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let n = compare(name);
        let score = if name == title {
            5
        } else if n == want {
            4
        } else if keys.iter().any(|k| k.eq_ignore_ascii_case(name)) {
            3
        } else if !n.is_empty() && want.contains(&n) {
            2
        } else {
            0
        };
        if score == 0 {
            continue;
        }
        if score > best {
            best = score;
            found = Some(file);
            ambiguous = false;
        } else if score == best {
            // An identical sibling copy does not introduce a provenance ambiguity.
            if let Some(old) = found {
                ambiguous |= !same_file(old, file)?;
            }
        }
    }
    ensure!(!ambiguous, ".marginnotes 中的书名匹配到多个不同的 PDF：{title}");
    Ok(found)
}
fn title(raw: &str, key: &str) -> String {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let n = Path::new(last)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .trim();
    if n.is_empty() {
        format!("导入文献_{}", key.chars().take(6).collect::<String>())
    } else {
        n.to_owned()
    }
}
fn source_value(db: &AexusDatabase, keys: &[&str]) -> Result<Option<AexusDocument>> {
    let mut found = None;
    for &key in keys {
        if key.is_empty() {
            continue;
        }
        if let Some(doc) = db.get_document(key)? {
            ensure!(
                doc.format == DocumentFormat::Pdf,
                ".marginnotes 关联文档的标识已属于其他格式 {key}"
            );
            if let Some(old) = &found {
                ensure!(old == &doc, ".marginnotes 中同一本书的长短标识指向不同文档");
            }
            found = Some(doc);
        }
    }
    Ok(found)
}
fn prepare_document(
    db: &AexusDatabase,
    existing: Option<AexusDocument>,
    id: &str,
    title: &str,
    page: i64,
    pdf: Option<&PathBuf>,
    sqlite: &Path,
) -> Result<Document> {
    let mut doc = if let Some(existing) = &existing {
        existing.clone()
    } else {
        // Unmounted sources stay explicitly unresolved. Preserve a locator without creating source bytes.
        let safe = !title.is_empty()
            && title
                .chars()
                .all(|ch| !ch.is_control() && !r#"<>:"/\|?*"#.contains(ch));
        let hint = sqlite.parent().unwrap_or(Path::new(".")).join(if safe {
            format!("{title}.pdf")
        } else {
            format!("mn4-{}.pdf", hex::encode(Sha256::digest(id.as_bytes())))
        });
        let mut d = AexusDocument::new(
            title,
            hint.to_string_lossy().into_owned(),
            DocumentFormat::Pdf,
            1,
            0,
        );
        d.id = id.into();
        d.current_page = i32::try_from(page.saturating_sub(1).max(0)).unwrap_or(i32::MAX);
        d.page_count = d.current_page.saturating_add(1).max(1);
        d
    };
    let mut directory = None;
    let mut texts = Vec::new();
    if !regular(Path::new(&doc.file_path)) || existing.is_none() {
        if let Some(input) = pdf.filter(|_| doc.virtual_pdf.is_none()) {
            let managed = db.managed_documents_dir();
            fs::create_dir_all(&managed)?;
            let temp = tempfile::Builder::new()
                .prefix("mn4-")
                .tempdir_in(&managed)?;
            let out = temp.path().join("document.pdf");
            let mut from = fs::File::open(input)?;
            let mut to = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&out)?;
            let bytes = std::io::copy(&mut from, &mut to)?;
            to.sync_all()?;
            drop(to);
            let (count, _, toc, body) = crate::pdf_engine::inspect_pdf(&out)?;
            ensure!(
                count > 0 && body.len() == count as usize,
                ".marginnotes 的配套 PDF 分页不完整"
            );
            doc.file_path = out.to_str().context("不可表示的 PDF 路径")?.into();
            doc.original_file_path = Some(
                crate::portable_path::canonicalize_portable(input)?
                    .to_string_lossy()
                    .into_owned(),
            );
            doc.file_size = i64::try_from(bytes)?;
            doc.page_count = count;
            doc.current_page = doc.current_page.clamp(0, count - 1);
            if doc.custom_toc.is_none() && !toc.is_empty() {
                doc.custom_toc = Some(toc);
            }
            let cover = temp.path().join("cover.png");
            if crate::pdf_engine::generate_pdf_cover_thumbnail(&out, &cover).is_ok() {
                doc.cover_image_path = Some(cover.to_string_lossy().into_owned());
            }
            directory = Some(temp);
            texts = body;
        }
    }
    Ok(Document {
        value: doc,
        previous: existing,
        directory,
        texts,
        copied: Cell::new(false),
    })
}
pub(super) fn prepare(
    input: &Path,
    source_path: &Path,
    conn: &Connection,
    db: &AexusDatabase,
) -> Result<Assets> {
    let mut assets = Assets {
        documents: BTreeMap::new(),
        media: BTreeMap::new(),
        originals: BTreeMap::new(),
        media_directory: None,
    };
    extract_media(conn, db, &mut assets)?;
    let schema = cols(conn, "ZBOOKCONFIG")?;
    if !schema.contains("ZMD5LONG") && !schema.contains("ZMD5") {
        return Ok(assets);
    }
    let field = |s: &'static str, fallback: &str| {
        if schema.contains(s) {
            format!("COALESCE({s},{fallback})")
        } else {
            fallback.to_owned()
        }
    };
    let mut q = conn.prepare(&format!(
        "SELECT {},{},{},{} FROM ZBOOKCONFIG ORDER BY rowid",
        field("ZMD5LONG", "''"),
        field("ZMD5", "''"),
        field("ZTITLE", "''"),
        field("ZCURRPAGE", "1")
    ))?;
    let rows = q.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, i64>(3)?,
        ))
    })?;
    let mut pdfs = None;
    for row in rows {
        let (long, short, raw, page) = row?;
        let long = long.trim();
        let short = short.trim();
        let key = if !long.is_empty() { long } else { short };
        if key.is_empty() {
            continue;
        }
        let keys = [long, short];
        let title = title(&raw, key);
        let existing = source_value(db, &keys)?;
        let id = existing
            .as_ref()
            .map(|d| d.id.as_str())
            .unwrap_or(key)
            .to_owned();
        if !assets.originals.contains_key(&id) {
            let attached = existing
                .as_ref()
                .is_some_and(|d| regular(Path::new(&d.file_path)));
            let pdf = if attached {
                None
            } else {
                if pdfs.is_none() {
                    pdfs = Some(pdf_candidates(input, source_path)?);
                }
                companion(pdfs.as_deref().unwrap_or_default(), &title, &keys)?
            };
            let doc = prepare_document(db, existing, &id, &title, page, pdf, source_path)?;
            assets.originals.insert(id.clone(), doc);
        }
        let doc = &assets.originals[&id].value;
        for alias in keys.into_iter().filter(|s| !s.is_empty()) {
            if let Some(old) = assets.documents.get(alias) {
                ensure!(old.id == doc.id, ".marginnotes 文件包含重复的书籍别名 {alias}");
            }
            assets.documents.insert(alias.to_owned(), doc.clone());
        }
    }
    Ok(assets)
}
