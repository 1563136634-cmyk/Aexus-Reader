use super::*;
use crate::models::{now_millis, StudySet};
use crate::AexusDatabase;
use aexus_mind::{Sheet, Topic, Workbook};
use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

mod roundtrip;
mod scopes;
mod view;
mod isolation;
mod rollback;
mod review;
mod continuation;
mod continuation_links;
mod native_guards;
mod materialization;
mod frame_extensions;
mod layout;
mod layout_boundaries;
mod layout_membership;
mod layout_failure;

const DETAILS: &str = "aexus.margin.nodeDetails";
const LEGACY: &str = "aexus.margin.legacyNodeID";

struct Fixture {
    db: AexusDatabase,
    study: StudySet,
    revision: i64,
    book: Workbook,
    scope: StudyHistoryScope,
}

fn populate(db: &AexusDatabase) -> Result<(StudySet, i64, Workbook)> {
    let study = StudySet::new("History fixture", Vec::new());
    let mut root = Topic::new("Original");
    root.notes = "original body".into();
    root.extras.insert(LEGACY.into(), json!(format!("legacy-{}", study.id)));
    root.extras.insert(DETAILS.into(), json!({
        "title": "Original", "bodyText": "original body", "comments": [],
        "tags": [], "colorIndex": 2, "createdAt": 12.125, "updatedAt": 13.125,
        "unknownNative": {"large": i64::MAX, "keep": ["opaque", true]}
    }));
    let first = Sheet::new("First", root);
    let mut second = Sheet::new("Second", Topic::new("Second root"));
    second.foreign_id = Some(format!("foreign-{}", second.id));
    let mut book = Workbook::new(vec![first, second]);
    book.metadata.insert("activeSheetId".into(), json!(book.sheets[0].id));
    book.metadata.insert("unrelated".into(), json!({"keep": [1, 2, 3]}));
    book.resources.insert("unused.bin".into(), "AAECAw==".into());
    db.create_study_with_workbook(&study, &book)?;
    let (revision, book) = db.get_study_workbook(&study.id)?.context("materialized fixture")?;
    Ok((study, revision, book))
}

fn fixture() -> Result<Fixture> {
    let db = AexusDatabase::open_in_memory()?;
    let (study, revision, book) = populate(&db)?;
    let scope = db.open_study_history(&study.id)?;
    Ok(Fixture { db, study, revision, book, scope })
}

fn title_edit(book: &Workbook, title: &str) -> StudyHistoryEdit {
    let sheet = &book.sheets[0];
    let topic = &sheet.root;
    StudyHistoryEdit::CardTitle {
        sheet_id: sheet.id.clone(),
        topic_id: topic.id.clone(),
        expected_title: topic.title.clone(),
        expected_native: topic.extras.get(DETAILS)
            .and_then(|details| details["title"].as_str())
            .map(|title| StudyNativeTitleExpectation {
                node_id: topic.extras.get(LEGACY).and_then(Value::as_str)
                    .unwrap_or(&topic.id).to_owned(),
                title: title.to_owned(),
            }),
        next_title: title.into(),
    }
}

#[test]
fn repro_delete_cards_in_showcase_and_captured_excerpts() -> Result<()> {
    fn remove_topic_tree(sheet: &mut Sheet, id: &str) {
        fn prune(children: &mut Vec<Topic>, id: &str, removed: &mut Vec<String>) {
            children.retain_mut(|t| {
                if t.id == id {
                    fn collect(t: &Topic, out: &mut Vec<String>) {
                        out.push(t.id.clone());
                        if let Some(l) = t.extras.get("aexus.margin.legacyNodeID").and_then(Value::as_str) {
                            out.push(l.to_owned());
                        }
                        for c in &t.children { collect(c, out); }
                    }
                    collect(t, removed);
                    false
                } else {
                    prune(&mut t.children, id, removed);
                    true
                }
            });
        }
        let mut removed = Vec::new();
        prune(&mut sheet.root.children, id, &mut removed);
        prune(&mut sheet.floating, id, &mut removed);
        sheet.boundaries.iter_mut().for_each(|b| b.topics.retain(|t| !removed.contains(t)));
        sheet.boundaries.retain(|b| !b.topics.is_empty() || b.fixed_rect().is_some());
        sheet.summaries.iter_mut().for_each(|s| s.topics.retain(|t| !removed.contains(t)));
        sheet.summaries.retain(|s| !s.topics.is_empty());
        sheet.relationships.retain(|r| !removed.contains(&r.source) && !removed.contains(&r.target));
    }

    let dir = tempfile::tempdir()?;
    let db = AexusDatabase::open(dir.path().join("repro.sqlite"))?;
    crate::showcase::seed_demo_workspace_if_empty(&db)?;
    let studies = db.list_study_sets(false)?;
    for study in &studies {
        // Test 1: delete EVERY child & grandchild in showcase study sets (including nodes inside boundaries/cross-links)
        let (mut rev, mut book) = db.get_study_workbook(&study.id)?.context("wb")?;
        let scope = db.open_study_history(&study.id)?;
        // First try deleting a child inside the boundary/relationship!
        let mut all_ids = Vec::new();
        fn collect_all(t: &Topic, out: &mut Vec<String>) {
            for c in &t.children {
                collect_all(c, out);
                out.push(c.id.clone());
            }
        }
        collect_all(&book.sheets[0].root, &mut all_ids);
        for id in all_ids {
            let mut next = book.clone();
            remove_topic_tree(&mut next.sheets[0], &id);
            let res = db.save_study_workbook_recorded(
                &scope,
                &StudyHistoryEdit::Workbook {
                    source: Box::new(book.clone()),
                    workbook: Box::new(next),
                    history_group_id: format!("del-{id}"),
                },
                rev,
                None,
            );
            if let Err(ref e) = res {
                eprintln!("DELETE FAILED in study {} for topic {}: {:?}", study.title, id, e);
            }
            let commit = res?;
            rev = commit.revision;
            book = commit.workbook;
        }
    }

    // Test 2: capture a graphic excerpt (LassoImage with image_path -> partial nodeDetails!) and delete it!
    let study = &studies[0];
    let doc_id = &study.document_ids[0];
    let png_path = dir.path().join("lasso.png");
    image::RgbaImage::from_pixel(120, 80, image::Rgba([20, 100, 200, 255])).save(&png_path)?;
    let mut lasso = crate::models::Excerpt::new(&study.id, doc_id, 0, "套索摘录 · P.1", 2);
    lasso.kind = crate::models::ExcerptKind::LassoImage;
    lasso.image_path = Some(png_path.to_string_lossy().into_owned());
    let saved = db.capture_excerpt(lasso, Some(true), 0, None)?;
    let lasso_node_id = saved.linked_node_id.clone().context("lasso node")?;
    let (rev, book) = db.get_study_workbook(&study.id)?.context("wb2")?;
    let scope = db.open_study_history(&study.id)?;
    let mut next = book.clone();
    remove_topic_tree(&mut next.sheets[0], &lasso_node_id);
    let res = db.save_study_workbook_recorded(
        &scope,
        &StudyHistoryEdit::Workbook {
            source: Box::new(book),
            workbook: Box::new(next),
            history_group_id: "del-lasso".into(),
        },
        rev,
        None,
    );
    if let Err(ref e) = res {
        eprintln!("DELETE LASSO NODE FAILED: {:?}", e);
    }
    let commit = res?;
    // Now also test editing the lasso node THEN deleting it!
    let mut lasso2 = crate::models::Excerpt::new(&study.id, doc_id, 0, "套索摘录 · P.1", 3);
    lasso2.kind = crate::models::ExcerptKind::LassoImage;
    lasso2.image_path = Some(png_path.to_string_lossy().into_owned());
    let saved2 = db.capture_excerpt(lasso2, Some(true), 0, None)?;
    let lasso2_id = saved2.linked_node_id.clone().context("lasso2 node")?;
    let (rev2, book2) = db.get_study_workbook(&study.id)?.context("wb3")?;
    let scope2 = db.open_study_history(&study.id)?;
    // Move/recolor/edit lasso2 so rich_cards::mirror creates a mindmap_nodes row (OWNED=true)
    let mut edited = book2.clone();
    if let Some(t) = edited.sheets[0].find_mut(&lasso2_id) {
        t.title = "Edited lasso".into();
        if let Some(d) = t.extras.get_mut("aexus.margin.nodeDetails") {
            d["title"] = json!("Edited lasso");
        }
    }
    let c1 = db.save_study_workbook_recorded(
        &scope2,
        &StudyHistoryEdit::Workbook {
            source: Box::new(book2),
            workbook: Box::new(edited),
            history_group_id: "edit-lasso2".into(),
        },
        rev2,
        None,
    )?;
    // Now DELETE lasso2!
    let mut deleted = c1.workbook.clone();
    remove_topic_tree(&mut deleted.sheets[0], &lasso2_id);
    let res2 = db.save_study_workbook_recorded(
        &scope2,
        &StudyHistoryEdit::Workbook {
            source: Box::new(c1.workbook),
            workbook: Box::new(deleted),
            history_group_id: "del-lasso2".into(),
        },
        c1.revision,
        None,
    );
    if let Err(ref e) = res2 {
        eprintln!("DELETE EDITED LASSO NODE FAILED: {:?}", e);
    }
    res2?;
    let _ = commit;
    Ok(())
}

#[test]
fn deleting_legacy_partial_node_details_card_succeeds_while_external_vendor_mutation_still_blocks() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = AexusDatabase::open(dir.path().join("legacy-partial.sqlite"))?;
    crate::showcase::seed_demo_workspace_if_empty(&db)?;
    let study = db.list_study_sets(false)?.into_iter().next().context("study")?;
    let doc_id = study.document_ids[0].clone();
    let png_path = dir.path().join("legacy-lasso.png");
    image::RgbaImage::from_pixel(100, 80, image::Rgba([30, 120, 210, 255])).save(&png_path)?;

    let mut ex = crate::models::Excerpt::new(&study.id, &doc_id, 0, "套索摘录 · P.1", 2);
    ex.kind = crate::models::ExcerptKind::LassoImage;
    ex.image_path = Some(png_path.to_string_lossy().into_owned());
    let saved = db.capture_excerpt(ex, Some(true), 0, None)?;
    let node_id = saved.linked_node_id.clone().context("node id")?;

    // Simulate a pre-fix v1.0.5 database where study_mind_maps only retained partial nodeDetails
    // (missing id & studySetID) while mindmap_nodes already had the full owned projection row.
    let (rev, mut book) = db.get_study_workbook(&study.id)?.context("wb")?;
    if let Some(t) = book.sheets[0].find_mut(&node_id) {
        t.extras.insert(
            DETAILS.into(),
            json!({
                "excerptID": saved.id,
                "documentID": doc_id,
                "pageIndex": 0,
                "imagePath": png_path.to_string_lossy(),
                "colorIndex": 2,
            }),
        );
    }
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE study_mind_maps SET payload_json=?1 WHERE study_set_id=?2",
            params![serde_json::to_string(&book)?, study.id],
        )?;
        Ok(())
    })?;

    // Deleting the legacy partial card must succeed cleanly AND support undo/redo!
    let (rev_before, current) = db.get_study_workbook(&study.id)?.context("wb2")?;
    assert_eq!(rev_before, rev);
    let scope = db.open_study_history(&study.id)?;
    let mut deleted = current.clone();
    deleted.sheets[0].remove_topic(&node_id);
    let commit = db.save_study_workbook_recorded(
        &scope,
        &StudyHistoryEdit::Workbook {
            source: Box::new(current.clone()),
            workbook: Box::new(deleted.clone()),
            history_group_id: "del-legacy-partial".into(),
        },
        rev_before,
        None,
    )?;
    assert!(commit.workbook.sheets[0].find(&node_id).is_none());

    // Undo restores the card, then an external vendor mutation in mindmap_nodes MUST still conflict.
    let undone = db.restore_study_history(
        &scope,
        token(&commit)?,
        HistoryDirection::Undo,
        commit.revision,
    )?;
    assert!(undone.workbook.sheets[0].find(&node_id).is_some());
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE mindmap_nodes SET payload_json=json_set(payload_json,'$.externalVendorFlag',true) WHERE id=?1",
            [&node_id],
        )?;
        Ok(())
    })?;
    let blocked = db.save_study_workbook_recorded(
        &scope,
        &StudyHistoryEdit::Workbook {
            source: Box::new(undone.workbook),
            workbook: Box::new(deleted),
            history_group_id: "del-after-vendor".into(),
        },
        undone.revision,
        None,
    );
    assert!(matches!(blocked, Err(StudyHistoryError::RowConflict { ref table, .. }) if table == "mindmap_nodes"));
    Ok(())
}

#[test]
fn deleting_cards_after_js_integer_float_roundtrip_succeeds_without_false_conflict() -> Result<()> {
    fn coerce_js_numbers(value: &mut Value) {
        match value {
            Value::Number(n) => {
                if let Some(f) = n.as_f64() {
                    if f.is_finite() && f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 {
                        *value = json!(f as i64);
                    }
                }
            }
            Value::Array(items) => items.iter_mut().for_each(coerce_js_numbers),
            Value::Object(map) => map.values_mut().for_each(coerce_js_numbers),
            _ => {}
        }
    }

    let dir = tempfile::tempdir()?;
    let db = AexusDatabase::open(dir.path().join("js-roundtrip-delete.sqlite"))?;
    crate::showcase::seed_demo_workspace_if_empty(&db)?;
    let study = db.list_study_sets(false)?.into_iter().next().context("study")?;
    let doc_id = study.document_ids[0].clone();
    let png_path = dir.path().join("freehand.png");
    image::RgbaImage::from_pixel(160, 120, image::Rgba([20, 100, 200, 255])).save(&png_path)?;

    let mut ex = crate::models::Excerpt::new(&study.id, &doc_id, 0, "套索摘录 · P.1", 2);
    ex.kind = crate::models::ExcerptKind::LassoImage;
    ex.image_path = Some(png_path.to_string_lossy().into_owned());
    let saved = db.capture_excerpt(ex, Some(true), 0, None)?;
    let node_id = saved.linked_node_id.clone().context("node id")?;

    // Simulate JS JSON.stringify turning 236.0/92.0/370.0/140.0/240.0/180.0 into JSON integers.
    let (rev, book) = db.get_study_workbook(&study.id)?.context("wb")?;
    let mut js_value = serde_json::to_value(&book)?;
    coerce_js_numbers(&mut js_value);
    let js_source: Workbook = serde_json::from_value(js_value)?;
    let mut js_deleted = js_source.clone();
    js_deleted.sheets[0].remove_topic(&node_id);

    let scope = db.open_study_history(&study.id)?;
    let commit = db.save_study_workbook_recorded(
        &scope,
        &StudyHistoryEdit::Workbook {
            source: Box::new(js_source),
            workbook: Box::new(js_deleted),
            history_group_id: "del-after-js-roundtrip".into(),
        },
        rev,
        None,
    )?;
    assert!(commit.workbook.sheets[0].find(&node_id).is_none());
    let undone = db.restore_study_history(&scope, token(&commit)?, HistoryDirection::Undo, commit.revision)?;
    assert!(undone.workbook.sheets[0].find(&node_id).is_some());
    Ok(())
}

#[test]
fn deleting_merged_excerpt_then_deleting_surviving_card_succeeds_without_conflict() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = AexusDatabase::open(dir.path().join("merged-excerpt-delete.sqlite"))?;
    crate::showcase::seed_demo_workspace_if_empty(&db)?;
    let study = db.list_study_sets(false)?.into_iter().next().context("study")?;
    let doc_id = study.document_ids[0].clone();

    let ex1 = db.capture_excerpt(
        crate::models::Excerpt::new(&study.id, &doc_id, 0, "Primary merged source", 1),
        Some(true),
        0,
        None,
    )?;
    let target_node_id = ex1.linked_node_id.clone().context("node id")?;
    let ex2 = db.capture_excerpt(
        crate::models::Excerpt::new(&study.id, &doc_id, 0, "Secondary merged source", 2),
        Some(false),
        0,
        None,
    )?;
    let (merge_rev, _) = db.get_study_workbook(&study.id)?.context("wb before merge")?;
    db.merge_excerpt_into_topic(&ex2.id, ex2.updated_at, &target_node_id, merge_rev)?;

    // Deleting the primary excerpt promotes ex2 into both mindmap_nodes and nodeDetails.
    db.delete_excerpt(&ex1.id)?;

    // Subsequent recorded deletion of the surviving card must succeed without RowConflict.
    let (rev, book) = db.get_study_workbook(&study.id)?.context("wb")?;
    let mut deleted = book.clone();
    deleted.sheets[0].remove_topic(&target_node_id);
    let scope = db.open_study_history(&study.id)?;
    let commit = db.save_study_workbook_recorded(
        &scope,
        &StudyHistoryEdit::Workbook {
            source: Box::new(book),
            workbook: Box::new(deleted),
            history_group_id: "delete-after-merged-excerpt-delete".into(),
        },
        rev,
        None,
    )?;
    assert!(commit.workbook.sheets[0].find(&target_node_id).is_none());
    // Bidirectional deletion: deleting the surviving card removes its linked excerpt (ex2) too,
    // and Undo restores both the card and its linked excerpt!
    assert!(db.get_excerpt(&ex2.id)?.is_none(), "linked excerpt must disappear when its mind map card is deleted");
    let undone = db.restore_study_history(&scope, token(&commit)?, HistoryDirection::Undo, commit.revision)?;
    assert!(undone.workbook.sheets[0].find(&target_node_id).is_some());
    assert!(db.get_excerpt(&ex2.id)?.is_some(), "Undo must restore the linked excerpt alongside the mind map card");
    let redone = db.restore_study_history(&scope, token(&undone)?, HistoryDirection::Redo, undone.revision)?;
    assert!(redone.workbook.sheets[0].find(&target_node_id).is_none());
    assert!(db.get_excerpt(&ex2.id)?.is_none(), "Redo must re-delete the linked excerpt");
    Ok(())
}

fn save_title(
    f: &Fixture, revision: i64, book: &Workbook, title: &str,
    coalesce: Option<&StudyHistoryToken>,
) -> Result<RecordedWorkbookCommit> {
    Ok(f.db.save_study_workbook_recorded(
        &f.scope, &title_edit(book, title), revision, coalesce,
    )?)
}

fn token(receipt: &RecordedWorkbookCommit) -> Result<&StudyHistoryToken> {
    Ok(&receipt.history.as_ref().context("recorded history token")?.token)
}

fn native_id(book: &Workbook) -> &str {
    book.sheets[0].root.extras[LEGACY].as_str().expect("legacy fixture identity")
}

#[derive(Debug, Clone, PartialEq)]
struct NativeState {
    indexed_time: f64,
    payload: String,
}

fn native_state(db: &AexusDatabase, id: &str) -> Result<NativeState> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT updated_at,payload_json FROM mindmap_nodes WHERE id=?1",
            [id], |row| Ok(NativeState { indexed_time: row.get(0)?, payload: row.get(1)? }),
        )?)
    })
}

fn native_body(db: &AexusDatabase, id: &str, body: &str, time: f64) -> Result<NativeState> {
    let mut payload: Value = serde_json::from_str(&native_state(db, id)?.payload)?;
    payload["bodyText"] = json!(body);
    payload["updatedAt"] = json!(time);
    let raw = format!("\n{}\t", serde_json::to_string(&payload)?);
    db.with_conn(|conn| {
        conn.execute("UPDATE mindmap_nodes SET payload_json=?2,updated_at=?3 WHERE id=?1",
            params![id, raw, time])?;
        Ok(())
    })?;
    native_state(db, id)
}

fn current(db: &AexusDatabase, study: &str) -> Result<(i64, Workbook)> {
    db.get_study_workbook(study)?.context("existing history workbook")
}

fn active(book: &Workbook) -> Option<&str> {
    book.metadata.get("activeSheetId").and_then(Value::as_str)
}

fn assert_active(book: &Workbook, sheet_id: &str) {
    let sheet = book.sheets.iter().find(|sheet| sheet.id == sheet_id).expect("selected sheet exists");
    assert!(active(book) == Some(sheet.id.as_str())
        || sheet.foreign_id.as_deref().is_some_and(|id| active(book) == Some(id)));
}

fn query_strings(conn: &Connection, sql: &str) -> Result<Vec<String>> {
    let mut query = conn.prepare(sql)?;
    let rows = query.query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

fn assert_capture_idle(db: &AexusDatabase) -> Result<()> {
    db.with_conn(|conn| {
        for table in [
            "graph_history_capture_context", "graph_history_capture_prior",
            "graph_history_capture_rows", "graph_history_capture_cards",
        ] {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name=?1)",
                [table], |row| row.get(0),
            )?;
            if exists {
                let count: i64 = conn.query_row(
                    &format!("SELECT count(*) FROM temp.{table}"), [], |row| row.get(0),
                )?;
                assert_eq!(count, 0, "{table} must not retain a capture draft");
            }
        }
        Ok(())
    })
}

fn save_book(
    f: &Fixture, source: &Workbook, submitted: &Workbook, revision: i64, group: &str,
) -> StudyHistoryResult<RecordedWorkbookCommit> {
    f.db.save_study_workbook_recorded(
        &f.scope, &StudyHistoryEdit::Workbook {
            source: Box::new(source.clone()), workbook: Box::new(submitted.clone()),
            history_group_id: group.into(),
        }, revision, None,
    )
}
