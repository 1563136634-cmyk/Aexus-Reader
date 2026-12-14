import { useLayoutEffect, useRef, useState } from "react";
import type { Workbook } from "../../types/aexus";
import { studySession } from "../mindmap/WorkbookSession";
import { entries } from "../mindmap/workbookEditing";
import { nodeKey, rawDetail } from "./StudyCardModel";

function nodeColors(book:Workbook) {
  const colors=new Map<string,number>();
  for(const sheet of book.sheets) for(const {topic} of entries(sheet)) {
    const value=rawDetail(topic).colorIndex ?? topic.extras.aexusColorIndex ?? topic.extras.colorIndex;
    colors.set(nodeKey(topic),typeof value==="number" ? value : 0);
  }
  return colors;
}

// Observe committed storage revisions, including undo and redo, whenever topic colors
// or topic membership (deletions / undo restorations / new nodes) change.
export function useStudyColorRevision(study:string, read:()=>Promise<boolean>) {
  const [revision,setRevision]=useState(0);
  const lastRead=useRef<Promise<boolean>|null>(null);
  useLayoutEffect(()=>{
    const session=studySession(study);
    let seen=-1,previous:Map<string,number>|null=null;
    const observe=()=>{
      const state=session.snapshot(),book=session.lastSaved();
      if(!book || state.revision===seen || state.conflict)return;
      const next=nodeColors(book);
      const membershipChanged=previous!==null && (
        previous.size!==next.size || [...next.keys()].some(id=>!previous!.has(id))
      );
      const colorChanged=previous!==null && [...next].some(([id,color])=>previous!.has(id) && previous!.get(id)!==color);
      seen=state.revision;
      previous=next;
      if(membershipChanged || colorChanged) {
        lastRead.current=read();
        setRevision(state.revision);
      }
    };
    observe();
    return session.subscribe(observe);
  },[study,read]);
  return {revision,lastRead};
}
