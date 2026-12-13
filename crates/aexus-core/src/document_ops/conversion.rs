//! Offline reading-PDF conversion shared by CLI and managed-library import.
mod office;
mod providers;
mod web;

use crate::pdf_engine::{distinct_output,inspect_pdf,write_reading_blocks,write_reading_pdf,ReadingBlock,ReadingRun};
use anyhow::{bail,ensure,Context,Result};
use serde_json::{json,Value};
use std::fs;
use std::path::Path;
use std::time::Instant;

const CONVERTIBLE:&[&str]=&["rtf","rtfd","html","htm","webarchive","docx","doc","pptx","ppt","xlsx","xls","csv","pages","key","numbers"];
const IMAGES:&[&str]=&["png","jpg","jpeg","heic","heif","tif","tiff","webp","gif","bmp"];
const MEDIA:&[&str]=&["mov","mp3","mp4","m4v","m4a","wav","aif","aiff","webm","ogg"];
const TEXT:&[&str]=&["md","markdown","txt"];
pub(crate) fn requires_conversion(ext:&str)->bool { CONVERTIBLE.contains(&ext.trim_start_matches('.').to_ascii_lowercase().as_str()) }
pub(crate) use providers::read_image;

pub fn document_formats()->Value {
    let mut rows=vec!["pdf","epub"];
    rows.extend(TEXT);rows.extend(IMAGES);rows.extend(MEDIA);rows.extend(CONVERTIBLE);
    rows.sort_unstable();rows.dedup();
    Value::Array(rows.into_iter().map(|ext|{
        let family=if ext=="epub" {"epub"}else if TEXT.contains(&ext) {"markdown"}
            else if IMAGES.contains(&ext) {"image"}else if MEDIA.contains(&ext) {"media"}else {"pdf"};
        json!({"fileExtension":ext,"renderingFamily":family,"localConversionRequired":requires_conversion(ext),
            "directoryPackage":matches!(ext,"rtfd"|"pages"|"key"|"numbers")})
    }).collect())
}

fn csv(text:&str)->String {
    let mut chars=text.chars().peekable();
    let mut field=String::new();let mut fields=Vec::new();let mut rows=Vec::new();let mut quoted=false;
    while let Some(ch)=chars.next() {
        match ch {
            '"' if quoted && chars.peek()==Some(&'"') => { chars.next();field.push('"'); }
            '"' => quoted = !quoted,
            ',' if !quoted => fields.push(std::mem::take(&mut field)),
            '\r'|'\n' if !quoted => {
                if ch=='\r' && chars.peek()==Some(&'\n') {chars.next();}
                fields.push(std::mem::take(&mut field));rows.push(fields.join("\t"));fields.clear();
            }
            '\r'|'\n' => {
                if ch=='\r' && chars.peek()==Some(&'\n') {chars.next();}
                field.push_str(" ↵ ");
            }
            other=>field.push(other),
        }
    }
    if !field.is_empty() || !fields.is_empty() {fields.push(field);rows.push(fields.join("\t"));}
    rows.join("\n")
}

fn text_source(source:&Path,ext:&str)->Result<String> {crate::import::read_office_or_text(source,ext)}
fn warning(out:&mut Vec<String>,s:&str){out.push(s.to_owned());}

pub fn convert_document(source:&Path,out:&Path)->Result<Value> {
    let started=Instant::now();
    let source=crate::portable_path::canonicalize_portable(source).with_context(||format!("open original {}",source.display()))?;
    let out=std::path::absolute(out)?;
    ensure!(out.extension().is_some_and(|s|s.eq_ignore_ascii_case("pdf")),"reading output must end in .pdf");
    distinct_output(&out,std::slice::from_ref(&source))?;
    if source.is_dir(){
        ensure!(!out.ancestors().filter_map(|p|crate::portable_path::canonicalize_portable(p).ok()).any(|p|p.starts_with(&source)),
            "reading output cannot be written inside the original package");
    }
    let parent=out.parent().context("reading output has no parent directory")?;
    fs::create_dir_all(parent)?;
    let temp=tempfile::Builder::new().prefix(".aexus-reading-").suffix(".pdf").tempfile_in(parent)?.into_temp_path();
    let path:&Path=temp.as_ref();
    let ext=source.extension().and_then(|s|s.to_str()).unwrap_or("").to_ascii_lowercase();
    let mut warnings=Vec::new();
    let landscape=matches!(ext.as_str(),"ppt"|"pptx"|"xls"|"xlsx"|"csv");
    let mut blocks=Vec::new();
    match ext.as_str() {
        "pdf"=>{ensure!(source.is_file(),"expected a PDF file");fs::copy(&source,path)?;}
        "epub"=>{
            let book=crate::epub_engine::parse_epub(&source)?;
            let body=book.chapters.into_iter().map(|section|section.plain_text).collect::<Vec<_>>().join("\n\n");
            ensure!(!body.trim().is_empty(),"EPUB contains no extractable chapter text");
            blocks.push(ReadingBlock::Text(body));
            warning(&mut warnings,"EPUB-to-PDF reflows chapter text; CSS layout and embedded media remain in the original EPUB.");
        }
        "txt"|"md"|"markdown"=>{
            blocks.push(ReadingBlock::Text(text_source(&source,&ext)?));
            if ext!="txt"{warning(&mut warnings,"Markdown 保留源文字；原生 Markdown 阅读器提供完整排版。");}
        }
        "csv"=>{
            blocks.push(ReadingBlock::Text(csv(&text_source(&source,&ext)?)));
            warning(&mut warnings,"CSV 按原始字段排版，不推断公式或更改数值。");
        }
        "html"|"htm"=>{
            blocks=web::html_file(&source)?;
            warning(&mut warnings,"离线网页保留正文、标题、基本样式及可解码的本地图片；脚本、远程资源与复杂 CSS 不执行。");
        }
        "webarchive"=>{
            blocks=web::webarchive(&source)?;
            warning(&mut warnings,"WebArchive 使用已归档的图文离线重排，不加载远程内容。");
        }
        "docx"|"pptx"|"xlsx"=>{
            blocks=office::open_xml(&source,&ext)?;
            warning(&mut warnings,match ext.as_str(){
                "pptx"=>"演示文稿逐页重排正文与嵌入图片；母版、动画及精确位置保留在原稿。",
                "xlsx"=>"工作表保留文字和缓存值；无缓存的公式显示表达式，不重新计算。",
                _=>"DOCX 重新分页；浮动位置、页眉、修订和复杂表格保留在原稿。"});
        }
        "rtfd"|"rtf"=>{
            blocks=providers::rich_text(&source,&ext)?;
            warning(&mut warnings,"富文本重新分页；专用字形和复杂对象布局保留在原稿。");
        }
        "doc"|"xls"|"ppt"=>{
            blocks=providers::legacy(&source,&ext,path)?;
            warning(&mut warnings,"旧版 Office 由本地离线格式组件转换，预览完整度取决于原稿及已安装的组件。");
        }
        "pages"|"key"|"numbers"=>{
            let (content,notice)=providers::iwork(&source,&ext,path)?;
            blocks=content;warning(&mut warnings,notice);
        }
        e if IMAGES.contains(&e)=>{
            blocks=providers::pictures(&source,e)?;
            warning(&mut warnings,"图像保留原始像素；GIF 按首帧阅读，扫描文字可在导入后执行 OCR。");
        }
        e if MEDIA.contains(&e)=>bail!("audio/video uses the media reader; there is no PDF reading projection for .{e}"),
        _=>bail!("unsupported document extension .{ext}"),
    }
    match blocks.as_slice() {
        [] => {}, // A native provider already wrote its original PDF preview.
        [ReadingBlock::Text(text)] => write_reading_pdf(path,std::slice::from_ref(text),None,landscape)?,
        content => write_reading_blocks(path,content,landscape)?,
    }
    let (page_count,_,_,pages)=inspect_pdf(path).context("converter did not produce a readable PDF")?;
    ensure!(page_count>0,"PDF has no pages");
    let searchable=pages.iter().filter(|s|!s.trim().is_empty()).count();
    if searchable==0 {warning(&mut warnings,"No embedded text was found. OCR remains available for scanned/image pages.");}
    let file=fs::OpenOptions::new().read(true).write(true).open(path)?;
    file.sync_all()?;
    let size=file.metadata()?.len();
    drop(file);
    distinct_output(&out,std::slice::from_ref(&source))?;
    temp.persist(&out).map_err(|e|e.error)?;
    Ok(json!({"sourcePath":source,"outputPath":out,"pageCount":page_count,"searchablePageCount":searchable,
        "sizeBytes":size,"elapsedMs":started.elapsed().as_secs_f64()*1000.,"originalPreserved":source.exists(),"warnings":warnings}))
}
