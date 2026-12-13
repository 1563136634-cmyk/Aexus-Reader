use super::*;
use aexus_mind::{Sheet, Topic};
use serde_json::{json, Value};

const DETAILS: &str = "aexus.margin.nodeDetails";
const LEGACY_ID: &str = "aexus.margin.legacyNodeID";

pub(super) fn row_id(topic: &Topic) -> &str {
    topic.extras.get(LEGACY_ID).and_then(Value::as_str).unwrap_or(&topic.id)
}

/// Callers have already resolved a canonical ID; foreign aliases cannot redirect a write.
pub(super) fn exact_topic_mut<'a>(sheet: &'a mut Sheet, id: &str) -> Option<&'a mut Topic> {
    let mut pending = vec![&mut sheet.root];
    pending.extend(&mut sheet.floating);
    while let Some(topic) = pending.pop() {
        if topic.id == id { return Some(topic); }
        pending.extend(&mut topic.children);
    }
    None
}

fn linked_topic(book: &Workbook, ex: &Excerpt) -> Option<(usize,String)> {
    let mut by_source = None;
    for (index,sheet) in book.sheets.iter().enumerate() {
        let mut todo = vec![&sheet.root];
        todo.extend(&sheet.floating);
        while let Some(topic) = todo.pop() {
            if ex.linked_node_id.as_deref().is_some_and(|id| [topic.id.as_str(),row_id(topic)]
                .iter().any(|alias| alias.eq_ignore_ascii_case(id)) || topic.foreign_id.as_deref()==Some(id)) {
                return Some((index,topic.id.clone()));
            }
            let has_source = topic.excerpt_id()==Some(ex.id.as_str()) ||
                ["aexus.margin.excerptIDs", "aexusMergedExcerptIDs", "aexusSources"].iter().any(|key|
                    topic.extras.get(*key).and_then(Value::as_array).into_iter().flatten().any(|v|
                        v.as_str().or_else(||v["excerptID"].as_str())==Some(ex.id.as_str())));
            if by_source.is_none() && has_source { by_source=Some((index,topic.id.clone())); }
            todo.extend(topic.children.iter().rev());
        }
    }
    by_source
}

// An imported node can have a non-UUID native ID. Keep native parent IDs and
// create only the missing ancestor rows needed to open this card in v3.
pub(super) fn path_to<'a>(sheet: &'a Sheet, id: &str) -> Result<Vec<(&'a Topic,usize)>> {
    let mut nodes: Vec<(&Topic,Option<usize>,usize)> = vec![(&sheet.root,None,0)];
    nodes.extend(sheet.floating.iter().enumerate().map(|(order,t)|(t,None,order)));
    let mut index = 0usize;
    while index < nodes.len() {
        let (t,_,_) = nodes[index];
        if t.id == id {
            let mut result = Vec::new();
            let mut next = Some(index);
            while let Some(i)=next {
                let (t,parent,order)=nodes[i];
                result.push((t,order));
                next=parent;
            }
            result.reverse();
            return Ok(result);
        }
        nodes.extend(t.children.iter().enumerate().map(|(order,t)|(t,Some(index),order)));
        index+=1;
    }
    Err(anyhow!("linked card not found in workbook"))
}

pub(super) fn project_node(conn:&Connection, study:&str, topic:&Topic, parent:Option<&str>, owner:Option<&str>, order:usize, time:f64) -> Result<Value> {
    use super::node_projection::{NodeProjection, WriteMode};
    NodeProjection::new(conn, study, WriteMode::Ordinary).node(topic, parent, owner, order, time)
}

fn card_title(ex:&Excerpt) -> String {
    let title=shortened_title(&ex.text,76);
    if title.is_empty(){format!("摘录 · P.{}",ex.page_index+1)}else{title}
}

pub(super) fn shortened_title(raw:&str,limit:usize)->String {
    let text=raw.lines().map(str::trim).filter(|s|!s.is_empty()).collect::<Vec<_>>().join(" ");
    let chars:Vec<char>=text.chars().collect();
    if chars.len()<=limit { return text; }
    let mut ranges=Vec::new();
    let mut i=0;
    while i<chars.len() {
        if chars[i]=='\\' {i+=2;continue;}
        let (end,n)=match chars[i] {
            '{' if chars.get(i+1)==Some(&'{') => ('}',2),
            '$' => ('$',if chars.get(i+1)==Some(&'$'){2}else{1}),
            _=>{i+=1;continue;}
        };
        let mut j=i+n;
        while j+n<=chars.len() {
            if chars[j]=='\\' && end=='$' {j+=2;continue;}
            if chars[j..j+n].iter().all(|c|*c==end){break;}
            j+=1;
        }
        if j+n<=chars.len(){ranges.push((i,j+n));i=j+n;} else {i+=n;}
    }
    let mut cut=limit;
    if let Some(&(a,b))=ranges.iter().find(|&&(a,b)|a<cut&&cut<b) {
        cut=if a==0 || b<=limit+if a<6{48}else{28} {b}else{a};
    }
    if cut>=chars.len(){return text;}
    if cut>0 && chars[cut-1].is_ascii_alphanumeric() && chars[cut].is_ascii_alphanumeric() {
        if let Some(back)=(limit/2+1..cut).rev().find(|&n|chars[n].is_whitespace() && !ranges.iter().any(|&(a,b)|a<n&&n<b)) {cut=back;}
    }
    let mut prefix:String=chars[..cut].iter().collect();
    prefix=prefix.trim_end_matches(|ch:char| ch.is_whitespace() || "，,、:：;-—(".contains(ch)).to_owned();
    if prefix.ends_with('$') && !ranges.iter().any(|&(_,b)|b==prefix.chars().count()) {prefix.truncate(prefix.trim_end_matches('$').len());}
    if prefix.is_empty(){text}else{format!("{}…",prefix.trim_end())}
}

impl AexusDatabase {
    pub fn append_excerpt_comment(&self,id:&str,kind:CommentBlockKind,content:&str,image_path:Option<&str>) -> Result<Value> {
        anyhow::ensure!(!content.trim().is_empty() || image_path.is_some_and(|p|!p.trim().is_empty()),"comment has no content");
        self.with_transaction(|conn| {
            let raw:String=conn.query_row("SELECT payload_json FROM excerpts WHERE id=?",[id],|r|r.get(0)).optional()?.context("excerpt not found")?;
            let mut ex:Excerpt=serde_json::from_str(&raw)?;
            let time=now_millis().max(ex.updated_at+1.);
            ex.updated_at=time;
            if ex.study_set_id.is_empty(){
                anyhow::ensure!(image_path.is_none() && matches!(kind,CommentBlockKind::PlainText|CommentBlockKind::Markdown|CommentBlockKind::Latex),
                    "document-local comments accept text, Markdown or LaTeX");
                let active:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM documents WHERE id=? AND is_trashed=0)",[&ex.document_id],|r|r.get(0))?;
                anyhow::ensure!(active,"source document is unavailable");
                let previous=ex.comment_text.as_deref().unwrap_or_default();
                ex.comment_text=Some(if previous.trim().is_empty(){content.to_owned()}else{format!("{previous}\n\n{content}")});
                write_excerpt(conn,&ex)?;
                return Ok(json!({"excerptID":ex.id,"nodeID":null,"commentText":ex.comment_text}));
            }
            let study=read_study(conn,&ex.study_set_id)?.filter(|s|!s.is_trashed).context("study set is unavailable")?;
            let (rev,mut book)=native::materialize_workbook(conn,&study)?;
            let (si,target)=match linked_topic(&book,&ex){
                Some(found)=>found,
                None=>{
                    let sheet=book.sheets.first_mut().context("study set has no sheet")?;
                    let mut node=Topic::new(card_title(&ex));
                    node.notes=ex.effective_cloze_markup();
                    node.labels=ex.tags.clone();
                    node.set_source_metadata(Some(&ex.id),Some(&ex.document_id),Some(ex.page_index),Some(ex.color_index));
                    let color=&crate::tokens::highlight_palette()[ex.color_index.clamp(0,15) as usize];
                    node.style.fill=Some(color.card_header.to_owned());
                    node.style.border=Some(color.branch_wire.to_owned());
                    let id=node.id.clone();
                    sheet.root.children.push(node);
                    (0,id)
                }
            };
            let sheet=&mut book.sheets[si];
            let mut parent=None;
            let mut detail=Value::Null;
            let owner=sheet.extras.get("aexus.margin.childMapID").and_then(Value::as_str);
            for (node,order) in path_to(sheet,&target)? {
                detail=project_node(conn,&study.id,node,parent,owner,order,time)?;
                parent=Some(row_id(node));
            }
            let node=exact_topic_mut(sheet,&target).context("linked card was removed")?;
            let node_key=row_id(node).to_owned();
            let block=CommentBlock{id:uuid::Uuid::new_v4().to_string().to_uppercase(),kind,content:content.to_owned(),
                image_path:image_path.map(str::to_owned),drawing_strokes:Vec::new(),created_at:time};
            if let Some(current)=node.extras.get(DETAILS).and_then(|v|v.get("comments")).filter(|v|v.is_array()) {
                detail["comments"]=current.clone();
            }
            if detail["comments"].is_null(){detail["comments"]=json!([]);}
            let comments=detail["comments"].as_array_mut().context("invalid card comments")?;
            comments.push(serde_json::to_value(&block)?);
            let count=comments.len();
            detail["updatedAt"]=json!(time);
            if detail["excerptID"].as_str()==Some(&ex.id) {
                if detail["highlightRect"].is_null(){detail["highlightRect"]=json!(ex.rects.first());}
                if detail["imagePath"].is_null(){detail["imagePath"]=json!(ex.image_path);}
            }
            if !content.is_empty(){
                if !node.notes.is_empty(){node.notes.push_str("\n\n");}
                if kind==CommentBlockKind::Latex {node.notes.push('$');}
                node.notes.push_str(content);
                if kind==CommentBlockKind::Latex {node.notes.push('$');}
            }
            conn.execute("UPDATE mindmap_nodes SET payload_json=?,updated_at=? WHERE id=? AND study_set_id=?",
                params![serde_json::to_string(&detail)?,time,node_key,study.id])?;
            node.extras.insert(DETAILS.into(),detail);
            let seen=book.metadata.entry("aexus.margin.seenCaptures".to_owned()).or_insert_with(||json!([]));
            let seen=seen.as_array_mut().context("invalid captured excerpt list")?;
            if !seen.iter().any(|v|v.as_str()==Some(id)){seen.push(json!(id));}
            write_workbook(conn,&study.id,&book,Some(rev))?;
            ex.linked_node_id=Some(target.clone());
            write_excerpt(conn,&ex)?;
            Ok(json!({"excerptID":id,"nodeID":target,"comment":block,"totalComments":count}))
        })
    }

    /// Atomically append a comment block to a study card, validate/sync its linked excerpt,
    /// and update linked flashcards' backContent inside a single SQLite write transaction.
    pub fn append_study_topic_comment(
        &self,
        study_set_id: &str,
        topic_id: &str,
        kind: CommentBlockKind,
        content: &str,
        source_card_id: Option<&str>,
    ) -> Result<AppendStudyTopicCommentResult> {
        anyhow::ensure!(!content.trim().is_empty(), "comment has no content");
        self.with_transaction(|conn| {
            conn.execute_batch("SAVEPOINT topic_comment_guard")?;
            let study = read_study(conn, study_set_id)?
                .filter(|s| !s.is_trashed)
                .context("study set is unavailable")?;
            let (rev, mut book) = native::materialize_workbook(conn, &study)?;
            let outcome = apply_study_topic_comment_in_tx(
                conn,
                &study,
                &mut book,
                topic_id,
                kind,
                content,
                source_card_id,
            )?;
            if outcome.status == "added" {
                write_workbook(conn, &study.id, &book, Some(rev))?;
                conn.execute_batch("RELEASE SAVEPOINT topic_comment_guard")?;
            } else {
                // Roll back any lazy workbook materialization so duplicate/self-card performs ZERO DB writes.
                conn.execute_batch(
                    "ROLLBACK TO SAVEPOINT topic_comment_guard; RELEASE SAVEPOINT topic_comment_guard",
                )?;
            }
            Ok(outcome)
        })
    }
}

/// Match a complete paragraph-block sequence (even when `needle` itself contains `\n\n` blank lines)
/// against `\n\n`-delimited blocks in `haystack`, preventing both multi-paragraph duplicate appends
/// and false positives against ordinary user comments containing a substring.
fn contains_comment_block(haystack: &str, needle: &str) -> bool {
    if haystack.is_empty() || needle.is_empty() {
        return false;
    }
    let h: Vec<&str> = haystack.split("\n\n").collect();
    let n: Vec<&str> = needle.split("\n\n").collect();
    !n.is_empty() && h.len() >= n.len() && h.windows(n.len()).any(|w| w == n.as_slice())
}

/// Apply a study topic comment (and sync its primary linked excerpt + linked flashcards' backContent)
/// within an already-open SQLite write transaction. Does NOT write the workbook row itself so callers
/// can commit via either `write_workbook` or `write_recorded_workbook` (for graph history undo/redo).
pub(super) fn apply_study_topic_comment_in_tx(
    conn: &Connection,
    study: &StudySet,
    book: &mut Workbook,
    topic_id: &str,
    kind: CommentBlockKind,
    content: &str,
    source_card_id: Option<&str>,
) -> Result<AppendStudyTopicCommentResult> {
    anyhow::ensure!(!content.trim().is_empty(), "comment has no content");

    let mut found: Option<(usize, String)> = None;
    for (si, sheet) in book.sheets.iter().enumerate() {
        let mut stack = vec![&sheet.root];
        stack.extend(&sheet.floating);
        while let Some(topic) = stack.pop() {
            if topic.id == topic_id || row_id(topic) == topic_id {
                found = Some((si, topic.id.clone()));
                break;
            }
            stack.extend(topic.children.iter().rev());
        }
        if found.is_some() {
            break;
        }
    }
    let (si, target) = found.context("card not found in study workbook")?;
    let time = now_millis();

    let sheet = &mut book.sheets[si];
    let node_ref = exact_topic_mut(sheet, &target).context("card was removed")?;
    let node_key = row_id(node_ref).to_owned();
    // Read existing node details purely READ-ONLY before duplicate / self-card checks so an
    // early-return `duplicate` never executes any INSERT/UPDATE into `mindmap_nodes`.
    let mut detail: Value = conn
        .query_row(
            "SELECT payload_json FROM mindmap_nodes WHERE id=?1 AND study_set_id=?2",
            params![&node_key, &study.id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .or_else(|| node_ref.extras.get(DETAILS).cloned())
        .unwrap_or_else(|| json!({}));
    if let Some(current) = node_ref
        .extras
        .get(DETAILS)
        .and_then(|v| v.get("comments"))
        .filter(|v| v.is_array())
    {
        detail["comments"] = current.clone();
    }
    if detail["comments"].is_null() {
        detail["comments"] = json!([]);
    }

    let primary_excerpt_id = detail["excerptID"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| node_ref.excerpt_id())
        .map(str::to_owned);

    let card_has = detail["comments"]
        .as_array()
        .context("invalid card comments")?
        .iter()
        .any(|c| c.get("content").and_then(Value::as_str) == Some(content));

    // Collect primary + merged excerpt IDs matching Swift MindMapStoreExtensions.swift:732-739
    // and sharing the exact source parser in `review_sync::node_source_ids`.
    let mut linked_excerpt_ids: std::collections::HashSet<String> =
        super::review_sync::node_source_ids(node_ref)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
    if let Some(ref ex_id) = primary_excerpt_id {
        linked_excerpt_ids.insert(ex_id.clone());
    }
    if let Some(arr) = detail.get("mergedExcerptIDs").and_then(Value::as_array) {
        for v in arr {
            if let Some(id) = v.as_str().filter(|s| !s.is_empty()) {
                linked_excerpt_ids.insert(id.to_owned());
            }
        }
    }

    // Validate the primary linked excerpt before deciding whether the write is a no-op duplicate,
    // so half-written legacy data (card has comment, excerpt missing it) can be repaired cleanly.
    let mut linked_excerpt: Option<Excerpt> = None;
    let mut excerpt_has = true;
    if let Some(ref ex_id) = primary_excerpt_id {
        let raw: String = conn
            .query_row(
                "SELECT payload_json FROM excerpts WHERE id=?1",
                [ex_id],
                |r| r.get(0),
            )
            .optional()?
            .context("linked excerpt is unavailable")?;
        let ex: Excerpt = serde_json::from_str(&raw)?;
        anyhow::ensure!(
            ex.study_set_id == study.id,
            "linked excerpt belongs to a different study set"
        );
        excerpt_has = contains_comment_block(ex.comment_text.as_deref().unwrap_or_default(), content);
        linked_excerpt = Some(ex);
    }

    // Build expected synced backContent matching Swift MindMapStoreExtensions.swift:806-819.
    let mut next_comments = detail["comments"]
        .as_array()
        .context("invalid card comments")?
        .clone();
    if !card_has {
        let block = CommentBlock {
            id: uuid::Uuid::new_v4().to_string().to_uppercase(),
            kind,
            content: content.to_owned(),
            image_path: None,
            drawing_strokes: Vec::new(),
            created_at: time,
        };
        next_comments.push(serde_json::to_value(&block)?);
    }

    let raw_title = node_ref.title.trim().to_owned();
    let raw_body = detail["bodyText"]
        .as_str()
        .unwrap_or(&node_ref.notes)
        .trim()
        .to_owned();
    let synced_front_title = if raw_title.is_empty() {
        shortened_title(&raw_body, 48)
    } else {
        raw_title
    };
    let mut back_parts: Vec<String> = Vec::new();
    if !raw_body.is_empty() && raw_body != synced_front_title {
        back_parts.push(raw_body);
    }
    for c in &next_comments {
        if let Some(text) = c.get("content").and_then(Value::as_str) {
            if !text.trim().is_empty() {
                back_parts.push(text.to_owned());
            }
        }
    }
    let synced_back_content = if back_parts.is_empty() {
        synced_front_title.clone()
    } else {
        back_parts.join("\n\n")
    };

    // Load linked flashcards in this study set (matching Swift MindMapStoreExtensions.swift:736-739 & 833-863),
    // including flashcards linked via primary OR merged excerpt IDs.
    let mut linked_cards: Vec<Flashcard> = query_payloads(
        conn,
        "SELECT payload_json FROM flashcards WHERE study_set_id=?1",
        [&study.id],
    )?
    .into_iter()
    .filter(|card: &Flashcard| {
        card.source_node_id
            .as_deref()
            .is_some_and(|sid| sid == target.as_str() || sid == node_key.as_str())
            || card
                .source_excerpt_id
                .as_deref()
                .is_some_and(|eid| linked_excerpt_ids.contains(eid))
    })
    .collect();
    // Transaction-level self-card guard: reject appending a flashcard's own backContent back into
    // the card it belongs to (whether linked by node ID, primary excerpt, or historical mergedExcerptIDs).
    if let Some(src_card_id) = source_card_id.filter(|s| !s.is_empty()) {
        if linked_cards.iter().any(|c| c.id == src_card_id) {
            return Ok(AppendStudyTopicCommentResult {
                status: "duplicate".to_owned(),
                node_id: target,
                excerpt_id: primary_excerpt_id,
            });
        }
    }

    let cards_need_sync = linked_cards.iter().any(|c| {
        c.is_answer_manually_edited != Some(true) && c.back_content != synced_back_content
    });

    if card_has && excerpt_has && !cards_need_sync {
        return Ok(AppendStudyTopicCommentResult {
            status: "duplicate".to_owned(),
            node_id: target,
            excerpt_id: primary_excerpt_id,
        });
    }

    // Only project missing ancestor/target rows once we are committed to mutating state.
    if !card_has {
        let mut parent = None;
        let owner = sheet
            .extras
            .get("aexus.margin.childMapID")
            .and_then(Value::as_str);
        for (node, order) in path_to(sheet, &target)? {
            detail = project_node(conn, &study.id, node, parent, owner, order, time)?;
            parent = Some(row_id(node));
        }
        let node = exact_topic_mut(sheet, &target).context("card was removed")?;
        detail["comments"] = Value::Array(next_comments);
        detail["updatedAt"] = json!(time);

        if !contains_comment_block(&node.notes, content) {
            if !node.notes.is_empty() {
                node.notes.push_str("\n\n");
            }
            node.notes.push_str(content);
        }

        conn.execute(
            "UPDATE mindmap_nodes SET payload_json=?,updated_at=? WHERE id=? AND study_set_id=?",
            params![serde_json::to_string(&detail)?, time, node_key, study.id],
        )?;
        node.extras.insert(DETAILS.into(), detail);
    }

    if let Some(mut ex) = linked_excerpt {
        if !excerpt_has {
            let prev_text = ex.comment_text.as_deref().unwrap_or_default();
            ex.comment_text = Some(if prev_text.is_empty() {
                content.to_owned()
            } else {
                format!("{prev_text}\n\n{content}")
            });
            ex.updated_at = time.max(ex.updated_at + 1.0);
            write_excerpt(conn, &ex)?;
        }
    }

    for card in &mut linked_cards {
        if card.is_answer_manually_edited != Some(true) && card.back_content != synced_back_content {
            card.back_content = synced_back_content.clone();
            write_card(conn, card)?;
        }
    }

    Ok(AppendStudyTopicCommentResult {
        status: "added".to_owned(),
        node_id: target,
        excerpt_id: primary_excerpt_id,
    })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendStudyTopicCommentResult {
    pub status: String,
    pub node_id: String,
    pub excerpt_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AexusDocument, DocumentFormat};

    #[test]
    fn append_study_topic_comment_is_atomic_deduped_and_rolls_back_on_missing_excerpt() -> Result<()> {
        let db = AexusDatabase::open_in_memory()?;
        let doc = AexusDocument::new("Doc", "/tmp/doc.pdf", DocumentFormat::Pdf, 2, 0);
        db.upsert_document(&doc)?;
        let study = db.create_study_set("Study".into(), vec![doc.id.clone()], None)?;

        let mut ex = Excerpt::new(&study.id, &doc.id, 0, "Selected text", 0);
        let merged_ex = Excerpt::new(&study.id, &doc.id, 1, "Merged excerpt", 0);
        let (_, mut book) = db.with_conn(|c| native::materialize_workbook(c, &study))?;
        let mut child = Topic::new("Card");
        child.set_source_metadata(Some(&ex.id), Some(&doc.id), Some(0), Some(0));
        // Explicitly test the historical `topic.extras.mergedExcerptIDs` representation.
        child
            .extras
            .insert("mergedExcerptIDs".into(), json!([merged_ex.id]));
        let card_id = child.id.clone();
        book.sheets[0].root.children.push(child);
        ex.linked_node_id = Some(card_id.clone());
        let mut flashcard = Flashcard::new(&study.id, &study.title, "Card", "Card", "Old back");
        flashcard.source_node_id = Some(card_id.clone());
        flashcard.source_excerpt_id = Some(ex.id.clone());
        let mut merged_flashcard =
            Flashcard::new(&study.id, &study.title, "Merged Card", "Merged Card", "Old merged back");
        merged_flashcard.source_node_id = None;
        merged_flashcard.source_excerpt_id = Some(merged_ex.id.clone());
        let init_rev = db.with_transaction(|c| {
            write_excerpt(c, &ex)?;
            write_excerpt(c, &merged_ex)?;
            write_card(c, &flashcard)?;
            let rev = write_workbook(c, &study.id, &book, None)?;
            // Insert merged_flashcard AFTER write_workbook so `sync_card_sources` does not backfill
            // its `source_node_id`; this proves matching works purely via `topic.extras.mergedExcerptIDs`.
            write_card(c, &merged_flashcard)?;
            Ok(rev)
        })?;
        assert_eq!(
            db.get_flashcard(&merged_flashcard.id)?
                .context("merged flashcard before comment")?
                .source_node_id,
            None
        );

        let scope = db.open_study_history(&study.id)?;
        // BEFORE any workbook write (while `merged_flashcard.source_node_id == None` and the card has
        // no projected `mindmap_nodes` row yet), verify self-card guard rejects strictly via
        // `topic.extras.mergedExcerptIDs` with ZERO DB writes.
        let nodes_before_self: i64 = db.with_conn(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM mindmap_nodes WHERE study_set_id=?1",
                [&study.id],
                |r| r.get(0),
            )?)
        })?;
        let self_attempt = db.append_study_topic_comment_recorded(
            &scope,
            init_rev,
            &card_id,
            CommentBlockKind::PlainText,
            "【词典释义】Old merged back",
            "dict-self",
            Some(&merged_flashcard.id),
        )?;
        assert_eq!(self_attempt.status, "duplicate");
        assert!(self_attempt.commit.is_none());
        assert_eq!(
            db.get_flashcard(&merged_flashcard.id)?
                .context("merged flashcard after self attempt")?
                .source_node_id,
            None
        );
        let nodes_after_self: i64 = db.with_conn(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM mindmap_nodes WHERE study_set_id=?1",
                [&study.id],
                |r| r.get(0),
            )?)
        })?;
        assert_eq!(nodes_after_self, nodes_before_self);

        // Multi-paragraph definition containing a blank line (`\n\n`) must deduplicate cleanly too.
        let comment = "【词典释义】Consensus algorithm\n\nSecond paragraph of definition";
        let first = db.append_study_topic_comment_recorded(
            &scope,
            init_rev,
            &card_id,
            CommentBlockKind::PlainText,
            comment,
            "dict-1",
            None,
        )?;
        assert_eq!(first.status, "added");
        let commit = first.commit.context("recorded commit")?;
        let token = commit.history.as_ref().context("history token")?.token.clone();

        // Verify card plainText comment, linked excerpt comment_text, AND both primary + merged flashcards synced atomically.
        let updated_ex = db.list_excerpts(Some(&study.id), Some(&doc.id))?
            .into_iter()
            .find(|e| e.id == ex.id)
            .context("primary excerpt")?;
        assert_eq!(updated_ex.comment_text.as_deref(), Some(comment));
        let updated_fc = db.get_flashcard(&flashcard.id)?.context("flashcard exists")?;
        assert!(updated_fc.back_content.contains(comment));
        let updated_merged_fc = db
            .get_flashcard(&merged_flashcard.id)?
            .context("merged flashcard exists")?;
        assert!(updated_merged_fc.back_content.contains(comment));

        // Exact raw multi-paragraph duplicate returns "duplicate" without changing revision or appending again.
        let dup = db.append_study_topic_comment_recorded(
            &scope,
            commit.revision,
            &card_id,
            CommentBlockKind::PlainText,
            comment,
            "dict-2",
            None,
        )?;
        assert_eq!(dup.status, "duplicate");
        assert!(dup.commit.is_none());

        // Undoing the recorded history entry restores card, linked excerpt, AND both flashcards atomically.
        let undone = db.restore_study_history(
            &scope,
            &token,
            crate::db::HistoryDirection::Undo,
            commit.revision,
        )?;
        let after_undo_ex = db.list_excerpts(Some(&study.id), Some(&doc.id))?
            .into_iter()
            .find(|e| e.id == ex.id)
            .context("primary excerpt")?;
        assert_eq!(after_undo_ex.comment_text, None);
        let after_undo_fc = db.get_flashcard(&flashcard.id)?.context("flashcard exists")?;
        assert_eq!(after_undo_fc.back_content, "Old back");
        let after_undo_merged_fc = db
            .get_flashcard(&merged_flashcard.id)?
            .context("merged flashcard exists")?;
        assert_eq!(after_undo_merged_fc.back_content, "Old merged back");

        // Re-apply via Redo and independently assert all three synced entities are restored.
        let redo_token = undone.history.as_ref().context("redo token")?.token.clone();
        let redone = db.restore_study_history(
            &scope,
            &redo_token,
            crate::db::HistoryDirection::Redo,
            undone.revision,
        )?;
        let after_redo_ex = db.list_excerpts(Some(&study.id), Some(&doc.id))?
            .into_iter()
            .find(|e| e.id == ex.id)
            .context("primary excerpt after redo")?;
        assert_eq!(after_redo_ex.comment_text.as_deref(), Some(comment));
        let after_redo_fc = db.get_flashcard(&flashcard.id)?.context("flashcard after redo")?;
        assert_eq!(after_redo_fc.back_content, updated_fc.back_content);
        let after_redo_merged_fc = db
            .get_flashcard(&merged_flashcard.id)?
            .context("merged flashcard after redo")?;
        assert_eq!(after_redo_merged_fc.back_content, updated_merged_fc.back_content);

        // Now simulate legacy half-written state (excerpt comment cleared) and verify repair works.
        db.with_transaction(|c| {
            c.execute(
                "UPDATE excerpts SET payload_json=json_set(payload_json,'$.commentText',NULL) WHERE id=?1",
                [&ex.id],
            )?;
            Ok(())
        })?;
        let repaired = db.append_study_topic_comment_recorded(
            &scope,
            redone.revision,
            &card_id,
            CommentBlockKind::PlainText,
            comment,
            "dict-repair",
            None,
        )?;
        assert_eq!(repaired.status, "added");
        let repaired_ex = db.list_excerpts(Some(&study.id), Some(&doc.id))?
            .into_iter()
            .find(|e| e.id == ex.id)
            .context("primary excerpt")?;
        assert_eq!(repaired_ex.comment_text.as_deref(), Some(comment));

        // Deleting the linked excerpt causes a new comment append to fail and roll back completely.
        db.with_transaction(|c| {
            c.execute("DELETE FROM excerpts WHERE id=?1", [&ex.id])?;
            Ok(())
        })?;
        let err = db
            .append_study_topic_comment(
                &study.id,
                &card_id,
                CommentBlockKind::PlainText,
                "【词典释义】Second definition",
                None,
            )
            .expect_err("missing linked excerpt must fail atomically");
        assert!(err.to_string().contains("linked excerpt"));

        let (_, after_fail) = db.with_conn(|c| native::materialize_workbook(c, &study))?;
        let card = after_fail.sheets[0]
            .root
            .children
            .iter()
            .find(|t| t.id == card_id)
            .context("card exists")?;
        let saved_comments = card.extras[DETAILS]["comments"]
            .as_array()
            .context("comments array")?;
        assert_eq!(saved_comments.len(), 1);
        assert_eq!(saved_comments[0]["kind"], "plainText");
        assert_eq!(saved_comments[0]["content"], comment);

        // Legacy study set with NO `study_mind_maps` row: self-card duplicate via `append_study_topic_comment`
        // must roll back lazy workbook materialization so `study_mind_maps` stays at 0 rows.
        let legacy_study = StudySet::new("Legacy Study", vec![doc.id.clone()]);
        let legacy_node_id = uuid::Uuid::new_v4().to_string().to_uppercase();
        let mut legacy_fc = Flashcard::new(
            &legacy_study.id,
            &legacy_study.title,
            "Legacy Card",
            "Legacy Card",
            "Legacy Back",
        );
        legacy_fc.source_node_id = Some(legacy_node_id.clone());
        db.with_transaction(|c| {
            write_study(c, &legacy_study)?;
            let node_json = json!({
                "id": legacy_node_id,
                "studySetID": legacy_study.id,
                "title": "Legacy Card",
                "bodyText": "Legacy Back",
                "comments": [],
                "colorIndex": 0,
                "sortOrder": 0,
                "x": 0.0,
                "y": 0.0,
                "width": 236.0,
                "height": 92.0,
                "createdAt": now_millis(),
                "updatedAt": now_millis(),
            });
            c.execute(
                "INSERT INTO mindmap_nodes(id,study_set_id,parent_id,sort_order,x,y,width,height,updated_at,payload_json) \
                 VALUES(?1,?2,NULL,0,0,0,236,92,?3,?4)",
                params![&legacy_node_id, &legacy_study.id, now_millis(), node_json.to_string()],
            )?;
            write_card(c, &legacy_fc)?;
            Ok(())
        })?;
        let legacy_dup = db.append_study_topic_comment(
            &legacy_study.id,
            &legacy_node_id,
            CommentBlockKind::PlainText,
            "【词典释义】Legacy Back",
            Some(&legacy_fc.id),
        )?;
        assert_eq!(legacy_dup.status, "duplicate");
        let legacy_map_rows: i64 = db.with_conn(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM study_mind_maps WHERE study_set_id=?1",
                [&legacy_study.id],
                |r| r.get(0),
            )?)
        })?;
        assert_eq!(legacy_map_rows, 0);
        Ok(())
    }
}
