use super::*;
use aexus_review::cloze::{has_cloze_markup, normalize_cloze_markup};
use aexus_review::FlashcardQuestionMode;
use anyhow::ensure;
use serde_json::{Map, Value};

mod origin;
#[cfg(test)]
mod tests;

type Fields = Map<String, Value>;
const QUESTION: [&str; 4] = ["frontTitle", "frontPrompt", "questionMode", "clozeMarkup"];
const EDITABLE: [&str; 9] = [
    "frontTitle", "frontPrompt", "backContent", "clozeMarkup", "tags", "isStarred",
    "deckName", "questionMode", "colorIndex",
];

fn normalized(text: &str) -> String {
    text.replace("\r\n", "\n").trim().to_owned()
}

fn compare_fields(card: &Value, expected: &Fields) -> Result<()> {
    for (key, value) in expected {
        ensure!(EDITABLE.contains(&key.as_str()), "不可编辑的卡片字段 {key}");
        ensure!(card.get(key) == Some(value), "卡片字段 {key} 已发生变化");
    }
    Ok(())
}

fn apply_patch(before: &Flashcard, mut payload: Value, changes: &Fields) -> Result<Flashcard> {
    for (key, next) in changes {
        payload[key] = next.clone();
    }
    let mut card: Flashcard = serde_json::from_value(payload).context("无效的卡片字段类型或题型")?;
    if changes.contains_key("colorIndex") {
        ensure!((0..16).contains(&card.color_index), "无效的卡片颜色");
    }
    if changes.contains_key("deckName") {
        let deck = card.deck_name.trim();
        card.deck_name = if deck.is_empty() { before.deck_name.clone() } else { deck.to_owned() };
    }
    if changes.contains_key("tags") {
        card.tags = card.tags.iter().flat_map(|tag| tag.split(|ch: char| ch.is_whitespace() || ch == ',' || ch == '#'))
            .filter(|tag| !tag.is_empty()).map(str::to_owned).collect();
    }

    let mode_changed = before.question_mode != card.question_mode;
    let question = changes.contains_key("frontTitle") || changes.contains_key("frontPrompt")
        || changes.contains_key("clozeMarkup") || mode_changed;
    if question {
        let prompt_changed = normalized(&card.front_prompt) != normalized(&before.front_prompt);
        if card.front_prompt.is_empty() { card.front_prompt.clone_from(&card.front_title); }
        let body_changed = if card.question_mode == FlashcardQuestionMode::Cloze {
            card.cloze_markup = normalize_cloze_markup(&card.cloze_markup);
            if has_cloze_markup(&card.cloze_markup) {
                card.front_prompt = review_deck::masked_cloze_text(&card.cloze_markup);
            }
            normalized(&card.cloze_markup) != normalized(&normalize_cloze_markup(&before.cloze_markup))
        } else {
            card.cloze_markup.clear();
            prompt_changed
        };
        if mode_changed || normalized(&card.front_title) != normalized(&before.front_title) || body_changed {
            card.is_question_manually_edited = Some(true);
        }
    }
    if changes.contains_key("backContent")
        && normalized(&card.back_content) != normalized(&before.back_content)
        && review_deck::is_split_cloze_id(&before.id)
    {
        card.is_answer_manually_edited = Some(true);
    }
    Ok(card)
}

fn check_removal(conn: &Connection, id: &str, expected: &Fields) -> Result<()> {
    ensure!(expected.len() == EDITABLE.len(), "删除卡片需要完整的可编辑字段快照");
    let card = read_card(conn, id)?.context("复习卡已不存在")?;
    compare_fields(&serde_json::to_value(card)?, expected)
}

pub(super) fn remove_card(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM review_undo WHERE card_id=?1", [id])?;
    conn.execute("DELETE FROM flashcards WHERE id=?1", [id])?;
    crate::db::rows::clear_card(conn, id)?;
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(tag="action",rename_all="camelCase")]
pub enum ReviewBatch {
    Star { ids: Vec<String>, starred: bool },
    Remove { cards: Vec<(String,Fields)> },
}

impl AexusDatabase {
    pub fn apply_review_batch(&self, batch: &ReviewBatch) -> Result<()> {
        self.with_transaction(|conn| {
            let ids = match batch {
                ReviewBatch::Star { ids, starred } => {
                    // The caller sends only cards whose flag should change. Do not
                    // replace the rest of the payload or rebuild unchanged FTS rows.
                    let selected = serde_json::to_string(ids)?;
                    let updated = conn.execute(
                        "UPDATE flashcards SET payload_json=json_set(payload_json,'$.isStarred',json(?1))
                         WHERE id IN (SELECT value FROM json_each(?2))
                         AND coalesce(json_extract(payload_json,'$.isStarred'),0)<>?3",
                        params![starred.to_string(), selected, starred],
                    )?;
                    ensure!(updated == ids.len(), "所选卡片已变化，请刷新后重试");
                    selected
                }
                ReviewBatch::Remove { cards } => {
                    for (id, expected) in cards {
                        check_removal(conn, id, expected)?;
                    }
                    let selected = serde_json::to_string(&cards.iter().map(|(id,_)| id).collect::<Vec<_>>())?;
                    conn.execute("DELETE FROM flashcards WHERE id IN (SELECT value FROM json_each(?1))", [&selected])?;
                    for (id, _) in cards {
                        crate::db::rows::clear_card(conn, id)?;
                    }
                    selected
                }
            };
            conn.execute("DELETE FROM review_undo WHERE card_id IN (SELECT value FROM json_each(?1))", [&ids])?;
            Ok(())
        })
    }

    pub fn patch_flashcard_text(&self, id: &str, expected: &Fields, changes: &Fields) -> Result<Flashcard> {
        self.with_transaction(|conn| {
            let current = read_card(conn, id)?.context("复习卡已不存在")?;
            let payload = serde_json::to_value(&current)?;
            compare_fields(&payload, expected)?;
            for key in changes.keys() {
                ensure!(expected.contains_key(key), "缺少卡片字段 {key} 的原值");
            }
            if QUESTION.iter().any(|key| changes.contains_key(*key)) {
                ensure!(QUESTION.iter().all(|key| expected.contains_key(*key)), "编辑题面需要完整的题面原值");
            }
            let mut updated = apply_patch(&current, payload, changes)?;
            if current != updated {
                let back_propagated = origin::sync(conn, &current, &updated)?;
                if changes.contains_key("backContent")
                    && normalized(&updated.back_content) != normalized(&current.back_content)
                    && !back_propagated
                {
                    updated.is_answer_manually_edited = Some(true);
                }
                write_card(conn, &updated)?;
                conn.execute("DELETE FROM review_undo WHERE card_id=?1", [id])?;
            }
            Ok(updated)
        })
    }

    pub fn delete_review_card(&self, id: &str, expected: &Fields) -> Result<()> {
        self.with_transaction(|conn| {
            check_removal(conn, id, expected)?;
            remove_card(conn, id)
        })
    }

    pub fn delete_flashcard(&self, id: &str) -> Result<()> {
        self.with_transaction(|conn| remove_card(conn, id))
    }

    pub fn set_flashcard_due_date(&self, id: &str, due_date: i64) -> Result<Flashcard> {
        self.with_transaction(|conn| {
            let mut card = read_card(conn, id)?.context("复习卡已不存在")?;
            card.due_at = due_date as f64;
            write_card(conn, &card)?;
            Ok(card)
        })
    }
}
