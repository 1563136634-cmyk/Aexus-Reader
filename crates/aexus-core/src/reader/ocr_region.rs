use super::ReaderError;
use crate::models::{AexusDocument, CodableRect, DocumentFormat};
use crate::ocr::{run_offline_ocr, OcrResult};
use crate::pdf_engine::render_pdf_page_bytes_with_priority;
use crate::AexusDatabase;
use std::path::Path;

const OCR_PDF_RENDER_SCALE: f32 = 2.0;

/// Recognize a normalized reader selection through the existing native OCR engine.
pub fn run_ocr_on_region(
    db: &AexusDatabase,
    document_id: &str,
    page_index: i32,
    rect: CodableRect,
) -> Result<OcrResult, ReaderError> {
    let document = db
        .get_document(document_id)?
        .ok_or(ReaderError::OcrDocumentNotFound)?;
    if page_index < 0 || page_index >= document.page_count {
        return Err(ReaderError::PageOutOfRange);
    }
    if ![rect.x, rect.y, rect.width, rect.height]
        .iter()
        .all(|value| value.is_finite())
        || rect.width <= 0.0
        || rect.height <= 0.0
    {
        return Err(ReaderError::InvalidOcrRegion);
    }
    let image = page_image(&document, page_index)?;
    let width = f64::from(image.width());
    let height = f64::from(image.height());
    let x = (rect.x.clamp(0.0, 1.0) * width).floor() as u32;
    let y = (rect.y.clamp(0.0, 1.0) * height).floor() as u32;
    let right = ((rect.x + rect.width).clamp(0.0, 1.0) * width).ceil() as u32;
    let bottom = ((rect.y + rect.height).clamp(0.0, 1.0) * height).ceil() as u32;
    if right <= x || bottom <= y {
        return Err(ReaderError::OcrRegionOutsidePage);
    }
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("selection.png");
    image.crop_imm(x, y, right - x, bottom - y).save(&path)?;
    Ok(run_offline_ocr(&path)?)
}

fn page_image(document: &AexusDocument, page_index: i32) -> Result<image::DynamicImage, ReaderError> {
    match document.format {
        DocumentFormat::Image => Ok(crate::document_ops::read_image(Path::new(&document.file_path))?),
        DocumentFormat::Pdf => {
            let tile = render_pdf_page_bytes_with_priority(
                Path::new(&document.file_path),
                page_index,
                OCR_PDF_RENDER_SCALE,
                false,
                None,
                true,
                false,
            )?;
            Ok(image::load_from_memory(&tile.png)?)
        }
        _ => Err(ReaderError::UnsupportedOcrDocument),
    }
}
