pub(super) mod mirror;
use super::{read_study,read_workbook,review_sync,write_card,AexusDatabase};
use crate::models::{Excerpt,StudySet};
use aexus_mind::Topic;
use aexus_review::cloze::has_cloze_markup;
use aexus_review::{Flashcard,FlashcardQuestionMode};
use anyhow::{ensure,Context,Result};
use base64::{engine::general_purpose::STANDARD,Engine};
use rusqlite::{params,Connection,OptionalExtension};
use serde_json::Value;
use std::io::{Cursor,Write};
use std::path::Path;

const DETAILS:&str="aexus.margin.nodeDetails";
const LEGACY_ID:&str="aexus.margin.legacyNodeID";

fn legacy_id(topic:&Topic)->Option<&str>{
    topic.extras.get(LEGACY_ID).and_then(Value::as_str)
}
fn checked_node(conn:&Connection,study_id:&str,node_id:&str,revision:i64)->Result<(StudySet,Topic)>{
    ensure!(!node_id.trim().is_empty(),"missing card node");
    let study=read_study(conn,study_id)?.filter(|s|!s.is_trashed).context("学习集已移除或在回收站中")?;
    let (actual,book)=read_workbook(conn,study_id)?.context("工作簿尚未载入")?;
    ensure!(actual==revision,"revision conflict: expected {revision}, actual {actual}");
    let mut matched=None;
    for (_,topic) in book.topics(){
        if topic.id==node_id || legacy_id(topic)==Some(node_id) {
            ensure!(matched.is_none(),"节点标识不唯一，请重新载入工作簿");
            matched=Some(topic);
        }
    }
    Ok((study,matched.context("节点已不在当前工作簿")?.clone()))
}
fn linked(conn:&Connection,study:&StudySet,topic:&Topic)->Result<Vec<Flashcard>>{
    super::query_payloads(conn, "SELECT f.payload_json FROM flashcards f
        WHERE f.study_set_id=?1 AND json_extract(f.payload_json,'$.sourceNodeID') IN (?2,?3)
        ORDER BY f.due_at, f.rowid", params![study.id,topic.id,legacy_id(topic)])
}
fn join(a:&str,b:&str,separator:&str)->String{
    [a,b].into_iter().filter(|s|!s.is_empty()).collect::<Vec<_>>().join(separator)
}
fn synchronize(conn:&Connection,study:&StudySet,topic:&Topic,cards:&[Flashcard])->Result<()>{
    let details=topic.extras.get(DETAILS);
    let field=|key:&str|details.and_then(|d|d.get(key));
    let mut body=field("bodyText").and_then(Value::as_str).unwrap_or(&topic.notes).to_owned();
    let excerpt_id=topic.excerpt_id().or_else(||field("excerptID").and_then(Value::as_str));
    if let Some(excerpt_id)=excerpt_id.filter(|_|!has_cloze_markup(&body)){
        let raw:Option<String>=conn.query_row("SELECT payload_json FROM excerpts WHERE study_set_id=? AND id=?",
            params![study.id,excerpt_id],|r|r.get(0)).optional()?;
        if let Some(raw)=raw {
            let ex:Excerpt=serde_json::from_str(&raw)?;
            if ex.text==body && !ex.cloze_spans.is_empty(){body=ex.effective_cloze_markup();}
        }
    }
    let comments=field("comments").and_then(Value::as_array).into_iter().flatten()
        .filter_map(|c|c.get("content")?.as_str()).filter(|s|!s.is_empty()).collect::<Vec<_>>().join("\n\n");
    let title=&topic.title;
    let cloze=has_cloze_markup(title)||has_cloze_markup(&body);
    let mode=if cloze{FlashcardQuestionMode::Cloze}else if !comments.is_empty()&&!body.is_empty(){FlashcardQuestionMode::ExcerptToComment}else{FlashcardQuestionMode::TitleToContent};
    let plain_title=review_sync::preview(title,false);
    let plain_body=review_sync::preview(&body,false);
    let split_peers: Vec<&Flashcard> = cards.iter().filter(|c| super::review_deck::is_split_cloze_id(&c.id)).collect();
    let ordinary_cards: Vec<&Flashcard> = cards.iter().filter(|c| !super::review_deck::is_split_cloze_id(&c.id)).collect();
    let back=join(&plain_body,&review_sync::preview(&comments,false),"\n\n");
    let resolved_back=if back.is_empty(){plain_title.clone()}else{back};
    let image_path=field("imagePath").and_then(Value::as_str).map(str::to_owned);
    let color_index=topic.color_index().or_else(||field("colorIndex").and_then(Value::as_i64).and_then(|v|i32::try_from(v).ok())).unwrap_or(0);
    let document_id=topic.document_id().or_else(||field("documentID").and_then(Value::as_str)).map(str::to_owned);
    let page_index=topic.page_index().or_else(||field("pageIndex").and_then(Value::as_i64).and_then(|v|i32::try_from(v).ok()));
    let highlight_rect=field("highlightRect").filter(|v|!v.is_null()).map(|v|serde_json::from_value(v.clone())).transpose()?;
    if !split_peers.is_empty() {
        let combined_markup = if cloze { join(title, &body, "\n") } else { String::new() };
        let masked_title = review_sync::preview(title, true);
        let base_title = if masked_title.is_empty() { "重点卡片".into() } else { masked_title };
        let mut by_deck: std::collections::BTreeMap<&str, Vec<&Flashcard>> = std::collections::BTreeMap::new();
        for old in &split_peers {
            by_deck.entry(old.deck_name.as_str()).or_default().push(*old);
        }
        for deck_peers in by_deck.values() {
            let assignments = super::review_deck::split_assignments(deck_peers, &combined_markup);
            for old in deck_peers {
                let mut card = (*old).clone();
                if card.source_node_id.as_deref().is_some_and(|prev| prev != topic.id.as_str()) {
                    conn.execute("INSERT OR IGNORE INTO card_link_origins(card_id,study_set_id,original_node_id) VALUES(?,?,?)",
                        params![card.id, study.id, card.source_node_id])?;
                }
                card.source_node_id = Some(topic.id.clone());
                if card.is_question_manually_edited != Some(true) {
                    if let Some(&(group, pos, total)) = assignments.get(&card.id) {
                        card.question_mode = FlashcardQuestionMode::Cloze;
                        card.front_title = format!("{base_title} ({pos}/{total})");
                        card.cloze_markup = super::review_deck::isolate_cloze_markup(&combined_markup, group);
                        card.front_prompt = super::review_deck::masked_cloze_text(&card.cloze_markup);
                    }
                }
                if card.is_answer_manually_edited != Some(true) {
                    card.back_content = resolved_back.clone();
                }
                card.image_path = image_path.clone();
                card.tags = topic.labels.clone();
                card.color_index = color_index;
                card.document_id = document_id.clone();
                card.page_index = page_index;
                card.highlight_rect = highlight_rect.clone();
                if card != **old {
                    write_card(conn, &card)?;
                }
            }
        }
        if ordinary_cards.is_empty() {
            return Ok(());
        }
    }
    let targets: Vec<Option<&Flashcard>> = if ordinary_cards.is_empty() {
        vec![None]
    } else {
        ordinary_cards.into_iter().map(Some).collect()
    };
    for existing in targets {
        let mut card = existing.cloned().unwrap_or_else(|| Flashcard::new(&study.id, &study.title, "", "", ""));
        if existing.is_none() { card.source_excerpt_id = excerpt_id.map(str::to_owned); }
        if card.source_node_id.as_deref().is_some_and(|old| old != topic.id.as_str()) {
            conn.execute("INSERT OR IGNORE INTO card_link_origins(card_id,study_set_id,original_node_id) VALUES(?,?,?)",
                params![card.id, study.id, card.source_node_id])?;
        }
        card.source_node_id = Some(topic.id.clone());
        if card.is_question_manually_edited != Some(true) {
            card.question_mode = mode;
            let masked_title = review_sync::preview(title, true);
            card.front_title = if masked_title.is_empty() { "重点卡片".into() } else { masked_title.clone() };
            if cloze {
                card.cloze_markup = join(title, &body, "\n");
                card.front_prompt = review_sync::preview(&card.cloze_markup, true);
            } else {
                card.cloze_markup.clear();
                card.front_prompt = if mode == FlashcardQuestionMode::ExcerptToComment || masked_title.is_empty() {
                    plain_body.clone()
                } else {
                    masked_title
                };
            }
        }
        if card.is_answer_manually_edited != Some(true) {
            card.back_content = resolved_back.clone();
        }
        card.image_path = image_path.clone();
        card.tags = topic.labels.clone();
        card.color_index = color_index;
        card.document_id = document_id.clone();
        card.page_index = page_index;
        card.highlight_rect = highlight_rect.clone();
        if existing.is_none_or(|old| *old != card) {
            write_card(conn, &card)?;
        }
    }
    Ok(())
}

impl AexusDatabase{
    pub fn set_node_review_membership(&self,study_set_id:&str,node_id:&str,expected_revision:i64,action:&str)->Result<Vec<Flashcard>>{
        ensure!(matches!(action,"sync"|"remove"),"unknown review membership action");
        self.with_transaction(|conn|{
            let (study,topic)=checked_node(conn,study_set_id,node_id,expected_revision)?;
            let cards=linked(conn,&study,&topic)?;
            if action=="sync"{synchronize(conn,&study,&topic,&cards)?;}
            else{
                for card in cards{
                    conn.execute("DELETE FROM review_undo WHERE card_id=?",[&card.id])?;
                    conn.execute("DELETE FROM card_link_origins WHERE study_set_id=? AND card_id=?",params![study.id,card.id])?;
                    conn.execute("DELETE FROM native_geometry WHERE table_name='flashcards' AND row_id=?",[&card.id])?;
                    crate::db::rows::clear_card(conn, &card.id)?;
                    conn.execute("DELETE FROM flashcards WHERE study_set_id=? AND id=?",params![study.id,card.id])?;
                }
            }
            linked(conn,&study,&topic)
        })
    }

    pub fn store_card_comment_image(&self,study_set_id:&str,node_id:&str,expected_revision:i64,png_base64:&str)->Result<String>{
        ensure!(self.db_path!=Path::new(":memory:"),"comment media requires a persistent library");
        ensure!(png_base64.len()<=48*1024*1024,"PNG data exceeds 36 MiB");
        let bytes=STANDARD.decode(png_base64).context("无效 PNG Base64 编码")?;
        ensure!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"),"批注图片必须为 PNG");
        let reader=image::ImageReader::with_format(Cursor::new(&bytes),image::ImageFormat::Png);
        let (w,h)=reader.into_dimensions()?;
        ensure!(w>0 && h>0 && u64::from(w)*u64::from(h)<=32*1024*1024,"批注图片像素尺寸过大或无效");
        // Decode the entire PNG (including compressed pixel data) before storing an immutable revision.
        image::load_from_memory_with_format(&bytes,image::ImageFormat::Png).context("PNG 图像解码失败")?;
        let path=self.with_transaction(|conn|{
            checked_node(conn,study_set_id,node_id,expected_revision)?;
            let root=crate::portable_path::canonicalize_portable(&self.storage_root())?;
            let media=crate::portable_path::canonicalize_portable(&self.media_dir())?;
            ensure!(media.parent()==Some(root.as_path()) && media.is_dir(),"媒体目录不属于当前资料库");
            let mut staged=tempfile::Builder::new().prefix("comment_img_").suffix(".png").rand_bytes(20).tempfile_in(media)?;
            staged.write_all(&bytes)?;staged.as_file().sync_all()?;
            Ok(staged.into_temp_path())
        })?;
        // A failed transaction drops the staged path. Once returned, undo snapshots and archives may reference it.
        let name=path.to_str().context("media path is not representable in UTF-8")?.to_owned();
        path.keep().map_err(|e|e.error)?;
        Ok(name)
    }
}
