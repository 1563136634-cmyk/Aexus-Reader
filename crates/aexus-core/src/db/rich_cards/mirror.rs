use super::DETAILS;
use crate::db::excerpt_comments::{exact_topic_mut, row_id};
use crate::db::node_projection::{NodeProjection, WriteMode};
use crate::db::rows::retain_extension_fields;
use crate::models::now_millis;
use aexus_mind::{Topic,Workbook};
use anyhow::{ensure,Context,Result};
use rusqlite::{params,Connection,OptionalExtension};
use serde_json::{json,Value};
use std::borrow::Cow;
use std::collections::{HashMap,HashSet};

const FIELDS:[&str;5]=["title","bodyText","comments","tags","colorIndex"];
// Only native edits which the caller actually read travel in this transient baseline.
// It is stripped before persisting the submitted workbook.
const BASE:&str="aexus.margin.richCardReadBase";
const OWNED:&str="aexus.margin.richCardCreated";
const READ_REVISION:&str="workbookRevision";

fn value(topic:&Topic,key:&str)->Value{
    if let Some(v)=topic.extras.get(DETAILS).and_then(|d|d.get(key)){return v.clone();}
    match key{"title"=>json!(topic.title),"bodyText"=>json!(topic.notes),"tags"=>json!(topic.labels),
        "colorIndex"=>json!(topic.color_index().unwrap_or(0)),_=>json!([])}
}
fn matches_known(actual:&Value,known:&Value)->bool{
    match (actual,known){
        (Value::Object(a),Value::Object(k))=>k.iter().all(|(key,v)|a.get(key).is_some_and(|x|matches_known(x,v))||v.is_null()&&!a.contains_key(key)),
        (Value::Array(a),Value::Array(k))=>a.len()==k.len()&&a.iter().zip(k).all(|(x,y)|matches_known(x,y)),
        (Value::Number(a),Value::Number(b))=>{
            if a==b { return true; }
            if let (Some(ai),Some(bi))=(a.as_i64(),b.as_i64()) { return ai==bi; }
            if let (Some(au),Some(bu))=(a.as_u64(),b.as_u64()) { return au==bu; }
            const MAX_EXACT:f64=9_007_199_254_740_991.0;
            let eq=|i:i64,f:f64| f.is_finite()&&f.fract()==0.0&&f.abs()<=MAX_EXACT&&(f as i64)==i;
            a.as_i64().zip(b.as_f64()).is_some_and(|(i,f)|eq(i,f))
                || a.as_f64().zip(b.as_i64()).is_some_and(|(f,i)|eq(i,f))
        }
        _=>actual==known,
    }
}
// A card's palette index and the workbook's optional fill are distinct. A title,
// body or timestamp refresh must not turn an inherited or custom fill into a swatch.
fn refresh_topic(topic:&mut Topic,native:&Value,base:Option<Value>,refresh_color:bool)->Result<()>{
    let detail=topic.extras.entry(DETAILS.into()).or_insert_with(||json!({}));
    for key in FIELDS{if let Some(v)=native.get(key){detail[key]=v.clone();}}
    if let Some(v)=native.get("updatedAt"){detail["updatedAt"]=v.clone();}
    if let Some(title)=detail["title"].as_str(){topic.title=title.to_owned();}
    if let Some(tags)=detail["tags"].as_array(){topic.labels=tags.iter().filter_map(Value::as_str).map(str::to_owned).collect();}
    let color=detail["colorIndex"].as_i64();
    topic.notes=crate::db::node_notes(detail["bodyText"].as_str().unwrap_or(""),
        detail["comments"].as_array().into_iter().flatten()
            .filter_map(|c| Some((c["content"].as_str()?, c["kind"] == "latex"))));
    if let Some(i)=color.filter(|i|refresh_color && (0..16).contains(i)){
        topic.extras.insert("aexusColorIndex".into(),json!(i));
        topic.style.fill=Some(crate::tokens::highlight_palette()[i as usize].card_header.to_owned());
    }
    if let Some(base)=base{topic.extras.insert(BASE.into(),base);}else{topic.extras.remove(BASE);}
    Ok(())
}

/// Read through subsequent Swift edits without issuing a write from snapshots/exports.
/// A newer native timestamp alone does not overwrite independently edited workbook fields.
pub(in crate::db) fn hydrate(conn:&Connection,study:&str,revision:i64,book:&mut Workbook)->Result<()>{
    let mut q=conn.prepare("SELECT id,payload_json FROM mindmap_nodes WHERE study_set_id=?")?;
    let rows=q.query_map([study],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?
        .collect::<rusqlite::Result<HashMap<_,_>>>()?;
    if rows.is_empty(){return Ok(());}
    for sheet in &mut book.sheets{
        let mut stack=vec![&mut sheet.root];stack.extend(&mut sheet.floating);
        while let Some(t)=stack.pop(){
            if let (Some(detail),Some(raw))=(t.extras.get(DETAILS),rows.get(row_id(t))){
                let row:Value=serde_json::from_str(raw)?;
                let native_time=row["updatedAt"].as_f64().unwrap_or(0.);
                if native_time>detail["updatedAt"].as_f64().unwrap_or(0.) {
                    let mut baseline=json!({});let mut projection=detail.clone();let mut meaningful=false;
                    for key in FIELDS {
                        if let Some(next)=row.get(key){
                            if !matches_known(next,&value(t,key)){
                                baseline[key]=next.clone();projection[key]=next.clone();meaningful=true;
                            }
                        }
                    }
                    if meaningful{
                        // Preserve independent edits to regular outline titles or labels.
                        let title=t.title.clone();let labels=t.labels.clone();
                        let independent_title=detail["title"].as_str().is_some_and(|s|s!=title);
                        let independent_tags=detail.get("tags").is_some_and(|v|*v!=json!(labels));
                        let notes=t.notes.clone();
                        let has_body_change=baseline.get("bodyText").is_some()||baseline.get("comments").is_some();
                        projection["updatedAt"]=json!(native_time);
                        baseline[READ_REVISION]=json!(revision);
                        let refresh_color = baseline.get("colorIndex").is_some();
                        refresh_topic(t,&projection,Some(baseline),refresh_color)?;
                        if independent_title{t.title=title;}
                        if independent_tags{t.labels=labels;}
                        if !has_body_change{t.notes=notes;}
                    }
                }
            }
            stack.extend(&mut t.children);
        }
    }
    Ok(())
}

fn topics(book:&Workbook)->HashMap<&str,&Topic>{
    let mut map=HashMap::new();
    for s in &book.sheets{
        let mut pending=vec![&s.root];pending.extend(&s.floating);
        while let Some(t)=pending.pop(){map.insert(row_id(t),t);pending.extend(&t.children);}
    }map
}
/// Carry an explicit workbook recolor to the original Reader rows in the same
/// write transaction. Reading a native change or creating/importing a workbook
/// must not recolor any existing source material.
#[derive(Default)]
struct SourceColors {
    nodes: HashMap<String, i64>,
    excerpts: HashMap<String, i64>,
}

impl SourceColors {
    fn record(&mut self, topic: &Topic, native: &Value, color: i64) {
        self.nodes.insert(topic.id.clone(), color);
        self.nodes.insert(row_id(topic).to_owned(), color);
        let primary = topic.excerpt_id().into_iter().chain(native["excerptID"].as_str());
        let merged = native["mergedExcerptIDs"].as_array().into_iter().flatten()
            .chain(topic.extras.get("aexus.margin.excerptIDs").and_then(Value::as_array).into_iter().flatten())
            .chain(topic.extras.get("aexusMergedExcerptIDs").and_then(Value::as_array).into_iter().flatten())
            .filter_map(Value::as_str);
        let sources = topic.extras.get("aexusSources").and_then(Value::as_array)
            .into_iter().flatten().filter_map(|v| v["excerptID"].as_str());
        for id in primary.chain(merged).chain(sources) {
            self.excerpts.insert(id.to_owned(), color);
        }
    }

    fn apply(self, conn: &Connection, study: &str) -> Result<()> {
        if self.nodes.is_empty() { return Ok(()); }
        let time = now_millis();
        let mut update = conn.prepare("UPDATE excerpts SET color_index=?3,
            payload_json=json_set(payload_json,'$.colorIndex',?3,'$.updatedAt',
                max(coalesce(json_extract(payload_json,'$.updatedAt'),0)+1,?4))
            WHERE study_set_id=?1 AND id=?2 AND (color_index IS NOT ?3 OR json_extract(payload_json,'$.colorIndex') IS NOT ?3)")?;
        for (id, color) in &self.excerpts {
            update.execute(params![study,id,color,time])?;
        }
        let mut q = conn.prepare("SELECT id,json_extract(payload_json,'$.sourceNodeID'),
            json_extract(payload_json,'$.sourceExcerptID'),json_extract(payload_json,'$.colorIndex')
            FROM flashcards WHERE study_set_id=?")?;
        let rows = q.query_map([study], |r| Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,
            r.get::<_,Option<String>>(2)?,r.get::<_,Option<i64>>(3)?)))?;
        let mut changed = Vec::new();
        for row in rows {
            let (id,node,excerpt,old) = row?;
            let next = node.as_ref().and_then(|id|self.nodes.get(id))
                .or_else(|| excerpt.as_ref().and_then(|id|self.excerpts.get(id))).copied();
            if let Some(color) = next.filter(|c| Some(*c) != old) { changed.push((id,color)); }
        }
        drop(q);
        let mut card = conn.prepare("UPDATE flashcards SET payload_json=json_set(payload_json,'$.colorIndex',?3)
            WHERE study_set_id=?1 AND id=?2")?;
        let mut undo = conn.prepare("UPDATE review_undo SET before_json=json_set(before_json,'$.colorIndex',?2),
            after_json=json_set(after_json,'$.colorIndex',?2) WHERE card_id=?1")?;
        for (id,color) in changed {
            card.execute(params![study,id,color])?;
            undo.execute(params![id,color])?;
        }
        Ok(())
    }
}

fn changed_color(topic: &Topic, previous: Option<&Topic>, read_base: Option<&Value>) -> Option<(i64,i64)> {
    let previous = previous?;
    let color = |t: &Topic| t.extras.get(DETAILS).and_then(|v|v["colorIndex"].as_i64())
        .or_else(|| t.color_index().map(i64::from)).unwrap_or(0);
    let stored = read_base.and_then(|b| b["colorIndex"].as_i64())
        .unwrap_or_else(|| color(previous));
    let desired = color(topic);
    (stored != desired).then_some((stored,desired))
}

pub(in crate::db) fn persist<'a>(
    projection: &mut NodeProjection<'_>, revision: Option<i64>,
    before: Option<&Workbook>, book: &'a Workbook,
) -> Result<Cow<'a, Workbook>> {
    let (conn, study) = (projection.conn, projection.study);
    let propagate_colors = projection.mode != WriteMode::Review;
    let old=before.map(topics).unwrap_or_default();
    let mut result=Cow::Borrowed(book);
    let mut seen=HashSet::new();
    let mut colors=SourceColors::default();
    for (index,sheet) in book.sheets.iter().enumerate(){
        let mut stack=vec![&sheet.root];stack.extend(&sheet.floating);
        while let Some(topic)=stack.pop(){
            stack.extend(&topic.children);
            let key=row_id(topic);seen.insert(key);
            let previous=old.get(key).copied();
            let supplied_base=topic.extras.get(BASE);
            // Undo and redo replay the original client snapshots, even after a successful CAS.
            // A native read is authoritative only for the workbook revision it observed.
            let base=supplied_base.filter(|baseline| {
                match baseline.get(READ_REVISION).and_then(Value::as_i64) {
                    Some(generation) => Some(generation)==revision,
                    None => {
                        // Older clients can retain an unversioned read from before this upgrade.
                        let stamp=|t:&Topic|t.extras.get(DETAILS).and_then(|d|d["updatedAt"].as_f64()).unwrap_or(0.);
                        previous.is_some_and(|old|stamp(topic)>stamp(old))
                    }
                }
            });
            let color_change=changed_color(topic,previous,base);
            if let Some((_,color))=color_change { ensure!((0..16).contains(&color),"无效卡片颜色"); }
            let Some(detail)=topic.extras.get(DETAILS)else{
                if !propagate_colors { continue; }
                if let Some((old_color,color))=color_change {
                    let raw:Option<String>=conn.query_row("SELECT payload_json FROM mindmap_nodes
                        WHERE study_set_id=? AND id=?",params![study,key],|r|r.get(0)).optional()?;
                    let native = if let Some(raw)=raw {
                        serde_json::from_str::<Value>(&raw)?
                    } else {
                        projection.path(sheet, topic)?
                    };
                    let actual=native["colorIndex"].as_i64();
                    ensure!(actual.is_none()||actual==Some(old_color)||actual==Some(color),
                        "revision conflict: native card color changed");
                    let time=now_millis().max(native["updatedAt"].as_f64().unwrap_or(0.)+1.);
                    conn.execute("UPDATE mindmap_nodes SET updated_at=?3,payload_json=json_set(payload_json,
                        '$.colorIndex',?4,'$.updatedAt',?3) WHERE study_set_id=?1 AND id=?2",params![study,key,time,color])?;
                    colors.record(topic,&native,color);
                }
                continue;
            };
            let changed=FIELDS.iter().any(|field|previous.is_none_or(|t|value(t,field)!=value(topic,field)));
            let unchanged = !changed && supplied_base.is_none();
            let promoting = projection.mode == WriteMode::Recorded
                && previous.is_some_and(|old| !old.extras.contains_key(DETAILS));
            if unchanged && !promoting { continue; }
            ensure!(detail.is_object(),"invalid rich card details");
            let row:Option<(String,String)>=conn.query_row("SELECT study_set_id,payload_json FROM mindmap_nodes WHERE id=?",[key],
                |r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            if unchanged && row.is_some() { continue; }
            let is_new=row.is_none();
            let mut native=if let Some((scope,raw))=row{
                ensure!(scope==study,"富卡节点属于另一个学习集");
                serde_json::from_str::<Value>(&raw)?
            }else{
                ensure!(!previous.is_some_and(|t|t.extras.contains_key("aexus.margin.legacyNodeID")),"富卡节点已被移除，请重新载入");
                let mut row = projection.path(sheet, topic)?;
                row[OWNED]=json!(true);row
            };
            let mut modified=is_new;
            for field in FIELDS{
                let wanted=value(topic,field);
                let baseline=base.and_then(|v|v.get(field)).cloned().or_else(||previous.map(|t|value(t,field)));
                let actual=native.get(field);
                if baseline.as_ref()==Some(&wanted)||actual.is_some_and(|v|matches_known(v,&wanted)){continue;}
                if let (Some(actual),Some(baseline))=(actual,baseline.as_ref()){
                    ensure!(is_new||matches_known(actual,baseline),"revision conflict: rich card {field} changed in the native library");
                }else if previous.is_none()&&!is_new && native["updatedAt"].as_f64()>detail["updatedAt"].as_f64(){
                    continue;
                }
                let mut patch=wanted;
                if let Some(actual)=actual{retain_extension_fields(actual,&mut patch);}
                native[field]=patch;modified=true;
            }
            if modified{
                let time=now_millis().max(native["updatedAt"].as_f64().unwrap_or(0.)+1.);
                native["updatedAt"]=json!(time);
                ensure!(conn.execute("UPDATE mindmap_nodes SET payload_json=?,updated_at=? WHERE id=? AND study_set_id=?",
                    params![serde_json::to_string(&native)?,time,key,study])?==1,"富卡节点未能保存");
            }
            if let Some((_,color))=color_change {
                if propagate_colors && native["colorIndex"].as_i64()==Some(color) { colors.record(topic,&native,color); }
            }
            if modified||supplied_base.is_some()||FIELDS.iter().any(|k|native.get(*k).is_some_and(|v|!matches_known(v,&value(topic,k)))){
                // Keep the saved client's base aligned with the object its undo stack retains.
                // A concurrent native change in another field is still in the native row.
                // Keeping its older view timestamp makes the next fresh read hydrate that field.
                let mut saved_view=native.clone();
                let mut deferred=false;
                for key in FIELDS {
                    let submitted=value(topic,key);
                    if native.get(key).is_some_and(|v|!matches_known(v,&submitted)) {
                        saved_view[key]=submitted;
                        deferred=true;
                    }
                }
                if deferred {
                    let input_stamp=detail["updatedAt"].as_f64().unwrap_or(0.);
                    let native_stamp=native["updatedAt"].as_f64().unwrap_or(0.);
                    saved_view["updatedAt"]=json!(input_stamp.min(native_stamp-1.));
                }
                let updated=exact_topic_mut(&mut result.to_mut().sheets[index],&topic.id).context("missing submitted rich node")?;
                let refresh_color = previous.is_none() || color_change.is_some();
                refresh_topic(updated,&saved_view,None,refresh_color)?;
            }
        }
    }
    // Undo of a newly materialized rich child removes only our own row. Existing native
    // nodes and their graph dependencies belong to the graph editor.
    for (key,topic) in old{
        if seen.contains(key)||!topic.extras.contains_key(DETAILS){continue;}
        let raw:Option<String>=conn.query_row("SELECT payload_json FROM mindmap_nodes WHERE id=?1 AND study_set_id=?2 AND json_extract(payload_json,'$.\"aexus.margin.richCardCreated\"')=1",
            params![key,study],|r|r.get(0)).optional()?;
        if let Some(raw)=raw{
            let native:Value=serde_json::from_str(&raw)?;
            ensure!(FIELDS.iter().all(|k|native.get(*k).is_none_or(|v|matches_known(v,&value(topic,k)))),"revision conflict: removed rich card changed in native library");
            conn.execute("DELETE FROM mindmap_nodes WHERE id=? AND study_set_id=?",params![key,study])?;
        }
    }
    colors.apply(conn,study)?;
    Ok(result)
}

#[cfg(test)]
mod title_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AexusDatabase, Excerpt};
    use aexus_mind::Sheet;
    use aexus_review::Flashcard;

    fn set_color(topic: &mut Topic, color: i32) {
        topic.extras.insert("aexusColorIndex".into(), json!(color));
        if let Some(detail) = topic.extras.get_mut(DETAILS) {
            detail["colorIndex"] = json!(color);
        }
        topic.style.fill = Some(crate::tokens::highlight_palette()[color as usize].card_header.into());
    }

    #[test]
    fn hydrated_batch_color_undo_redo_preserves_links_and_concurrent_native_edits() -> Result<()> {
        let db = AexusDatabase::open_in_memory()?;
        let mut root = Topic::new("Native card");
        root.extras.insert(DETAILS.into(), json!({"title":"Native card","bodyText":"original",
            "colorIndex":1,"comments":[],"tags":[],"excerptID":"primary","mergedExcerptIDs":["merged"]}));
        let root_id = root.id.clone();
        let mut child = Topic::new("Modern card");
        child.set_source_metadata(Some("modern"),None,None,Some(3));
        let child_id = child.id.clone();
        root.children.push(child);
        let seed = Workbook::new(vec![Sheet::new("Reader",root)]);
        let first = db.save_study_workbook("study",&seed,Some(0))?;
        for (id,color) in [("primary",2),("merged",2),("modern",3)] {
            let mut ex = Excerpt::new("study","document",0,id,color);
            ex.id = id.into();
            db.upsert_excerpt(&ex)?;
        }
        let mut cards = Vec::new();
        for (study,node,source,color) in [
            ("study",Some(root_id.as_str()),None,2),
            ("study",None,Some("merged"),2),
            ("study",Some(child_id.as_str()),None,3),
            ("other",Some(root_id.as_str()),None,4),
        ] {
            let mut c = Flashcard::new(study,"Deck","Card","Question","Answer");
            c.source_node_id = node.map(str::to_owned);
            c.source_excerpt_id = source.map(str::to_owned);
            c.color_index = color;
            db.upsert_flashcard(&c)?;
            cards.push(c.id);
        }
        let native_color = |color:i64| db.with_conn(|c| {
            c.execute("UPDATE mindmap_nodes SET payload_json=json_set(payload_json,'$.colorIndex',?1,
                '$.updatedAt',updated_at+100),updated_at=updated_at+100 WHERE id=?2",params![color,root_id])?;
            Ok(())
        });
        native_color(2)?;
        let (read_revision,original) = db.get_study_workbook("study")?.context("missing workbook")?;
        assert_eq!(read_revision,first);
        assert_eq!(original.sheets[0].root.extras[BASE][READ_REVISION],json!(first));
        assert_eq!(value(&original.sheets[0].root,"colorIndex"),json!(2));
        assert!(!original.sheets[0].root.children[0].extras.contains_key(BASE));
        let mut painted = original.clone();
        set_color(&mut painted.sheets[0].root,8);
        set_color(&mut painted.sheets[0].root.children[0],8);

        let check = |old:i32, modern:i32| -> Result<()> {
            db.with_conn(|c| {
                for (id,color) in [(&root_id,old),(&child_id,modern)] {
                    let actual:i32 = c.query_row("SELECT json_extract(payload_json,'$.colorIndex')
                        FROM mindmap_nodes WHERE study_set_id='study' AND id=?",[id],|r|r.get(0))?;
                    assert_eq!(actual,color);
                }
                for (id,color) in [("primary",old),("merged",old),("modern",modern)] {
                    let actual:(i32,i32) = c.query_row("SELECT color_index,json_extract(payload_json,'$.colorIndex')
                        FROM excerpts WHERE study_set_id='study' AND id=?",[id],|r|Ok((r.get(0)?,r.get(1)?)))?;
                    assert_eq!(actual,(color,color));
                }
                Ok(())
            })?;
            for (id,color) in cards.iter().zip([old,old,modern,4]) {
                assert_eq!(db.get_flashcard(id)?.context("missing card")?.color_index,color);
            }
            Ok(())
        };
        let second = db.save_study_workbook("study",&painted,Some(first))?;
        check(8,8)?;
        // An independent body update arrives between the edit and undo. Replay the
        // same submitted objects held by WorkbookSession, without re-hydrating them.
        db.with_conn(|c| {
            c.execute("UPDATE mindmap_nodes SET payload_json=json_set(payload_json,'$.bodyText','native edit',
                '$.updatedAt',updated_at+100),updated_at=updated_at+100 WHERE id=?",[&root_id])?;
            Ok(())
        })?;
        let third = db.save_study_workbook("study",&original,Some(second))?;
        check(2,3)?;
        let fourth = db.save_study_workbook("study",&painted,Some(third))?;
        check(8,8)?;
        let (_,fresh) = db.get_study_workbook("study")?.context("missing workbook")?;
        assert_eq!(fresh.sheets[0].root.extras[DETAILS]["bodyText"],"native edit");
        native_color(12)?;
        let err = db.save_study_workbook("study",&original,Some(fourth)).unwrap_err();
        assert!(err.to_string().contains("revision conflict"));
        let (revision,unchanged) = db.get_study_workbook("study")?.context("missing workbook")?;
        assert_eq!(revision,fourth);
        assert_eq!(value(&unchanged.sheets[0].root,"colorIndex"),12);
        assert_eq!(db.get_flashcard(&cards[0])?.unwrap().color_index,8);
        Ok(())
    }
}
