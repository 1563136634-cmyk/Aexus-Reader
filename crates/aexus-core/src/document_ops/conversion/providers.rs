use super::{office,web,ReadingBlock};
use anyhow::{bail,ensure,Context,Result};
use std::collections::HashSet;
use std::fs::{self,File};
use std::io::{Read,Write};
use std::path::{Path,PathBuf};
use std::process::{Command,Stdio};
use std::time::{Duration,Instant};
use walkdir::WalkDir;

fn run(command:&mut Command)->Result<()> {
    #[cfg(windows)] {use std::os::windows::process::CommandExt;command.creation_flags(0x08000000);}
    let mut child=command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    let start=Instant::now();
    loop{
        if let Some(status)=child.try_wait()?{ensure!(status.success(),"local format component returned {status}");return Ok(());}
        if start.elapsed()>=Duration::from_secs(20){let _=child.kill();let _=child.wait();bail!("local format component exceeded 20 seconds");}
        std::thread::sleep(Duration::from_millis(75));
    }
}
pub(crate) fn read_image(path:&Path)->Result<image::DynamicImage>{
    if let Ok(img)=image::open(path){return Ok(img);}
    let ext=extension(path);
    ensure!(matches!(ext.as_str(),"heic"|"heif"),"cannot decode .{ext} image");
    let temp=tempfile::tempdir()?;let png=temp.path().join("first-frame.png");
    #[cfg(target_os="macos")]
    run(Command::new("/usr/bin/sips").args(["-s","format","png"]).arg(path).arg("--out").arg(&png))
        .context("macOS Image I/O could not decode HEIF")?;
    #[cfg(windows)]
    {
        let script=r#"Add-Type -AssemblyName PresentationCore
$ErrorActionPreference='Stop'
$file=[IO.File]::OpenRead($env:AEXUS_IMAGE_INPUT)
try {
  $stream=[Windows.Media.Imaging.BitmapDecoder]::Create($file,[Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat,[Windows.Media.Imaging.BitmapCacheOption]::OnLoad)
  $encoder=New-Object Windows.Media.Imaging.PngBitmapEncoder
  $encoder.Frames.Add($stream.Frames[0])
  $out=[IO.File]::Create($env:AEXUS_IMAGE_OUTPUT)
  try { $encoder.Save($out) } finally { $out.Dispose() }
} finally { $file.Dispose() }"#;
        let input_path = crate::portable_path::strip_windows_verbatim(path);
        let output_path = crate::portable_path::strip_windows_verbatim(&png);
        run(Command::new("powershell.exe").args(["-NoLogo","-NoProfile","-NonInteractive","-Command",script])
            .env("AEXUS_IMAGE_INPUT",&input_path).env("AEXUS_IMAGE_OUTPUT",&output_path)).context("Windows Imaging Component needs a working HEIF decoder")?;
    }
    image::open(&png).context("no local HEIF decoder produced an image")
}
fn extension(path:&Path)->String{path.extension().and_then(|e|e.to_str()).unwrap_or("").to_ascii_lowercase()}
fn number(bytes:&[u8],start:usize,width:usize,little:bool)->Result<usize>{
    let slice=bytes.get(start..start.checked_add(width).context("TIFF offset overflow")?).context("truncated TIFF directory")?;
    let mut num=0u64;
    for i in 0..width {num=(num<<8)|u64::from(slice[if little{width-i-1}else{i}]);}
    Ok(usize::try_from(num)?)
}
pub(super) fn pictures(path:&Path,ext:&str)->Result<Vec<ReadingBlock>>{
    if !matches!(ext,"tif"|"tiff"){return Ok(vec![ReadingBlock::ImagePage(read_image(path)?)]);}
    let mut data=fs::read(path)?;let little=data.starts_with(b"II");ensure!(little||data.starts_with(b"MM"),"invalid TIFF byte order");
    let (width,header,count_size,entry_size)=match number(&data,2,2,little)?{
        42=>(4,4,2,12),43=>{ensure!(number(&data,4,2,little)?==8 && number(&data,6,2,little)?==0,"invalid BigTIFF header");(8,8,8,20)},_=>bail!("invalid TIFF magic")
    };
    let mut offset=number(&data,header,width,little)?;let mut seen=HashSet::new();let mut out=vec![];
    while offset!=0{
        ensure!(seen.len()<10000 && seen.insert(offset),"cyclic or oversized TIFF page directory");
        let entries=number(&data,offset,count_size,little)?;
        let next=offset.checked_add(count_size).and_then(|n|entries.checked_mul(entry_size).and_then(|bytes|n.checked_add(bytes))).context("TIFF directory overflow")?;
        let next=number(&data,next,width,little)?;
        for i in 0..width{data[header+i]=((offset as u64>>(8*if little{i}else{width-1-i}))&255)as u8;}
        out.push(ReadingBlock::ImagePage(image::load_from_memory_with_format(&data,image::ImageFormat::Tiff)?));offset=next;
    }
    ensure!(!out.is_empty(),"TIFF contains no image directories");Ok(out)
}
fn files(dir:&Path)->Vec<PathBuf>{
    let mut files:Vec<_>=WalkDir::new(dir).follow_links(false).into_iter().filter_map(Result::ok)
        .filter(|e|e.file_type().is_file()).map(|e|e.into_path()).collect();
    files.sort();files
}
fn rtf_image_bytes(path:&Path)->Result<Vec<ReadingBlock>>{
    let input=fs::read(path)?;let rtf=String::from_utf8_lossy(&input);
    let picture=regex::Regex::new(r"(?is)\{\\pict\b([^{}]*)\}")?;
    let hex_tail=regex::Regex::new(r"(?is)([0-9a-f][0-9a-f\s]{24,})\s*$")?;
    let mut out=vec![];
    for capture in picture.captures_iter(&rtf){
        let Some(data)=hex_tail.captures(&capture[1]).and_then(|c|c.get(1))else{continue;};
        let bytes:Vec<_>=data.as_str().bytes().filter(|b|!b.is_ascii_whitespace()).collect();
        if bytes.len()%2!=0{continue;}
        let bytes:Option<Vec<u8>>=bytes.chunks_exact(2).map(|s|{
            let a=char::from(s[0]).to_digit(16)?;let b=char::from(s[1]).to_digit(16)?;Some((a*16+b)as u8)
        }).collect();
        if let Some(img)=bytes.and_then(|b|image::load_from_memory(&b).ok()){out.push(ReadingBlock::Image(img));}
    }Ok(out)
}
pub(super) fn rich_text(source:&Path,ext:&str)->Result<Vec<ReadingBlock>>{
    let entries=if source.is_dir(){files(source)}else{vec![]};
    let path=if ext=="rtfd" && source.is_dir(){
        entries.iter().find(|e|e.file_name().is_some_and(|s|s.eq_ignore_ascii_case("txt.rtf")))
            .or_else(||entries.iter().find(|e|extension(e)=="rtf")).context("RTFD package has no RTF document")?.as_path()
    }else{source};
    let mut body=vec![];
    #[cfg(target_os="macos")]
    {
        let temp=tempfile::tempdir()?;let h=temp.path().join("content.html");
        if run(Command::new("/usr/bin/textutil").args(["-convert","html","-output"]).arg(&h).arg(source)).is_ok(){
            if let Ok(blocks)=web::html_file(&h){body=blocks;}
        }
    }
    if body.is_empty(){
        let text=super::text_source(path,"rtf")?;
        if !text.trim().is_empty(){body.push(ReadingBlock::Text(text));}
    }
    if !body.iter().any(|b|matches!(b,ReadingBlock::Image(_))){
        body.extend(rtf_image_bytes(path)?);
        for file in entries{
            if super::IMAGES.contains(&extension(&file).as_str()){
                if let Ok(img)=read_image(&file){body.push(ReadingBlock::Image(img));}
            }
        }
    }
    ensure!(!body.is_empty(),"rich text document has no readable text or images");Ok(body)
}

#[cfg(target_os="macos")]
fn quicklook(source:&Path,out:&Path)->Result<Vec<ReadingBlock>>{
    let temp=tempfile::tempdir()?;
    run(Command::new("/usr/bin/qlmanage").args(["-p","-o"]).arg(temp.path()).arg(source))?;
    let entries=files(temp.path());
    for path in entries.iter().filter(|p|extension(p)=="pdf"){
        if crate::pdf_engine::inspect_pdf(path).is_ok(){fs::copy(path,out)?;return Ok(vec![]);}
    }
    for path in entries.iter().filter(|p|matches!(extension(p).as_str(),"htm"|"html")){
        if let Ok(blocks)=web::html_file(path){return Ok(blocks);}
    }
    bail!("Quick Look produced no offline PDF or HTML reading preview")
}
fn profile_url(path:&Path)->String{
    let raw=path.to_string_lossy().replace('\\',"/");
    let mut url=if raw.starts_with('/') {String::from("file://")}else{String::from("file:///")};
    for byte in raw.bytes(){if byte.is_ascii_alphanumeric()||b"._~-/:".contains(&byte){url.push(char::from(byte));}
        else{url.push_str(&format!("%{byte:02X}"));}}
    url
}
fn libreoffice(source:&Path,out:&Path)->Result<Vec<ReadingBlock>>{
    let temp=tempfile::tempdir()?;let profile=temp.path().join("profile");fs::create_dir(&profile)?;
    let output=temp.path().join("converted");fs::create_dir(&output)?;
    let mut candidates=vec![];
    #[cfg(windows)]
    for key in ["ProgramFiles","ProgramFiles(x86)"]{
        if let Some(base)=std::env::var_os(key){candidates.push(PathBuf::from(base).join("LibreOffice/program/soffice.com"));}
    }
    #[cfg(target_os="macos")] candidates.push(PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS/soffice"));
    candidates.push(PathBuf::from(if cfg!(windows){"soffice.com"}else{"soffice"}));
    let clean_profile = crate::portable_path::strip_windows_verbatim(&profile);
    let install=format!("-env:UserInstallation={}",profile_url(&clean_profile));
    // Use a private profile and highest macro security for a non-interactive document conversion.
    fs::create_dir_all(profile.join("user"))?;
    fs::write(profile.join("user/registrymodifications.xcu"),r#"<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item></oor:items>"#)?;
    let mut last=None;
    let clean_output = crate::portable_path::strip_windows_verbatim(&output);
    let clean_source = crate::portable_path::strip_windows_verbatim(source);
    for cmd in candidates{
        match run(Command::new(cmd).arg(&install).args(["--headless","--nologo","--nodefault","--norestore","--convert-to","pdf","--outdir"]).arg(&clean_output).arg(&clean_source)){
            Ok(())=>{if let Some(path)=files(&output).into_iter().find(|f|extension(f)=="pdf"){fs::copy(path,out)?;return Ok(vec![]);}}
            Err(e)=>last=Some(e),
        }
    }
    Err(last.unwrap_or_else(||anyhow::anyhow!("offline office provider did not produce a PDF")))
}

pub(super) fn legacy(source:&Path,ext:&str,out:&Path)->Result<Vec<ReadingBlock>>{
    let mut head=[0;512];let len=File::open(source)?.read(&mut head)?;
    let prefix=String::from_utf8_lossy(&head[..len]).trim_start_matches('\u{feff}').trim_start().to_ascii_lowercase();
    if prefix.starts_with("{\\rtf"){return rich_text(source,"rtf");}
    if prefix.starts_with("<html")||prefix.starts_with("<!doctype html"){return web::html_file(source);}
    #[cfg(target_os="macos")]
    {
        if let Ok(blocks)=quicklook(source,out){return Ok(blocks);}
        if ext=="doc"{
            let temp=tempfile::tempdir()?;let path=temp.path().join("document.html");
            if run(Command::new("/usr/bin/textutil").args(["-convert","html","-output"]).arg(&path).arg(source)).is_ok(){
                if let Ok(blocks)=web::html_file(&path){return Ok(blocks);}
            }
        }
    }
    libreoffice(source,out).with_context(||format!("no local component could read .{ext}; open the original locally and save as PDF or Open XML"))
}
fn projection(name:&str)->Option<(u8,bool)>{
    let file=name.rsplit('/').next()?.to_ascii_lowercase();
    match file.as_str(){"preview.pdf"=>Some((0,true)),"index.xml"|"index.apxl"=>Some((1,false)),_=>None}
}
pub(super) fn iwork(source:&Path,ext:&str,out:&Path)->Result<(Vec<ReadingBlock>,&'static str)>{
    const PREVIEW:&str="读取了文件自带的 PDF 预览；原始 iWork 包仍可编辑。";
    const XML:&str="根据 iWork 文稿 XML 离线重排，版面及交互保留在原稿。";
    const HOST:&str="使用本机离线预览或文档组件读取 iWork 文稿。";
    if source.is_dir(){
        let mut items:Vec<_>=files(source).into_iter().filter_map(|p|projection(p.file_name()?.to_str()?).map(|(order,pdf)|(order,pdf,p))).collect();
        items.sort_by_key(|i|i.0);
        for (_,pdf,p) in items{
            if pdf{if crate::pdf_engine::inspect_pdf(&p).is_ok(){fs::copy(p,out)?;return Ok((vec![],PREVIEW));}}
            else if let Ok(b)=office::iwork_xml(&fs::read(p)?){return Ok((b,XML));}
        }
    }else if let Ok(mut zip)=zip::ZipArchive::new(File::open(source)?){
        let mut items:Vec<_>=zip.file_names().filter_map(|s|projection(s).map(|(order,pdf)|(order,pdf,s.to_owned()))).collect();items.sort_by_key(|i|i.0);
        for (_,pdf,name) in items{
            let mut part=zip.by_name(&name)?;ensure!(part.size()<=256*1024*1024,"iWork preview exceeds 256 MiB");
            if pdf{let mut target=File::create(out)?;std::io::copy(&mut part,&mut target)?;target.flush()?;drop(target);
                if crate::pdf_engine::inspect_pdf(out).is_ok(){return Ok((vec![],PREVIEW));}}
            else {let mut data=vec![];part.read_to_end(&mut data)?;if let Ok(b)=office::iwork_xml(&data){return Ok((b,XML));}}
        }
    }
    #[cfg(target_os="macos")]
    if let Ok(blocks)=quicklook(source,out){return Ok((blocks,HOST));}
    Ok((libreoffice(source,out).with_context(||format!("no readable embedded preview or installed .{ext} component; export a PDF from iWork"))?,HOST))
}
