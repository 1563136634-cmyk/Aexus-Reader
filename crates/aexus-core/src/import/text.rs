use anyhow::{bail, ensure, Context, Result};
use quick_xml::{events::Event, Reader};
use std::fs::File;
use std::io::Read;
use std::path::Path;

pub(super) fn decode(bytes: &[u8]) -> Result<String> {
    if let Some(body) = bytes
        .strip_prefix(&[0xff, 0xfe])
        .or_else(|| bytes.strip_prefix(&[0xfe, 0xff]))
    {
        ensure!(body.len() % 2 == 0, "truncated UTF-16");
        let little = bytes[0] == 0xff;
        let units = body
            .chunks_exact(2)
            .map(|v| {
                if little {
                    u16::from_le_bytes([v[0], v[1]])
                } else {
                    u16::from_be_bytes([v[0], v[1]])
                }
            })
            .collect::<Vec<_>>();
        return Ok(String::from_utf16(&units)?);
    }
    let raw = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    ensure!(
        !raw.contains(&0),
        "binary input cannot be opened as a text document"
    );
    Ok(std::str::from_utf8(raw)
        .context("text must use UTF-8 or UTF-16")?
        .to_string())
}

pub fn read_office_or_text(path: &Path, ext: &str) -> Result<String> {
    match ext.to_ascii_lowercase().as_str() {
        "docx" | "pptx" | "xlsx" => read_ooxml(path, ext),
        "doc" | "ppt" | "xls" => {
            bail!("legacy Office binary format requires conversion to PDF or Open XML")
        }
        "html" | "htm" => {
            let source = decode(&std::fs::read(path)?)?;
            let hidden = regex::Regex::new(
                r"(?is)<(?:head|script|style)\b[^>]*>.*?</(?:head|script|style)\s*>",
            )?;
            let body = hidden.replace_all(&source, "");
            let breaks = regex::Regex::new(r"(?i)</?(?:p|br|div|h[1-6]|li|tr)\b[^>]*>")?;
            let lines = breaks.replace_all(&body, "\n");
            let tags = regex::Regex::new(r"(?s)<[^>]*>")?;
            let plain = tags.replace_all(&lines, "");
            let encoded = plain.replace("&nbsp;", " ");
            Ok(quick_xml::escape::unescape(&encoded)
                .map(|s| s.into_owned())
                .unwrap_or(encoded))
        }
        "rtf" => decode_rtf(&std::fs::read(path)?),
        _ => decode(&std::fs::read(path)?),
    }
}

fn read_ooxml(path: &Path, ext: &str) -> Result<String> {
    let mut archive = zip::ZipArchive::new(File::open(path)?)?;
    let mut files: Vec<String> = archive
        .file_names()
        .filter(|name| match ext {
            "docx" => *name == "word/document.xml",
            "pptx" => name
                .strip_prefix("ppt/slides/slide")
                .and_then(|s| s.strip_suffix(".xml"))
                .is_some_and(|s| s.parse::<u32>().is_ok()),
            _ => name
                .strip_prefix("xl/worksheets/sheet")
                .and_then(|s| s.strip_suffix(".xml"))
                .is_some_and(|s| s.parse::<u32>().is_ok()),
        })
        .map(str::to_owned)
        .collect();
    files.sort_by_key(|name| {
        name.rsplit('/')
            .next()
            .unwrap_or("")
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse::<u32>()
            .unwrap_or(0)
    });
    ensure!(!files.is_empty(), "missing Open XML document content");
    let mut shared = Vec::new();
    if ext == "xlsx" {
        if let Ok(entry) = archive.by_name("xl/sharedStrings.xml") {
            let xml = xml_from_entry(entry)?;
            shared = xml_values(&xml, "si", &[])?;
        }
    }
    let mut sections = Vec::new();
    for name in files {
        let xml = xml_from_entry(archive.by_name(&name)?)?;
        let lines = xml_values(&xml, if ext == "xlsx" { "row" } else { "p" }, &shared)?;
        sections.push(lines.join("\n"));
    }
    Ok(sections.join("\u{c}"))
}

fn xml_from_entry<R: Read>(r: R) -> Result<String> {
    let mut bytes = Vec::new();
    r.take(64 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= 64 * 1024 * 1024,
        "Open XML part exceeds 64 MiB"
    );
    decode(&bytes)
}

fn xml_values(xml: &str, block: &str, shared: &[String]) -> Result<Vec<String>> {
    let mut reader = Reader::from_str(xml);
    let mut lines = Vec::new();
    let mut line = String::new();
    let mut cell = String::new();
    let mut in_value = false;
    let mut shared_cell = false;
    loop {
        match reader.read_event()? {
            Event::Start(e) => match e.local_name().as_ref() {
                b"t" | b"v" => in_value = true,
                b"c" => {
                    cell.clear();
                    shared_cell = e
                        .attributes()
                        .flatten()
                        .any(|a| a.key.as_ref() == b"t" && a.value.as_ref() == b"s");
                }
                b"tab" => line.push('\t'),
                b"br" => line.push('\n'),
                _ => {}
            },
            Event::Empty(e) if e.local_name().as_ref() == b"tab" => line.push('\t'),
            Event::Empty(e) if e.local_name().as_ref() == b"br" => line.push('\n'),
            Event::Text(t) if in_value => {
                let value = t.unescape()?;
                if block == "row" {
                    cell.push_str(&value);
                } else {
                    line.push_str(&value);
                }
            }
            Event::End(e) => {
                let name = e.local_name();
                if matches!(name.as_ref(), b"t" | b"v") {
                    in_value = false;
                }
                if block == "row" && name.as_ref() == b"c" {
                    if !line.is_empty() {
                        line.push('\t');
                    }
                    if shared_cell {
                        let index: usize = cell.trim().parse()?;
                        line.push_str(shared.get(index).context("bad shared string index")?);
                    } else {
                        line.push_str(&cell);
                    }
                }
                if name.as_ref() == block.as_bytes() {
                    lines.push(std::mem::take(&mut line));
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(lines)
}

fn decode_rtf(bytes: &[u8]) -> Result<String> {
    ensure!(bytes.starts_with(br"{\rtf"), "invalid RTF document");
    let mut out = String::new();
    let mut stack = vec![(false, 1usize)];
    let mut i = 0;
    let mut skip_plain = 0usize;
    while i < bytes.len() {
        let c = bytes[i];
        i += 1;
        match c {
            b'{' => {
                let state = *stack.last().unwrap();
                stack.push(state);
            }
            b'}' if stack.len() > 1 => {
                stack.pop();
            }
            b'}' => {}
            b'\\' if i < bytes.len() => {
                let symbol = bytes[i];
                i += 1;
                let state = stack.last_mut().unwrap();
                if symbol == b'*' {
                    state.0 = true;
                    continue;
                }
                if symbol == b'\'' && i + 2 <= bytes.len() {
                    let code = std::str::from_utf8(&bytes[i..i + 2])
                        .ok()
                        .and_then(|s| u8::from_str_radix(s, 16).ok());
                    i += 2;
                    if skip_plain > 0 {
                        skip_plain -= 1;
                    } else if !state.0 {
                        if let Some(code) = code {
                            out.push(char::from(code));
                        }
                    }
                    continue;
                }
                if !symbol.is_ascii_alphabetic() {
                    if !state.0 {
                        match symbol {
                            b'\\' | b'{' | b'}' => out.push(char::from(symbol)),
                            b'~' => out.push(' '),
                            _ => {}
                        }
                    }
                    continue;
                }
                let start = i - 1;
                while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
                let name = &bytes[start..i];
                let num_start = i;
                if bytes.get(i) == Some(&b'-') {
                    i += 1;
                }
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                let n = std::str::from_utf8(&bytes[num_start..i])
                    .ok()
                    .and_then(|s| s.parse::<i32>().ok());
                if bytes.get(i) == Some(&b' ') {
                    i += 1;
                }
                match name {
                    b"fonttbl" | b"colortbl" | b"stylesheet" | b"info" | b"pict" | b"object"
                    | b"header" | b"footer" => state.0 = true,
                    b"uc" => state.1 = n.unwrap_or(1).clamp(0, 16) as usize,
                    _ if state.0 => {}
                    b"par" | b"line" => out.push('\n'),
                    b"tab" => out.push('\t'),
                    b"u" => {
                        if let Some(code) = n {
                            out.push(char::from_u32(code as u16 as u32).unwrap_or('\u{fffd}'));
                            skip_plain = state.1;
                        }
                    }
                    b"emdash" => out.push('—'),
                    b"endash" => out.push('–'),
                    _ => {}
                }
            }
            _ if skip_plain > 0 => skip_plain -= 1,
            _ if !stack.last().unwrap().0 && !matches!(c, b'\n' | b'\r') => out.push(char::from(c)),
            _ => {}
        }
    }
    Ok(out)
}

/// Resolve local attachments only inside the document's source directory.
pub(crate) fn local_image_path(dir: &Path, src: &str) -> Option<std::path::PathBuf> {
    if src.contains(':') || src.starts_with(['/', '\\']) {
        return None;
    }
    let mut input = src.split(['?', '#']).next()?.bytes();
    let mut bytes = Vec::new();
    while let Some(byte) = input.next() {
        bytes.push(if byte == b'%' {
            let hi = char::from(input.next()?).to_digit(16)?;
            (16 * hi + char::from(input.next()?).to_digit(16)?) as u8
        } else {
            byte
        });
    }
    let relative = String::from_utf8(bytes).ok()?;
    if relative.contains(':') || relative.starts_with(['/', '\\']) {
        return None;
    }
    let root = crate::portable_path::canonicalize_portable(dir).ok()?;
    let candidate = crate::portable_path::join_portable(&root, &relative);
    let path = crate::portable_path::canonicalize_portable(&candidate).ok()?;
    (path.starts_with(&root) && path.is_file()).then_some(path)
}

// The Swift reader resolves whole-line image references outside code and math blocks.
pub(super) fn embed_local_images(source: &str, dir: &Path) -> Option<String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use image::ImageFormat::{Gif, Jpeg, Png, WebP};
    let mut out = String::new();
    let mut cursor = 0;
    let mut fence: Option<&str> = None;
    let mut offset = 0;
    for line in source.split_inclusive('\n') {
        offset += line.len();
        let text = line.trim();
        if let Some(end) = fence {
            if text.starts_with(end) {
                fence = None;
            }
            continue;
        }
        fence = ["```", "~~~", "$$"]
            .into_iter()
            .find(|s| text.starts_with(s) && (*s != "$$" || text == "$$"));
        let Some((alt, src)) = text
            .strip_prefix("![")
            .and_then(|s| s.strip_suffix(')'))
            .and_then(|s| s.split_once("]("))
        else {
            continue;
        };
        let Some(path) = local_image_path(dir, src) else {
            continue;
        };
        if image::image_dimensions(&path).is_err() {
            continue;
        }
        let Ok(bytes) = std::fs::read(path) else {
            continue;
        };
        let Ok(format @ (Png | Jpeg | Gif | WebP)) = image::guess_format(&bytes) else {
            continue;
        };
        let prefix = offset - line.trim_start().len() + "![](".len() + alt.len();
        out.push_str(&source[cursor..prefix]);
        out.push_str(&format!("data:{};base64,", format.to_mime_type()));
        STANDARD.encode_string(bytes, &mut out);
        cursor = prefix + src.len();
    }
    if out.is_empty() {
        return None;
    }
    out.push_str(&source[cursor..]);
    Some(out)
}
