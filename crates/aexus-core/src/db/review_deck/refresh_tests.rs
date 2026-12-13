use super::{AexusDatabase, Excerpt, Flashcard, Mode};
use crate::StudySet;
use aexus_review::ReviewRating;
use anyhow::Result;
use serde_json::json;

#[test]
fn exact_refresh_preserves_manual_questions_schedule_history_and_request_order() -> Result<()> {
    let db = AexusDatabase::open_in_memory()?;
    let study = StudySet::new("refresh", vec![]);
    db.upsert_study_set(&study)?;
    let excerpt: Excerpt = serde_json::from_value(json!({
        "id":"source", "studySetID":study.id, "documentID":"doc", "pageIndex":7,
        "text":"Current excerpt", "colorIndex":4, "tags":["source tag"], "createdAt":1, "updatedAt":2
    }))?;
    db.upsert_excerpt(&excerpt)?;
    let mut manual = Flashcard::new(&study.id, "deck", "Personal title", "Personal prompt", "Old back");
    manual.id = "a-manual".into();
    manual.source_excerpt_id = Some(excerpt.id.clone());
    manual.question_mode = Mode::Cloze;
    manual.cloze_markup = "{{c3::personal}}".into();
    manual.is_question_manually_edited = Some(true);
    db.upsert_flashcard(&manual)?;
    for (id, source) in [("z-auto", Some("source")), ("stable", Some("source")),
        ("unlinked", None), ("unavailable", Some("gone")), ("split#c3", Some("source"))] {
        let mut card = Flashcard::new(&study.id, "deck", "", "", "");
        card.id = id.into();
        card.source_excerpt_id = source.map(str::to_owned);
        db.upsert_flashcard(&card)?;
    }
    db.refresh_existing_review_questions(&["stable".into()])?;
    for card in db.list_flashcards(Some(&study.id), None)? {
        db.rate_flashcard(&card.id, ReviewRating::Good, 320)?;
    }
    let logs = db.list_review_logs(Some(&study.id))?;
    assert_eq!(logs.len(), 6);
    let mut expected = db.get_flashcard(&manual.id)?.unwrap();
    expected.back_content = excerpt.text.clone();
    expected.document_id = Some(excerpt.document_id.clone());
    expected.page_index = Some(excerpt.page_index);
    expected.tags = excerpt.tags.clone();
    expected.color_index = excerpt.color_index;

    let writes = || db.with_conn(|conn| Ok(conn.query_row("SELECT total_changes()", [], |r| r.get::<_, i64>(0))?));
    let before_empty = writes()?;
    let empty = db.refresh_existing_review_questions(&[])?;
    assert!(empty.updated_card_ids.is_empty());
    assert_eq!(writes()?, before_empty);

    let mut ids = vec!["z-auto".into(), "z-aut".into(), "Z-AUTO".into()];
    ids.extend((0..257).map(|i| format!("missing-{i}")));
    ids.extend(["a-manual", "z-auto", "a-manual", "stable", "unlinked", "unavailable", "split#c3"].map(str::to_owned));
    let changes = db.refresh_existing_review_questions(&ids)?;
    assert_eq!(changes.updated_card_ids, ["z-auto", "a-manual"]);
    assert_eq!((changes.updated_count, changes.unchanged_count, changes.unlinked_card_count,
        changes.unavailable_source_count, changes.unmatched_split_cloze_count, changes.missing_card_count),
        (2, 1, 1, 1, 1, 259));
    assert_eq!(db.get_flashcard(&manual.id)?.unwrap(), expected);
    assert_eq!(db.list_review_logs(Some(&study.id))?, logs);
    assert_eq!(db.list_flashcards(Some(&study.id), None)?.len(), 6);
    let undos = db.with_conn(|conn| {
        let mut stmt = conn.prepare("SELECT card_id FROM review_undo ORDER BY card_id")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })?;
    assert_eq!(undos, ["split#c3", "stable", "unavailable", "unlinked"]);
    Ok(())
}

#[test]
fn generating_named_deck_preserves_untitled_deck_and_handles_renamed_deck_id_reuse() -> Result<()> {
    use super::ReviewDeckGenerationOptions;

    let db = AexusDatabase::open_in_memory()?;
    let study = StudySet::new("Isolation Study", vec![]);
    db.upsert_study_set(&study)?;
    let excerpt: Excerpt = serde_json::from_value(json!({
        "id": "ex-1",
        "studySetID": study.id,
        "documentID": "doc-1",
        "pageIndex": 0,
        "text": "Distributed consensus requires quorum agreement.",
        "colorIndex": 1,
        "tags": [],
        "createdAt": 1,
        "updatedAt": 2
    }))?;
    db.upsert_excerpt(&excerpt)?;

    // 1. Existing untitled deck card must remain untouched when generating a named deck.
    let mut untitled = Flashcard::new(&study.id, "", "Untitled", "Untitled Q", "Untitled A");
    untitled.id = "untitled-card".into();
    untitled.source_excerpt_id = Some(excerpt.id.clone());
    db.upsert_flashcard(&untitled)?;
    db.rate_flashcard(&untitled.id, ReviewRating::Good, 500)?;

    let deck_a = db.generate_review_deck(
        &study.id,
        &ReviewDeckGenerationOptions {
            deck_name: Some("Deck A".into()),
            ..Default::default()
        },
    )?;
    assert_eq!(deck_a.len(), 1);
    assert_eq!(deck_a[0].deck_name, "Deck A");
    let still_untitled = db.get_flashcard(&untitled.id)?.expect("untitled card preserved");
    assert_eq!(still_untitled.deck_name, "");
    assert_eq!(still_untitled.reps, 1);

    // 2. Rename Deck A -> Deck B, then regenerate Deck A: must succeed with a fresh non-colliding ID.
    let moved = db.rename_review_deck(&study.id, "Deck A", "Deck B")?;
    assert_eq!(moved, 1);
    let deck_a_again = db.generate_review_deck(
        &study.id,
        &ReviewDeckGenerationOptions {
            deck_name: Some("Deck A".into()),
            ..Default::default()
        },
    )?;
    assert_eq!(deck_a_again.len(), 1);
    assert_eq!(deck_a_again[0].deck_name, "Deck A");
    assert_ne!(deck_a_again[0].id, deck_a[0].id);
    assert_eq!(db.list_flashcards(Some(&study.id), None)?.len(), 3);
    Ok(())
}

#[test]
fn appending_excerpt_comment_preserves_manual_flashcard_answer() -> Result<()> {
    use crate::CommentBlockKind;

    let db = AexusDatabase::open_in_memory()?;
    let study = StudySet::new("Comment Preserve", vec![]);
    db.upsert_study_set(&study)?;
    let excerpt: Excerpt = serde_json::from_value(json!({
        "id": "ex-comment",
        "studySetID": study.id,
        "documentID": "doc-1",
        "pageIndex": 0,
        "text": "Original excerpt",
        "colorIndex": 0,
        "tags": [],
        "createdAt": 1,
        "updatedAt": 2
    }))?;
    db.upsert_excerpt(&excerpt)?;
    let added = db.append_excerpt_comment(&excerpt.id, CommentBlockKind::PlainText, "Initial note", None)?;
    let topic_id = added["nodeID"].as_str().unwrap().to_owned();

    let mut manual = Flashcard::new(&study.id, "Deck", "Q", "Front", "My custom answer");
    manual.id = "card-manual".into();
    manual.source_node_id = Some(topic_id.clone());
    manual.source_excerpt_id = Some(excerpt.id.clone());
    manual.is_answer_manually_edited = Some(true);
    db.upsert_flashcard(&manual)?;

    let mut auto = Flashcard::new(&study.id, "Deck", "Q", "Front", "Old auto back");
    auto.id = "card-auto".into();
    auto.source_node_id = Some(topic_id.clone());
    auto.source_excerpt_id = Some(excerpt.id.clone());
    db.upsert_flashcard(&auto)?;

    db.append_study_topic_comment(&study.id, &topic_id, CommentBlockKind::PlainText, "New comment", None)?;
    assert_eq!(db.get_flashcard(&manual.id)?.unwrap().back_content, "My custom answer");
    assert!(db.get_flashcard(&auto.id)?.unwrap().back_content.contains("New comment"));
    Ok(())
}

#[test]
fn split_cloze_collapse_preserves_semantic_match_and_reviewed_siblings() -> Result<()> {
    use super::ReviewDeckGenerationOptions;

    let db = AexusDatabase::open_in_memory()?;
    let study = StudySet::new("Cloze Collapse", vec![]);
    db.upsert_study_set(&study)?;
    let mut excerpt: Excerpt = serde_json::from_value(json!({
        "id": "ex-split",
        "studySetID": study.id,
        "documentID": "doc-1",
        "pageIndex": 0,
        "text": "TCP uses {{c1::three-way handshake}} and {{c2::sliding window}}.",
        "colorIndex": 2,
        "tags": [],
        "createdAt": 1,
        "updatedAt": 2
    }))?;
    db.upsert_excerpt(&excerpt)?;

    let opts = ReviewDeckGenerationOptions {
        deck_name: Some("Net".into()),
        split_cloze: true,
        ..Default::default()
    };
    let generated = db.generate_review_deck(&study.id, &opts)?;
    assert_eq!(generated.len(), 2);
    let card_c1 = generated.iter().find(|c| c.id.ends_with("#c1")).unwrap();
    let card_c2 = generated.iter().find(|c| c.id.ends_with("#c2")).unwrap();
    assert_ne!(card_c1.id, card_c2.id);

    // Give c1 review history and c2 a custom manual answer + review history.
    db.rate_flashcard(&card_c1.id, ReviewRating::Good, 400)?;
    db.rate_flashcard(&card_c2.id, ReviewRating::Hard, 600)?;
    let mut c2_edited = db.get_flashcard(&card_c2.id)?.unwrap();
    c2_edited.back_content = "Custom window note".into();
    c2_edited.is_answer_manually_edited = Some(true);
    db.upsert_flashcard(&c2_edited)?;

    // Collapse source down to only the c2 deletion (removing c1).
    excerpt.text = "TCP uses three-way handshake and {{c2::sliding window}}.".into();
    excerpt.updated_at = 3.0;
    db.upsert_excerpt(&excerpt)?;

    let after = db.generate_review_deck(&study.id, &opts)?;
    // Both the surviving c2 card (semantically matched & collapsed to base ID) and
    // the unmatched reviewed c1 sibling survive with completely separate review logs.
    assert_eq!(after.len(), 2);
    let surviving = after.iter().find(|c| c.id != card_c1.id).expect("collapsed c2 card");
    assert_eq!(surviving.back_content, "Custom window note");
    assert_eq!(surviving.reps, 1);

    // Unmatched c1 carried real review history and must NOT be deleted or have its logs reassigned.
    let preserved_c1 = db.get_flashcard(&card_c1.id)?.expect("reviewed sibling must survive collapse");
    assert_eq!(preserved_c1.reps, 1);
    let logs = db.list_review_logs(Some(&study.id))?;
    assert_eq!(logs.iter().filter(|l| l.card_id == card_c1.id).count(), 1);
    assert_eq!(logs.iter().filter(|l| l.card_id == surviving.id).count(), 1);
    Ok(())
}

#[test]
fn patching_composite_card_back_marks_manual_answer_and_survives_sync() -> Result<()> {
    use crate::CommentBlockKind;

    let db = AexusDatabase::open_in_memory()?;
    let study = StudySet::new("Composite Patch", vec![]);
    db.upsert_study_set(&study)?;
    let excerpt: Excerpt = serde_json::from_value(json!({
        "id": "ex-comp",
        "studySetID": study.id,
        "documentID": "doc-1",
        "pageIndex": 0,
        "text": "Raft leader election",
        "colorIndex": 1,
        "tags": [],
        "createdAt": 1,
        "updatedAt": 2
    }))?;
    db.upsert_excerpt(&excerpt)?;
    db.append_excerpt_comment(&excerpt.id, CommentBlockKind::PlainText, "First note", None)?;
    db.append_excerpt_comment(&excerpt.id, CommentBlockKind::PlainText, "Second note", None)?;
    db.sync_flashcards_from_study(&study.id)?;
    let cards = db.list_flashcards(Some(&study.id), None)?;
    let card = cards.iter().find(|c| c.source_excerpt_id.as_deref() == Some("ex-comp")).unwrap();

    // Multi-comment card back cannot write cleanly back to a single comment block,
    // so patching backContent must set is_answer_manually_edited = Some(true).
    let expected = json!({ "backContent": card.back_content }).as_object().unwrap().clone();
    let changes = json!({ "backContent": "Curated synthesis answer" }).as_object().unwrap().clone();
    let patched = db.patch_flashcard_text(&card.id, &expected, &changes)?;
    assert_eq!(patched.back_content, "Curated synthesis answer");
    assert_eq!(patched.is_answer_manually_edited, Some(true));

    // Subsequent sync and refresh must preserve the manual answer.
    db.sync_flashcards_from_study(&study.id)?;
    assert_eq!(db.get_flashcard(&card.id)?.unwrap().back_content, "Curated synthesis answer");
    db.refresh_existing_review_questions(std::slice::from_ref(&card.id))?;
    assert_eq!(db.get_flashcard(&card.id)?.unwrap().back_content, "Curated synthesis answer");
    Ok(())
}
