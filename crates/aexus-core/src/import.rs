use crate::db::AexusDatabase;
use crate::epub_engine::index_epub;
use crate::models::{AexusDocument, DocumentFormat};
use crate::pdf_engine::{generate_pdf_cover_thumbnail, inspect_pdf};
use anyhow::{ensure, Context, Result};
use std::fs;
use std::path::Path;
use uuid::Uuid;

mod media;
mod text;

pub use text::read_office_or_text;
pub(crate) use text::local_image_path;

fn copy_original(source: &Path, destination: &Path) -> Result<()> {
    let meta = fs::metadata(source)?;
    if meta.is_file() {
        ensure!(meta.len() > 0, "empty source file");
        fs::copy(source, destination)?;
        return Ok(());
    }
    ensure!(meta.is_dir(), "invalid source file");
    let input = source.canonicalize()?;
    let output_parent = destination
        .parent()
        .context("invalid package destination")?
        .canonicalize()?;
    ensure!(
        !output_parent.starts_with(&input),
        "managed destination lies inside source package"
    );
    fs::create_dir(destination)?;
    for entry in walkdir::WalkDir::new(&input)
        .min_depth(1)
        .follow_links(false)
    {
        let entry = entry?;
        let relative = entry.path().strip_prefix(&input)?;
        let out = destination.join(relative);
        if entry.file_type().is_dir() {
            fs::create_dir(&out)?;
        } else if entry.file_type().is_file() {
            fs::copy(entry.path(), &out)?;
        } else {
            anyhow::bail!("document package contains an unsupported link or special entry");
        }
    }
    Ok(())
}

/// Stage the retained source and any locally converted reading PDF before publishing the database record.
pub fn import_local_document(
    db: &AexusDatabase,
    source_path: &Path,
    folder_id: Option<String>,
) -> Result<AexusDocument> {
    import_local_document_with_options(db,source_path,folder_id,None,&[],None)
}

pub fn import_local_document_with_options(
    db:&AexusDatabase,source_path:&Path,folder_id:Option<String>,title:Option<&str>,
    tags:&[String],study_id:Option<&str>,
)->Result<AexusDocument>{
    let requested_title=title.map(str::trim);
    ensure!(requested_title.is_none_or(|s|!s.is_empty()),"document title cannot be empty");
    let name = source_path.file_name().context("missing source filename")?;
    let ext = source_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let converted = crate::document_ops::requires_conversion(&ext);
    let format = if converted {
        DocumentFormat::Pdf
    } else {
        DocumentFormat::detect_from_ext(&ext)
    };
    ensure!(
        converted || format != DocumentFormat::Pdf || ext == "pdf",
        "unsupported document extension: {ext}"
    );
    if source_path.is_dir() {
        ensure!(
            matches!(ext.as_str(), "rtfd" | "pages" | "numbers" | "key"),
            "not a document package"
        );
    }
    let id = Uuid::new_v4().to_string().to_uppercase();
    let root = db.managed_documents_dir();
    fs::create_dir_all(&root)?;
    let dir = root.join(&id);
    fs::create_dir(&dir)?;
    let cover = db.media_dir().join(format!("cover_{id}.png"));
    let result = (|| -> Result<AexusDocument> {
        let original = dir.join(name);
        copy_original(source_path, &original)?;
        let mut warnings = None;
        let reading = if converted {
            let pdf = dir.join("reader.pdf");
            // Offline HTML resolves relative image paths at its original directory, just as a reader opening the source would.
            let conversion_input = if matches!(ext.as_str(), "html" | "htm") {
                source_path
            } else {
                &original
            };
            let report = crate::document_ops::convert_document(conversion_input, &pdf)?;
            if matches!(ext.as_str(), "html" | "htm") {
                ensure!(
                    fs::read(source_path)? == fs::read(&original)?,
                    "HTML source changed during import"
                );
            }
            warnings = report
                .get("warnings")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()?;
            pdf
        } else {
            original.clone()
        };
        let mut doc = AexusDocument::new(
            source_path
                .file_stem()
                .context("missing document title")?
                .to_string_lossy(),
            reading.to_string_lossy(),
            format,
            1,
            i64::try_from(fs::metadata(&reading)?.len())?,
        );
        doc.id = id.clone();
        doc.folder_id = folder_id;
        doc.conversion_warnings = warnings;
        let staged_drop = source_path.ancestors().any(|ancestor| {
            ancestor
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|name| name.starts_with("aexus-drop-"))
        });
        doc.original_file_path = if converted {
            Some(original.to_string_lossy().into_owned())
        } else if staged_drop {
            None
        } else {
            Some(source_path.to_string_lossy().into_owned())
        };
        if let Some(title) = requested_title {
            doc.title = title.to_owned();
        } else if doc.format == DocumentFormat::Epub {
            // The existing index pass resolves the OPF title or its filename fallback.
            doc.title.clear();
        }
        let pages = inspect_managed_document(db, &mut doc)?;
        // Keep the original and search text intact. The reading copy travels
        // with the library, without consulting external paths when reopened.
        if matches!(ext.as_str(), "md" | "markdown") && pages.iter().any(|p| p.2.contains("![")) {
            let source = pages.iter().map(|p| p.2.as_str()).collect::<Vec<_>>().join("\u{c}");
            let base_dir = source_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            if let Some(body) = text::embed_local_images(&source, base_dir) {
                let copy = dir.join(format!("{id}.md"));
                fs::write(&copy, body.as_bytes())?;
                doc.original_file_path = Some(doc.file_path);
                doc.file_path = copy.to_string_lossy().into_owned();
                doc.file_size = body.len() as i64;
            }
        }
        db.commit_import(&mut doc,&pages,tags,study_id)?;
        Ok(doc)
    })();
    if result.is_err() {
        let _ = fs::remove_file(cover);
        let _ = fs::remove_dir_all(dir);
    }
    result
}
/// Inspect a managed file independently of SQL so callers can commit document, pages and
/// higher-level records together. Caller-supplied native IDs, titles and valid covers survive.
pub(crate) fn inspect_managed_document(
    db: &AexusDatabase,
    doc: &mut AexusDocument,
) -> Result<Vec<(i32, String, String)>> {
    inspect_source(doc, Some(&db.media_dir()))
}

/// Reattaching a version uses the importer's text extraction without creating
/// cover files during a preview or a transaction that may still roll back.
pub(crate) fn inspect_source(
    doc: &mut AexusDocument,
    media_dir: Option<&Path>,
) -> Result<Vec<(i32, String, String)>> {
    let file_path = std::path::PathBuf::from(&doc.file_path);
    let path = file_path.as_path();
    let ext = path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let format = doc.format;
    let has_cover = doc
        .cover_image_path
        .as_ref()
        .is_some_and(|v| Path::new(v).is_file());
    let cover = media_dir.filter(|_| !has_cover).map(|dir| dir.join(format!("cover_{}.png", doc.id)));
    let mut pages = Vec::new();
    match format {
        DocumentFormat::Pdf => {
            let (count, _, mut toc, texts) = inspect_pdf(path)?;
            crate::toc::assign_source_ids(&doc.id, &mut toc);
            doc.page_count = count;
            if doc.custom_toc.is_none() && !toc.is_empty() {
                doc.custom_toc = Some(toc);
            }
            for (index, value) in texts.into_iter().enumerate() {
                if !value.is_empty() {
                    pages.push((i32::try_from(index)?, doc.title.clone(), value));
                }
            }
            if let Some(cover_path) = cover {
                if generate_pdf_cover_thumbnail(path, &cover_path).is_ok() {
                    doc.cover_image_path = Some(cover_path.to_string_lossy().into_owned());
                }
            }
        }
        DocumentFormat::Epub => {
            let (publication, image_bytes) = index_epub(path, cover.is_some())?;
            doc.page_count = i32::try_from(publication.chapters.len())?;
            if doc.title.is_empty() && !publication.title.trim().is_empty() {
                doc.title = publication.title;
            }
            if doc.custom_toc.is_none() {
                doc.custom_toc = Some(publication.toc);
            }
            for chapter in publication.chapters {
                pages.push((
                    chapter.index,
                    format!("{} · {}", doc.title, chapter.title),
                    chapter.plain_text,
                ));
            }
            if let (Some(cover_path), Some(image)) = (cover, image_bytes.and_then(|bytes| image::load_from_memory(&bytes).ok())) {
                fs::create_dir_all(cover_path.parent().context("missing cover directory")?)?;
                image.thumbnail(320, 440).save(&cover_path)?;
                doc.cover_image_path = Some(cover_path.to_string_lossy().into_owned());
            }
        }
        DocumentFormat::Markdown => {
            let value = read_office_or_text(path, &ext)?;
            // A reflowable source is one logical page unless it includes explicit form feeds.
            let sections: Vec<_> = value.split('\u{c}').collect();
            doc.page_count = i32::try_from(sections.len())?;
            for (index, part) in sections.into_iter().enumerate() {
                pages.push((i32::try_from(index)?, doc.title.clone(), part.to_string()));
            }
        }
        DocumentFormat::Image => {
            if matches!(ext.as_str(), "heic" | "heif") {
                let img = crate::document_ops::read_image(path)?;
                ensure!(img.width() > 0 && img.height() > 0, "empty image");
                if let Some(cover_path) = cover {
                    fs::create_dir_all(cover_path.parent().context("missing cover directory")?)?;
                    img.thumbnail(320, 440).save(&cover_path)?;
                    doc.cover_image_path = Some(cover_path.to_string_lossy().into_owned());
                }
            } else {
                let (w, h) = image::image_dimensions(path)
                    .context("read image dimensions or unsupported image codec")?;
                ensure!(w > 0 && h > 0, "empty image");
                if cover.is_some() {
                    doc.cover_image_path = Some(path.to_string_lossy().into_owned());
                }
            }
        }
        DocumentFormat::Media => {
            doc.media_info = media::inspect(path, &ext)?;
        }
    }
    Ok(pages)
}
