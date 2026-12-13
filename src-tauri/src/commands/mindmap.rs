use super::{blocking, db_work, map_err, AppState, CmdResult};
use tauri::State;
use aexus_mind::{
    compute_sheet_layout_for_surface, parse_live_code, serialize_live_code, LiveCodeFormat,
    LiveCodeResult, Sheet, SheetLayout, Skeleton, Topic, Workbook,
    LIVE_CODE_TEMPLATES, MIND_MAP_THEMES,
};
use base64::Engine as _;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::OnceLock;

#[tauri::command]
pub async fn encode_mindmap_file(workbook: Workbook, sheet_id: String, format: String, dark_mode: bool) -> CmdResult<String> {
    blocking(move || {
        let sheet = workbook.sheets.iter().find(|s| s.id == sheet_id).ok_or("找不到工作表")?;
        match format.as_str() {
            "svg" => Ok(aexus_mind::export_workbook_sheet_svg(&workbook, sheet, &aexus_mind::SvgExportOptions { dark_mode, ..Default::default() })),
            "xmind" => Ok(base64::engine::general_purpose::STANDARD.encode(aexus_mind::write_xmind_bytes(&workbook).map_err(map_err)?)),
            _ => Err("不支持的脑图文件格式".into()),
        }
    }).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbookEnvelope {
    pub revision: i64,
    pub workbook: Workbook,
}

#[cfg(test)]
fn same_node_id(candidate: &str, query: &str) -> bool {
    candidate == query || (query.len() == 36 && candidate.eq_ignore_ascii_case(query)
        && uuid::Uuid::parse_str(query).is_ok())
}

#[cfg(test)]
fn matches_topic(topic: &Topic, query: &str) -> bool {
    [
        Some(topic.id.as_str()),
        topic.foreign_id.as_deref(),
        topic.extras.get("aexus.margin.legacyNodeID").and_then(serde_json::Value::as_str),
        topic.extras.get("aexusLegacyNodeID").and_then(serde_json::Value::as_str),
    ].into_iter().flatten().any(|id| same_node_id(id, query))
}

// Only the owner ID crosses IPC. Keep the library's candidate order and the
// previous preference for an existing card over a matching workbook topic.
#[tauri::command]
pub async fn resolve_card_owner(
    state: State<'_, AppState>,
    candidates: Vec<String>,
    document_id: Option<String>,
    node_id: String,
) -> CmdResult<Option<String>> {
    db_work(state, move |db| {
        db.resolve_card_owner(&candidates, document_id.as_deref(), &node_id).map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn get_study_workbook(state: State<'_, AppState>, study_set_id: String) -> CmdResult<WorkbookEnvelope> {
    db_work(state, move |db| {
        let (revision, workbook) = db.load_or_create_workbook(&study_set_id).map_err(map_err)?;
        Ok(WorkbookEnvelope { revision, workbook })
    }).await
}

#[tauri::command]
pub async fn save_study_workbook(
    state: State<'_, AppState>,
    study_set_id: String,
    workbook: Workbook,
    expected_revision: Option<i64>,
) -> CmdResult<i64> {
    db_work(state, move |db| {
        db
            .save_study_workbook(&study_set_id, &workbook, expected_revision)
            .map_err(map_err)
    }).await
}

#[tauri::command]
pub async fn save_study_workbook_canonical(
    state: State<'_, AppState>,
    study_set_id: String,
    workbook: Workbook,
    expected_revision: Option<i64>,
) -> CmdResult<WorkbookEnvelope> {
    db_work(state, move |db| {
        let (revision, canonical) = db
            .save_study_workbook_canonical(&study_set_id, &workbook, expected_revision)
            .map_err(map_err)?;
        Ok(WorkbookEnvelope { revision, workbook: canonical })
    }).await
}

#[tauri::command]
pub async fn compute_mindmap_layout(
    sheet: Sheet,
    is_dark_host: bool,
    resources: Option<HashMap<String, String>>,
    host_paper: Option<String>,
    host_ink: Option<String>,
) -> CmdResult<SheetLayout> {
    blocking(move || {
        Ok(compute_sheet_layout_for_surface(
            &sheet,
            is_dark_host,
            resources.as_ref(),
            host_paper.as_deref(),
            host_ink.as_deref(),
        ))
    }).await
}

#[tauri::command]
pub async fn serialize_mindmap_code(sheet: Sheet, format: LiveCodeFormat) -> CmdResult<String> {
    blocking(move || Ok(serialize_live_code(&sheet, format))).await
}

#[tauri::command]
pub async fn parse_mindmap_code(
    code: String,
    format: LiveCodeFormat,
    base_sheet: Option<Sheet>,
) -> CmdResult<LiveCodeResult> {
    blocking(move || Ok(parse_live_code(&code, format, base_sheet.as_ref()))).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkeletonPreviewNode {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub depth: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkeletonPreviewEdge {
    pub kind: String,
    pub depth: usize,
    pub points: Vec<[f64; 2]>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkeletonPreview {
    pub key: Skeleton,
    pub min_x: f64,
    pub min_y: f64,
    pub width: f64,
    pub height: f64,
    pub nodes: Vec<SkeletonPreviewNode>,
    pub edges: Vec<SkeletonPreviewEdge>,
}

fn build_all_skeleton_previews() -> Vec<SkeletonPreview> {
    let branch_titles = ["Plan", "Explore", "Build", "Review"];
    let mut children = Vec::with_capacity(4);
    for (idx, title) in branch_titles.iter().enumerate() {
        let mut branch = Topic::new(*title);
        let leaf_count = if idx == 1 { 1 } else { 2 };
        for _ in 0..leaf_count {
            branch.children.push(Topic::new("Idea"));
        }
        children.push(branch);
    }
    let mut root = Topic::new("Map");
    root.children = children;

    Skeleton::ALL
        .iter()
        .copied()
        .map(|skeleton| {
            let mut sheet = Sheet::new("Preview", root.clone());
            sheet.skeleton = skeleton;
            sheet.options.compact = true;
            let layout = compute_sheet_layout_for_surface(&sheet, false, None, None, None);
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            let mut include_pt = |px: f64, py: f64| {
                if px.is_finite() && py.is_finite() {
                    min_x = min_x.min(px);
                    min_y = min_y.min(py);
                    max_x = max_x.max(px);
                    max_y = max_y.max(py);
                }
            };
            let mut depth_by_id = HashMap::with_capacity(layout.nodes.len());
            let mut nodes = Vec::with_capacity(layout.nodes.len());
            for n in &layout.nodes {
                depth_by_id.insert(n.id.as_str(), n.depth);
                include_pt(n.x, n.y);
                include_pt(n.x + n.width, n.y + n.height);
                nodes.push(SkeletonPreviewNode {
                    x: n.x,
                    y: n.y,
                    width: n.width,
                    height: n.height,
                    depth: n.depth,
                });
            }
            let mut edges = Vec::with_capacity(layout.edges.len());
            for e in &layout.edges {
                let mut pts = Vec::with_capacity(e.points.len());
                for p in &e.points {
                    include_pt(p.x, p.y);
                    pts.push([p.x, p.y]);
                }
                let depth = depth_by_id.get(e.to_id.as_str()).copied().unwrap_or(1);
                edges.push(SkeletonPreviewEdge {
                    kind: e.kind.clone(),
                    depth,
                    points: pts,
                });
            }
            if !min_x.is_finite() {
                min_x = 0.0;
                min_y = 0.0;
                max_x = 1.0;
                max_y = 1.0;
            }
            SkeletonPreview {
                key: skeleton,
                min_x,
                min_y,
                width: (max_x - min_x).max(1.0),
                height: (max_y - min_y).max(1.0),
                nodes,
                edges,
            }
        })
        .collect()
}

#[tauri::command]
pub async fn get_skeleton_previews() -> CmdResult<Vec<SkeletonPreview>> {
    static CACHE: OnceLock<Vec<SkeletonPreview>> = OnceLock::new();
    blocking(|| Ok(CACHE.get_or_init(build_all_skeleton_previews).clone())).await
}

#[tauri::command]
pub fn get_live_code_templates() -> CmdResult<serde_json::Value> {
    Ok(serde_json::json!({
        "templates": LIVE_CODE_TEMPLATES,
        "themes": MIND_MAP_THEMES
    }))
}

#[derive(Serialize)]
pub struct FileWorkbook {
    workbook: Workbook,
    revision: String,
}

#[tauri::command]
pub async fn open_workbook_file(path: String) -> CmdResult<FileWorkbook> {
    blocking(move || {
        let (workbook, revision) = aexus_core::exporters::open_workbook_file(std::path::Path::new(&path)).map_err(map_err)?;
        Ok(FileWorkbook { workbook, revision })
    }).await
}

#[tauri::command]
pub async fn save_workbook_file(path: String, workbook: Workbook, expected_revision: String) -> CmdResult<String> {
    blocking(move || aexus_core::exporters::save_workbook_file(std::path::Path::new(&path), &workbook, &expected_revision).map_err(map_err)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_lookup_folds_uuid_case_only() {
        let mut topic = Topic::new("Title");
        topic.foreign_id = Some("ForeignNode".into());
        topic.extras.insert("aexus.margin.legacyNodeID".into(), serde_json::json!("fedcbafe-0000-0000-0000-0123456789ab"));
        assert!(matches_topic(&topic, "FEDCBAFE-0000-0000-0000-0123456789AB"));
        assert!(matches_topic(&topic, "ForeignNode"));
        assert!(!matches_topic(&topic, "foreignnode"));
    }

    #[test]
    fn compact_layout_preserves_defaults_and_source_flags() {
        let compact: Sheet = serde_json::from_value(serde_json::json!({
            "id": "s", "root": { "id": "root", "title": "主题", "style": { "bold": false },
                "children": [{ "id": "child", "title": "文本", "notes": "one two", "extras": { "aexusExcerptID": "e" } }]
            }
        })).unwrap();
        let full: Sheet = serde_json::from_value(serde_json::to_value(&compact).unwrap()).unwrap();
        let layout = |sheet: &Sheet| compute_sheet_layout_for_surface(sheet, false, None, None, None);
        let small = layout(&compact);
        assert_eq!(small, layout(&full));
        assert!(!small.nodes[0].bold);
        assert!(small.nodes[1].has_source);
        assert_eq!(small.word_count, 4);
    }
}
