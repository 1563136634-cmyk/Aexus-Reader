use super::*;

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewQuestionRefresh {
    #[serde(rename = "updatedCardIDs")]
    pub updated_card_ids: Vec<String>,
    pub updated_count: usize,
    pub unchanged_count: usize,
    pub unlinked_card_count: usize,
    pub unavailable_source_count: usize,
    pub unmatched_split_cloze_count: usize,
    pub missing_card_count: usize,
}

// Sibling questions participate in split-cloze assignment even if only one is selected.
type SplitAssignments = HashMap<String, (usize, usize, usize)>;
type SplitSource = (String, String, bool, String);
type DeckSplitIndex = HashMap<(bool, String), Vec<Flashcard>>;

fn load_deck_splits(
    tx: &Connection,
    study_set_id: &str,
    deck_name: &str,
    aliases: &HashMap<String, String>,
) -> Result<DeckSplitIndex> {
    let cards: Vec<Flashcard> = crate::db::query_payloads(
        tx,
        "SELECT payload_json FROM flashcards WHERE study_set_id=?1 AND deck_name=?2
         AND id GLOB '*#c[0-9]*' ORDER BY id",
        params![study_set_id, deck_name],
    )?;
    let mut index: DeckSplitIndex = HashMap::new();
    for card in cards {
        if split_ordinal(&card.id).is_none() {
            continue;
        }
        let key = if let Some(node_id) = &card.source_node_id {
            let canonical = aliases.get(node_id).cloned().unwrap_or_else(|| node_id.clone());
            (true, canonical)
        } else if let Some(excerpt_id) = &card.source_excerpt_id {
            (false, excerpt_id.clone())
        } else {
            continue;
        };
        index.entry(key).or_default().push(card);
    }
    Ok(index)
}

#[derive(Default)]
struct Refresh {
    sources: HashMap<String, Sources>,
    deck_splits: HashMap<(String, String), DeckSplitIndex>,
    splits: HashMap<SplitSource, SplitAssignments>,
    result: ReviewQuestionRefresh,
}

impl Refresh {
    fn card(&mut self, tx: &Connection, card: &Flashcard) -> Result<()> {
        let source = card.source_node_id.as_deref().or(card.source_excerpt_id.as_deref());
        let Some(source) = source else {
            self.result.unlinked_card_count += 1;
            return Ok(());
        };
        let sources = match self.sources.entry(card.study_set_id.clone()) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => e.insert(Sources::load(tx, &card.study_set_id)?),
        };
        let Some(mut updated) = sources.derive(card)? else {
            self.result.unavailable_source_count += 1;
            return Ok(());
        };
        if !card.is_question_manually_edited.unwrap_or(false) && split_ordinal(&card.id).is_some() {
            let deck_key = (card.study_set_id.clone(), card.deck_name.clone());
            let canonical_source = if card.source_node_id.is_some() {
                sources.aliases.get(source).map(String::as_str).unwrap_or(source)
            } else {
                source
            };
            let source_key = (card.source_node_id.is_some(), canonical_source.to_owned());
            let key = (deck_key.0.clone(), deck_key.1.clone(), source_key.0, source_key.1.clone());
            if !self.splits.contains_key(&key) {
                let aliases = &sources.aliases;
                let deck_index = match self.deck_splits.entry(deck_key) {
                    std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                    std::collections::hash_map::Entry::Vacant(e) => {
                        e.insert(load_deck_splits(tx, &card.study_set_id, &card.deck_name, aliases)?)
                    }
                };
                let peers: Vec<&Flashcard> = deck_index
                    .get(&source_key)
                    .map(|list| list.iter().collect())
                    .unwrap_or_default();
                let computed = split_assignments(&peers, &updated.cloze_markup);
                self.splits.insert(key.clone(), computed);
            }
            let assignment = &self.splits[&key];
            let Some(&(group, position, count)) = assignment.get(&card.id) else {
                self.result.unmatched_split_cloze_count += 1;
                return Ok(());
            };
            updated.question_mode = Mode::Cloze;
            updated.front_title = format!("{} ({position}/{count})", updated.front_title);
            updated.cloze_markup = cloze_text(&updated.cloze_markup, ClozeText::Isolate(group));
            updated.front_prompt = cloze_text(&updated.cloze_markup, ClozeText::Mask);
        }
        if &updated == card {
            self.result.unchanged_count += 1;
        } else {
            update_existing(tx, card, &updated)?;
            tx.execute("DELETE FROM review_undo WHERE card_id=?1", [&card.id])?;
            self.result.updated_card_ids.push(card.id.clone());
            self.result.updated_count += 1;
        }
        Ok(())
    }
}

impl AexusDatabase {
    pub fn refresh_existing_review_questions(&self, card_ids: &[String]) -> Result<ReviewQuestionRefresh> {
        if card_ids.is_empty() {
            return Ok(ReviewQuestionRefresh::default());
        }
        let mut seen = HashSet::new();
        let ids: Vec<_> = card_ids.iter().map(String::as_str).filter(|id| seen.insert(*id)).collect();
        self.with_transaction(|tx| {
            let mut refresh = Refresh::default();
            for chunk in ids.chunks(256) {
                let binds = std::iter::repeat_n("?", chunk.len()).collect::<Vec<_>>().join(",");
                let sql = format!(
                    "SELECT f.id,f.payload_json FROM flashcards f LEFT JOIN study_sets s ON s.id=f.study_set_id
                     WHERE coalesce(s.is_trashed,0)=0 AND f.id IN ({binds})"
                );
                let mut stmt = tx.prepare(&sql)?;
                let mut found = HashMap::new();
                for row in stmt.query_map(rusqlite::params_from_iter(chunk), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (id, raw) = row?;
                    let card: Flashcard = serde_json::from_str(&raw)?;
                    ensure!(card.id == id, "Card payload has an inconsistent ID");
                    found.insert(id, card);
                }
                for &id in chunk {
                    if let Some(card) = found.get(id) {
                        refresh.card(tx, card)?;
                    } else {
                        refresh.result.missing_card_count += 1;
                    }
                }
            }
            Ok(refresh.result)
        })
    }

    pub fn refresh_existing_review_cards(
        &self,
        scope: Option<&str>,
        deck: Option<&str>,
        raw_ids: &[String],
    ) -> Result<Value> {
        self.with_transaction(|tx| {
            let cards: Vec<Flashcard> = crate::db::query_payloads(
                tx,
                "SELECT f.payload_json FROM flashcards f LEFT JOIN study_sets s ON s.id=f.study_set_id
                 WHERE coalesce(s.is_trashed,0)=0 AND (?1 IS NULL OR f.study_set_id=?1)
                 AND (?2 IS NULL OR f.deck_name=?2) ORDER BY f.id",
                params![scope, deck],
            )?;
            let selected = raw_ids.iter()
                .map(|id| pick_review_card(&cards, id).map(|card| card.id.as_str()))
                .collect::<Result<HashSet<_>>>()?;
            let mut refresh = Refresh::default();
            let mut requested = 0;
            for card in &cards {
                if raw_ids.is_empty() || selected.contains(card.id.as_str()) {
                    requested += 1;
                    refresh.card(tx, card)?;
                }
            }
            let result = refresh.result;
            let mut json = serde_json::to_value(&result)?;
            json["requestedCount"] = json!(requested);
            json["skippedCount"] = json!(result.unlinked_card_count + result.unavailable_source_count + result.unmatched_split_cloze_count);
            Ok(json)
        })
    }
}
