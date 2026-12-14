//! A single projection lifetime spans rich cards, colors and native relationships.
use super::excerpt_comments::{path_to, row_id};
use super::StudyHistoryError;
use crate::models::now_millis;
use aexus_mind::{Sheet, Topic, Workbook};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

const DETAILS: &str = "aexus.margin.nodeDetails";
const CHILD_MAP: &str = "aexus.margin.childMapID";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum WriteMode {
    Ordinary,
    Review,
    Recorded,
}

pub(super) struct NodeProjection<'a> {
    pub conn: &'a Connection,
    pub study: &'a str,
    pub mode: WriteMode,
    created: HashSet<String>,
    root_order: HashMap<String, usize>,
    owners: HashSet<String>,
}

fn conflict(id: &str) -> anyhow::Error {
    StudyHistoryError::RowConflict {
        table: "mindmap_nodes".into(), key: json!({"id": id}).to_string(),
    }.into()
}

impl<'a> NodeProjection<'a> {
    pub fn new(conn: &'a Connection, study: &'a str, mode: WriteMode) -> Self {
        Self {
            conn, study, mode, created: HashSet::new(),
            root_order: HashMap::new(), owners: HashSet::new(),
        }
    }

    // Native order numbers the root and floating forest across all sheets.
    pub fn index_forest(&mut self, book: &Workbook) {
        if self.mode != WriteMode::Recorded { return; }
        for sheet in &book.sheets {
            if let Some(owner) = sheet.extras.get(CHILD_MAP).and_then(Value::as_str) {
                self.owners.insert(owner.to_owned());
            }
            for root in std::iter::once(&sheet.root).chain(&sheet.floating) {
                self.root_order.insert(root.id.clone(), self.root_order.len());
            }
        }
    }

    pub fn path(&mut self, sheet: &Sheet, topic: &Topic) -> Result<Value> {
        let owner = sheet.extras.get(CHILD_MAP).and_then(Value::as_str);
        let mut parent = None;
        let mut result = None;
        for (ancestor, order) in path_to(sheet, &topic.id)? {
            result = Some(self.node(ancestor, parent, owner, order, now_millis())?);
            parent = Some(row_id(ancestor));
        }
        result.context("原生节点路径为空")
    }

    pub fn node(
        &mut self, topic: &Topic, parent: Option<&str>, owner: Option<&str>, order: usize, time: f64,
    ) -> Result<Value> {
        let (conn, study, id) = (self.conn, self.study, row_id(topic));
        let existing: Option<(String, String)> = conn.query_row(
            "SELECT study_set_id,payload_json FROM mindmap_nodes WHERE id=?",
            [id], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        if let Some((scope, raw)) = existing {
            let row: Value = serde_json::from_str(&raw)?;
            if self.mode == WriteMode::Recorded {
                ensure!(scope == study && row["id"].as_str() == Some(id)
                    && row["studySetID"].as_str() == Some(study)
                    && row["childMindMapOwnerID"] == json!(owner), conflict(id));
            }
            ensure!(scope == study, "node belongs to another study set");
            return Ok(row);
        }
        let order = self.root_order.get(&topic.id).copied().unwrap_or(order);
        let pos = topic.position.as_ref();
        let x = pos.map_or(if parent.is_none() { 80. } else { 370. }, |p| p.x);
        let y = pos.map_or(140. + 116. * order as f64, |p| p.y);
        let mut row = json!({
            "parentID":parent, "childMindMapOwnerID":owner, "hasChildMindMap":self.owners.contains(id),
            "title":topic.title, "bodyText":topic.notes, "excerptID":topic.excerpt_id(), "mergedExcerptIDs":[],
            "documentID":topic.document_id(), "pageIndex":topic.page_index(), "comments":[], "tags":topic.labels,
            "colorIndex":topic.color_index().unwrap_or(0), "x":x, "y":y, "width":236.0, "height":92.0,
            "isCollapsed":topic.collapsed, "sortOrder":order, "linkedNodeIDs":[], "createdAt":time, "updatedAt":time
        });
        if let Some(details) = topic.extras.get(DETAILS).and_then(Value::as_object) {
            let fields = row.as_object_mut().context("节点字段无效")?;
            for (key, value) in details {
                if self.mode == WriteMode::Recorded && matches!(key.as_str(),
                    "parentID" | "childMindMapOwnerID" | "hasChildMindMap" | "sortOrder" | "linkedNodeIDs"
                    | "createdAt" | "updatedAt" | "aexus.margin.richCardCreated")
                {
                    continue;
                }
                fields.insert(key.clone(), value.clone());
            }
        }
        row["id"] = json!(id);
        row["studySetID"] = json!(study);
        conn.execute(
            "INSERT INTO mindmap_nodes(id,study_set_id,parent_id,sort_order,x,y,width,height,updated_at,payload_json)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![id, study, row["parentID"].as_str(), row["sortOrder"].as_i64().unwrap_or(order as i64),
                row["x"].as_f64().unwrap_or(x), row["y"].as_f64().unwrap_or(y),
                row["width"].as_f64().unwrap_or(236.), row["height"].as_f64().unwrap_or(92.),
                time, serde_json::to_string(&row)?],
        )?;
        if self.mode == WriteMode::Recorded || self.mode == WriteMode::Ordinary {
            self.created.insert(id.to_owned());
        }
        Ok(row)
    }

    fn read(&self, id: &str) -> Result<Value> {
        let raw: String = self.conn.prepare_cached(
            "SELECT payload_json FROM mindmap_nodes WHERE study_set_id=?1 AND id=?2",
        )?.query_row([self.study, id], |row| row.get(0)).optional()?.ok_or_else(|| conflict(id))?;
        let row: Value = serde_json::from_str(&raw)?;
        ensure!(row["id"].as_str() == Some(id) && row["studySetID"].as_str() == Some(self.study),
            conflict(id));
        Ok(row)
    }

    fn validate_owner(&self, id: &str) -> Result<()> {
        let mut next = Some(id.to_owned());
        let mut seen = HashSet::new();
        while let Some(owner) = next {
            ensure!(!owner.is_empty() && seen.insert(owner.clone()), conflict(&owner));
            let row = self.read(&owner)?;
            next = match &row["childMindMapOwnerID"] {
                Value::Null => None,
                Value::String(parent) => Some(parent.clone()),
                _ => return Err(conflict(&owner)),
            };
        }
        Ok(())
    }

    /// Link mirroring is last to update adjacency and clocks. Refresh only rows
    /// created here; an existing card can intentionally retain an older read base.
    pub fn finish(self, book: &mut Cow<'_, Workbook>) -> Result<()> {
        if self.created.is_empty() { return Ok(()); }
        for sheet in &mut book.to_mut().sheets {
            let mut checked_owner = false;
            let mut pending = vec![&mut sheet.root];
            pending.extend(&mut sheet.floating);
            while let Some(topic) = pending.pop() {
                let id = row_id(topic);
                if self.created.contains(id) {
                    if !checked_owner && self.mode == WriteMode::Recorded {
                        if let Some(owner) = sheet.extras.get(CHILD_MAP).and_then(Value::as_str) {
                            self.validate_owner(owner)?;
                        }
                        checked_owner = true;
                    }
                    if topic.extras.contains_key(DETAILS) {
                        let mut actual = self.read(id)?;
                        // Ownership is private to the SQL mirror, not a portable permission.
                        if let Some(row) = actual.as_object_mut() {
                            row.remove("aexus.margin.richCardCreated");
                        }
                        topic.extras.insert(DETAILS.into(), actual);
                    }
                }
                pending.extend(&mut topic.children);
            }
        }
        Ok(())
    }
}
