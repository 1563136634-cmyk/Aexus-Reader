use super::*;

#[derive(Clone)]
pub(super) struct NodeSource {
    pub(super) title: String,
    pub(super) body: String,
    pub(super) comments: Vec<String>,
    pub(super) excerpt: Option<String>,
    pub(super) merged: Vec<String>,
    doc: Option<String>,
    page: Option<i32>,
    rect: Option<Value>,
    image: Option<String>,
    pub(super) tags: Vec<String>,
    pub(super) color: i32,
}

impl From<MindMapNode> for NodeSource {
    fn from(n: MindMapNode) -> Self {
        Self {
            title: n.title,
            body: n.body_text,
            comments: n.comments.into_iter().map(|c| c.content).collect(),
            excerpt: n.excerpt_id,
            merged: n.merged_excerpt_ids,
            doc: n.document_id,
            page: n.page_index,
            rect: n.highlight_rect.map(|r| json!(r)),
            image: n.image_path,
            tags: n.tags,
            color: n.color_index,
        }
    }
}

pub(super) struct Sources {
    pub(super) aliases: HashMap<String, String>,
    pub(super) parents: HashMap<String, Vec<String>>,
    pub(super) nodes: HashMap<String, NodeSource>,
    pub(super) excerpts: HashMap<String, Excerpt>,
}

impl Sources {
    pub(super) fn load(tx: &Connection, sid: &str) -> Result<Self> {
        let excerpts: HashMap<String, Excerpt> = crate::db::query_payloads::<Excerpt>(
            tx,
            "SELECT payload_json FROM excerpts WHERE study_set_id=?1",
            [sid],
        )?
        .into_iter()
        .map(|e| (e.id.clone(), e))
        .collect();
        let stored = crate::db::read_workbook(tx, sid)?;
        let mut nodes = HashMap::new();
        let mut aliases = HashMap::new();
        let mut parents: HashMap<String, Vec<String>> = HashMap::new();
        if let Some((_, book)) = stored {
            // A stored workbook is authoritative: deleted topics must not reappear from
            // their legacy migration rows. Keep original IDs as aliases for native cards.
            for sheet in &book.sheets {
                let mut stack = vec![&sheet.root];
                stack.extend(&sheet.floating);
                while let Some(t) = stack.pop() {
                    let details = t
                        .extras
                        .get("aexus.margin.nodeDetails")
                        .and_then(|v| serde_json::from_value::<MindMapNode>(v.clone()).ok());
                    let mut node = details.map(NodeSource::from).unwrap_or_else(|| NodeSource {
                        title: String::new(),
                        body: String::new(),
                        comments: vec![],
                        excerpt: None,
                        merged: vec![],
                        doc: None,
                        page: None,
                        rect: None,
                        image: None,
                        tags: vec![],
                        color: 2,
                    });
                    let original_notes = merged_lines(
                        std::iter::once(node.body.as_str())
                            .chain(node.comments.iter().map(String::as_str)),
                    );
                    if t.notes.trim() != original_notes.trim() {
                        node.body = t.notes.clone();
                        node.comments.clear();
                    }
                    node.title = t.title.clone();
                    node.tags = t.labels.clone();
                    node.excerpt = t.excerpt_id().map(str::to_owned);
                    node.doc = t.document_id().map(str::to_owned).or(node.doc);
                    node.page = t.page_index().or(node.page);
                    node.color = t.color_index().unwrap_or(node.color);
                    for id in crate::db::review_sync::node_source_ids(t) {
                        if node.excerpt.is_none() {
                            node.excerpt = Some(id.to_owned());
                        } else if node.excerpt.as_deref() != Some(id)
                            && !node.merged.iter().any(|v| v == id)
                        {
                            node.merged.push(id.to_owned());
                        }
                    }
                    for alias in t.foreign_id.iter().map(String::as_str).chain(
                        t.extras
                            .get("aexus.margin.legacyNodeID")
                            .and_then(Value::as_str),
                    ).chain(
                        t.extras
                            .get("aexusMergedTopics")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .flat_map(|item| {
                                [
                                    item.get("id").and_then(Value::as_str),
                                    item.get("foreignID").and_then(Value::as_str),
                                    item.get("extras")
                                        .and_then(|e| e.get("aexus.margin.legacyNodeID"))
                                        .and_then(Value::as_str),
                                ]
                                .into_iter()
                                .flatten()
                            }),
                    ) {
                        if alias != t.id {
                            aliases.insert(alias.to_owned(), t.id.clone());
                        }
                    }
                    for child in &t.children {
                        parents
                            .entry(child.id.clone())
                            .or_default()
                            .push(t.id.clone());
                    }
                    if let Some(owner) = t
                        .extras
                        .get("aexus.margin.nodeDetails")
                        .and_then(|v| v["childMindMapOwnerID"].as_str())
                    {
                        parents
                            .entry(t.id.clone())
                            .or_default()
                            .push(owner.to_owned());
                    }
                    nodes.insert(t.id.clone(), node);
                    stack.extend(&t.children);
                }
            }
        } else {
            for n in crate::db::query_payloads::<MindMapNode>(
                tx,
                "SELECT payload_json FROM mindmap_nodes WHERE study_set_id=?1",
                [sid],
            )? {
                parents.insert(
                    n.id.clone(),
                    n.parent_id
                        .iter()
                        .chain(n.child_mind_map_owner_id.iter())
                        .cloned()
                        .collect(),
                );
                nodes.insert(n.id.clone(), n.into());
            }
        }
        // Older imports may keep only the reciprocal excerpt -> topic pointer.
        let mut linked = excerpts.values().collect::<Vec<&Excerpt>>();
        linked.sort_by(|a, b| a.created_at.total_cmp(&b.created_at).then(a.id.cmp(&b.id)));
        for e in linked {
            let Some(id) = e.linked_node_id.as_ref() else {
                continue;
            };
            if let Some(node) = nodes.get_mut(aliases.get(id).unwrap_or(id)) {
                if node.excerpt.is_none() {
                    node.excerpt = Some(e.id.clone());
                } else if node.excerpt.as_ref() != Some(&e.id) && !node.merged.contains(&e.id) {
                    node.merged.push(e.id.clone());
                }
            }
        }
        for (alias, id) in &aliases {
            if let Some(n) = nodes.get(id).cloned() {
                nodes.entry(alias.clone()).or_insert(n);
            }
        }
        Ok(Self {
            nodes,
            excerpts,
            parents,
            aliases,
        })
    }

    pub(super) fn derive(&self, card: &Flashcard) -> Result<Option<Flashcard>> {
        let mut updated = card.clone();
        let q = if let Some(id) = &card.source_node_id {
            let Some(node) = self.nodes.get(id) else {
                return Ok(None);
            };
            let ex = node.excerpt.as_ref().and_then(|e| self.excerpts.get(e));
            let mut parts = vec![];
            let markup = ex.map(Excerpt::effective_cloze_markup).unwrap_or_default();
            let plain = ex.map(|e| e.text.trim()).unwrap_or("");
            let body = node.body.trim();
            let prefer = !markup.is_empty()
                && (body == plain
                    || (markup.contains("{{")
                        && !body.contains("{{")
                        && (node.merged.is_empty() || plain.contains(body))));
            if !prefer {
                parts.push(node.body.clone());
            }
            parts.push(markup);
            parts.extend(
                node.merged
                    .iter()
                    .filter_map(|id| self.excerpts.get(id))
                    .map(Excerpt::effective_cloze_markup),
            );
            let body = merged_lines(parts.iter().map(String::as_str));
            let comments: Vec<_> = node
                .comments
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect();
            let title = node.title.trim();
            if title.is_empty()
                && body.is_empty()
                && comments.is_empty()
                && node.image.is_none()
                && ex.and_then(|e| e.image_path.as_ref()).is_none()
            {
                return Ok(None);
            }
            updated.source_excerpt_id = node.excerpt.clone();
            updated.document_id = node
                .doc
                .clone()
                .or_else(|| ex.map(|e| e.document_id.clone()));
            updated.page_index = node
                .page
                .or_else(|| ex.map(|e| e.page_index))
                .and_then(|v| {
                    if v >= 0xffff {
                        let low = (i64::from(v) + 1) & 0xff;
                        (low > 0).then_some(low as i32 - 1)
                    } else {
                        (0..10000).contains(&v).then_some(v)
                    }
                });
            let rect = node
                .rect
                .clone()
                .or_else(|| ex.and_then(|e| e.rects.first()).map(|r| json!(r)));
            updated.highlight_rect = rect.map(serde_json::from_value).transpose()?;
            updated.image_path = node
                .image
                .clone()
                .or_else(|| ex.and_then(|e| e.image_path.clone()));
            let mut seen = HashSet::new();
            updated.tags = node
                .tags
                .iter()
                .chain(ex.into_iter().flat_map(|e| &e.tags))
                .filter(|tag| seen.insert(tag.as_str()))
                .cloned()
                .collect();
            updated.color_index = node.color;
            node_question(title, &body, &comments, card.question_mode)
        } else if let Some(id) = &card.source_excerpt_id {
            let Some(e) = self.excerpts.get(id) else {
                return Ok(None);
            };
            let markup = e.effective_cloze_markup();
            let text = if markup.trim().is_empty() {
                e.ocr_text.as_deref().unwrap_or("").trim()
            } else {
                markup.trim()
            };
            if text.is_empty() && e.image_path.is_none() {
                return Ok(None);
            }
            updated.document_id = Some(e.document_id.clone());
            updated.page_index = Some(e.page_index);
            updated.highlight_rect = e
                .rects
                .first()
                .map(|r| serde_json::from_value(json!(r)))
                .transpose()?;
            updated.image_path = e.image_path.clone();
            updated.tags = e.tags.clone();
            updated.color_index = e.color_index;
            let comment = e.comment_text.as_deref().unwrap_or("").trim();
            if has_cloze_markup(text) {
                let plain = cloze_text(text, ClozeText::Plain);
                let masked = cloze_text(text, ClozeText::Mask);
                Question::cloze(shorten(&masked, 32), text, plain)
            } else if card.question_mode == Mode::ExcerptToComment && !comment.is_empty() {
                Question::plain(Mode::ExcerptToComment, headline(text), text, comment)
            } else {
                let auto = if e.is_emphasis
                    && card.question_mode != Mode::FrontBack
                    && text.chars().count() > 12
                {
                    smart_cloze(text)
                } else {
                    String::new()
                };
                if has_cloze_markup(&auto) {
                    Question::cloze(shorten(text, 32), &auto, text.into())
                } else {
                    let title = headline(text);
                    let back = if text.is_empty() {
                        format!("参见截图摘录 (P.{})", i64::from(e.page_index.max(0)) + 1)
                    } else {
                        text.to_owned()
                    };
                    Question::plain(Mode::FrontBack, title.clone(), &title, &back)
                }
            }
        } else {
            return Ok(None);
        };
        if !card.is_question_manually_edited.unwrap_or(false) {
            updated.question_mode = q.mode;
            updated.front_title = q.title;
            updated.front_prompt = q.prompt;
            updated.cloze_markup = q.cloze;
        }
        if !card.is_answer_manually_edited.unwrap_or(false) {
            updated.back_content = q.back;
        }
        Ok(Some(updated))
    }
}
