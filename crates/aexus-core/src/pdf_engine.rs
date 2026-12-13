mod annotated_export;
mod line_bounds;
mod render_cache;
mod organizer;
pub(crate) use organizer::organizer_media_rects;
pub(crate) use render_cache::SourceStamp;
mod render_requests;
mod selection;
mod outline;
mod source_toc;
mod text_boxes;
mod text_lines;
mod toc_cache;
mod worker;
mod work;
pub(crate) use work::PdfExportWork;
pub(crate) use source_toc::source_pdf_toc;
use worker::with_pdfium;
pub use selection::pdfium_selection_lines;
pub(crate) use annotated_export::{write_quickstart,write_reading_blocks,write_reading_pdf,ReadingBlock,ReadingRun};
pub(crate) use annotated_export::export_document_pdf_with_work;
pub(crate) fn distinct_output(output:&Path,protected:&[PathBuf])->Result<()> { annotated_export::ensure_distinct(output,protected) }
pub use annotated_export::{
    export_document_pdf, inherited_pdf_page_attribute, PdfExportMode, PdfExportOptions, PdfExportSummary,
    PdfPageGeometry,
};

use crate::models::{CodableRect, TocItem, VirtualPdfLayout};
use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use image::ImageEncoder;
use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPageInfo {
    pub page_index: i32,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PdfSpanBounds {
    pub x:f64,
    pub y:f64,
    pub width:f64,
    pub height:f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all="lowercase")]
pub enum PdfWritingDirection {Horizontal,Vertical}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfTextSpan {
    pub text: String,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub line_bounds:Option<PdfSpanBounds>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub writing_direction:Option<PdfWritingDirection>,
    /// Normalized [0, 1] top-left coordinates relative to page
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfRenderedTile {
    pub page_index: i32,
    pub width_px: u32,
    pub height_px: u32,
    pub page_width_pt: f64,
    pub page_height_pt: f64,
    /// Affine from normalized, upper-left bitmap coordinates to native PDF points.
    #[serde(default, skip_serializing_if="Option::is_none")]
    pub display_to_page: Option<[f64;6]>,
    pub png_base64: String,
}

/// Shared lossless raster. Only the compatibility API materializes a base64 string.
#[derive(Debug)]
pub struct PdfPngTile {
    pub page_index: i32,
    pub width_px: u32,
    pub height_px: u32,
    pub page_width_pt: f64,
    pub page_height_pt: f64,
    pub display_to_page: Option<[f64; 6]>,
    pub png: Vec<u8>,
}

impl PdfPngTile {
    fn as_legacy_tile(&self) -> PdfRenderedTile {
        PdfRenderedTile {
            page_index: self.page_index,
            width_px: self.width_px,
            height_px: self.height_px,
            page_width_pt: self.page_width_pt,
            page_height_pt: self.page_height_pt,
            display_to_page: self.display_to_page,
            png_base64: base64::engine::general_purpose::STANDARD.encode(&self.png),
        }
    }
}

pub fn resolve_pdfium_library_path() -> Option<PathBuf> {
    let lib_name = if cfg!(target_os = "macos") {
        "libpdfium.dylib"
    } else if cfg!(target_os = "windows") {
        "pdfium.dll"
    } else {
        "libpdfium.so"
    };

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_p) = std::env::var("AEXUS_PDFIUM_PATH") {
        let p = PathBuf::from(env_p);
        if p.is_file() {
            candidates.push(p);
        } else {
            candidates.push(p.join(lib_name));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(lib_name));
            candidates.push(dir.join("resources").join("pdfium").join(lib_name));
            candidates.push(dir.join("../Resources/resources/pdfium").join(lib_name));
            candidates.push(dir.join("../Resources/pdfium").join(lib_name));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("src-tauri/resources/pdfium").join(lib_name));
        candidates.push(cwd.join("resources/pdfium").join(lib_name));
        candidates.push(cwd.join(lib_name));
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn bind_pdfium() -> Result<Pdfium> {
    if let Some(path) = resolve_pdfium_library_path() {
        let bindings = Pdfium::bind_to_library(&path)
            .map_err(|e| anyhow!("bind pdfium at {}: {e}", path.display()))?;
        return Ok(Pdfium::new(bindings));
    }
    let bindings = Pdfium::bind_to_system_library()
        .map_err(|e| anyhow!("pdfium dynamic library not found: {e}"))?;
    Ok(Pdfium::new(bindings))
}

pub fn pdfium_available() -> bool {
    with_pdfium(|_| Ok(())).is_ok()
}

fn checked_page_index(index: i32, count: u16) -> Result<u16> {
    let index = u16::try_from(index).context("invalid PDF page index")?;
    anyhow::ensure!(
        index < count,
        "PDF page index {index} outside document ({count} pages)"
    );
    Ok(index)
}

fn with_pdf_page<T: Send + 'static>(path: &Path, index: i32,
    work: impl FnOnce(&PdfPage<'_>, &Path) -> Result<T> + Send + 'static) -> Result<T> {
    with_pdf_page_work(path, index, &PdfExportWork::default(), move |page, path, _| work(page, path))
}

fn with_pdf_page_work<T: Send + 'static>(
    path: &Path, index: i32, execution: &PdfExportWork,
    work: impl FnOnce(&PdfPage<'_>, &Path, &PdfExportWork) -> Result<T> + Send + 'static,
) -> Result<T> {
    let path = path.to_owned();
    execution.with_pdfium(move |engine, execution| {
        let doc = engine.load_pdf_from_file(&path, None).map_err(|e| anyhow!("open PDF {}: {e}", path.display()))?;
        execution.check()?;
        let page = doc.pages().get(checked_page_index(index, doc.pages().len())?)
            .map_err(|e| anyhow!("read PDF page {index}: {e}"))?;
        execution.check()?;
        work(&page, &path, execution)
    })
}

fn geometry_config(page: &PdfPage<'_>) -> (i32, i32, PdfRenderConfig) {
    let scale = 1_000_000.0 / f64::from(page.width().value.max(page.height().value)).max(1.0);
    let width = (f64::from(page.width().value) * scale).round().max(1.0) as i32;
    let height = (f64::from(page.height().value) * scale).round().max(1.0) as i32;
    (width, height, PdfRenderConfig::new().set_target_size(width, height))
}

fn display_transform(page: &PdfPage<'_>, config: &PdfRenderConfig, width: i32, height: i32) -> Result<[f64; 6]> {
    let native = |x, y| -> Result<(f64, f64)> {
        let (x, y) = page.pixels_to_points(x, y, config).map_err(|e| anyhow!("map PDF viewport to native points: {e}"))?;
        Ok((f64::from(x.value), f64::from(y.value)))
    };
    let (e, f) = native(0, 0)?;
    let (rx, ry) = native(width, 0)?;
    let (bx, by) = native(0, height)?;
    let matrix = [rx - e, ry - f, bx - e, by - f, e, f];
    anyhow::ensure!(matrix.iter().all(|x| x.is_finite()), "invalid PDF destination transform");
    Ok(matrix)
}

pub type PdfInspection = (i32, Vec<PdfPageInfo>, Vec<TocItem>, Vec<String>);

pub fn inspect_pdf(path: &Path) -> Result<PdfInspection> {
    if pdfium_available() {
        let path = path.to_owned();
        return with_pdfium(move |pdfium| {
            let stamp = render_cache::SourceStamp::read(&path);
            let doc = pdfium
                .load_pdf_from_file(&path, None)
                .map_err(|e| anyhow!("open PDF {}: {e}", path.display()))?;
            let count = doc.pages().len();
            anyhow::ensure!(count > 0, "PDF contains no pages");
            let toc = outline::pdfium_outline(&doc)?;
            let mut headings = if toc.is_empty() {
                Some(crate::toc::heuristic::PdfHeadings::new()?)
            } else {
                None
            };
            let mut infos = Vec::with_capacity(count as usize);
            let mut texts = Vec::with_capacity(count as usize);
            for (idx, page) in doc.pages().iter().enumerate() {
                infos.push(PdfPageInfo {
                    page_index: idx as i32,
                    width: page.width().value.into(),
                    height: page.height().value.into(),
                });
                let raw = if let Ok(text) = page.text() {
                    let raw = text.all();
                    if let Some(headings) = &mut headings {
                        source_toc::push_page(headings, idx as i32, &page, &text, &raw);
                    }
                    raw
                } else {
                    String::new()
                };
                texts.push(raw);
            }
            let source = headings.map(crate::toc::heuristic::PdfHeadings::finish)
                .unwrap_or_else(|| toc.clone());
            toc_cache::remember(&path, stamp, &source)?;
            // Import retains embedded outlines only. Heuristic results stay in the
            // derived cache, never in a user-editable document.custom_toc payload.
            Ok((i32::from(count), infos, toc, texts))
        });
    }
    // The CLI can still index an actual PDF on a machine without a rasterizer.
    let doc =
        lopdf::Document::load(path).with_context(|| format!("open PDF {}", path.display()))?;
    anyhow::ensure!(!doc.is_encrypted(), "encrypted PDF requires a password");
    let pages = doc.get_pages();
    anyhow::ensure!(!pages.is_empty(), "PDF contains no pages");
    let toc = outline::lopdf_outline(&doc)?;
    let mut infos = Vec::with_capacity(pages.len());
    let mut texts = Vec::with_capacity(pages.len());
    for (idx, (page_num, id)) in pages.into_iter().enumerate() {
        let (media,crop,rotation)=inherited_page_boxes(&doc,id)?;
        let [x0,y0,x1,y1]=crop.or(media).context("missing PDF page box")?;
        let (mut width,mut height)=(x1-x0,y1-y0);
        if rotation.rem_euclid(180)==90 {std::mem::swap(&mut width,&mut height);}
        infos.push(PdfPageInfo {
            page_index: idx as i32,
            width,
            height,
        });
        texts.push(doc.extract_text(&[page_num]).unwrap_or_default());
    }
    Ok((infos.len() as i32, infos, toc, texts))
}

type PageBox = [f64; 4];

/// MediaBox, CropBox and Rotate are inheritable, independently, from the nearest Pages ancestor.
fn inherited_page_boxes(doc:&lopdf::Document, mut id:lopdf::ObjectId) -> Result<(Option<PageBox>, Option<PageBox>, i64)> {
    let mut media=None;
    let mut crop=None;
    let mut rotation=None;
    let mut seen=std::collections::HashSet::new();
    loop {
        anyhow::ensure!(seen.insert(id),"cyclic PDF page tree");
        let dict=doc.get_dictionary(id)?;
        for (name,target) in [(b"MediaBox".as_slice(),&mut media),(b"CropBox".as_slice(),&mut crop)] {
            if target.is_some(){continue;}
            if let Ok(obj)=dict.get(name) {
                let values=doc.dereference(obj)?.1.as_array()?;
                anyhow::ensure!(values.len()==4,"invalid PDF page box");
                let mut n=[0.0f64;4];
                for (dest,value) in n.iter_mut().zip(values) {
                    *dest=f64::from(doc.dereference(value)?.1.as_float()?);
                    anyhow::ensure!(dest.is_finite(),"invalid PDF page box coordinate");
                }
                *target=Some([n[0].min(n[2]),n[1].min(n[3]),n[0].max(n[2]),n[1].max(n[3])]);
            }
        }
        if rotation.is_none() {
            if let Ok(v)=dict.get(b"Rotate"){rotation=Some(doc.dereference(v)?.1.as_i64()?);}
        }
        match dict.get(b"Parent"){
            Ok(parent)=>id=parent.as_reference()?,
            Err(_)=>break,
        }
    }
    Ok((media,crop,rotation.unwrap_or(0)))
}

fn native_media_box(page:&PdfPage<'_>,path:&Path,index:i32)->Result<PageBox>{
    let bounds=|b:PdfRect| [f64::from(b.left().value),f64::from(b.bottom().value),
        f64::from(b.right().value),f64::from(b.top().value)];
    let valid=|b:&PageBox| b.iter().all(|n|n.is_finite()) && b[2]>b[0] && b[3]>b[1];
    if let Some(direct)=page.boundaries().media().ok().map(|b|bounds(b.bounds)).filter(valid) {
        return Ok(direct);
    }
    // FPDFPage_GetMediaBox may only inspect the leaf. Resolving the source page tree preserves
    // the true native origin, including negative coordinates and a distinct, offset CropBox.
    let doc=lopdf::Document::load(path).with_context(||format!("read PDF page tree {}",path.display()))?;
    let number=u32::try_from(index)?.checked_add(1).context("invalid PDF page index")?;
    let id=*doc.get_pages().get(&number).context("missing PDF page")?;
    let (media,crop,_)=inherited_page_boxes(&doc,id)?;
    if let Some(rect)=media.filter(valid).or_else(||crop.filter(valid)) {return Ok(rect);}
    // Malformed but renderable documents occasionally contain neither box. Use the exact
    // effective extent chosen by the renderer instead of assuming a paper size or origin.
    page.boundaries().bounding().ok().map(|b|bounds(b.bounds)).filter(valid)
        .context("PDF page has no usable media or effective bounding box")
}

/// Renders a single PDF page offscreen via PDFium into a crisp PNG (returned as base64 + dimensions).
/// Supports dark-mode soft inversion while preserving natural color images by default.
pub fn render_pdf_page_png(
    path: &Path,
    page_index: i32,
    scale: f32,
    dark_mode: bool,
    paper_rgb: Option<[u8; 3]>,
) -> Result<PdfRenderedTile> {
    render_pdf_page_png_with_options(path, page_index, scale, dark_mode, paper_rgb, true)
}

/// Renders a single PDF page offscreen via PDFium with explicit `preserve_image_colors` toggle.
pub fn render_pdf_page_png_with_options(
    path: &Path,
    page_index: i32,
    scale: f32,
    dark_mode: bool,
    paper_rgb: Option<[u8; 3]>,
    preserve_image_colors: bool,
) -> Result<PdfRenderedTile> {
    render_pdf_page_png_with_priority(path, page_index, scale, dark_mode, paper_rgb, preserve_image_colors, false)
}

pub fn render_pdf_page_png_with_priority(
    path: &Path,
    page_index: i32,
    scale: f32,
    dark_mode: bool,
    paper_rgb: Option<[u8; 3]>,
    preserve_image_colors: bool,
    background: bool,
) -> Result<PdfRenderedTile> {
    let tile = render_pdf_page_bytes_with_priority(
        path, page_index, scale, dark_mode, paper_rgb, preserve_image_colors, background,
    )?;
    Ok(tile.as_legacy_tile())
}

/// Return PNG bytes shared across all waiters, including promoted prefetches.
pub fn render_pdf_page_bytes_with_priority(
    path: &Path,
    page_index: i32,
    scale: f32,
    dark_mode: bool,
    paper_rgb: Option<[u8; 3]>,
    preserve_image_colors: bool,
    background: bool,
) -> Result<Arc<PdfPngTile>> {
    let style = render_cache::Style::new(dark_mode, paper_rgb, preserve_image_colors);
    render_requests::share(path, page_index, scale, style, background, |foreground, geometry| {
        let path_owned = path.to_owned();
        let geometry_for_worker = geometry.clone();
        let outcome = worker::with_priority(foreground, move |pdfium| {
            rasterize_page(
                pdfium,
                &path_owned,
                page_index,
                scale,
                style,
                geometry_for_worker,
                &PdfExportWork::default(),
            )
        })?;
        encode_rendered_page(path, page_index, style, &geometry, &PdfExportWork::default(), outcome)
    })
}

/// Export-owned requests do not share an in-flight cancellation outcome with a reader.
pub(crate) fn render_pdf_page_png_for_export(
    path: &Path, page_index: i32, scale: f32, work: &PdfExportWork,
) -> Result<Arc<PdfPngTile>> {
    anyhow::ensure!(scale.is_finite(), "invalid PDF render geometry");
    let path_owned = path.to_owned();
    let style = render_cache::Style::new(false, None, true);
    let geometry = render_requests::Geometry::unshared();
    let geometry_for_worker = geometry.clone();
    let outcome = work.with_pdfium(move |pdfium, work| {
        rasterize_page(pdfium, &path_owned, page_index, scale, style, geometry_for_worker, work)
    })?;
    encode_rendered_page(path, page_index, style, &geometry, work, outcome)
}

fn raster_dimensions(target: i32, width: f64, height: f64) -> (i32, i32) {
    let factor = target as f32 / width as f32;
    (((width as f32) * factor).round() as i32, ((height as f32) * factor).round() as i32)
}

/// Plan using the same native-width rounding and bounds as the rasterizer.
pub(crate) fn export_raster_dimensions(scale: f32, width: f64, height: f64) -> Option<(u32, u32)> {
    if !scale.is_finite() || !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return None;
    }
    let target = target_width(scale, width, height)?;
    let (width, height) = raster_dimensions(target, width, height);
    Some((u32::try_from(width).ok()?, u32::try_from(height).ok()?))
}

fn target_width(scale: f32, width: f64, height: f64) -> Option<i32> {
    const MAX_SIDE: i32 = 8192;
    const MAX_PIXELS: i64 = 16_000_000;
    let scale = f64::from(scale.clamp(0.35, 3.5))
        .min(f64::from(MAX_SIDE) / width.max(height))
        .min((MAX_PIXELS as f64 / (width * height)).sqrt());
    let wanted = (width * scale).round().clamp(1.0, f64::from(MAX_SIDE)) as i32;
    // Match PdfRenderConfig's f32 scale and rounding on both axes before native allocation.
    let raster = |target| raster_dimensions(target, width, height);
    let fits = |target| {
        let (w, h) = raster(target);
        w <= MAX_SIDE && h <= MAX_SIDE && i64::from(w) * i64::from(h) <= MAX_PIXELS
    };
    let mut high = wanted;
    if !fits(high) {
        let mut low = 0;
        while low < high {
            let mid = high - (high - low) / 2;
            if fits(mid) { low = mid; } else { high = mid - 1; }
        }
    }
    let (w, h) = raster(high);
    (high > 0 && w > 0 && h > 0).then_some(high)
}

struct RawRenderedPage {
    rgba: image::RgbaImage,
    width_px: u32,
    height_px: u32,
    w_pt: f64,
    h_pt: f64,
    display_to_page: [f64; 6],
    source: Option<SourceStamp>,
    target_w: i32,
}

enum RasterOutcome {
    Cached(Arc<PdfPngTile>),
    Raw(Box<RawRenderedPage>),
}

fn rasterize_page(
    pdfium: &Pdfium, path: &Path, page_index: i32, scale: f32, style: render_cache::Style, geometry: render_requests::Geometry,
    work: &PdfExportWork,
) -> Result<RasterOutcome> {
    let source = render_cache::SourceStamp::read(path);
    geometry.check_source(source.as_ref())?;
    if let Some(tile) = source.as_ref().and_then(|source| render_cache::get(source, page_index, scale, style, geometry.is_foreground())) {
        work.charge_raster(tile.width_px, tile.height_px)?;
        geometry.publish(tile.page_width_pt, tile.page_height_pt);
        return Ok(RasterOutcome::Cached(tile));
    }
    let doc = pdfium
        .load_pdf_from_file(path, None)
        .map_err(|e| anyhow!("pdfium open {}: {e}", path.display()))?;
    let page = doc
        .pages()
        .get(checked_page_index(page_index, doc.pages().len())?)
        .map_err(|e| anyhow!("pdf page {page_index} out of range: {e}"))?;

    let w_pt = f64::from(page.width().value);
    let h_pt = f64::from(page.height().value);
    anyhow::ensure!(
        w_pt.is_finite() && h_pt.is_finite() && w_pt > 0.0 && h_pt > 0.0,
        "invalid PDF render geometry"
    );
    geometry.publish(w_pt, h_pt);
    let target_w = target_width(scale, w_pt, h_pt).context("PDF page cannot fit the raster bounds")?;
    let (width_px, height_px) = raster_dimensions(target_w, w_pt, h_pt);
    work.charge_raster(width_px.try_into()?, height_px.try_into()?)?;
    let render_config = PdfRenderConfig::new()
        .set_target_width(target_w)
        .render_form_data(true)
        .render_annotations(true);
    let bitmap = page
        .render_with_config(&render_config)
        .map_err(|e| anyhow!("pdfium render error: {e}"))?;
    work.check()?;
    let rgba = bitmap.as_image().into_rgba8();
    drop(bitmap);
    let (width_px, height_px) = rgba.dimensions();
    // Ask the same PDFium page and render config that produced the pixels.
    let display_to_page = display_transform(&page, &render_config, width_px.try_into()?, height_px.try_into()?)?;
    Ok(RasterOutcome::Raw(Box::new(RawRenderedPage {
        rgba,
        width_px,
        height_px,
        w_pt,
        h_pt,
        display_to_page,
        source,
        target_w,
    })))
}

/// Runs paper theme transformation and fast PNG compression off the sole PDFium worker thread.
fn encode_rendered_page(
    path: &Path,
    page_index: i32,
    style: render_cache::Style,
    geometry: &render_requests::Geometry,
    work: &PdfExportWork,
    outcome: RasterOutcome,
) -> Result<Arc<PdfPngTile>> {
    let raw = match outcome {
        RasterOutcome::Cached(tile) => return Ok(tile),
        RasterOutcome::Raw(raw) => raw,
    };
    let RawRenderedPage {
        mut rgba,
        width_px,
        height_px,
        w_pt,
        h_pt,
        display_to_page,
        source,
        target_w,
    } = *raw;

    if style.dark || style.paper != [255; 3] {
        apply_paper_theme(&mut rgba, style.paper, style.dark, style.preserve);
    }
    work.check()?;

    let mut png_bytes = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new_with_quality(
        Cursor::new(&mut png_bytes),
        image::codecs::png::CompressionType::Fast,
        image::codecs::png::FilterType::Sub,
    );
    encoder.write_image(&rgba, width_px, height_px, image::ExtendedColorType::Rgba8)?;
    drop(rgba);
    let tile = Arc::new(PdfPngTile {
        page_index,
        width_px,
        height_px,
        page_width_pt: w_pt,
        page_height_pt: h_pt,
        display_to_page: Some(display_to_page),
        png: png_bytes,
    });
    // Do not deliver obsolete pixels to joiners if a source was replaced mid-render.
    work.check()?;
    if let Some(source) = source {
        anyhow::ensure!(SourceStamp::read(path).as_ref() == Some(&source), "PDF source changed during render");
        render_cache::insert(source, target_w, style, &tile, geometry.is_foreground());
    }
    Ok(tile)
}

/// Apply the native paper/ink endpoints in linear sRGB. For dark themes rotate
/// the chroma of the inverted image by π when the preserve-colors preference is on.
pub fn apply_paper_theme(image: &mut image::RgbaImage, paper: [u8; 3], dark: bool, preserve: bool) {
    use std::sync::{Mutex, OnceLock};
    fn linear(v: u8) -> f64 {
        let x = f64::from(v) / 255.0;
        if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }
    }
    fn encoded(x: f64) -> u8 {
        let v = if x <= 0.0031308 {
            x * 12.92
        } else {
            1.055 * x.powf(1.0 / 2.4) - 0.055
        };
        (255.0 * v.clamp(0.0, 1.0)).round() as u8
    }
    static DOMAIN: OnceLock<[f64; 256]> = OnceLock::new();
    let domain = DOMAIN.get_or_init(|| std::array::from_fn(|i| linear(i as u8)));

    type LutTable = [[u8; 4097]; 3];
    type LutCacheEntry = ([u8; 3], bool, Arc<LutTable>);
    static LUTS: OnceLock<Mutex<Vec<LutCacheEntry>>> = OnceLock::new();
    let lut_cache = LUTS.get_or_init(|| Mutex::new(Vec::with_capacity(8)));
    let lut = {
        let mut guard = lut_cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, _, existing)) = guard.iter().find(|(p, d, _)| *p == paper && *d == dark) {
            Arc::clone(existing)
        } else {
            let ink = if !dark {
                [0, 0, 0]
            } else if paper == [76, 75, 78] {
                [223, 223, 226]
            } else {
                [220, 220, 224]
            };
            let built: Arc<LutTable> = Arc::new(std::array::from_fn(|k| {
                let (lo, hi) = if dark {
                    (linear(paper[k]), linear(ink[k]))
                } else {
                    (linear(ink[k]), linear(paper[k]))
                };
                std::array::from_fn(|i| encoded(lo + (hi - lo) * i as f64 / 4096.0))
            }));
            if guard.len() >= 16 {
                guard.remove(0);
            }
            guard.push((paper, dark, Arc::clone(&built)));
            built
        }
    };
    for pixel in image.pixels_mut() {
        let c = [
            domain[pixel[0] as usize],
            domain[pixel[1] as usize],
            domain[pixel[2] as usize],
        ];
        let y = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        for k in 0..3 {
            let value = if !dark {
                c[k]
            } else if preserve {
                1.0 - 2.0 * y + c[k]
            } else {
                1.0 - c[k]
            };
            pixel[k] = lut[k][(value.clamp(0.0, 1.0) * 4096.0).round() as usize];
        }
    }
}

fn mapped_bounds(x: f64, y: f64, width: f64, height: f64,
    map: impl Fn(f64, f64) -> Result<(f64, f64)>) -> Result<PageBox> {
    let mut bounds = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for (x, y) in [(x, y), (x + width, y), (x, y + height), (x + width, y + height)] {
        let (x, y) = map(x, y)?;
        bounds = [bounds[0].min(x), bounds[1].min(y), bounds[2].max(x), bounds[3].max(y)];
    }
    Ok(bounds)
}

/// Convert PDFKit's bottom-left coordinates into the raster's upper-left coordinate system.
/// Source-normalized coordinates refer to the unrotated MediaBox, including its origin.
pub fn normalize_native_pdf_rect(
    path: &Path,
    page_index: i32,
    rect: CodableRect,
) -> Result<CodableRect> {
    normalize_native_pdf_rects(path, page_index, &[rect])?
        .pop()
        .context("missing PDF geometry")
}

pub fn normalize_native_pdf_rects(
    path: &Path,
    page_index: i32,
    rects: &[CodableRect],
) -> Result<Vec<CodableRect>> {
    if rects.is_empty() {
        return Ok(Vec::new());
    }
    let rects = rects.to_vec();
    with_pdf_page(path, page_index, move |page, path| {
        let [x0,y0,x1,y1]=if rects.iter().any(|r|r.is_normalized) {
            native_media_box(page,path,page_index)?
        } else { [0.0,0.0,1.0,1.0] };
        let (mw,mh)=(x1-x0,y1-y0);
        let (w, h, config) = geometry_config(page);
        rects
            .into_iter()
            .map(|r| {
                anyhow::ensure!(
                    [r.x, r.y, r.width, r.height].iter().all(|n| n.is_finite()),
                    "invalid native PDF coordinates"
                );
                let (x, y, dx, dy) = if r.is_normalized {
                    (x0 + r.x * mw, y0 + r.y * mh, r.width * mw, r.height * mh)
                } else {
                    (r.x, r.y, r.width, r.height)
                };
                let [left, top, right, bottom] = mapped_bounds(x, y, dx, dy, |x, y| {
                    let (x, y) = page.points_to_pixels(PdfPoints::new(x as f32), PdfPoints::new(y as f32), &config)
                        .map_err(|e| anyhow!("transform native PDF bounds: {e}"))?;
                    Ok((f64::from(x.clamp(0, w)), f64::from(y.clamp(0, h))))
                })?;
                Ok(CodableRect {
                    x: left / f64::from(w), y: top / f64::from(h),
                    width: (right - left) / f64::from(w), height: (bottom - top) / f64::from(h),
                    is_normalized: true,
                })
            })
            .collect()
    })
}

/// Export normalized upper-left viewport coordinates as unrotated PDFKit points.
/// Already-absolute PDFKit coordinates can coexist with migrated records in one package.
pub fn denormalize_native_pdf_rects(
    path: &Path,
    page_index: i32,
    rects: &[CodableRect],
) -> Result<Vec<CodableRect>> {
    if rects.is_empty() {
        return Ok(Vec::new());
    }
    let rects = rects.to_vec();
    with_pdf_page(path, page_index, move |page, _| {
        let (w, h, config) = geometry_config(page);
        rects
            .into_iter()
            .map(|r| {
                anyhow::ensure!(
                    [r.x, r.y, r.width, r.height].iter().all(|n| n.is_finite()),
                    "invalid viewport coordinates"
                );
                if !r.is_normalized {
                    return Ok(r);
                }
                let [left, bottom, right, top] = mapped_bounds(r.x, r.y, r.width, r.height, |x, y| {
                    let px = (x.clamp(0., 1.) * f64::from(w)).round() as i32;
                    let py = (y.clamp(0., 1.) * f64::from(h)).round() as i32;
                    let (x, y) = page.pixels_to_points(px, py, &config)
                        .map_err(|e| anyhow!("map upper-left viewport to native PDF: {e}"))?;
                    Ok((f64::from(x.value), f64::from(y.value)))
                })?;
                Ok(CodableRect {
                    x: left,
                    y: bottom,
                    width: right - left,
                    height: top - bottom,
                    is_normalized: false,
                })
            })
            .collect()
    })
}

/// Convert an upper-left viewport anchor back into Swift's unrotated MediaBox fractions.
pub fn native_anchor_from_viewport(
    path: &Path,
    page_index: i32,
    point: crate::models::CodablePoint,
) -> Result<crate::models::CodablePoint> {
    anyhow::ensure!(
        point.x.is_finite() && point.y.is_finite(),
        "invalid note anchor"
    );
    with_pdf_page(path, page_index, move |page, path| {
        let [x0,y0,x1,y1]=native_media_box(page,path,page_index)?;
        let (mw,mh)=(x1-x0,y1-y0);
        let (w, h, config) = geometry_config(page);
        let (x, y) = page
            .pixels_to_points(
                (point.x.clamp(0., 1.) * f64::from(w)).round() as i32,
                (point.y.clamp(0., 1.) * f64::from(h)).round() as i32,
                &config,
            )
            .map_err(|e| anyhow!("map note anchor to native PDF: {e}"))?;
        Ok(crate::models::CodablePoint {
            x: ((f64::from(x.value) - x0) / mw).clamp(0., 1.),
            y: ((f64::from(y.value) - y0) / mh).clamp(0., 1.),
        })
    })
}

pub(crate) fn viewport_size(path:&Path,index:i32)->Result<(f64,f64)>{
    with_pdf_page(path, index, |page, _| {
        let (w,h)=(f64::from(page.width().value),f64::from(page.height().value));
        anyhow::ensure!(w>0.&&h>0.,"empty PDF viewport");Ok((w,h))
    })
}

/// PDFium maps cropped and rotated page points into the same upper-left device space as the bitmap.
pub fn extract_pdf_page_spans(path: &Path, page_index: i32) -> Result<Vec<PdfTextSpan>> {
    extract_page_text_boxes(path, page_index, false)
}

/// Visible glyphs in PDFium text order, with tight normalized upper-left bounds.
/// A character clipped by the source CropBox cannot be selected in full.
pub fn extract_pdf_page_glyphs(path: &Path, page_index: i32) -> Result<Vec<PdfTextSpan>> {
    extract_page_text_boxes(path, page_index, true)
}

pub(crate) fn extract_pdf_page_spans_for_export(
    path: &Path, page_index: i32, work: &PdfExportWork,
) -> Result<Vec<PdfTextSpan>> {
    extract_page_text_boxes_with_work(path, page_index, false, work)
}

pub(crate) fn extract_pdf_page_glyphs_for_export(
    path: &Path, page_index: i32, work: &PdfExportWork,
) -> Result<Vec<PdfTextSpan>> {
    extract_page_text_boxes_with_work(path, page_index, true, work)
}

fn extract_page_text_boxes(path: &Path, page_index: i32, glyphs: bool) -> Result<Vec<PdfTextSpan>> {
    extract_page_text_boxes_with_work(path, page_index, glyphs, &PdfExportWork::default())
}

fn extract_page_text_boxes_with_work(
    path: &Path, page_index: i32, glyphs: bool, work: &PdfExportWork,
) -> Result<Vec<PdfTextSpan>> {
    with_pdf_page_work(path, page_index, work, move |page, _, work| {
        let text = page.text().map_err(|e| anyhow!("extract PDF text: {e}"))?;
        work.check()?;
        text_boxes::page_text_boxes(page, &text, glyphs)
    })
}

/// Opens the PDF in small background-priority chunks and extracts newline-joined span text
/// so active foreground page renders can preempt Find indexing immediately.
pub fn extract_pdf_pages_text_batch(path: &Path, page_indices: &[i32]) -> Result<Vec<(i32, String)>> {
    if page_indices.is_empty() {
        return Ok(Vec::new());
    }
    const CHUNK_SIZE: usize = 8;
    let mut results = Vec::with_capacity(page_indices.len());
    for chunk in page_indices.chunks(CHUNK_SIZE) {
        let path_owned = path.to_owned();
        let indices = chunk.to_vec();
        let foreground = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut partial = worker::with_priority(foreground, move |engine| {
            let doc = engine
                .load_pdf_from_file(&path_owned, None)
                .map_err(|e| anyhow!("open PDF {}: {e}", path_owned.display()))?;
            let count = doc.pages().len();
            let mut batch = Vec::with_capacity(indices.len());
            for page_index in indices {
                let idx = checked_page_index(page_index, count)?;
                let page = doc
                    .pages()
                    .get(idx)
                    .map_err(|e| anyhow!("read PDF page {page_index}: {e}"))?;
                let text = page.text().map_err(|e| anyhow!("extract PDF text: {e}"))?;
                let spans = text_boxes::page_text_boxes(&page, &text, false)?;
                let mut joined = String::new();
                for (i, span) in spans.into_iter().enumerate() {
                    if i > 0 {
                        joined.push('\n');
                    }
                    joined.push_str(&span.text);
                }
                batch.push((page_index, joined));
            }
            Ok(batch)
        })?;
        results.append(&mut partial);
    }
    Ok(results)
}

/// Renders page 0 as a thumbnail PNG to disk for crisp library cover previews.
pub fn generate_pdf_cover_thumbnail(pdf_path: &Path, out_png: &Path) -> Result<()> {
    let tile = render_pdf_page_bytes_with_priority(pdf_path, 0, 0.45, false, None, true, false)?;
    if let Some(p) = out_png.parent() {
        std::fs::create_dir_all(p)?;
    }
    std::fs::write(out_png, &tile.png)?;
    Ok(())
}

/// Generates a real multi-page A4 vector PDF notebook (blank | dotted | grid | ruled) in pure Rust.
pub fn generate_blank_notebook_pdf(out_path: &Path, paper_style: &str, pages: usize) -> Result<()> {
    use lopdf::{content::Content, content::Operation, dictionary, Document, Object, Stream};

    anyhow::ensure!((1..=100_000).contains(&pages), "笔记本页数必须为 1–100000");
    let page_count = pages;
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let mut page_ids = Vec::with_capacity(page_count);

    for _ in 0..page_count {
        let mut ops: Vec<Operation> = Vec::new();
        ops.push(Operation::new(
            "RG",
            vec![0.84.into(), 0.86.into(), 0.90.into()],
        ));
        ops.push(Operation::new("w", vec![0.5.into()]));

        match paper_style.to_ascii_lowercase().as_str() {
            "ruled" => {
                let mut y = 760.0;
                while y >= 60.0 {
                    ops.push(Operation::new("m", vec![48.0.into(), y.into()]));
                    ops.push(Operation::new("l", vec![547.0.into(), y.into()]));
                    ops.push(Operation::new("S", vec![]));
                    y -= 24.0;
                }
            }
            "grid" => {
                let mut x = 48.0;
                while x <= 548.0 {
                    ops.push(Operation::new("m", vec![x.into(), 56.0.into()]));
                    ops.push(Operation::new("l", vec![x.into(), 786.0.into()]));
                    ops.push(Operation::new("S", vec![]));
                    x += 20.0;
                }
                let mut y = 56.0;
                while y <= 786.0 {
                    ops.push(Operation::new("m", vec![48.0.into(), y.into()]));
                    ops.push(Operation::new("l", vec![548.0.into(), y.into()]));
                    ops.push(Operation::new("S", vec![]));
                    y += 20.0;
                }
            }
            "dotted" => {
                ops.push(Operation::new(
                    "rg",
                    vec![0.75.into(), 0.78.into(), 0.82.into()],
                ));
                let mut x = 48.0;
                while x <= 548.0 {
                    let mut y = 60.0;
                    while y <= 780.0 {
                        ops.push(Operation::new(
                            "re",
                            vec![x.into(), y.into(), 1.2.into(), 1.2.into()],
                        ));
                        ops.push(Operation::new("f", vec![]));
                        y += 20.0;
                    }
                    x += 20.0;
                }
            }
            _ => {}
        }

        let content = Content { operations: ops };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode()?));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        });
        page_ids.push(page_id);
    }

    let kids: Vec<Object> = page_ids.iter().map(|&id| Object::Reference(id)).collect();
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => page_count as i64,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    if let Some(p) = out_path.parent() {
        std::fs::create_dir_all(p)?;
    }
    doc.save(out_path)?;
    Ok(())
}

/// Builds a materialized virtual PDF by picking & reordering pages from one or more source PDFs.
pub fn materialize_virtual_pdf(
    layout: &VirtualPdfLayout,
    doc_paths: &std::collections::HashMap<String, PathBuf>,
    out_path: &Path,
) -> Result<i32> {
    materialize_virtual_pdf_with_work(layout, doc_paths, out_path, &PdfExportWork::default())
}

pub(crate) fn materialize_virtual_pdf_with_work(
    layout: &VirtualPdfLayout,
    doc_paths: &std::collections::HashMap<String, PathBuf>,
    out_path: &Path,
    work: &PdfExportWork,
) -> Result<i32> {
    work.check()?;
    if layout.pages.is_empty() {
        return Err(anyhow!("virtual PDF layout has no pages"));
    }
    anyhow::ensure!(
        layout.pages.len() <= usize::from(u16::MAX),
        "virtual PDF exceeds the supported page count"
    );
    annotated_export::ensure_distinct(out_path, &doc_paths.values().cloned().collect::<Vec<_>>())?;
    let layout = layout.clone();
    let doc_paths = doc_paths.clone();
    let out_path = out_path.to_owned();
    work.with_pdfium(move |pdfium, work| copy_virtual_pages(pdfium, &layout, &doc_paths, &out_path, work))
}

fn copy_virtual_pages(
    pdfium: &Pdfium,
    layout: &VirtualPdfLayout,
    doc_paths: &std::collections::HashMap<String, PathBuf>,
    out_path: &Path,
    work: &PdfExportWork,
) -> Result<i32> {
    let mut dest = pdfium
        .create_new_pdf()
        .map_err(|e| anyhow!("create virtual pdf: {e}"))?;
    let mut loaded: std::collections::HashMap<String, PdfDocument<'_>> =
        std::collections::HashMap::new();
    for vp in &layout.pages {
        work.check()?;
        if !loaded.contains_key(&vp.document_id) {
            let p = doc_paths
                .get(&vp.document_id)
                .ok_or_else(|| anyhow!("missing source document {}", vp.document_id))?;
            let src = pdfium
                .load_pdf_from_file(p, None)
                .map_err(|e| anyhow!("open source pdf {}: {e}", p.display()))?;
            loaded.insert(vp.document_id.clone(), src);
        }
        work.check()?;
        let src = loaded.get(&vp.document_id).context("missing loaded virtual source")?;
        let one_based = u32::from(checked_page_index(vp.page_index, src.pages().len())?) + 1;
        let range = format!("{one_based}");
        let insert_at = dest.pages().len();
        dest.pages_mut()
            .copy_pages_from_document(src, &range, insert_at)
            .map_err(|e| anyhow!("copy virtual page: {e}"))?;
        work.check()?;
    }
    let parent = out_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent)?;
    let mut stage = tempfile::NamedTempFile::new_in(parent)?;
    dest.save_to_writer(stage.as_file_mut())
        .map_err(|e| anyhow!("save virtual PDF: {e}"))?;
    work.check()?;
    stage.as_file().sync_all()?;
    work.check()?;
    stage.persist(out_path).context("publish virtual PDF")?;
    Ok(dest.pages().len() as i32)
}

#[cfg(test)]
mod raster_tests {
    use super::{export_raster_dimensions, target_width};

    #[test]
    fn export_dimensions_share_raster_bounds_and_reject_invalid_geometry() {
        assert_eq!(export_raster_dimensions(2.0, 600.0, 800.0), Some((1200, 1600)));
        assert_eq!(export_raster_dimensions(3.5, 20_000.0, 20_000.0), Some((4000, 4000)));
        assert_eq!(export_raster_dimensions(f32::NAN, 600.0, 800.0), None);
        assert_eq!(export_raster_dimensions(1.0, 0.0, 800.0), None);
        assert_eq!(export_raster_dimensions(1.0, 1.0, 20_000.0), None);
    }

    #[test]
    fn raster_bounds_apply_after_native_rounding() {
        assert_eq!(target_width(2.0, 600.0, 800.0), Some(1200));
        assert_eq!(target_width(1.0, 1.0, 20_000.0), None);
        assert_eq!(target_width(3.5, 20_000.0, 20_000.0), Some(4000));
        assert_eq!(target_width(3.5, 100_000.0, 1.0), None);
    }
}
