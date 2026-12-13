use super::*;

pub(super) fn split_ordinal(id: &str) -> Option<usize> {
    let suffix = id.rsplit_once("#c")?.1;
    if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(suffix.parse().unwrap_or(usize::MAX))
}

fn split_position(title: &str) -> Option<(usize, usize)> {
    let end = title.strip_suffix(')')?.rsplit_once('(')?.1;
    let (p, n) = end.split_once('/')?;
    let p: usize = p.parse().ok()?;
    let n: usize = n.parse().ok()?;
    (p > 0 && p <= n).then(|| (p - 1, n))
}

pub(in crate::db) fn split_assignments(
    peers: &[&Flashcard],
    markup: &str,
) -> HashMap<String, (usize, usize, usize)> {
    let tokens = parse_cloze_tokens(markup);
    let groups: Vec<_> = tokens
        .iter()
        .map(|t| t.index)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let plain = cloze_text(markup, ClozeText::Plain);
    let isolated: HashMap<_, _> = groups
        .iter()
        .map(|&g| (g, cloze_text(markup, ClozeText::Isolate(g))))
        .collect();
    let answers: HashMap<_, Vec<_>> = groups
        .iter()
        .map(|&g| {
            (
                g,
                tokens
                    .iter()
                    .filter(|t| t.index == g)
                    .map(|t| t.answer.as_str())
                    .collect(),
            )
        })
        .collect();
    let mut result = HashMap::new();
    let mut used = HashSet::new();
    for pass in 0..3 {
        for &card in peers {
            if result.contains_key(&card.id) {
                continue;
            }
            let old = parse_cloze_tokens(&card.cloze_markup);
            if old.is_empty() || old.iter().any(|t| t.index != old[0].index) {
                continue;
            }
            let selected: Vec<_> = old.iter().map(|t| t.answer.as_str()).collect();
            let old_markup = normalize_cloze_markup(&card.cloze_markup);
            let positional = split_position(&card.front_title)
                .filter(|(_, n)| *n == groups.len())
                .and_then(|(i, _)| groups.get(i).copied())
                .or_else(|| {
                    (cloze_text(&card.cloze_markup, ClozeText::Plain) == plain)
                        .then(|| split_ordinal(&card.id))
                        .flatten()
                });
            let mut matches = groups
                .iter()
                .enumerate()
                .filter(|(_, g)| !used.contains(*g))
                .filter(|(_, g)| match pass {
                    0 => isolated[*g] == old_markup,
                    1 => answers[*g] == selected,
                    _ => Some(**g) == positional,
                });
            if let Some((i, &g)) = matches.next() {
                if matches.next().is_none() {
                    result.insert(card.id.clone(), (g, i + 1, groups.len()));
                    used.insert(g);
                }
            }
        }
    }
    result
}

pub(super) fn update_existing(
    tx: &Connection,
    card: &Flashcard,
    updated: &Flashcard,
) -> Result<()> {
    let (before, after) = (serde_json::to_value(card)?, serde_json::to_value(updated)?);
    let raw: String = tx.query_row(
        "SELECT payload_json FROM flashcards WHERE id=?1",
        [&card.id],
        |row| row.get(0),
    )?;
    let mut raw: Value = serde_json::from_str(&raw)?;
    for key in [
        "questionMode",
        "frontTitle",
        "frontPrompt",
        "backContent",
        "clozeMarkup",
        "sourceExcerptID",
        "documentID",
        "pageIndex",
        "highlightRect",
        "imagePath",
        "tags",
        "colorIndex",
    ] {
        if before[key] != after[key] {
            raw[key] = after[key].clone();
        }
    }
    ensure!(
        tx.execute(
            "UPDATE flashcards SET payload_json=?1 WHERE id=?2",
            params![raw.to_string(), card.id]
        )? == 1,
        "Card disappeared during refresh"
    );
    crate::db::rows::index_card(tx, updated)
}

fn progress_rank(a: &Flashcard, b: &Flashcard) -> std::cmp::Ordering {
    (a.reps > 0 || a.state != FlashcardState::New)
        .cmp(&(b.reps > 0 || b.state != FlashcardState::New))
        .then(a.reps.cmp(&b.reps))
        .then(a.stability.total_cmp(&b.stability))
        .then(a.sm2_interval.total_cmp(&b.sm2_interval))
        .then(
            a.last_reviewed_at
                .unwrap_or(0.)
                .total_cmp(&b.last_reviewed_at.unwrap_or(0.)),
        )
        .then_with(|| {
            split_ordinal(&a.id)
                .is_none()
                .cmp(&split_ordinal(&b.id).is_none())
        })
        .then_with(|| b.created_at.total_cmp(&a.created_at))
}

// Stage old history identities before assigning final ones. Two cloze groups may exchange
// ordinals in a single edit; sequential old -> final rebinding would merge their histories.
fn move_history(tx: &Connection, from: &str, to: &str) -> Result<()> {
    if from == to {
        return Ok(());
    }
    tx.execute("UPDATE review_logs SET card_id=?1,payload_json=json_set(payload_json,'$.cardID',?1) WHERE card_id=?2",params![to,from])?;
    tx.execute("UPDATE review_undo SET card_id=?1,before_json=json_set(before_json,'$.id',?1),after_json=json_set(after_json,'$.id',?1) WHERE card_id=?2",params![to,from])?;
    tx.execute("INSERT OR IGNORE INTO card_link_origins(card_id,study_set_id,original_node_id) SELECT ?1,study_set_id,original_node_id FROM card_link_origins WHERE card_id=?2",params![to,from])?;
    tx.execute("DELETE FROM card_link_origins WHERE card_id=?1", [from])?;
    Ok(())
}

pub(super) fn save_generated(
    tx: &Connection,
    sources: &Sources,
    source: &str,
    deck: &str,
    base: Flashcard,
    mut pool: Vec<Flashcard>,
    split: bool,
) -> Result<Vec<Flashcard>> {
    let key = format!("{source}#{deck}");
    let groups = parse_cloze_tokens(&base.cloze_markup)
        .iter()
        .map(|t| t.index)
        .collect::<BTreeSet<_>>();
    pool.sort_by(|a, b| progress_rank(b, a).then_with(|| a.id.cmp(&b.id)));
    let peers = pool
        .iter()
        .filter(|c| split_ordinal(&c.id).is_some())
        .collect::<Vec<_>>();
    let split = (split || !peers.is_empty()) && groups.len() > 1;
    let assignments = split_assignments(&peers, &base.cloze_markup);
    if pool
        .iter()
        .any(|c| c.is_question_manually_edited == Some(true))
    {
        let mut refreshed = Vec::new();
        for old in &pool {
            if let Some(mut new) = sources.derive(old)? {
                if old.is_question_manually_edited != Some(true) && split_ordinal(&old.id).is_some()
                {
                    let Some((g, pos, count)) = assignments.get(&old.id) else {
                        continue;
                    };
                    new.front_title = format!("{} ({pos}/{count})", new.front_title);
                    new.cloze_markup = cloze_text(&new.cloze_markup, ClozeText::Isolate(*g));
                    new.front_prompt = cloze_text(&new.cloze_markup, ClozeText::Mask);
                }
                update_existing(tx, old, &new)?;
                refreshed.push(new);
            }
        }
        return Ok(refreshed);
    }
    let id_available = |candidate: &str, reserved: &HashSet<String>| -> Result<bool> {
        if reserved.contains(candidate) {
            return Ok(false);
        }
        if pool.iter().any(|c| c.id == candidate) {
            return Ok(true);
        }
        let occupied: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM flashcards WHERE id=?1)",
            [candidate],
            |r| r.get(0),
        )?;
        Ok(!occupied)
    };
    let mut reserved_ids = HashSet::new();
    let mut wanted = Vec::new();
    if split {
        for (i, g) in groups.iter().enumerate() {
            let mut card = base.clone();
            let mut candidate = format!("{key}#c{g}");
            while !id_available(&candidate, &reserved_ids)? {
                let suffix = uuid::Uuid::new_v4().simple().to_string();
                candidate = format!("{key}#{}#c{g}", &suffix[..8]);
            }
            reserved_ids.insert(candidate.clone());
            card.id = candidate;
            card.front_title = format!("{} ({}/{})", base.front_title, i + 1, groups.len());
            card.cloze_markup = cloze_text(&base.cloze_markup, ClozeText::Isolate(*g));
            card.front_prompt = cloze_text(&card.cloze_markup, ClozeText::Mask);
            wanted.push((card, Some(*g)));
        }
    } else {
        let mut card = base;
        let only_group = (groups.len() == 1 && !peers.is_empty())
            .then(|| groups.iter().next().copied())
            .flatten();
        let mut candidate = pool
            .iter()
            .find(|c| split_ordinal(&c.id).is_none())
            .map(|c| c.id.clone())
            .unwrap_or_else(|| {
                if split_ordinal(&key).is_some() {
                    format!("{key}#base")
                } else {
                    key.clone()
                }
            });
        while !id_available(&candidate, &reserved_ids)? {
            let suffix = uuid::Uuid::new_v4().simple().to_string();
            candidate = format!("{key}#{}", &suffix[..8]);
        }
        reserved_ids.insert(candidate.clone());
        card.id = candidate;
        wanted.push((card, only_group));
    }
    let mut old_payloads = HashMap::<String, Value>::new();
    for old in &pool {
        let raw: String = tx.query_row(
            "SELECT payload_json FROM flashcards WHERE id=?1",
            [&old.id],
            |r| r.get(0),
        )?;
        old_payloads.insert(old.id.clone(), serde_json::from_str(&raw)?);
    }
    let mut claimed = HashSet::new();
    let mut matches = vec![None; wanted.len()];
    // Plan all semantic matches first (including when split peers collapse to a single group),
    // before falling back to old ordinals or the base card.
    if wanted.iter().any(|(_, group)| group.is_some()) {
        for (i, (_, group)) in wanted.iter().enumerate() {
            if let Some(old) = pool
                .iter()
                .find(|c| assignments.get(&c.id).is_some_and(|a| Some(a.0) == *group))
            {
                claimed.insert(old.id.clone());
                matches[i] = Some(old);
            }
        }
    }
    for (i, (new, _)) in wanted.iter().enumerate() {
        if matches[i].is_some() {
            continue;
        }
        let known = if split {
            pool.iter()
                .find(|c| !claimed.contains(&c.id) && c.id == new.id)
                .or_else(|| {
                    pool.iter()
                        .find(|c| !claimed.contains(&c.id) && split_ordinal(&c.id).is_none())
                })
        } else {
            pool.iter().find(|c| !claimed.contains(&c.id))
        };
        if let Some(old) = known {
            claimed.insert(old.id.clone());
            matches[i] = Some(old);
        }
    }
    // Preserve unmatched cards that carry independent review history or manually authored answers
    // instead of silently discarding them or merging their logs into another card.
    let preserved_ids: HashSet<String> = pool
        .iter()
        .filter(|old| {
            !claimed.contains(&old.id)
                && (old.is_answer_manually_edited == Some(true)
                    || old.is_question_manually_edited == Some(true)
                    || (split_ordinal(&old.id).is_some()
                        && (old.reps > 0 || old.state != FlashcardState::New)))
        })
        .map(|old| old.id.clone())
        .collect();
    for (new, group) in &mut wanted {
        if preserved_ids.contains(&new.id) {
            let mut candidate = new.id.clone();
            while preserved_ids.contains(&candidate) || !id_available(&candidate, &reserved_ids)? {
                let suffix = uuid::Uuid::new_v4().simple().to_string();
                candidate = match group {
                    Some(g) if split => format!("{key}#{}#c{g}", &suffix[..8]),
                    _ => format!("{key}#{}", &suffix[..8]),
                };
            }
            reserved_ids.insert(candidate.clone());
            new.id = candidate;
        }
    }
    let mut pending = Vec::new();
    let mut result = Vec::new();
    for old in &pool {
        if preserved_ids.contains(&old.id) {
            result.push(old.clone());
            continue;
        }
        let target = matches
            .iter()
            .position(|c| c.is_some_and(|c| c.id == old.id))
            .unwrap_or(0);
        if old.id != wanted[target].0.id {
            let temp = uuid::Uuid::new_v4().to_string();
            move_history(tx, &old.id, &temp)?;
            pending.push((temp, wanted[target].0.id.clone()));
        }
        crate::db::rows::clear_card(tx, &old.id)?;
        tx.execute("DELETE FROM flashcards WHERE id=?1", [&old.id])?;
    }
    for (i, (new, _)) in wanted.into_iter().enumerate() {
        let fields = serde_json::to_value(&new)?;
        let mut raw = matches[i]
            .and_then(|c| old_payloads.remove(&c.id))
            .unwrap_or_else(|| fields.clone());
        let preserve_answer = matches[i]
            .is_some_and(|old| old.is_answer_manually_edited == Some(true));
        for k in [
            "id",
            "studySetID",
            "deckName",
            "questionMode",
            "frontTitle",
            "frontPrompt",
            "backContent",
            "clozeMarkup",
            "sourceNodeID",
            "sourceExcerptID",
            "documentID",
            "pageIndex",
            "highlightRect",
            "imagePath",
            "tags",
            "colorIndex",
        ] {
            if k == "backContent" && preserve_answer {
                continue;
            }
            raw[k] = fields[k].clone();
        }
        let card: Flashcard = serde_json::from_value(raw.clone())?;
        tx.execute("INSERT INTO flashcards(id,study_set_id,deck_name,due_at,state,payload_json) VALUES(?1,?2,?3,?4,?5,?6)",
            params![card.id,card.study_set_id,card.deck_name,card.due_at,card.state.raw_value(),raw.to_string()])?;
        crate::db::rows::index_card(tx, &card)?;
        result.push(card);
    }
    for (from, to) in pending {
        move_history(tx, &from, &to)?;
    }
    Ok(result)
}
