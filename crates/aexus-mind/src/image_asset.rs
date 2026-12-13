use crate::layout::LayoutRect;
use crate::model::Topic;
use crate::resource_path::{resolve, ReferenceKind};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::collections::HashMap;

pub(crate) type Resources = HashMap<String, String>;

#[derive(Clone, Copy)]
enum Placement {
    Top,
    Bottom,
    Left,
    Right,
}

#[derive(Clone, Copy)]
pub(crate) struct TopicImage {
    pub width: f64,
    pub height: f64,
    placement: Placement,
}

#[derive(Clone, Copy)]
pub(crate) struct ImageData<'a> {
    pub encoded: &'a str,
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
}

fn archive_name(source: &str) -> Option<&str> {
    let path = source.strip_prefix("xap:").unwrap_or(source);
    if source.starts_with("//") || path.contains([':', '\\', '\0']) {
        return None;
    }
    let path = path.trim_start_matches('/');
    (!path.is_empty() && path.split('/').all(|part| !matches!(part, "." | ".." | "")))
        .then_some(path)
}

fn valid_native_data(source: &str) -> bool {
    // Validate complete Base64 quartets without allocating another image-sized buffer.
    const ENCODED_BLOCK: usize = 1024;
    let mut output = [0_u8; ENCODED_BLOCK / 4 * 3];
    let mut chunks = source.as_bytes().chunks(ENCODED_BLOCK).peekable();
    while let Some(chunk) = chunks.next() {
        if chunks.peek().is_some() && chunk.contains(&b'=') {
            return false;
        }
        if STANDARD.decode_slice(chunk, &mut output).is_err() {
            return false;
        }
    }
    true
}

fn archive_source(topic: &Topic) -> Option<&str> {
    // Presence is authoritative: native null or empty Data must not revive an old descriptor.
    topic.native_fields.get("image").or_else(|| topic.extras.get("image"))?
        .get("src")?.as_str()
}

fn source(topic: &Topic) -> Option<(&str, bool)> {
    match topic.native_fields.get("image") {
        Some(Value::String(source)) => Some((source, true)),
        _ => archive_source(topic).map(|source| (source, false)),
    }
}

fn base64_image<'a>(topic: &'a Topic, resources: Option<&'a Resources>) -> Option<&'a str> {
    let (source, native_data) = source(topic)?;
    if let Some(uri) = source.strip_prefix("data:") {
        let (header, encoded) = uri.split_once(',')?;
        return matches!(
            header.to_ascii_lowercase().as_str(),
            "image/png;base64" | "image/jpeg;base64" | "image/jpg;base64"
        ).then_some(encoded);
    }
    if native_data && !source.starts_with("xap:") && valid_native_data(source) {
        return Some(source);
    }
    if let Some(encoded) = resources.and_then(|resources| {
        resolve(source, ReferenceKind::Image, resources)
            .and_then(|key| resources.get(key))
            .map(String::as_str)
    }) {
        return Some(encoded);
    }
    (!native_data && (source.starts_with("iVBOR") || source.starts_with("/9j/")))
        .then_some(source)
}

fn header(data: &[u8]) -> Option<(&'static str, u32, u32)> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") && data.get(12..16)? == b"IHDR" {
        let width = u32::from_be_bytes(data.get(16..20)?.try_into().ok()?);
        let height = u32::from_be_bytes(data.get(20..24)?.try_into().ok()?);
        return Some(("image/png", width, height));
    }
    if !data.starts_with(&[0xff, 0xd8]) {
        return None;
    }
    let mut i = 2usize;
    while data.get(i) == Some(&0xff) {
        while data.get(i) == Some(&0xff) {
            i += 1;
        }
        let marker = *data.get(i)?;
        i += 1;
        match marker {
            0xd9 | 0xda | 0x00 => break,
            0x01 | 0xd0..=0xd7 => continue,
            _ => {}
        }
        let length = u16::from_be_bytes(data.get(i..i + 2)?.try_into().ok()?) as usize;
        if length < 2 {
            return None;
        }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            if length < 8 {
                return None;
            }
            let h = u16::from_be_bytes(data.get(i + 3..i + 5)?.try_into().ok()?);
            let w = u16::from_be_bytes(data.get(i + 5..i + 7)?.try_into().ok()?);
            return Some(("image/jpeg", w.into(), h.into()));
        }
        i += length;
    }
    None
}

pub(crate) fn image_data<'a>(
    topic: &'a Topic,
    resources: Option<&'a Resources>,
) -> Option<ImageData<'a>> {
    let encoded = base64_image(topic, resources)?;
    // PNG dimensions occupy 24 bytes. In JPEG a series of APP segments can precede SOF.
    // Scan a bounded prefix; never allocate a pixel surface to measure a node.
    let bytes = encoded.as_bytes();
    let mut len = bytes.len().min(64);
    loop {
        let prefix = STANDARD.decode(&bytes[..len]).ok()?;
        if let Some((mime, width, height)) = header(&prefix) {
            if width == 0 || height == 0 {
                return None;
            }
            return Some(ImageData {
                encoded,
                mime,
                width,
                height,
            });
        }
        if len == bytes.len() || len >= 4 * 1024 * 1024 || !prefix.starts_with(&[0xff, 0xd8]) {
            return None;
        }
        len = (len * 4).min(bytes.len());
    }
}

fn dimension(value: Option<&Value>) -> Option<f64> {
    let value = value?;
    let n = value.as_f64().or_else(|| {
        let text = value.as_str()?.trim();
        let text = text
            .strip_suffix("px")
            .or_else(|| text.strip_suffix("pt"))
            .unwrap_or(text);
        text.trim().parse().ok()
    })?;
    (n.is_finite() && n > 0.0).then_some(n)
}

impl TopicImage {
    pub fn from_topic(topic: &Topic, resources: Option<&Resources>) -> Option<Self> {
        let data = image_data(topic, resources);
        if data.is_none() {
            // A sheet can carry an archive image reference without its resource table.
            // Its imported geometry remains available until the workbook is supplied.
            if resources.is_some() {
                return None;
            }
            archive_name(archive_source(topic)?.trim())?;
        }
        let native = topic.native_fields.get("image");
        let raw = topic.extras.get("image");
        let width = dimension(raw.and_then(|r| r.get("width")))
            .or_else(|| dimension(native.and_then(|r| r.get("width"))));
        let height = dimension(raw.and_then(|r| r.get("height")))
            .or_else(|| dimension(native.and_then(|r| r.get("height"))));
        let app = topic.extras.get("aexus");
        let intrinsic = app.and_then(|a| a.get("imageIntrinsicSize"));
        let size = dimension(intrinsic.and_then(|r| r.get("width")))
            .zip(dimension(intrinsic.and_then(|r| r.get("height"))))
            .or_else(|| data.map(|d| (f64::from(d.width), f64::from(d.height))));
        let (w, h) = match (width, height, size) {
            (Some(w), Some(h), _) => (w, h),
            (Some(w), _, Some((iw, ih))) => (w, w * ih / iw),
            (_, Some(h), Some((iw, ih))) => (h * iw / ih, h),
            (_, _, Some((iw, ih))) => {
                let scale = 1.0_f64.min(160.0 / iw).min(120.0 / ih);
                (iw * scale, ih * scale)
            }
            (Some(w), _, _) => (w, w * 0.625),
            (_, Some(h), _) => (h * 1.6, h),
            _ => (160.0, 100.0),
        };
        let (width, height) = if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 {
            let long = w.max(h);
            (
                w / long * long.clamp(24.0, 2048.0),
                h / long * long.clamp(24.0, 2048.0),
            )
        } else {
            (160.0, 100.0)
        };
        let placement = topic
            .native_fields
            .get("imagePlacement")
            .or_else(|| app.and_then(|a| a.get("imagePlacement")))
            .and_then(Value::as_str)
            .unwrap_or("top")
            .trim()
            .to_ascii_lowercase();
        let placement = match placement.as_str() {
            "left" => Placement::Left,
            "right" => Placement::Right,
            "bottom" => Placement::Bottom,
            _ => Placement::Top,
        };
        Some(Self {
            width,
            height,
            placement,
        })
    }

    pub fn horizontal(self) -> bool {
        matches!(self.placement, Placement::Left | Placement::Right)
    }

    pub fn fit_side(mut self, fixed: Option<f64>) -> Self {
        if let Some(width) = fixed.filter(|_| self.horizontal()) {
            let inner = (width - 16.0).max(1.0);
            let cap = (inner * 0.4)
                .floor()
                .max(36.0)
                .min((inner - 80.0).max(36.0));
            if self.width > cap {
                self.height *= cap / self.width;
                self.width = cap;
            }
        }
        self
    }

    pub fn rects(self, w: f64, h: f64, central: bool) -> (LayoutRect, LayoutRect) {
        let available_w = (w - 16.0).max(1.0);
        let available_h = (h - 16.0).max(1.0);
        let scale = 1.0_f64
            .min(available_w / self.width)
            .min(available_h / self.height);
        let iw = self.width * scale;
        let ih = self.height * scale;
        let x = match self.placement {
            Placement::Left => 8.0,
            Placement::Right => w - 8.0 - iw,
            _ => (w - iw) / 2.0,
        };
        let y = match self.placement {
            Placement::Top => if h - ih <= 20.0 { (h - ih) / 2.0 } else { 8.0 },
            Placement::Bottom => if h - ih <= 20.0 { (h - ih) / 2.0 } else { h - 8.0 - ih },
            _ => (h - ih) / 2.0,
        };
        let (px, py) = if central {
            (24.0_f64, 14.0_f64)
        } else {
            (15.0_f64, 9.0_f64)
        };
        let left = if matches!(self.placement, Placement::Left) {
            px.max(x + iw + 8.0)
        } else {
            px
        };
        let top = if matches!(self.placement, Placement::Top) {
            py.max(y + ih + 8.0)
        } else {
            py
        };
        let right = if matches!(self.placement, Placement::Right) {
            (w - px).min(x - 8.0)
        } else {
            w - px
        };
        let bottom = if matches!(self.placement, Placement::Bottom) {
            (h - py).min(y - 8.0)
        } else {
            h - py
        };
        (
            LayoutRect {
                x,
                y,
                width: iw,
                height: ih,
            },
            LayoutRect {
                x: left,
                y: top,
                width: (right - left).max(0.0),
                height: (bottom - top).max(0.0),
            },
        )
    }
}

#[cfg(test)]
#[path = "image_asset_tests.rs"]
mod tests;
