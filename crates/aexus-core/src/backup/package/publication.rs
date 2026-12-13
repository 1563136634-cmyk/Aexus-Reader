//! Publish the staged sibling without overwriting an object that was never inspected.
//! The per-destination journal remains sufficient to recover after any individual rename.
mod system;
use super::inspect;
use anyhow::{bail,ensure,Context,Result};
use serde::{Deserialize,Serialize};
use sha2::{Digest,Sha256};
use std::fs::{self,File,OpenOptions};
use std::io::{ErrorKind,Write};
use std::path::{Component,Path,PathBuf};
use std::time::UNIX_EPOCH;
use tempfile::TempDir;
use uuid::Uuid;
use walkdir::WalkDir;

#[derive(Clone,PartialEq,Serialize,Deserialize)]
struct Tree {identity:[u64;2],contents:String}
impl Tree {
    /// Compare two snapshots of a directory tree across renames. On NTFS/APFS/ext4
    /// the root file identity stays invariant; on FAT32/exFAT/SMB renaming a directory
    /// can reassign its root entry index while child entries and content hashes remain identical.
    fn matches_moved(&self, other: &Tree) -> bool {
        self.contents == other.contents
    }
}
fn opt_matches_moved(actual: Option<&Tree>, expected: Option<&Tree>) -> bool {
    match (actual, expected) {
        (None, None) => true,
        (Some(a), Some(e)) => a.matches_moved(e),
        _ => false,
    }
}
fn exists(path:&Path)->Result<bool>{
    match fs::symlink_metadata(path){Ok(_)=>Ok(true),Err(e)if e.kind()==ErrorKind::NotFound=>Ok(false),Err(e)=>Err(e.into())}
}
fn inspect_tree(root:&Path)->Result<Option<Tree>>{
    if !exists(root)?{return Ok(None);}
    let root_meta=fs::symlink_metadata(root)?;
    ensure!(root_meta.is_dir()&&!root_meta.file_type().is_symlink(),"目标不是普通目录 {}",root.display());
    let ident=system::identity(root,&root_meta)?;
    let mut h=Sha256::new();
    for item in WalkDir::new(root).follow_links(false).sort_by_file_name(){
        let p=item?.into_path();let meta=fs::symlink_metadata(&p)?;
        ensure!(meta.is_file()||meta.is_dir(),"备份对象含符号链接或特殊成员 {}",p.display());
        let rel=p.strip_prefix(root)?.as_os_str().as_encoded_bytes();
        h.update((rel.len()as u64).to_le_bytes());h.update(rel);
        h.update([u8::from(meta.is_dir())]);
        let (file_id, changed) = system::stamp(&p,&meta)?;
        // Root file_id is recorded in `Tree.identity`. Omitting it from `contents`
        // keeps content hashes stable across FAT32/exFAT/SMB directory renames where
        // the moved directory's own entry index can shift while children stay intact.
        if p != root {
            for part in file_id {h.update(part.to_le_bytes());}
            h.update(changed.to_le_bytes());
        }
        if meta.is_file(){h.update(meta.len().to_le_bytes());}
        // Directory renames change ctime. mtime and child identities survive a same-volume move.
        let time=meta.modified()?.duration_since(UNIX_EPOCH);
        let nanos=match time{Ok(t)=>t.as_nanos()as i128,Err(e)=>-(e.duration().as_nanos()as i128)};
        h.update(nanos.to_le_bytes());
    }
    ensure!(system::identity(root,&fs::symlink_metadata(root)?)?==ident,"目标在读取期间被替换");
    Ok(Some(Tree{identity:ident,contents:hex::encode(h.finalize())}))
}
fn sync_stage(root:&Path)->Result<()>{
    for item in WalkDir::new(root).follow_links(false).contents_first(true){
        let entry=item?;let kind=entry.file_type();
        if kind.is_dir(){system::directory_sync(entry.path())?;}
        else if kind.is_file(){OpenOptions::new().read(true).write(true).open(entry.path())?.sync_all()?;}
        else{bail!("暂存目录含特殊文件");}
    }
    Ok(())
}
fn leaf(p:&Path)->Result<&str>{p.file_name().and_then(|n|n.to_str()).context("发布目录名无法表示为 UTF-8")}
fn local_name(s:&str)->bool {matches!(Path::new(s).components().collect::<Vec<_>>().as_slice(),[Component::Normal(_)])&&s!="."&&s!=".."&&!s.contains(['/', '\\',':'])}
fn name_hash(name:&str)->String {hex::encode(Sha256::digest(name.to_lowercase().as_bytes()))}
struct Locations {target:PathBuf,parent:PathBuf,lock:PathBuf,journal:PathBuf}
impl Locations{
    fn new(target:&Path)->Result<Self>{
        let name=leaf(target)?;ensure!(local_name(name),"无效发布目录名");
        let parent=crate::portable_path::canonicalize_portable(target.parent().filter(|p|!p.as_os_str().is_empty()).unwrap_or(Path::new(".")))?;
        let stem=format!(".aexus-publish-{}",name_hash(name));
        Ok(Self{target:parent.join(name),lock:parent.join(".aexus-backup-publish.lock"),journal:parent.join(format!("{stem}.json")),parent})
    }
    fn acquire(&self)->Result<File>{
        let mut options=OpenOptions::new();options.read(true).write(true).create(true).truncate(false);
        #[cfg(target_os="macos")]{use std::os::unix::fs::OpenOptionsExt;options.mode(0o600).custom_flags(0x100);}
        #[cfg(target_os="linux")]{use std::os::unix::fs::OpenOptionsExt;options.mode(0o600).custom_flags(0x20000);}
        #[cfg(windows)]{use std::os::windows::fs::OpenOptionsExt;options.custom_flags(0x00200000);}
        let lock=options.open(&self.lock)?;
        ensure!(fs::symlink_metadata(&self.lock)?.is_file()&&lock.metadata()?.is_file(),"无效备份锁");
        lock.try_lock().map_err(|e|anyhow::anyhow!("目标有其他备份操作：{e}"))?;
        Ok(lock)
    }
}
#[derive(Serialize,Deserialize)]
struct Journal{
    version:u8,target:String,stage:String,retained:String,parent_id:[u64;2],
    previous:Option<Tree>,incoming:Tree,previous_empty:bool,
}
impl Journal{
    fn validate(&self,p:&Locations)->Result<()>{
        ensure!(self.version==1&&self.target==leaf(&p.target)?&&local_name(&self.stage)&&local_name(&self.retained),"备份恢复记录无效");
        ensure!([".aexus-backup-",".aexus-restore-",".aexus-snapshot-"].iter().any(|s|self.stage.starts_with(*s)),"恢复记录中的暂存目录无效");
        let id=self.retained.strip_prefix("Aexus-previous-").and_then(|s|s.strip_suffix(".aexusbackup")).context("恢复记录中的原目录无效")?;
        Uuid::parse_str(id)?;
        ensure!(self.stage!=self.target&&self.retained!=self.target,"恢复记录含路径冲突");
        ensure!(system::identity(&p.parent,&fs::symlink_metadata(&p.parent)?)?==self.parent_id,"发布父目录已被替换");
        Ok(())
    }
    fn save(&self,p:&Locations)->Result<()>{
        self.validate(p)?;
        let mut tmp=tempfile::NamedTempFile::new_in(&p.parent)?;
        tmp.write_all(&serde_json::to_vec(self)?)?;tmp.as_file().sync_all()?;
        let guard=tmp.into_temp_path();
        system::move_new(guard.as_ref(),&p.journal)?;
        system::directory_sync(&p.parent)
    }
    fn clear(&self,p:&Locations)->Result<()>{
        ensure!(fs::read(&p.journal)?==serde_json::to_vec(self)?,"备份发布记录在处理期间被替换");
        fs::remove_file(&p.journal)?;system::directory_sync(&p.parent)
    }
    fn finish(&self,p:&Locations)->Result<()>{
        self.validate(p)?;
        let stage=p.parent.join(&self.stage);let retained=p.parent.join(&self.retained);
        let d=inspect_tree(&p.target)?;let s=inspect_tree(&stage)?;let r=inspect_tree(&retained)?;
        // A caller may already have opened the published library after a crash.
        // If the root is still the incoming object, preserve all later edits.
        let complete=d.as_ref().is_some_and(|actual| actual.identity==self.incoming.identity || actual.matches_moved(&self.incoming))
            && (s.is_none() || self.previous.as_ref().is_some_and(|prev| s.as_ref().is_some_and(|cur| cur.matches_moved(prev))));
        if complete || d.as_ref().is_some_and(|cur| cur.matches_moved(&self.incoming)){
            if let Some(previous)=self.previous.as_ref(){
                if s.as_ref().is_some_and(|cur| cur.matches_moved(previous)) && r.is_none(){
                    system::move_new(&stage,&retained)?;system::directory_sync(&p.parent)?;
                }else{
                    #[cfg(any(target_os="macos",target_os="linux"))]
                    if s.is_some() && r.is_none() && inspect_tree(&p.target)?.as_ref().is_some_and(|cur| cur.matches_moved(&self.incoming)) {
                        // The system may stop after the exchange but before the
                        // displaced object's identity was checked. Put it back.
                        if system::try_exchange(&stage,&p.target)? {
                            system::directory_sync(&p.parent)?;
                            self.clear(p)?;
                            bail!("交换期间目标发生变化；原对象已放回，暂存目录保留于 {}",stage.display());
                        }
                    }
                    ensure!(s.is_none()&&(r.as_ref().is_some_and(|cur| cur.matches_moved(previous))||self.previous_empty&&r.is_none()),"旧目录身份变化；所有对象已保留于 {}",p.parent.display());
                }
                if self.previous_empty&&inspect_tree(&retained)?.as_ref().is_some_and(|cur| cur.matches_moved(previous)){fs::remove_dir(&retained)?;}
            }else{ensure!(s.is_none()&&r.is_none(),"新目录发布后的身份不一致");}
            return self.clear(p);
        }
        if d==self.previous && r.is_none(){
            if s.is_none(){return self.clear(p);}
            ensure!(s.as_ref()==Some(&self.incoming),"待发布目录已改变；保留现有目标");
            if self.previous.is_none(){
                system::move_new(&stage,&p.target)?;
            }else{
                #[cfg(any(target_os="macos",target_os="linux"))]
                let swapped = system::try_exchange(&stage,&p.target)?;
                #[cfg(not(any(target_os="macos",target_os="linux")))]
                let swapped = false;
                if swapped {
                    if !opt_matches_moved(inspect_tree(&stage)?.as_ref(), self.previous.as_ref()){
                        #[cfg(any(target_os="macos",target_os="linux"))]
                        if inspect_tree(&p.target)?.as_ref().is_some_and(|cur| cur.matches_moved(&self.incoming)){
                            let _ = system::try_exchange(&stage,&p.target);
                            self.clear(p)?;
                        }
                        bail!("交换期间目标发生变化；目录已保留于 {}",p.parent.display());
                    }
                } else {
                    system::move_new(&p.target,&retained)?;system::directory_sync(&p.parent)?;
                    if !opt_matches_moved(inspect_tree(&retained)?.as_ref(), self.previous.as_ref()) {
                        if !exists(&p.target)?{system::move_new(&retained,&p.target)?;self.clear(p)?;}
                        bail!("发布时目标已改变；目录已保留于 {}",p.parent.display());
                    }
                    system::move_new(&stage,&p.target)?;
                }
            }
            system::directory_sync(&p.parent)?;
            return self.finish(p);
        }
        // Windows and non-atomic Unix filesystems (exFAT/FAT32/SMB) publish via two
        // write-through sibling moves; the journal records the exact before and after trees.
        if d.is_none()&&self.previous.is_some()&&opt_matches_moved(r.as_ref(), self.previous.as_ref()) {
            if s.as_ref().is_some_and(|cur| cur.matches_moved(&self.incoming)){system::move_new(&stage,&p.target)?;}
            else{system::move_new(&retained,&p.target)?;system::directory_sync(&p.parent)?;
                return self.clear(p);}
            system::directory_sync(&p.parent)?;return self.finish(p);
        }
        if s.as_ref()==Some(&self.incoming) && r.is_none() {
            // Neither system rename has consumed the stage. A different process
            // changed or removed the original destination. Abandon our intent.
            self.clear(p)?;
            bail!("发布之前目标被外部修改；现有对象与暂存目录保持原状 {}",stage.display());
        }
        bail!("备份发布遇到外部变更；未覆盖任何未识别对象。恢复记录：{}",p.journal.display())
    }
}
fn recover_locked(p:&Locations)->Result<()>{
    if !exists(&p.journal)?{return Ok(());}
    let meta=fs::symlink_metadata(&p.journal)?;
    ensure!(meta.is_file()&&meta.len()<=128*1024,"无效备份发布记录");
    serde_json::from_slice::<Journal>(&fs::read(&p.journal)?)?.finish(p)
}
pub(in crate::backup) fn file_identity(path: &Path, metadata: &fs::Metadata) -> Result<[u64; 2]> {
    system::identity(path, metadata)
}

pub(in crate::backup) fn recover(target:&Path)->Result<()>{
    let parent=target.parent().filter(|p|!p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    if !parent.try_exists()?{return Ok(());}
    let p=Locations::new(target)?;
    if exists(&p.journal)?{let _lock=p.acquire()?;recover_locked(&p)?;}
    Ok(())
}
pub(in crate::backup) fn recover_folder(parent:&Path)->Result<()>{
    for item in fs::read_dir(parent)?{
        let entry=item?;let name=entry.file_name();let Some(name)=name.to_str()else{continue;};
        let Some(hash)=name.strip_prefix(".aexus-publish-").and_then(|s|s.strip_suffix(".json"))else{continue;};
        if hash.len()!=64||!hash.bytes().all(|b|b.is_ascii_hexdigit())||!entry.file_type()?.is_file(){continue;}
        let meta=match entry.metadata(){Ok(m)=>m,Err(e) if e.kind()==ErrorKind::NotFound=>continue,Err(e)=>return Err(e.into())};
        ensure!(meta.len()<=128*1024,"无效发布记录");
        let raw=match fs::read(entry.path()){Ok(v)=>v,Err(e)if e.kind()==ErrorKind::NotFound=>continue,Err(e)=>return Err(e.into())};
        let record:Journal=serde_json::from_slice(&raw)?;
        ensure!(local_name(&record.target)&&name_hash(&record.target)==hash,"错误的发布记录目标");
        recover(&parent.join(record.target))?;
    }
    Ok(())
}
pub(in crate::backup) struct Publication{paths:Locations,_lock:File,initial:Option<Tree>,empty:bool,parent_id:[u64;2]}
impl Publication{
    pub(in crate::backup) fn prepare(target:&Path,allow_package:bool)->Result<Self>{
        let paths=Locations::new(target)?;let lock=paths.acquire()?;recover_locked(&paths)?;
        let initial=inspect_tree(&paths.target)?;
        let empty=if initial.is_some(){fs::read_dir(&paths.target)?.next().transpose()?.is_none()}else{false};
        if initial.is_some()&&!empty{
            ensure!(allow_package,"目标资料库目录必须为空");
            inspect(&paths.target,None).context("目标已有内容，且不是可替换的完整备份")?;
            ensure!(inspect_tree(&paths.target)?==initial,"已有备份在验证期间发生变化");
        }
        let parent_id=system::identity(&paths.parent,&fs::symlink_metadata(&paths.parent)?)?;
        Ok(Self{paths,_lock:lock,initial,empty,parent_id})
    }
    pub(in crate::backup) fn publish(self,stage:TempDir)->Result<()>{
        let p=&self.paths;
        ensure!(stage.path().parent()==Some(p.parent.as_path()),"备份暂存目录不在目标卷");
        sync_stage(stage.path())?;
        let incoming=inspect_tree(stage.path())?.context("备份暂存目录已不存在")?;
        ensure!(inspect_tree(&p.target)?==self.initial,"备份生成期间目标身份或内容发生变化");
        let record=Journal{version:1,target:leaf(&p.target)?.to_owned(),stage:leaf(stage.path())?.to_owned(),
            retained:format!("Aexus-previous-{}.aexusbackup",Uuid::new_v4()),parent_id:self.parent_id,previous:self.initial,incoming,previous_empty:self.empty};
        record.save(p)?;
        // Any displaced original at this path must survive unwinding as well as process exit.
        let _ = stage.keep();
        record.finish(p)
    }
}
