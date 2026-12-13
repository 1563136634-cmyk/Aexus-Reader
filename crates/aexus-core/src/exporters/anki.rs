use crate::db::AexusDatabase;
use aexus_review::apkg::{export_apkg_with_report, ApkgCardSource, ApkgExportOptions, ApkgReport};
use aexus_review::{Flashcard, ReviewLog};
use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

/// Collect the related records in one read transaction, then release SQLite before compressing.
pub fn export_study_apkg(db: &AexusDatabase, study_id: &str, out: &Path) -> Result<usize> {
    let bundle = capture_study(db, study_id)?;
    let cards: Vec<Flashcard> = serde_json::from_value(bundle["flashcards"].clone())?;
    let logs: Vec<ReviewLog> = serde_json::from_value(bundle["reviewLogs"].clone())?;
    export_snapshot_apkg(&db.storage_root(), &bundle, &cards, &logs, out)
}

fn capture_study(db: &AexusDatabase, study_id: &str) -> Result<Value> {
    db.with_conn(|conn| {
        let tx = conn.transaction()?;
        let title: String = tx.query_row("SELECT title FROM study_sets WHERE id=?1 AND is_trashed=0", [study_id], |r| r.get(0))
            .optional()?.context("找不到学习集")?;
        let mut bundle = json!({"studySet":{"id":study_id,"title":title}});
        for (key, sql) in [
            ("flashcards", "SELECT payload_json FROM flashcards WHERE study_set_id=?1 ORDER BY due_at,id"),
            ("reviewLogs", "SELECT payload_json FROM review_logs WHERE study_set_id=?1 ORDER BY reviewed_at,id"),
            ("excerpts", "SELECT payload_json FROM excerpts WHERE study_set_id=?1 ORDER BY created_at,id"),
            ("nodes", "SELECT payload_json FROM mindmap_nodes WHERE study_set_id=?1 ORDER BY sort_order,id"),
        ] {
            bundle[key] = Value::Array(records(&tx, sql, study_id)?);
        }
        bundle["workbook"] = records(&tx, "SELECT payload_json FROM study_mind_maps WHERE study_set_id=?1", study_id)?
            .pop().unwrap_or(Value::Null);
        let mut docs = tx.prepare("SELECT id,title FROM documents")?;
        let rows = docs.query_map([], |r| Ok(json!({"id":r.get::<_,String>(0)?,"title":r.get::<_,String>(1)?})))?;
        bundle["documents"] = Value::Array(rows.collect::<rusqlite::Result<Vec<_>>>()?);
        drop(docs);
        let mut q=tx.prepare("SELECT m.excerpt_id, (SELECT p.excerpt_id FROM virtual_excerpt_members p WHERE p.group_id=m.group_id AND p.study_set_id=m.study_set_id AND p.is_origin=1 ORDER BY p.excerpt_id LIMIT 1) FROM virtual_excerpt_members m WHERE m.study_set_id=?")?;
        let mut representatives=BTreeMap::<String,String>::new();
        for row in q.query_map([study_id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?)))?{
            let(id,origin)=row?;
            if let Some(origin)=origin{representatives.insert(id,origin);}
        }
        drop(q);
        bundle["representatives"]=json!(representatives);
        tx.commit()?;
        Ok(bundle)
    })
}

fn records(conn: &Connection, sql: &str, id: &str) -> Result<Vec<Value>> {
    crate::db::query_payloads(conn, sql, [id])
}

#[derive(Clone, Default)]
struct NodeSource {
    excerpts: Vec<String>,
    image: Option<String>,
    comment_images: Vec<String>,
    document: Option<String>,
    page: Option<i32>,
}

fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|s| !s.trim().is_empty())
}

fn page(value: &Value, key: &str) -> Option<i32> {
    value[key]
        .as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .filter(|n| *n >= 0)
}

fn extend_ids<'a>(ids: &mut Vec<String>, more: impl Iterator<Item = &'a str>) {
    for id in more {
        if !id.is_empty() && !ids.iter().any(|s| s == id) {
            ids.push(id.to_owned());
        }
    }
}

fn read_node(value: &Value) -> NodeSource {
    let mut excerpts = Vec::new();
    extend_ids(
        &mut excerpts,
        text(value, "excerptID")
            .into_iter()
            .chain(list(&value["mergedExcerptIDs"]).filter_map(Value::as_str)),
    );
    NodeSource {
        excerpts,
        image: text(value, "imagePath").map(str::to_owned),
        comment_images: list(&value["comments"])
            .filter(|v| matches!(text(v, "kind"), Some("image" | "drawing")))
            .filter_map(|v| text(v, "imagePath").map(str::to_owned))
            .collect(),
        document: text(value, "documentID").map(str::to_owned),
        page: page(value, "pageIndex"),
    }
}

fn source_nodes(bundle: &Value) -> HashMap<String, NodeSource> {
    let mut nodes: HashMap<_, _> = list(&bundle["nodes"])
        .filter_map(|v| Some((text(v, "id")?.to_owned(), read_node(v))))
        .collect();
    for sheet in list(&bundle["workbook"]["sheets"]) {
        let mut topics: Vec<_> = std::iter::once(&sheet["root"])
            .chain(list(&sheet["floating"]))
            .collect();
        while let Some(topic) = topics.pop() {
            topics.extend(list(&topic["children"]));
            let Some(id) = text(topic, "id") else {
                continue;
            };
            let extras = &topic["extras"];
            let legacy = text(extras, "aexus.margin.legacyNodeID");
            let mut node = if extras["aexus.margin.nodeDetails"].is_object() {
                read_node(&extras["aexus.margin.nodeDetails"])
            } else {
                nodes.get(legacy.unwrap_or(id)).cloned().unwrap_or_default()
            };
            let mut ids = Vec::new();
            extend_ids(
                &mut ids,
                text(extras, "aexusExcerptID")
                    .or_else(|| text(extras, "excerptID"))
                    .into_iter(),
            );
            for key in [
                "aexus.margin.excerptIDs",
                "aexusMergedExcerptIDs",
                "mergedExcerptIDs",
            ] {
                extend_ids(&mut ids, list(&extras[key]).filter_map(Value::as_str));
            }
            extend_ids(
                &mut ids,
                list(&extras["aexusSources"]).filter_map(|v| text(v, "excerptID")),
            );
            if !ids.is_empty() {
                // Current workbook projections are authoritative after a merge or split.
                node.excerpts = ids;
            }
            node.document = text(extras, "aexusDocumentID")
                .or_else(|| text(extras, "documentID"))
                .map(str::to_owned)
                .or(node.document);
            node.page = page(extras, "aexusPageIndex")
                .or_else(|| page(extras, "pageIndex"))
                .or(node.page);
            if let Some(old_id) = legacy {
                nodes.insert(old_id.to_owned(), node.clone());
            }
            nodes.insert(id.to_owned(), node);
        }
    }
    nodes
}

// Imported libraries can contain either platform's separators or an old absolute Media path.
fn image_file(root: &Path, raw: &str) -> Option<PathBuf> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let path = Path::new(raw);
    if path.is_absolute() && path.is_file() {
        return Some(path.to_owned());
    }
    let normalized = raw.replace('\\', "/");
    let relative = Path::new(&normalized);
    if relative.is_relative()
        && relative
            .components()
            .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
    {
        for candidate in [
            crate::portable_path::join_portable(root, &normalized),
            crate::portable_path::join_portable(&root.join("Media"), &normalized),
        ] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Some((_, suffix)) = normalized.rsplit_once("/Media/") {
        let suffix_path = Path::new(suffix);
        if suffix_path
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
        {
            let moved = crate::portable_path::join_portable(&root.join("Media"), suffix);
            if moved.is_file() {
                return Some(moved);
            }
        }
    }
    None
}

pub(super) fn export_snapshot_apkg(
    root: &Path,
    bundle: &Value,
    cards: &[Flashcard],
    logs: &[ReviewLog],
    out: &Path,
) -> Result<usize> {
    let title = text(&bundle["studySet"], "title").unwrap_or("Aexus Reader");
    Ok(write_snapshot(
        root,
        bundle,
        cards,
        logs,
        out,
        title,
        &AnkiStudyExportOptions::default(),
    )?
    .card_count)
}

fn write_snapshot(
    root: &Path,
    bundle: &Value,
    cards: &[Flashcard],
    logs: &[ReviewLog],
    out: &Path,
    deck: &str,
    options: &AnkiStudyExportOptions,
) -> Result<ApkgReport> {
    let nodes = source_nodes(bundle);
    let excerpts: HashMap<_, _> = list(&bundle["excerpts"])
        .filter_map(|ex| Some((text(ex, "id")?, ex)))
        .collect();
    let documents: HashMap<_, _> = list(&bundle["documents"])
        .filter_map(|doc| Some((text(doc, "id")?, text(doc, "title")?)))
        .collect();
    let mut by_node: HashMap<&str, Vec<&str>> = HashMap::new();
    for ex in list(&bundle["excerpts"]) {
        if let (Some(node), Some(id)) = (text(ex, "linkedNodeID"), text(ex, "id")) {
            by_node.entry(node).or_default().push(id);
        }
    }
    let mut sources = BTreeMap::new();
    for card in cards {
        let node = card.source_node_id.as_deref().and_then(|id| nodes.get(id));
        let mut ids = Vec::new();
        extend_ids(&mut ids, card.source_excerpt_id.as_deref().into_iter());
        extend_ids(
            &mut ids,
            node.into_iter()
                .flat_map(|n| n.excerpts.iter().map(String::as_str)),
        );
        if let Some(linked) = card
            .source_node_id
            .as_deref()
            .and_then(|id| by_node.get(id))
        {
            extend_ids(&mut ids, linked.iter().copied());
        }
        let linked: Vec<_> = ids
            .iter()
            .filter_map(|id| excerpts.get(id.as_str()).copied())
            .collect();
        let first = linked.first().copied();
        let document = card
            .document_id
            .as_deref()
            .or_else(|| node.and_then(|n| n.document.as_deref()))
            .or_else(|| first.and_then(|e| text(e, "documentID")));
        let mut source = ApkgCardSource {
            page_index: card
                .page_index
                .or_else(|| node.and_then(|n| n.page))
                .or_else(|| first.and_then(|e| page(e, "pageIndex"))),
            document_title: document
                .and_then(|id| documents.get(id).copied())
                .map(str::to_owned),
            ..Default::default()
        };
        if options.include_media_images {
            let primary = card
                .image_path
                .as_deref()
                .into_iter()
                .chain(node.and_then(|n| n.image.as_deref()))
                .chain(first.and_then(|e| text(e, "imagePath")))
                .find_map(|path| image_file(root, path));
            source.images.extend(primary);
            source.images.extend(
                linked
                    .iter()
                    .skip(1)
                    .filter_map(|e| text(e, "imagePath"))
                    .filter_map(|path| image_file(root, path)),
            );
            source.images.extend(
                node.into_iter()
                    .flat_map(|n| &n.comment_images)
                    .filter_map(|path| image_file(root, path)),
            );
        }
        let body = card.back_content.replace("\r\n", "\n").replace('\r', "\n");
        let mut seen = HashSet::new();
        for comment in linked.iter().filter_map(|e| text(e, "commentText")) {
            let comment = comment.replace("\r\n", "\n").replace('\r', "\n");
            let comment = comment.trim();
            if !comment.is_empty() && !body.contains(comment) && seen.insert(comment.to_owned()) {
                source.comments.push(comment.to_owned());
            }
        }
        sources.insert(card.id.clone(), source);
    }
    export_apkg_with_report(
        cards,
        logs,
        &sources,
        out,
        &ApkgExportOptions {
            deck_name: deck.to_owned(),
            include_source_ref: options.include_source_citation_footer,
            ..Default::default()
        },
        options.include_scheduling_progress,
    )
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct AnkiStudyExportOptions {
    pub deck_name: Option<String>,
    pub filter_deck_name: Option<String>,
    #[serde(rename = "rootNodeID", alias = "rootNodeId")]
    pub root_node_id: Option<String>,
    #[serde(rename = "selectedNodeIDs", alias = "selectedNodeIds")]
    pub selected_node_ids: Option<Vec<String>>,
    pub include_scheduling_progress: bool,
    pub include_review_history: bool,
    pub include_media_images: bool,
    pub include_source_citation_footer: bool,
}
impl Default for AnkiStudyExportOptions {
    fn default() -> Self {
        Self {
            deck_name: None,
            filter_deck_name: None,
            root_node_id: None,
            selected_node_ids: None,
            include_scheduling_progress: true,
            include_review_history: true,
            include_media_images: true,
            include_source_citation_footer: true,
        }
    }
}

struct Outline {
    nodes: BTreeMap<String, Value>,
    aliases: HashMap<String, String>,
}

impl Outline {
    fn read(bundle: &Value) -> Self {
        let mut nodes: BTreeMap<_, _> = list(&bundle["nodes"])
            .filter_map(|n| Some((text(n, "id")?.into(), n.clone())))
            .collect();
        let mut aliases = HashMap::new();
        for sheet in list(&bundle["workbook"]["sheets"]) {
            let mut stack: Vec<(&Value, Option<String>)> = std::iter::once(&sheet["root"])
                .chain(list(&sheet["floating"]))
                .map(|t| (t, None))
                .collect();
            while let Some((t, parent)) = stack.pop() {
                let Some(topic_id) = text(t, "id") else {
                    continue;
                };
                let extras = &t["extras"];
                let key = text(extras, "aexus.margin.legacyNodeID")
                    .unwrap_or(topic_id)
                    .to_owned();
                aliases.insert(topic_id.to_owned(), key.clone());
                let source = nodes.entry(key.clone()).or_insert_with(|| {
                    if extras["aexus.margin.nodeDetails"].is_object() {
                        extras["aexus.margin.nodeDetails"].clone()
                    } else {
                        json!({})
                    }
                });
                source["id"] = json!(key);
                source["title"] = t["title"].clone();
                if let Some(pid) = parent.as_ref() {
                    source["parentID"] = json!(pid);
                }
                if let Some(body) = text(t, "notes") {
                    source["bodyText"] = json!(body);
                }
                if let Some(labels) = t["labels"].as_array().filter(|l| !l.is_empty()) {
                    source["tags"] = json!(labels);
                }
                if let Some(eid) =
                    text(extras, "aexusExcerptID").or_else(|| text(extras, "excerptID"))
                {
                    source["excerptID"] = json!(eid);
                }
                if let Some(merged) = extras["aexus.margin.excerptIDs"]
                    .as_array()
                    .or_else(|| extras["aexusMergedExcerptIDs"].as_array())
                {
                    source["mergedExcerptIDs"] = json!(merged);
                }
                stack.extend(list(&t["children"]).map(|child| (child, Some(key.clone()))));
            }
        }
        Self { nodes, aliases }
    }
    fn id<'a>(&'a self, id: &'a str) -> &'a str {
        self.aliases.get(id).map(String::as_str).unwrap_or(id)
    }
    fn scope(&self, opts: &AnkiStudyExportOptions) -> Result<Option<HashSet<String>>> {
        let mut scope = None;
        if let Some(root) = &opts.root_node_id {
            let root = self.id(root);
            anyhow::ensure!(
                self.nodes.contains_key(root),
                "Anki root topic does not exist: {root}"
            );
            let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
            for (id, n) in &self.nodes {
                for key in ["parentID", "childMindMapOwnerID"] {
                    if let Some(p) = text(n, key) {
                        children.entry(self.id(p)).or_default().push(id);
                    }
                }
            }
            let mut found = HashSet::new();
            let mut work = vec![root];
            while let Some(id) = work.pop() {
                if !found.insert(id.to_owned()) {
                    continue;
                }
                if let Some(kids) = children.get(id) {
                    work.extend(kids.iter().copied());
                }
            }
            scope = Some(found);
        }
        if let Some(selected) = &opts.selected_node_ids {
            anyhow::ensure!(!selected.is_empty(), "empty Anki topic selection");
            let mut set = HashSet::new();
            for t in selected {
                let id = self.id(t);
                anyhow::ensure!(
                    self.nodes.contains_key(id),
                    "Anki selected topic does not exist: {t}"
                );
                set.insert(id.to_owned());
            }
            if let Some(s) = scope.as_mut() {
                s.retain(|id| set.contains(id));
            } else {
                scope = Some(set);
            }
        }
        Ok(scope)
    }
}

fn cloze_text(raw: &str, mask: bool) -> String {
    let mut result = String::new();
    let mut offset = 0;
    for token in aexus_review::cloze::parse_cloze_tokens(raw) {
        result.push_str(&raw[offset..token.start]);
        if mask {
            result.push('[');
            result.push_str(token.hint.as_deref().unwrap_or("…"));
            result.push(']');
        } else {
            result.push_str(&token.answer);
        }
        offset = token.end;
    }
    result.push_str(&raw[offset..]);
    result
}

fn synthesized(
    id: &str,
    deck: &str,
    book: &Outline,
    excerpts: &[crate::Excerpt],
    scope: Option<&HashSet<String>>,
    representatives: &Value,
) -> Vec<Flashcard> {
    use aexus_review::cloze::{has_cloze_markup, normalize_cloze_markup, parse_cloze_tokens};
    let docs: HashMap<_, _> = excerpts.iter().map(|ex| (ex.id.as_str(), ex)).collect();
    let mut covered = HashSet::new();
    let mut result = Vec::new();
    for (node_id, n) in &book.nodes {
        let src = read_node(n);
        for eid in &src.excerpts {
            covered.insert(text(representatives, eid).unwrap_or(eid).to_owned());
        }
        if scope.is_some_and(|s| !s.contains(node_id)) {
            continue;
        }
        let title = text(n, "title").unwrap_or("").trim();
        let body = text(n, "bodyText").unwrap_or("").trim();
        let comment_text: Vec<_> = list(&n["comments"])
            .filter_map(|v| text(v, "content"))
            .collect();
        if text(n, "parentID").is_none()
            && text(n, "childMindMapOwnerID").is_none()
            && src.excerpts.is_empty()
            && comment_text.is_empty()
            && src.image.is_none()
            && !has_cloze_markup(title)
            && (body.is_empty() || body == "核心知识框架根节点")
        {
            continue;
        }
        let mut bodies = Vec::<String>::new();
        for item in std::iter::once(body.to_owned()).chain(
            src.excerpts
                .iter()
                .filter_map(|eid| docs.get(eid.as_str()))
                .map(|ex| ex.effective_cloze_markup()),
        ) {
            let item = normalize_cloze_markup(item.trim());
            if item.is_empty() {
                continue;
            }
            let plain = cloze_text(&item, false);
            if let Some(pos) = bodies.iter().position(|v| cloze_text(v, false) == plain) {
                if parse_cloze_tokens(&item).len() > parse_cloze_tokens(&bodies[pos]).len() {
                    bodies[pos] = item;
                }
            } else {
                bodies.push(item);
            }
        }
        let body = bodies.join("\n\n");
        let title = normalize_cloze_markup(title);
        let mut markup = Vec::new();
        if has_cloze_markup(&title)
            && (!has_cloze_markup(&body)
                || !cloze_text(&body, false).contains(&cloze_text(&title, false)))
        {
            markup.push(title.as_str());
        }
        if has_cloze_markup(&body) {
            markup.push(body.as_str());
        }
        let mut answer = cloze_text(&body, false);
        for c in comment_text {
            let txt = cloze_text(c, false);
            if !txt.trim().is_empty() && !answer.contains(txt.trim()) {
                if !answer.is_empty() {
                    answer.push_str("\n\n");
                }
                answer.push_str(txt.trim());
            }
        }
        if title.is_empty() && answer.is_empty() {
            continue;
        }
        let front = if title.is_empty() {
            "核心要点".to_owned()
        } else {
            cloze_text(&title, true)
        };
        let prompt = if title.is_empty() {
            answer.chars().take(80).collect()
        } else {
            front.clone()
        };
        let mut card = Flashcard::new(id, deck, front, prompt, answer);
        card.id = format!("synth-node-{node_id}");
        card.source_node_id = Some(node_id.clone());
        card.source_excerpt_id = text(n, "excerptID").map(str::to_owned);
        card.tags = list(&n["tags"])
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        card.cloze_markup = markup.join("\n");
        if !card.cloze_markup.is_empty() {
            card.question_mode = aexus_review::FlashcardQuestionMode::Cloze;
        }
        result.push(card);
    }
    if scope.is_none() {
        for ex in excerpts {
            if covered.contains(&ex.id) || text(representatives, &ex.id).is_some_and(|s| s != ex.id)
            {
                continue;
            }
            let markup = ex.effective_cloze_markup();
            let content = if markup.trim().is_empty() {
                ex.ocr_text.as_deref().unwrap_or("").trim()
            } else {
                markup.trim()
            };
            if content.is_empty() && ex.image_path.is_none() {
                continue;
            }
            let markup = normalize_cloze_markup(content);
            let plain = cloze_text(&markup, false);
            let front = if content.is_empty() {
                format!("P. {} 摘录", i64::from(ex.page_index) + 1)
            } else {
                cloze_text(&markup, true).chars().take(80).collect()
            };
            let mut card = Flashcard::new(id, deck, &front, &front, plain);
            card.id = format!("synth-excerpt-{}", ex.id);
            card.source_excerpt_id = Some(ex.id.clone());
            card.document_id = Some(ex.document_id.clone());
            card.page_index = Some(ex.page_index);
            card.tags = ex.tags.clone();
            if has_cloze_markup(&markup) {
                card.cloze_markup = markup;
                card.question_mode = aexus_review::FlashcardQuestionMode::Cloze;
            }
            result.push(card);
        }
    }
    result
}

pub fn export_study_apkg_with_options(
    db: &AexusDatabase,
    study_id: &str,
    out: &Path,
    options: &AnkiStudyExportOptions,
) -> Result<Value> {
    let bundle = capture_study(db, study_id)?;
    Ok(serde_json::to_value(scoped_snapshot(
        &db.storage_root(),
        &bundle,
        out,
        options,
        false,
    )?)?)
}

/// Select only the Anki rows; the native half of an OPKG always keeps the complete study.
pub(super) fn scoped_snapshot(
    root: &Path,
    bundle: &Value,
    out: &Path,
    options: &AnkiStudyExportOptions,
    allow_empty: bool,
) -> Result<ApkgReport> {
    let study_id = text(&bundle["studySet"], "id").context("missing study ID")?;
    let title = text(&bundle["studySet"], "title").context("missing study title")?;
    let filter = options.filter_deck_name.as_deref().map(str::trim);
    let deck = options
        .deck_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(filter.filter(|s| !s.is_empty()))
        .map(str::to_owned)
        .unwrap_or_else(|| format!("AexusReader::{title}"));
    let outline = Outline::read(bundle);
    let scope = outline.scope(options)?;
    let all: Vec<Flashcard> = serde_json::from_value(bundle["flashcards"].clone())?;
    let excerpts: Vec<crate::Excerpt> = serde_json::from_value(bundle["excerpts"].clone())?;
    let links: HashMap<_, _> = excerpts
        .iter()
        .filter_map(|e| Some((e.id.as_str(), e.linked_node_id.as_deref()?)))
        .collect();
    let had_cards = !all.is_empty();
    let mut cards: Vec<_> = all
        .into_iter()
        .filter(|c| {
            filter.is_none_or(|f| c.deck_name == f)
                && scope.as_ref().is_none_or(|s| {
                    c.source_node_id
                        .as_deref()
                        .is_some_and(|n| s.contains(outline.id(n)))
                        || c.source_excerpt_id
                            .as_ref()
                            .and_then(|e| links.get(e.as_str()))
                            .is_some_and(|n| s.contains(outline.id(n)))
                })
        })
        .collect();
    if cards.is_empty() && filter.is_none() {
        let mut representatives = bundle["representatives"].clone();
        if !representatives.is_object() {
            let members = &bundle["virtualExcerptSync"]["members"];
            let origins: HashMap<_, _> = list(members)
                .filter(|m| m["isOrigin"] == true)
                .filter_map(|m| Some((text(m, "groupID")?, text(m, "excerptID")?)))
                .collect();
            let entries: BTreeMap<_, _> = list(members)
                .filter_map(|m| Some((text(m, "excerptID")?, *origins.get(text(m, "groupID")?)?)))
                .collect();
            representatives = json!(entries);
        }
        cards = synthesized(
            study_id,
            &deck,
            &outline,
            &excerpts,
            scope.as_ref(),
            &representatives,
        );
    }
    anyhow::ensure!(
        !cards.is_empty() || (allow_empty && (!had_cards || filter.is_none())),
        "no flashcards match the requested deck or topic scope"
    );
    let logs: Vec<ReviewLog> = if options.include_review_history {
        serde_json::from_value(bundle["reviewLogs"].clone())?
    } else {
        Vec::new()
    };
    write_snapshot(root, bundle, &cards, &logs, out, &deck, options)
}
