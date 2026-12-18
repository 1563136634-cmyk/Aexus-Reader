use crate::models::TocItem;
use anyhow::{bail, ensure, Context, Result};
use base64::Engine as _;
use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs::File, io::Read, path::Path};
use zip::ZipArchive;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubChapter {
    pub index: i32,
    pub title: String,
    pub href: String,
    pub html: String,
    pub plain_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedEpub {
    pub title: String,
    pub author: String,
    pub chapters: Vec<EpubChapter>,
    pub toc: Vec<TocItem>,
}

struct Item {
    path: String,
    mime: String,
    properties: String,
}
#[derive(Default)]
struct Package {
    title: String,
    author: String,
    items: HashMap<String, Item>,
    spine: Vec<String>,
    cover: Option<String>,
    ncx: Option<String>,
}

enum ReadMode {
    Reader,
    Index { include_cover: bool },
}

pub fn parse_epub(path: &Path) -> Result<ParsedEpub> {
    read_book(path, ReadMode::Reader).map(|(book, _)| book)
}

pub(crate) fn index_epub(path: &Path, include_cover: bool) -> Result<(ParsedEpub, Option<Vec<u8>>)> {
    read_book(path, ReadMode::Index { include_cover })
}

fn open_package(path: &Path) -> Result<(ZipArchive<File>, Package)> {
    let mut archive = ZipArchive::new(File::open(path)?)?;
    let opf = if let Ok(container) = read_part(&mut archive, "META-INF/container.xml") {
        let xml = decode(&container)?;
        let mut reader = Reader::from_str(&xml);
        let mut root = None;
        loop {
            match reader.read_event()? {
                Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"rootfile" => {
                    if let Some(p) = attr(&e, b"full-path")? {
                        root = Some(resolve("", &p)?);
                        break;
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        root.context("missing EPUB package root")?
    } else {
        archive
            .file_names()
            .find(|name| name.to_ascii_lowercase().ends_with(".opf"))
            .context("missing EPUB package")?
            .to_owned()
    };
    let package = parse_package(&decode(&read_part(&mut archive, &opf)?)?, &opf)?;
    Ok((archive, package))
}

/// Read only the ZIP directory, container and OPF, without walking the spine.
pub(crate) fn package_title(path: &Path) -> Result<String> {
    Ok(open_package(path)?.1.title)
}

fn read_book(path: &Path, mode: ReadMode) -> Result<(ParsedEpub, Option<Vec<u8>>)> {
    let (mut archive, package) = open_package(path)?;
    let names = package
        .spine
        .iter()
        .enumerate()
        .map(|(n, id)| {
            let item = package
                .items
                .get(id)
                .with_context(|| format!("missing spine item {id}"))?;
            Ok((item.path.clone(), i32::try_from(n)?))
        })
        .collect::<Result<HashMap<String, i32>>>()?;
    ensure!(!names.is_empty(), "EPUB has no reading order");
    let media = match mode {
        ReadMode::Reader => package.items.values().map(|v| (v.path.as_str(), v.mime.as_str())).collect(),
        ReadMode::Index { .. } => HashMap::new(),
    };
    let mut toc = Vec::new();
    if let Some(nav) = package
        .items
        .values()
        .find(|v| v.properties.split_whitespace().any(|p| p == "nav"))
    {
        let source = decode(&read_part(&mut archive, &nav.path)?)?;
        toc = navigation(&source, &nav.path, &names, false)?;
    }
    if toc.is_empty() {
        if let Some(ncx) = package
            .ncx
            .as_ref()
            .and_then(|id| package.items.get(id))
            .or_else(|| {
                package
                    .items
                    .values()
                    .find(|v| v.mime == "application/x-dtbncx+xml")
            })
        {
            let source = decode(&read_part(&mut archive, &ncx.path)?)?;
            toc = navigation(&source, &ncx.path, &names, true)?;
        }
    }
    let mut chapters = Vec::new();
    let mut budget = 192usize * 1024 * 1024;
    let mut inline_image_budget = 16usize * 1024 * 1024;
    let mut inline_image_cache: HashMap<String, Option<String>> = HashMap::new();
    for (i, id) in package.spine.iter().enumerate() {
        let item = &package.items[id];
        let source = decode(&read_part(&mut archive, &item.path)?)?;
        let idx = i32::try_from(i)?;
        let html = matches!(mode, ReadMode::Reader).then_some(HtmlResources {
            zip: &mut archive,
            media: &media,
            spine: &names,
            inline_image_budget: &mut inline_image_budget,
            inline_image_cache: &mut inline_image_cache,
        });
        let mut rendered = render_chapter(&source, &item.path, html)?;
        if let Some(t) = toc.iter().find(|t| t.page_index == idx) {
            rendered.2 = t.title.clone();
        }
        if rendered.2.is_empty() {
            rendered.2 = item
                .path
                .rsplit('/')
                .next()
                .unwrap_or(&item.path)
                .to_string();
        }
        ensure!(
            rendered.0.len() + rendered.1.len() <= budget,
            "EPUB exceeds in-memory reading limit"
        );
        budget -= rendered.0.len() + rendered.1.len();
        chapters.push(EpubChapter {
            index: idx,
            title: rendered.2,
            href: item.path.clone(),
            html: rendered.0,
            plain_text: rendered.1,
        });
    }
    if toc.is_empty() {
        toc = chapters
            .iter()
            .map(|c| TocItem {
                id: format!("epub-{}", c.index),
                title: c.title.clone(),
                page_index: c.index,
                level: 0,
                children: Vec::new(),
            })
            .collect();
    }
    let cover = if matches!(mode, ReadMode::Index { include_cover: true }) {
        package
            .items
            .values()
            .find(|v| v.properties.split_whitespace().any(|s| s == "cover-image"))
            .or_else(|| package.cover.as_ref().and_then(|id| package.items.get(id)))
            .and_then(|item| read_part(&mut archive, &item.path).ok())
    } else {
        None
    };
    let title = if package.title.is_empty() {
        path.file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    } else {
        package.title
    };
    Ok((
        ParsedEpub {
            title,
            author: package.author,
            chapters,
            toc,
        },
        cover,
    ))
}

fn read_part(zip: &mut ZipArchive<File>, name: &str) -> Result<Vec<u8>> {
    let entry = zip
        .by_name(name)
        .with_context(|| format!("missing EPUB resource {name}"))?;
    const MAX: u64 = 32 * 1024 * 1024;
    ensure!(entry.size() <= MAX, "EPUB resource exceeds 32 MiB: {name}");
    let mut data = Vec::new();
    entry.take(MAX + 1).read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= MAX, "EPUB resource exceeds 32 MiB");
    Ok(data)
}
fn decode(bytes: &[u8]) -> Result<String> {
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let little = bytes[0] == 0xff;
        let pairs = bytes[2..].chunks_exact(2);
        ensure!(pairs.remainder().is_empty(), "invalid EPUB UTF-16 resource");
        let u: Vec<u16> = pairs
            .map(|b| {
                if little {
                    u16::from_le_bytes([b[0], b[1]])
                } else {
                    u16::from_be_bytes([b[0], b[1]])
                }
            })
            .collect();
        return Ok(String::from_utf16(&u)?);
    }
    Ok(std::str::from_utf8(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes))?.to_owned())
}
fn resolve_html_entity(name: &str) -> Option<&'static str> {
    match name {
        "nbsp" => Some("\u{00A0}"),
        "ensp" => Some("\u{2002}"),
        "emsp" => Some("\u{2003}"),
        "thinsp" => Some("\u{2009}"),
        "mdash" => Some("\u{2014}"),
        "ndash" => Some("\u{2013}"),
        "minus" => Some("\u{2212}"),
        "lsquo" => Some("\u{2018}"),
        "rsquo" => Some("\u{2019}"),
        "ldquo" => Some("\u{201C}"),
        "rdquo" => Some("\u{201D}"),
        "hellip" => Some("\u{2026}"),
        "bull" => Some("\u{2022}"),
        "middot" => Some("\u{00B7}"),
        "copy" => Some("\u{00A9}"),
        "reg" => Some("\u{00AE}"),
        "trade" => Some("\u{2122}"),
        "times" => Some("\u{00D7}"),
        "divide" => Some("\u{00F7}"),
        "plusmn" => Some("\u{00B1}"),
        "deg" => Some("\u{00B0}"),
        "le" => Some("\u{2264}"),
        "ge" => Some("\u{2265}"),
        "ne" => Some("\u{2260}"),
        "rarr" => Some("\u{2192}"),
        "larr" => Some("\u{2190}"),
        "uarr" => Some("\u{2191}"),
        "darr" => Some("\u{2193}"),
        "laquo" => Some("\u{00AB}"),
        "raquo" => Some("\u{00BB}"),
        "sect" => Some("\u{00A7}"),
        "para" => Some("\u{00B6}"),
        "shy" => Some("\u{00AD}"),
        _ => None,
    }
}

fn unescape_html(raw: &str) -> String {
    quick_xml::escape::unescape_with(raw, resolve_html_entity)
        .map(std::borrow::Cow::into_owned)
        .unwrap_or_else(|_| raw.to_owned())
}

fn is_html_void(tag: &str) -> bool {
    matches!(
        tag,
        "area" | "base" | "br" | "col" | "embed" | "hr" | "img" | "input" | "link" | "meta" | "param" | "source" | "track" | "wbr"
    )
}

fn attr(e: &BytesStart<'_>, name: &[u8]) -> Result<Option<String>> {
    for a in e.attributes().with_checks(false) {
        let a = a?;
        if a.key.as_ref() == name {
            let decoded = a
                .unescape_value()
                .map(std::borrow::Cow::into_owned)
                .unwrap_or_else(|_| unescape_html(&String::from_utf8_lossy(&a.value)));
            return Ok(Some(decoded));
        }
    }
    Ok(None)
}
fn resolve(base: &str, href: &str) -> Result<String> {
    let plain = href.split(['#', '?']).next().unwrap_or("");
    if plain.is_empty() {
        return Ok(base.to_string());
    }
    let mut raw = Vec::new();
    let mut chars = plain.as_bytes().iter().copied();
    while let Some(b) = chars.next() {
        if b == b'%' {
            let pair = [
                chars.next().context("bad percent escape")?,
                chars.next().context("bad percent escape")?,
            ];
            raw.push(u8::from_str_radix(std::str::from_utf8(&pair)?, 16)?);
        } else {
            raw.push(b);
        }
    }
    let local = String::from_utf8(raw)?;
    ensure!(
        !local.starts_with('/')
            && !local.contains(['\\', '\0'])
            && !local.split('/').next().unwrap_or("").contains(':'),
        "nonlocal EPUB resource"
    );
    let mut parts: Vec<&str> = base
        .rsplit_once('/')
        .map(|(p, _)| p.split('/').collect())
        .unwrap_or_default();
    for part in local.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                ensure!(parts.pop().is_some(), "EPUB path escapes container");
            }
            _ => parts.push(part),
        }
    }
    Ok(parts.join("/"))
}
fn parse_package(xml: &str, path: &str) -> Result<Package> {
    let mut out = Package::default();
    let mut field = String::new();
    let mut reader = Reader::from_str(xml);
    loop {
        let event = reader.read_event()?;
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => match e.local_name().as_ref() {
                b"title" | b"creator" if matches!(event, Event::Start(_)) => {
                    field = String::from_utf8_lossy(e.local_name().as_ref()).into_owned()
                }
                b"item" => {
                    if let (Some(id), Some(href)) = (attr(e, b"id")?, attr(e, b"href")?) {
                        if let Ok(local) = resolve(path, &href) {
                            out.items.insert(
                                id,
                                Item {
                                    path: local,
                                    mime: attr(e, b"media-type")?.unwrap_or_default(),
                                    properties: attr(e, b"properties")?.unwrap_or_default(),
                                },
                            );
                        }
                    }
                }
                b"spine" => out.ncx = attr(e, b"toc")?,
                b"itemref" => {
                    if let Some(id) = attr(e, b"idref")? {
                        out.spine.push(id);
                    }
                }
                b"meta" if attr(e, b"name")?.as_deref() == Some("cover") => {
                    out.cover = attr(e, b"content")?
                }
                _ => {}
            },
            Event::Text(t) if !field.is_empty() => {
                let val = t.unescape()?;
                let val = val.trim();
                if field == "title" && out.title.is_empty() {
                    out.title = val.into();
                } else if field == "creator" && out.author.is_empty() {
                    out.author = val.into();
                }
            }
            Event::End(e) if e.local_name().as_ref() == field.as_bytes() => field.clear(),
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(out)
}
fn navigation(
    xml: &str,
    path: &str,
    spine: &HashMap<String, i32>,
    ncx: bool,
) -> Result<Vec<TocItem>> {
    #[derive(Default)]
    struct Link {
        target: String,
        label: String,
        depth: i32,
    }
    let mut links = Vec::<Link>::new();
    let mut levels = Vec::new();
    let mut capture = None;
    let mut in_nav = ncx;
    let mut depth = 0i32;
    let mut reader = Reader::from_str(xml);
    if !ncx {
        // Real-world EPUB3 HTML5 nav documents frequently omit XML self-closing slashes on <link>/<meta>.
        reader.config_mut().check_end_names = false;
    }
    loop {
        match reader.read_event()? {
            Event::Start(e) => match e.local_name().as_ref() {
                b"nav" if !ncx => {
                    in_nav = attr(&e, b"epub:type")?
                        .is_some_and(|s| s.split_whitespace().any(|p| p == "toc"))
                }
                b"ol" if in_nav => depth += 1,
                b"navPoint" if ncx => {
                    levels.push(links.len());
                    links.push(Link {
                        depth: levels.len() as i32 - 1,
                        ..Link::default()
                    });
                }
                b"text" if ncx => capture = levels.last().copied(),
                b"a" if in_nav && !ncx => {
                    capture = Some(links.len());
                    links.push(Link {
                        target: attr(&e, b"href")?.unwrap_or_default(),
                        depth: (depth - 1).max(0),
                        ..Link::default()
                    });
                }
                b"content" if ncx => {
                    if let Some(&idx) = levels.last() {
                        links[idx].target = attr(&e, b"src")?.unwrap_or_default();
                    }
                }
                _ => {}
            },
            Event::Empty(e) if ncx && e.local_name().as_ref() == b"content" => {
                if let Some(&idx) = levels.last() {
                    links[idx].target = attr(&e, b"src")?.unwrap_or_default();
                }
            }
            Event::Text(t) => {
                if let Some(i) = capture {
                    let raw = std::str::from_utf8(t.as_ref()).unwrap_or_default();
                    links[i].label.push_str(&unescape_html(raw));
                }
            }
            Event::End(e) => match e.local_name().as_ref() {
                b"text" | b"a" => capture = None,
                b"navPoint" => {
                    levels.pop();
                }
                b"nav" if !ncx => in_nav = false,
                b"ol" if in_nav => depth -= 1,
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(links
        .into_iter()
        .enumerate()
        .filter_map(|(i, l)| {
            let idx = *spine.get(&resolve(path, &l.target).ok()?)?;
            let title = l.label.trim().to_owned();
            (!title.is_empty()).then_some(TocItem {
                id: format!("epub-nav-{i}"),
                title,
                page_index: idx,
                level: l.depth,
                children: vec![],
            })
        })
        .collect())
}

fn escape(s: &str) -> String {
    quick_xml::escape::escape(s).into_owned()
}
fn allowed(tag: &str) -> bool {
    matches!(
        tag,
        "p" | "div"
            | "section"
            | "article"
            | "aside"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "em"
            | "strong"
            | "b"
            | "i"
            | "u"
            | "s"
            | "span"
            | "ul"
            | "ol"
            | "li"
            | "blockquote"
            | "pre"
            | "code"
            | "br"
            | "hr"
            | "a"
            | "img"
            | "figure"
            | "figcaption"
            | "table"
            | "thead"
            | "tbody"
            | "tr"
            | "th"
            | "td"
            | "sup"
            | "sub"
            | "ruby"
            | "rt"
            | "rp"
            | "dl"
            | "dt"
            | "dd"
            | "small"
            | "mark"
    )
}

/// Reads a single image asset from an EPUB archive on demand for illustrated books.
pub fn read_epub_asset(path: &Path, asset_path: &str) -> Result<(String, Vec<u8>)> {
    let file = File::open(path).with_context(|| format!("open EPUB {}", path.display()))?;
    let mut archive = ZipArchive::new(file).context("read EPUB archive")?;
    let data = read_part(&mut archive, asset_path)?;
    let mime = match image::guess_format(&data) {
        Ok(image::ImageFormat::Png) => "image/png",
        Ok(image::ImageFormat::Jpeg) => "image/jpeg",
        Ok(image::ImageFormat::Gif) => "image/gif",
        Ok(image::ImageFormat::WebP) => "image/webp",
        _ => match Path::new(asset_path)
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref()
        {
            Some("png") => "image/png",
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("gif") => "image/gif",
            Some("webp") => "image/webp",
            _ => anyhow::bail!("Unsupported EPUB image asset"),
        },
    };
    Ok((mime.to_string(), data))
}

/// Resources available only when rendering chapter HTML. Indexing reads XHTML text without opening inline media.
struct HtmlResources<'a> {
    zip: &'a mut ZipArchive<File>,
    media: &'a HashMap<&'a str, &'a str>,
    spine: &'a HashMap<String, i32>,
    inline_image_budget: &'a mut usize,
    inline_image_cache: &'a mut HashMap<String, Option<String>>,
}

impl HtmlResources<'_> {
    fn open_tag(
        &mut self, html: &mut String, path: &str, e: &BytesStart<'_>, tag: &str, empty: bool,
    ) -> Result<()> {
        html.push('<');
        html.push_str(tag);
        for key in ["id", "title", "alt", "lang", "dir", "colspan", "rowspan"] {
            if let Some(value) = attr(e, key.as_bytes())? {
                html.push_str(&format!(" {key}=\"{}\"", escape(&value)));
            }
        }
        if tag == "a" {
            if let Some(href) = attr(e, b"href")? {
                if let Ok(target) = resolve(path, &href) {
                    if let Some(idx) = self.spine.get(&target) {
                        let anchor = href.split_once('#').map(|(_, s)| s).unwrap_or("");
                        if target == path && !anchor.is_empty() {
                            html.push_str(&format!(" href=\"#{}\"", escape(anchor)));
                        } else {
                            html.push_str(&format!(" href=\"#aexus-chapter-{idx}\" data-aexus-chapter=\"{idx}\""));
                            if !anchor.is_empty() {
                                html.push_str(&format!(" data-aexus-fragment=\"{}\"", escape(anchor)));
                            }
                        }
                    }
                }
            }
        }
        if tag == "img" {
            if let Some(src) = attr(e, b"src")? {
                if let Ok(target) = resolve(path, &src) {
                    if let Some(&mime) = self.media.get(target.as_str()) {
                        if matches!(
                            mime,
                            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                        ) {
                            const INLINE_IMAGE_CAP: usize = 64 * 1024;
                            let cached = if let Some(existing) = self.inline_image_cache.get(&target) {
                                existing.as_ref().and_then(|uri| {
                                    if uri.len() <= *self.inline_image_budget {
                                        *self.inline_image_budget -= uri.len();
                                        Some(uri.clone())
                                    } else {
                                        None
                                    }
                                })
                            } else {
                                // Check zip header size BEFORE decompressing so large illustrations stay deferred.
                                let declared_size = self
                                    .zip
                                    .by_name(&target)
                                    .map(|entry| entry.size())
                                    .unwrap_or(u64::MAX);
                                let declared_est = (declared_size as usize).saturating_mul(4) / 3 + 64;
                                let uri = if declared_size <= INLINE_IMAGE_CAP as u64
                                    && declared_est <= *self.inline_image_budget
                                {
                                    let data = read_part(self.zip, &target)?;
                                    let est_len = data.len().saturating_mul(4) / 3 + 64;
                                    if data.len() <= INLINE_IMAGE_CAP && est_len <= *self.inline_image_budget {
                                        *self.inline_image_budget -= est_len;
                                        let mut encoded = String::with_capacity(est_len);
                                        encoded.push_str("data:");
                                        encoded.push_str(mime);
                                        encoded.push_str(";base64,");
                                        base64::engine::general_purpose::STANDARD.encode_string(data, &mut encoded);
                                        Some(encoded)
                                    } else {
                                        None
                                    }
                                } else {
                                    None
                                };
                                self.inline_image_cache.insert(target.clone(), uri.clone());
                                uri
                            };
                            if let Some(data_uri) = cached {
                                html.push_str(" src=\"");
                                html.push_str(&data_uri);
                                html.push('"');
                            } else {
                                html.push_str(" data-aexus-epub-asset=\"");
                                html.push_str(&escape(&target));
                                html.push('"');
                            }
                        }
                    }
                }
            }
        }
        html.push('>');
        if empty && !matches!(tag, "br" | "hr" | "img") {
            html.push_str(&format!("</{tag}>"));
        }
        Ok(())
    }
}

fn render_chapter(
    source: &str,
    path: &str,
    mut resources: Option<HtmlResources<'_>>,
) -> Result<(String, String, String)> {
    let mut xml = std::borrow::Cow::Borrowed(source);
    for (named, numeric) in [("&nbsp;", "&#160;"), ("&mdash;", "&#8212;"), ("&ndash;", "&#8211;"), ("&copy;", "&#169;")] {
        if xml.contains(named) {
            xml = std::borrow::Cow::Owned(xml.replace(named, numeric));
        }
    }
    let mut reader = Reader::from_str(&xml);
    // Real-world EPUB3 HTML5 chapters (e.g. O'Reilly / Calibre) use HTML5 void tags (<link>, <meta>, <br>, <img>) without XML `/>`.
    reader.config_mut().check_end_names = false;
    let mut html = String::new();
    let mut plain = String::new();
    let mut title = String::new();
    let mut body = false;
    let mut skip = 0usize;
    let mut heading = false;
    let mut has_page = false;
    loop {
        let event = reader.read_event()?;
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let name = e.local_name();
                let tag = std::str::from_utf8(name.as_ref())?;
                let empty = matches!(event, Event::Empty(_)) || is_html_void(tag);
                if tag == "body" {
                    body = true;
                    has_page = true;
                    continue;
                }
                if !body {
                    continue;
                }
                if skip > 0
                    || matches!(
                        tag,
                        "script" | "style" | "iframe" | "object" | "form" | "template"
                    )
                {
                    if !empty {
                        skip += 1;
                    }
                    continue;
                }
                if !allowed(tag) {
                    continue;
                }
                if matches!(tag, "h1" | "h2" | "h3") && title.is_empty() {
                    heading = true;
                }
                if let Some(resources) = &mut resources {
                    resources.open_tag(&mut html, path, e, tag, empty)?;
                }
                if matches!(
                    tag,
                    "br" | "p" | "li" | "h1" | "h2" | "h3" | "tr" | "div"
                ) && !plain.ends_with('\n')
                {
                    plain.push('\n');
                }
            }
            Event::Text(t) if body && skip == 0 => {
                let raw = std::str::from_utf8(t.as_ref())?;
                let val = unescape_html(raw);
                if resources.is_some() {
                    html.push_str(&escape(&val));
                }
                plain.push_str(&val);
                if heading {
                    title.push_str(&val);
                }
            }
            Event::CData(t) if body && skip == 0 => {
                let val = std::str::from_utf8(&t)?;
                if resources.is_some() {
                    html.push_str(&escape(val));
                }
                plain.push_str(val);
            }
            Event::End(e) => {
                let name = e.local_name();
                let tag = std::str::from_utf8(name.as_ref())?;
                if !body {
                    continue;
                }
                if skip > 0 {
                    skip -= 1;
                    continue;
                }
                if tag == "body" {
                    body = false;
                    continue;
                }
                if matches!(tag, "h1" | "h2" | "h3") {
                    heading = false;
                }
                if resources.is_some() && allowed(tag) && !matches!(tag, "br" | "hr" | "img") {
                    html.push_str(&format!("</{tag}>"));
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !has_page {
        bail!("EPUB spine resource has no XHTML body: {path}");
    }
    Ok((html, plain.trim().to_string(), title.trim().to_string()))
}

#[cfg(test)]
mod html5_compat_tests {
    use super::*;

    #[test]
    fn html5_void_tags_and_entities_parse_in_epub_chapters_and_nav() {
        let nav_html = r#"<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="a.css"></head><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Ch 1 &ldquo;Intro&rdquo; &hellip;</a></li></ol></nav></body></html>"#;
        let mut spine = HashMap::new();
        spine.insert("OEBPS/ch1.xhtml".to_string(), 0);
        let toc = navigation(nav_html, "OEBPS/nav.xhtml", &spine, false).unwrap();
        assert_eq!(toc.len(), 1);
        assert_eq!(toc[0].title, "Ch 1 “Intro” …");

        let chapter_html = r#"<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><link rel="stylesheet" href="inline.css"><h1>Data Systems &mdash; Part 1</h1><p>Line one<br>Line two &ldquo;quoted&rdquo; &times; 2</p><hr></body></html>"#;
        let (_html, plain, title) = render_chapter(chapter_html, "OEBPS/ch1.xhtml", None).unwrap();
        assert_eq!(title, "Data Systems — Part 1");
        assert!(plain.contains("Line one"));
        assert!(plain.contains("Line two “quoted” × 2"));
    }
}
