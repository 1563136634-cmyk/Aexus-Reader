//! Native text metrics and content geometry, independent of the layout solver.

use super::geometry::Rect;
use crate::image_asset::TopicImage;
use crate::model::Topic;

fn approximate_advance(c: char) -> f64 {
    match c {
        '\u{0300}'..='\u{036f}' | '\u{fe00}'..='\u{fe0f}' | '\u{200d}' => 0.0,
        'i' | 'l' | 'I' | '.' | ',' | '!' | ' ' => 0.30,
        'M' | 'W' | 'm' | 'w' => 0.85,
        c if c.is_ascii() => 0.56,
        c if (c as u32) < 0x2e80 => 0.64,
        _ => 1.0,
    }
}

pub(super) fn text_width(text: &str, size: f64) -> f64 {
    text.chars().map(approximate_advance).sum::<f64>() * size
}

fn fullwidth(c: char) -> bool {
    matches!(c as u32, 0x3000..=0x303F | 0x3400..=0x4DBF | 0x4E00..=0x9FFF |
        0xF900..=0xFAFF | 0xFF01..=0xFF60 | 0x20000..=0x2FA1F | 0x30000..=0x323AF)
}

// Advances from the system typeface's 15 pt text instance, U+0020 through U+007E,
// in units of 1/2048 em, including its nominal-size tracking (SFNS hmtx/trak).
const REGULAR_15: [u16; 95] = [
    544, 605, 946, 1258, 1258, 1863, 1425, 576, 750, 750, 934, 1258, 576, 934, 576, 592, 1258, 918,
    1204, 1252, 1286, 1234, 1272, 1134, 1276, 1272, 576, 576, 1258, 1258, 1258, 1018, 1848, 1348,
    1314, 1434, 1456, 1188, 1140, 1497, 1488, 516, 1070, 1317, 1131, 1758, 1488, 1548, 1269, 1548,
    1306, 1273, 1266, 1478, 1348, 1950, 1358, 1310, 1323, 750, 592, 750, 1258, 1163, 992, 1098,
    1226, 1114, 1226, 1138, 709, 1216, 1173, 474, 473, 1080, 486, 1750, 1163, 1178, 1218, 1216,
    748, 1040, 712, 1163, 1078, 1554, 1042, 1080, 1072, 750, 498, 750, 1258,
];
const SEMIBOLD_15: [u16; 95] = [
    512, 667, 1071, 1315, 1315, 2014, 1470, 645, 814, 814, 951, 1315, 645, 951, 645, 633, 1333,
    983, 1258, 1309, 1345, 1296, 1336, 1182, 1351, 1336, 645, 645, 1315, 1315, 1315, 1079, 1860,
    1428, 1363, 1469, 1484, 1224, 1174, 1516, 1544, 585, 1156, 1386, 1168, 1802, 1523, 1568, 1321,
    1568, 1362, 1325, 1302, 1509, 1413, 2007, 1427, 1382, 1342, 814, 633, 814, 1315, 1223, 992,
    1150, 1277, 1152, 1277, 1178, 772, 1265, 1233, 529, 528, 1160, 543, 1835, 1223, 1217, 1268,
    1268, 822, 1099, 779, 1223, 1134, 1653, 1119, 1154, 1109, 814, 553, 814, 1315,
];

// 12 pt medium is the system face used by the native relationship label.
const MEDIUM_12: [u16; 95] = [
    560, 668, 1040, 1318, 1318, 1970, 1480, 643, 814, 814, 975, 1318, 643, 975, 643, 644, 1327,
    983, 1263, 1313, 1348, 1297, 1336, 1190, 1346, 1336, 643, 643, 1318, 1318, 1318, 1080, 1886,
    1420, 1371, 1483, 1502, 1238, 1189, 1538, 1548, 583, 1145, 1384, 1181, 1812, 1538, 1590, 1327,
    1590, 1366, 1331, 1316, 1526, 1412, 2010, 1425, 1378, 1365, 814, 644, 814, 1318, 1225, 1024,
    1156, 1283, 1165, 1283, 1190, 773, 1273, 1235, 533, 533, 1152, 547, 1824, 1225, 1230, 1275,
    1274, 817, 1101, 778, 1225, 1138, 1636, 1112, 1149, 1123, 814, 558, 814, 1318,
];

fn line_advance(line: &str, size: f64, han_scale: Option<f64>, ascii: Option<&[u16; 95]>) -> f64 {
    line.trim_end_matches('\r')
        .chars()
        .map(|c| {
            if fullwidth(c) {
                han_scale.unwrap_or(1.)
            } else if let (Some(metrics), ' '..='~') = (ascii, c) {
                f64::from(metrics[c as usize - 32]) / 2048.
            } else {
                approximate_advance(c)
            }
        })
        .sum::<f64>()
        * size
}

pub(super) fn relationship_label_size(title: &str) -> Option<(f64, f64)> {
    if title.is_empty() {
        return None;
    }
    let mut width = 0f64;
    let mut height = 0.;
    let han = system_han_scale(12.);
    // SFNS hhea ascender 1980, descender -432, leading 0, UPEM 2048.
    let line_height = ((1980.0_f64 + 432.) * 12. / 2048.).ceil();
    for line in title.split('\n') {
        width = width.max(line_advance(line, 12., han, Some(&MEDIUM_12)));
        height += line_height;
    }
    Some((width, height))
}

fn ascii_metrics(topic: &Topic, depth: usize, central: bool) -> Option<&'static [u16; 95]> {
    let weight = topic
        .style
        .font_weight
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match weight.as_str() {
        "normal" | "regular" => Some(&REGULAR_15),
        "semibold" => Some(&SEMIBOLD_15),
        "" => match topic.style.bold {
            Some(true) => None,
            Some(false) => Some(&REGULAR_15),
            None if central => None,
            None if depth == 1 => Some(&SEMIBOLD_15),
            None => Some(&REGULAR_15),
        },
        _ => None,
    }
}

// CoreText scales the system Han fallback with the optical size of the surrounding text.
fn system_han_scale(size: f64) -> Option<f64> {
    const METRICS: [(f64, f64); 13] = [
        (8., 7.953),
        (12., 11.918),
        (15., 14.883),
        (18., 17.842),
        (19., 18.834),
        (20., 19.154),
        (21., 20.053),
        (22., 20.945),
        (24., 22.850),
        (28., 26.658),
        (32., 30.346),
        (48., 45.293),
        (144., 135.880),
    ];
    for pair in METRICS.windows(2) {
        let [(low, lo), (high, hi)] = [pair[0], pair[1]];
        if size <= high {
            let advance = lo + (hi - lo) * (size - low) / (high - low);
            return Some(advance / size);
        }
    }
    None
}

pub(super) fn measure(
    topic: &Topic,
    title: &str,
    central: bool,
    depth: usize,
    image: Option<TopicImage>,
    sheet_font: Option<&str>,
) -> (Rect, f64, Option<f64>) {
    let font = topic
        .style
        .font_size
        .filter(|s| s.is_finite())
        .unwrap_or(if central { 22.0 } else { 15.0 })
        .clamp(8.0, 144.0);
    let system_font = topic
        .style
        .font_name
        .as_deref()
        .or(sheet_font)
        .is_none_or(|s| s.trim().is_empty());
    let han_scale = system_font.then(|| system_han_scale(font)).flatten();
    let title_width_scale = han_scale.filter(|_| {
        title.chars().any(fullwidth)
            && title
                .chars()
                .all(|c| fullwidth(c) || c == '\n' || c == '\r')
    });
    let ascii = if system_font && font == 15. && topic.style.italic != Some(true) {
        ascii_metrics(topic, depth, central)
    } else {
        None
    };
    let fixed = topic
        .style
        .fixed_width
        .filter(|w| w.is_finite() && *w > 0.0)
        .map(|w| w.clamp(48.0, 1200.0));
    let pad_x = if central { 24.0 } else { 15.0 };
    let pad_y = if central { 14.0 } else { 9.0 };
    let has_attachment = ["attachmentName", "attachmentResource"].iter().any(|key| {
        topic
            .native_fields
            .get(*key)
            .and_then(|value| value.as_str())
            .is_some_and(|name| !name.trim().is_empty())
    });
    let details = (!topic.notes.is_empty()) as usize
        + topic
            .link
            .as_deref()
            .is_some_and(|link| !link.trim().is_empty()) as usize
        + has_attachment as usize;
    let has_sticker = topic
        .sticker
        .as_deref()
        .is_some_and(|sticker| !sticker.trim().is_empty());
    let marker_width = (topic.markers.len().min(8) * 16) as f64;
    let non_marker_width = if details > 0 {
        (details * 16 + 2) as f64
    } else {
        0.0
    } + if topic.task.is_some() { 18.0 } else { 0.0 }
        + if has_sticker { 38.0 } else { 0.0 };
    let mut stacked_markers = 0.0;
    let mut assets = non_marker_width + marker_width;
    let limit = if let Some(w) = fixed {
        let inner = if let Some(media) = image.filter(|i| i.horizontal()) {
            w - pad_x - 8.0 - media.width - 8.0
        } else {
            w - 2.0 * pad_x
        };
        let remaining = (inner - non_marker_width).max(24.0);
        if marker_width > 0.0 && remaining - marker_width < 72.0 {
            let per_row = ((remaining + 2.0) / 15.0).floor().max(1.0) as usize;
            stacked_markers = topic.markers.len().min(8).div_ceil(per_row) as f64 * 16.0 + 2.0;
            assets = non_marker_width;
            remaining
        } else {
            (remaining - marker_width).max(24.0)
        }
    } else {
        (font * 14.5).max(if central { 320.0 } else { 260.0 })
    };
    let mut widest: f64 = 0.0;
    let mut count = 0;
    for line in title.split('\n') {
        let raw = line_advance(line, font, han_scale, ascii);
        let lines = (raw / limit).ceil().max(1.0) as usize;
        let balanced = fixed.is_none() && (2..=4).contains(&lines) && raw % limit < limit * 0.55;
        let width = if balanced {
            (raw / lines as f64).max(limit * 0.82)
        } else {
            raw.min(limit)
        };
        widest = widest.max(width);
        count += lines;
    }
    // Native labels occupy a separate row. Only the title and inline accessories
    // participate in the column width. Round before adding the 6 pt safety buffer.
    let title_width = if title.is_empty() {
        0.
    } else {
        widest.ceil() + 6.
    };
    let mut content_width = title_width + assets;
    let pure_image_node = title.is_empty()
        && image.is_some()
        && !has_sticker
        && topic.task.is_none()
        && details == 0
        && marker_width == 0.0;
    let measured_title_height = if pure_image_node {
        0.0
    } else {
        font * 1.32 * count.min(8) as f64 + if count > 8 { 18.0 } else { 0.0 }
    };
    let mut content_height =
        (measured_title_height + stacked_markers).max(if has_sticker { 36.0 } else { 0.0 })
            + if topic.labels.is_empty() { 0.0 } else { 19.0 }
            + if topic.equation.as_ref().is_some_and(|s| !s.is_empty()) {
                font + 8.0
            } else {
                0.0
            }
            + if topic.task.as_ref().is_some_and(|t| {
                t.progress > 0 || t.start.is_some() || t.due.is_some() || !t.assignee.is_empty()
            }) {
                18.0
            } else {
                0.0
            };
    if let Some(media) = image {
        if media.horizontal() {
            content_width += media.width + 8.0;
            content_height = content_height.max(media.height);
        } else {
            content_width = content_width.max(media.width);
            content_height += media.height + if content_height > 0.0 { 8.0 } else { 0.0 };
        }
    }
    let width =
        fixed.unwrap_or((content_width + 2.0 * pad_x).max(if central { 144.0 } else { 82.0 }));
    let h = content_height + 2.0 * pad_y;
    (
        Rect::centered(
            width.ceil(),
            h.max(if central { 54.0 } else { 34.0 }).ceil(),
        ),
        font,
        title_width_scale,
    )
}

/// Reuse the portable system-face metrics without involving platform font APIs.
/// The 15 pt ASCII table is scaled to 11 pt; complex host shaping is not modeled.
pub(super) fn callout_character_width(c: char) -> f64 {
    let mut encoded = [0; 4];
    let text = c.encode_utf8(&mut encoded);
    line_advance(text, 11., system_han_scale(11.), Some(&REGULAR_15))
}

