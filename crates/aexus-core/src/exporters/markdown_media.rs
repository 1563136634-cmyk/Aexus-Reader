use anyhow::{bail, ensure, Context, Result};
use image::{ImageFormat, ImageReader};
use quick_xml::{events::Event, Reader};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use tempfile::NamedTempFile;

/// Materialize media beside the exported Markdown. The destination filename comes from the
/// bytes, so repeated exports share assets even if the original path or title changed.
pub(super) struct MarkdownAssets {
    storage: PathBuf,
    parent: PathBuf,
}

impl MarkdownAssets {
    pub(super) fn new(storage_root: &Path, out: &Path) -> Result<Self> {
        ensure!(
            out.file_name().is_some(),
            "Markdown destination requires a filename"
        );
        let parent = out
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        fs::create_dir_all(parent)?;
        let storage = if storage_root.as_os_str().is_empty() {
            Path::new(".")
        } else {
            storage_root
        };
        Ok(Self {
            storage: crate::portable_path::canonicalize_portable(storage)?,
            parent: crate::portable_path::canonicalize_portable(parent)?,
        })
    }

    pub(super) fn file(&mut self, stored: &str) -> Result<String> {
        let stored_path = Path::new(stored);
        ensure!(!stored_path.as_os_str().is_empty(), "empty attachment path");
        ensure!(
            !stored_path.components().any(|c| c == Component::ParentDir),
            "invalid attachment path"
        );
        let media = self.storage.join("Media");
        let docs = self.storage.join("ManagedDocuments");
        let source = if stored_path.is_absolute() {
            stored_path.to_owned()
        } else if stored_path.starts_with("Media") || stored_path.starts_with("ManagedDocuments") {
            crate::portable_path::join_portable(&self.storage, stored)
        } else {
            crate::portable_path::join_portable(&media, stored)
        };
        let canonical = crate::portable_path::canonicalize_portable(&source)
            .with_context(|| format!("attachment is missing: {}", source.display()))?;
        ensure!(
            canonical.starts_with(&media) || canonical.starts_with(&docs),
            "attachment is outside this library's managed storage"
        );
        let mut file = File::open(&canonical)?;
        ensure!(
            file.metadata()?.is_file(),
            "attachment must be a regular file"
        );
        // The stored path is used for looking up the managed source only.
        self.publish(&mut file)
            .with_context(|| format!("export attachment {}", source.display()))
    }

    pub(super) fn embedded(&mut self, bytes: &[u8], suggested_name: &str) -> Result<String> {
        self.publish(Cursor::new(bytes))
            .with_context(|| format!("export embedded attachment {suggested_name}"))
    }

    fn asset_dir(&self) -> Result<PathBuf> {
        let dir = self.parent.join("assets");
        match fs::create_dir(&dir) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
        let meta = fs::symlink_metadata(&dir)?;
        ensure!(
            meta.file_type().is_dir()
                && !meta.file_type().is_symlink()
                && crate::portable_path::canonicalize_portable(&dir)? == dir,
            "Markdown assets destination is a link or is not a directory"
        );
        Ok(dir)
    }

    fn publish(&self, mut input: impl Read) -> Result<String> {
        let dir = self.asset_dir()?;
        let mut stage = NamedTempFile::new_in(&dir)?;
        let mut hash = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        let mut size = 0u64;
        loop {
            let n = input.read(&mut buf)?;
            if n == 0 {
                break;
            }
            stage.write_all(&buf[..n])?;
            hash.update(&buf[..n]);
            size += n as u64;
        }
        ensure!(size > 0, "empty Markdown attachment");
        stage.as_file_mut().flush()?;
        let ext = media_extension(stage.as_file_mut(), size)?;
        let digest = hex::encode(hash.finalize());
        // Hex, dot and the known ASCII extension are all RFC 3986 unreserved characters.
        // No source filename, Windows separator, or unescaped Markdown delimiter reaches the URL.
        let name = format!("{digest}.{ext}");
        let dest = dir.join(&name);
        ensure!(
            self.asset_dir()? == dir,
            "Markdown assets directory changed during export"
        );
        stage.as_file().sync_all()?;
        match crate::portable_path::persist_noclobber_portable(stage, &dest) {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let meta = fs::symlink_metadata(&dest)?;
                ensure!(
                    meta.file_type().is_file()
                        && !meta.file_type().is_symlink()
                        && meta.len() == size
                        && crate::portable_path::canonicalize_portable(&dest)? == dest,
                    "existing Markdown asset conflicts with {}",
                    name
                );
                let mut existing = File::open(&dest)?;
                let mut actual = Sha256::new();
                loop {
                    let n = existing.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    actual.update(&buf[..n]);
                }
                ensure!(
                    hex::encode(actual.finalize()) == digest,
                    "existing Markdown asset checksum differs: {name}"
                );
            }
            Err(e) => return Err(e.into()),
        }
        Ok(format!("assets/{name}"))
    }
}

fn media_extension(file: &mut File, size: u64) -> Result<&'static str> {
    file.seek(SeekFrom::Start(0))?;
    let mut prefix = [0u8; 64];
    let n = size.min(prefix.len() as u64) as usize;
    file.read_exact(&mut prefix[..n])?;
    let h = &prefix[..n];
    if let Some(fmt) = image::guess_format(h)
        .ok()
        .filter(|fmt| *fmt != ImageFormat::Avif)
    {
        let ext = match fmt {
            ImageFormat::Png => "png",
            ImageFormat::Jpeg => "jpg",
            ImageFormat::Gif => "gif",
            ImageFormat::WebP => "webp",
            ImageFormat::Bmp
                if h.len() >= 26 && u64::from(u32::from_le_bytes(h[10..14].try_into()?)) < size =>
            {
                ensure!(
                    u32::from_le_bytes(h[14..18].try_into()?) >= 12,
                    "invalid bitmap header"
                );
                return Ok("bmp");
            }
            ImageFormat::Tiff => {
                ensure!(h.len() >= 8, "truncated TIFF");
                let first = if h.starts_with(b"II") {
                    u32::from_le_bytes(h[4..8].try_into()?)
                } else {
                    u32::from_be_bytes(h[4..8].try_into()?)
                };
                ensure!(
                    first >= 8 && u64::from(first) + 2 <= size,
                    "invalid TIFF image directory"
                );
                return Ok("tiff");
            }
            _ => bail!("unsupported attachment image format: {fmt:?}"),
        };
        file.seek(SeekFrom::Start(0))?;
        let (w, h) = ImageReader::with_format(BufReader::new(&mut *file), fmt).into_dimensions()?;
        ensure!(
            w > 0 && h > 0 && u64::from(w) * u64::from(h) <= 64_000_000,
            "unreadable or oversized attachment image"
        );
        file.seek(SeekFrom::Start(0))?;
        let mut reader = ImageReader::with_format(BufReader::new(&mut *file), fmt);
        let mut limits = image::Limits::default();
        limits.max_alloc = Some(256 * 1024 * 1024);
        reader.limits(limits);
        let _ = reader.decode().context("damaged attachment image")?;
        return Ok(ext);
    }
    if n >= 16 && &h[4..8] == b"ftyp" {
        file.seek(SeekFrom::Start(0))?;
        let mut pos = 0u64;
        let mut movie = false;
        let mut item = false;
        while size - pos >= 8 {
            file.seek(SeekFrom::Start(pos))?;
            let mut header = [0; 8];
            file.read_exact(&mut header)?;
            let len = u32::from_be_bytes(header[..4].try_into()?);
            let length = match len {
                0 => size - pos,
                1 => {
                    let mut v = [0; 8];
                    file.read_exact(&mut v)?;
                    u64::from_be_bytes(v)
                }
                _ => u64::from(len),
            };
            ensure!(
                length >= if len == 1 { 16 } else { 8 } && length <= size - pos,
                "invalid media container"
            );
            movie |= &header[4..] == b"moov";
            item |= &header[4..] == b"meta";
            pos += length;
        }
        ensure!(pos == size, "truncated media container");
        let brand = &h[8..12];
        if item
            && matches!(
                brand,
                b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1"
            )
        {
            return Ok("heic");
        }
        if item && matches!(brand, b"avif" | b"avis") {
            return Ok("avif");
        }
        ensure!(movie, "media file has no movie metadata");
        return Ok(if brand == b"M4A " {
            "m4a"
        } else if brand == b"qt  " {
            "mov"
        } else {
            "mp4"
        });
    }
    if n >= 12 && h.starts_with(b"RIFF") && &h[8..12] == b"WAVE" {
        ensure!(
            u64::from(u32::from_le_bytes(h[4..8].try_into()?)) + 8 <= size && size >= 44,
            "invalid waveform audio"
        );
        return Ok("wav");
    }
    if n >= 27 && h.starts_with(b"OggS") && h[4] == 0 && size >= 27 + u64::from(h[26]) {
        return Ok("ogg");
    }
    if h.starts_with(b"ID3") || (n >= 4 && h[0] == 0xff && h[1] & 0xe0 == 0xe0) {
        let mut offset = 0;
        if h.starts_with(b"ID3") {
            ensure!(
                n >= 10 && h[6..10].iter().all(|b| b & 0x80 == 0),
                "invalid ID3 header"
            );
            offset = 10
                + h[6..10]
                    .iter()
                    .fold(0u64, |acc, b| (acc << 7) + u64::from(*b));
            if h[3] == 4 && h[5] & 0x10 != 0 {
                offset += 10;
            }
        }
        ensure!(offset + 4 <= size, "MP3 contains no audio");
        file.seek(SeekFrom::Start(offset))?;
        let mut frame = [0u8; 4];
        file.read_exact(&mut frame)?;
        ensure!(
            frame[0] == 0xff
                && frame[1] & 0xe0 == 0xe0
                && frame[1] & 0x06 != 0
                && frame[2] & 0x0c != 0x0c,
            "invalid MPEG audio frame"
        );
        return Ok("mp3");
    }
    if h.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) && h.windows(4).any(|s| s == b"webm") {
        return Ok("webm");
    }
    if h.starts_with(b"\xef\xbb\xbf") || h.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'<')
    {
        ensure!(size <= 32 * 1024 * 1024, "SVG attachment exceeds 32 MiB");
        file.seek(SeekFrom::Start(0))?;
        let mut xml = String::new();
        file.read_to_string(&mut xml)?;
        validate_svg(xml.trim_start_matches('\u{feff}'))?;
        return Ok("svg");
    }
    bail!("unrecognized attachment content")
}

fn validate_svg(source: &str) -> Result<()> {
    let mut reader = Reader::from_str(source);
    let mut depth = 0usize;
    let mut root = false;
    loop {
        let event = reader.read_event()?;
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let local = e.local_name();
                let name = std::str::from_utf8(local.as_ref())?;
                if depth == 0 {
                    ensure!(!root && name == "svg", "expected one SVG root");
                    root = true;
                }
                ensure!(
                    matches!(
                        name,
                        "svg"
                            | "g"
                            | "title"
                            | "desc"
                            | "defs"
                            | "symbol"
                            | "use"
                            | "path"
                            | "rect"
                            | "circle"
                            | "ellipse"
                            | "line"
                            | "polyline"
                            | "polygon"
                            | "text"
                            | "tspan"
                            | "textPath"
                            | "clipPath"
                            | "mask"
                            | "pattern"
                            | "marker"
                            | "linearGradient"
                            | "radialGradient"
                            | "stop"
                            | "metadata"
                    ),
                    "unsupported active or non-vector SVG element: {name}"
                );
                for attr in e.attributes() {
                    let attr = attr?;
                    let key = std::str::from_utf8(attr.key.as_ref())?.to_ascii_lowercase();
                    let value = attr.unescape_value()?.to_lowercase();
                    if key == "xmlns" || key.starts_with("xmlns:") {
                        continue;
                    }
                    ensure!(
                        !key.starts_with("on") && key != "xml:base",
                        "SVG event handlers and external bases are unsupported"
                    );
                    if key == "href" || key.ends_with(":href") {
                        ensure!(
                            value.trim().starts_with('#'),
                            "SVG resource must be internal"
                        );
                    }
                    if key == "style" || value.contains("url(") {
                        let v = value.replace([' ', '\t', '\r', '\n'], "");
                        ensure!(
                            !v.contains(['\\', '@', '<', '>'])
                                && !v.contains("/*")
                                && !v.contains("javascript:")
                                && !v.contains("expression(")
                                && !v.replace("url(#", "").contains("url("),
                            "external or active SVG style"
                        );
                    }
                }
                if matches!(event, Event::Start(_)) {
                    depth += 1;
                    ensure!(depth <= 256, "excessive SVG nesting");
                }
            }
            Event::End(_) => {
                ensure!(depth > 0, "unbalanced SVG");
                depth -= 1;
            }
            Event::DocType(_) | Event::PI(_) => bail!("external SVG declarations are unsupported"),
            Event::Text(t) if depth == 0 => {
                ensure!(t.unescape()?.trim().is_empty(), "text outside SVG root")
            }
            Event::Eof => break,
            _ => {}
        }
    }
    ensure!(root && depth == 0, "incomplete SVG document");
    Ok(())
}
