use super::*;
use aexus_mind::Topic;
use serde::Deserialize;
use serde_json::json;

const DETAILS: &str = "aexus.margin.nodeDetails";

#[derive(Clone, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Node {
    body_text: String,
    comments: Vec<Value>,
    #[serde(rename = "excerptID")]
    excerpt_id: Option<String>,
    #[serde(rename = "mergedExcerptIDs")]
    merged: Vec<String>,
    tags: Vec<String>,
    color_index: i32,
}

impl Node {
    fn from_topic(topic: &Topic) -> Result<Self> {
        let mut node: Self = match topic.extras.get(DETAILS) {
            Some(details) => serde_json::from_value(details.clone())?,
            None => Self { body_text: topic.notes.clone(), ..Self::default() },
        };
        if node.comments.is_empty() { node.body_text.clone_from(&topic.notes); }
        node.tags.clone_from(&topic.labels);
        if let Some(color) = topic.color_index() { node.color_index = color; }
        if let Some(id) = topic.excerpt_id() { node.excerpt_id = Some(id.to_owned()); }
        let links = ["aexus.margin.excerptIDs", "aexusMergedExcerptIDs", "mergedExcerptIDs", "aexusSources"]
            .iter().filter_map(|key| topic.extras.get(*key).and_then(Value::as_array)).flatten()
            .filter_map(|v| v.as_str().or_else(|| v["excerptID"].as_str()));
        for id in links {
            if node.excerpt_id.is_none() { node.excerpt_id = Some(id.to_owned()); }
            else if node.excerpt_id.as_deref() != Some(id) && !node.merged.iter().any(|value| value == id) {
                node.merged.push(id.to_owned());
            }
        }
        Ok(node)
    }

    fn notes(&self) -> String {
        crate::db::node_notes(&self.body_text, self.comments.iter()
            .filter_map(|c| Some((c["content"].as_str()?, c["kind"] == "latex"))))
    }

    fn patch_payload(&self, previous: &Self, row: &mut Value) {
        if self.body_text != previous.body_text { row["bodyText"] = json!(self.body_text); }
        if self.comments != previous.comments { row["comments"] = json!(self.comments); }
        if self.color_index != previous.color_index { row["colorIndex"] = json!(self.color_index); }
        if self.tags != previous.tags { row["tags"] = json!(self.tags); }
    }
}

enum NodeLocation {
    Workbook { revision: i64, book: Box<Workbook>, sheet: usize, topic_id: String },
    Native(Value),
}

impl NodeLocation {
    fn find(conn: &Connection, study: &str, id: &str) -> Result<Option<(Self, Node)>> {
        if let Some((revision, book)) = read_workbook(conn, study)? {
            let mut found = None;
            for (index, sheet) in book.sheets.iter().enumerate() {
                let mut stack = vec![&sheet.root];
                stack.extend(&sheet.floating);
                while let Some(topic) = stack.pop() {
                    if topic.id == id || excerpt_comments::row_id(topic) == id || topic.foreign_id.as_deref() == Some(id) {
                        if found.is_some() { return Ok(None); }
                        found = Some((index, topic.id.clone(), Node::from_topic(topic)?));
                    }
                    stack.extend(&topic.children);
                }
            }
            return Ok(found.map(|(sheet,topic_id,node)| {
                (Self::Workbook { revision, book: Box::new(book), sheet, topic_id }, node)
            }));
        }
        native_node(conn, study, id)?.map(|row| {
            let node = serde_json::from_value(row.clone())?;
            Ok((Self::Native(row), node))
        }).transpose()
    }

    fn save(self, conn: &Connection, study: &str, old: &Node, node: &Node) -> Result<()> {
        match self {
            Self::Workbook { revision, mut book, sheet, topic_id } => {
                let topic = book.sheets[sheet].find_mut(&topic_id).context("来源节点已不存在")?;
                if !topic.extras.contains_key(DETAILS) { mirror_plain_topic(conn, study, topic, old, node)?; }
                if node.body_text != old.body_text || node.comments != old.comments { topic.notes = node.notes(); }
                if node.tags != old.tags { topic.labels.clone_from(&node.tags); }
                if node.color_index != old.color_index {
                    topic.extras.insert("aexusColorIndex".into(), json!(node.color_index));
                    topic.style.fill = Some(crate::highlight_palette()[node.color_index as usize].card_header.to_owned());
                }
                if let Some(details) = topic.extras.get_mut(DETAILS) { node.patch_payload(old, details); }
                rows::write_review_workbook(conn, study, &book, revision)?;
            }
            Self::Native(row) => save_native(conn, study, row, old, node)?,
        }
        Ok(())
    }
}

fn native_node(conn: &Connection, study: &str, id: &str) -> Result<Option<Value>> {
    let row = conn.query_row("SELECT payload_json FROM mindmap_nodes WHERE study_set_id=? AND id=?",
        params![study,id], |r| r.get::<_,String>(0)).optional()?;
    row.map(|raw| serde_json::from_str(&raw)).transpose().map_err(Into::into)
}

fn save_native(conn: &Connection, study: &str, mut row: Value, old: &Node, node: &Node) -> Result<()> {
    node.patch_payload(old, &mut row);
    let time = now_millis().max(row["updatedAt"].as_f64().unwrap_or(0.) + 1.);
    row["updatedAt"] = json!(time);
    let id = row["id"].as_str().context("无效的来源节点 ID")?;
    ensure!(conn.execute("UPDATE mindmap_nodes SET payload_json=?,updated_at=? WHERE study_set_id=? AND id=?",
        params![row.to_string(),time,study,id])? == 1, "来源节点已发生变化");
    let text = format!("{} {}", row["title"].as_str().unwrap_or(""), node.notes());
    conn.execute("UPDATE aexus_fts SET body=?,tags=? WHERE entity_kind='mindMapNode' AND study_set_id=? AND entity_id=?",
        params![text,node.tags.join(" "),study,id])?;
    Ok(())
}

fn mirror_plain_topic(conn: &Connection, study: &str, topic: &Topic, old: &Node, new: &Node) -> Result<()> {
    let Some(row) = native_node(conn, study, excerpt_comments::row_id(topic))? else { return Ok(()); };
    let native: Node = serde_json::from_value(row.clone())?;
    let mut next = native.clone();
    if old.body_text != new.body_text && native.comments.is_empty() && native.merged.is_empty()
        && source_text(&native.body_text) == source_text(&old.body_text) {
        next.body_text.clone_from(&new.body_text);
    }
    if old.tags != new.tags && native.tags == old.tags { next.tags.clone_from(&new.tags); }
    if old.color_index != new.color_index && native.color_index == old.color_index { next.color_index = new.color_index; }
    if next != native { save_native(conn, study, row, &native, &next)?; }
    Ok(())
}

fn excerpt(conn: &Connection, study: &str, id: &str) -> Result<Option<Excerpt>> {
    let raw = conn.query_row("SELECT payload_json FROM excerpts WHERE study_set_id=? AND id=?",
        params![study,id], |r| r.get::<_,String>(0)).optional()?;
    raw.map(|s| serde_json::from_str(&s)).transpose().map_err(Into::into)
}

fn source_text(text: &str) -> String { normalized(&review_deck::plain_cloze_text(text)) }

fn excerpt_text(ex: &Excerpt) -> String {
    source_text(if ex.text.trim().is_empty() { ex.ocr_text.as_deref().unwrap_or("") } else { &ex.text })
}

struct Edit<'a> { old: &'a Flashcard, new: &'a Flashcard, back: bool, previous: String }

impl Edit<'_> {
    // Change each source metadata field only while it still agrees with the card that was opened.
    fn metadata(&self, color: &mut i32, tags: &mut Vec<String>) -> bool {
        let change_color = self.old.color_index != self.new.color_index && *color == self.old.color_index;
        let change_tags = self.old.tags != self.new.tags && *tags == self.old.tags;
        if change_color { *color = self.new.color_index; }
        if change_tags { tags.clone_from(&self.new.tags); }
        change_color || change_tags
    }

    fn node(&self, node: &mut Node, primary: Option<&Excerpt>) -> (bool, bool) {
        let single = node.comments.is_empty() && node.merged.is_empty();
        let linked_text = single && primary.is_some_and(|ex| {
            if node.excerpt_id.as_deref() != Some(ex.id.as_str()) { return false; }
            let body = source_text(&node.body_text);
            let text = excerpt_text(ex);
            (body.is_empty() || body == text) && self.previous == text
        });
        let mut back_written = false;
        if self.back {
            if self.old.question_mode == FlashcardQuestionMode::ExcerptToComment && node.comments.len() == 1 {
                let comment = &mut node.comments[0];
                if !matches!(comment["kind"].as_str(), Some("image" | "drawing"))
                    && comment["content"].as_str().is_some_and(|t| source_text(t) == self.previous) {
                    comment["content"] = json!(self.new.back_content);
                    back_written = true;
                }
            } else if single && (self.previous == source_text(&node.body_text) || linked_text) {
                node.body_text.clone_from(&self.new.back_content);
                back_written = true;
            }
        }
        self.metadata(&mut node.color_index, &mut node.tags);
        (linked_text, back_written)
    }

    fn excerpt(&self, conn: &Connection, mut ex: Excerpt, primary: bool, linked_text: bool) -> Result<bool> {
        let mut changed = self.metadata(&mut ex.color_index, &mut ex.tags);
        let mut back_written = false;
        if self.back && primary {
            if self.old.source_node_id.is_none() && self.old.question_mode == FlashcardQuestionMode::ExcerptToComment
                && self.previous == source_text(ex.comment_text.as_deref().unwrap_or("")) {
                ex.comment_text = Some(self.new.back_content.clone());
                changed = true;
                back_written = true;
            } else if linked_text && self.old.question_mode != FlashcardQuestionMode::ExcerptToComment
                && self.previous == excerpt_text(&ex) {
                ex.text.clone_from(&self.new.back_content);
                ex.cloze_spans.clear();
                changed = true;
                back_written = true;
            }
        }
        if changed {
            ex.updated_at = now_millis().max(ex.updated_at + 1.);
            write_excerpt(conn, &ex)?;
        }
        Ok(back_written)
    }
}

pub(super) fn sync(conn: &Connection, old: &Flashcard, new: &Flashcard) -> Result<bool> {
    let back = old.back_content != new.back_content && !review_deck::is_split_cloze_id(&old.id);
    let metadata = old.tags != new.tags || old.color_index != new.color_index;
    if !back && !metadata { return Ok(false); }
    let edit = Edit { old, new, back, previous: source_text(&old.back_content) };
    let source = old.source_node_id.as_deref().map(|id| NodeLocation::find(conn, &old.study_set_id, id)).transpose()?.flatten();
    let primary_id = old.source_excerpt_id.as_deref().or_else(|| source.as_ref().and_then(|(_, n)| n.excerpt_id.as_deref()));
    let primary = primary_id.map(|id| excerpt(conn, &old.study_set_id, id)).transpose()?.flatten();
    let mut linked_text = old.source_node_id.is_none();
    let mut back_written = false;
    if let Some((location, original)) = source {
        let mut node = original.clone();
        let (node_linked, node_back) = edit.node(&mut node, primary.as_ref());
        linked_text = node_linked;
        if node != original {
            location.save(conn, &old.study_set_id, &original, &node)?;
            back_written |= node_back;
        }
        if metadata {
            let mut seen = std::collections::HashSet::new();
            for id in &node.merged {
                if primary.as_ref().is_some_and(|ex| ex.id == *id) || !seen.insert(id) { continue; }
                if let Some(ex) = excerpt(conn, &old.study_set_id, id)? { edit.excerpt(conn, ex, false, false)?; }
            }
        }
    }
    if let Some(ex) = primary {
        back_written |= edit.excerpt(conn, ex, true, linked_text)?;
    }
    Ok(back_written)
}
