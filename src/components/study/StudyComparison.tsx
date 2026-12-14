import { useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { Book, Columns2, X } from "lucide-react";
import { useText } from "../../store/i18n";
import { useAexusStore } from "../../store/useAexusStore";
import type { AexusDocument, Excerpt, ReaderToolMode, StudySet } from "../../types/aexus";
import { DocumentReaderPane, supportedReaderTools } from "../reader/DocumentReaderPane";
import { ReaderComparisonContext } from "../reader/readerComparison";
import "./StudyComparison.css";

function candidates(study:StudySet,documents:AexusDocument[],primaryID:string) {
  const indexed = new Map(documents.filter(d=>!d.isTrashed && d.id!==primaryID).map(d=>[d.id,d]));
  return study.documentIDs.map(id=>indexed.get(id)).filter((d):d is AexusDocument=>!!d);
}

/** Native comparison gives an attached notebook pair priority over the next mounted document. */
export function chooseStudyReference(study:StudySet,documents:AexusDocument[],primaryID:string) {
  const available=candidates(study,documents,primaryID);
  const pair=study.attachedNotebooks?.find(n=>n.sourceDocumentID===primaryID || n.notebookDocumentID===primaryID);
  const pairedID=pair?.sourceDocumentID===primaryID?pair.notebookDocumentID:pair?.sourceDocumentID;
  return available.find(d=>d.id===pairedID)??available[0]??null;
}

interface Props {
  study:StudySet;documents:AexusDocument[];primary:AexusDocument;referenceID:string|null;
  onReferenceChange:(id:string|null)=>void;tool:ReaderToolMode;color:number;
  onToolChange:(tool:ReaderToolMode)=>void;onSelectColor:(color:number)=>void;
  onExcerptChanged?:()=>void|Promise<void>;onDocumentUpdated?:(document:AexusDocument)=>void;
  committedExcerpts?:ReadonlyMap<string,Excerpt>;
  committedExcerptsReady?:boolean;
  mapBindings:Pick<ComponentProps<typeof DocumentReaderPane>,"autoAddToMindMap"|"beforeCreateExcerpt"|"getFocusedTopicId"|"getInsertionTarget"|"targetParentTopicId"|"sheetIndex"|"onImportTOC">;
  onNavigateTopic:(documentID:string,nodeID:string,edit?:boolean,ownsSelection?:()=>boolean)=>void|Promise<void>;
  children:(initialPage?:number)=>ReactNode;
}

export function StudyComparison({study,documents,primary,referenceID,onReferenceChange,tool,color,
  onToolChange,onSelectColor,onExcerptChanged,onDocumentUpdated,committedExcerpts,committedExcerptsReady,mapBindings,onNavigateTopic,children}:Props) {
  const t=useText(),immersive=useAexusStore(s=>s.settings["reader.immersive"]==="true");
  const [ratio,setRatio]=useState(.5);
  const host=useRef<HTMLDivElement>(null),drag=useRef<number|null>(null);
  const available=useMemo(()=>candidates(study,documents,primary.id),[study,documents,primary.id]);
  const reference=available.find(d=>d.id===referenceID);
  const allowed=reference?supportedReaderTools(reference.format):[];
  const pair=study.attachedNotebooks?.find(item=>reference && (
    (item.sourceDocumentID===primary.id && item.notebookDocumentID===reference.id) ||
    (item.notebookDocumentID===primary.id && item.sourceDocumentID===reference.id)));
  const pairKey=pair ? [study.id,primary.id,reference!.id,pair.pageOffset].join("/") : "";
  // Keep the actual visible positions when either pane becomes the primary tab.
  // Independent readers already own their page state. Record page changes without
  // rendering both panes, then use that position only when a reader is remounted.
  const positions=useRef(new Map<string,number>());
  const [,syncPair]=useState(0);
  const primaryCount=primary.virtualPDF?.pages.length??primary.pageCount;
  const referenceCount=reference?.virtualPDF?.pages.length??reference?.pageCount??0;
  const primaryPage=Math.max(0,Math.min(primaryCount-1,positions.current.get(primary.id)??primary.currentPage));
  const offset=pair ? (pair.sourceDocumentID===primary.id?-pair.pageOffset:pair.pageOffset) : 0;
  const referencePage=Math.max(0,Math.min(referenceCount-1,primaryPage+offset));
  useLayoutEffect(()=>{
    if(pair && reference) {
      positions.current.set(primary.id,primaryPage);
      positions.current.set(reference.id,referencePage);
    }
  },[pairKey]);
  const comparison={
    attached:!!pair,primaryID:primary.id,referenceID:reference?.id??"",primaryPage,referencePage,
    navigate:(documentID:string,page:number)=>{
      if(!pair || !reference){
        positions.current.set(documentID,page);
        return true;
      }
      const destination=documentID===primary.id?page:page-offset;
      if(!Number.isSafeInteger(destination)||destination<0||destination>=primaryCount)return false;
      const following=Math.max(0,Math.min(referenceCount-1,destination+offset));
      if (positions.current.get(primary.id)!==destination || positions.current.get(reference.id)!==following) {
        positions.current.set(primary.id,destination);
        positions.current.set(reference.id,following);
        syncPair(revision=>revision+1);
      }
      return true;
    },
  };
  const bound=(value:number)=>{
    const width=(host.current?.clientWidth??0)-1;
    return width>=500?Math.max(260/width,Math.min(1-240/width,value)):Math.max(.25,Math.min(.75,value));
  };
  return <ReaderComparisonContext.Provider value={comparison}><div ref={host} className={"study-comparison"+(reference?" has-reference":"")} style={{"--comparison-width":ratio*100+"%"} as CSSProperties}>
    <div className="study-primary">{children(pair ? undefined : positions.current.get(primary.id))}</div>
    {reference && <><div className="study-reference-divider" role="separator" aria-label={t("调整双文对照比例","Resize document comparison")}
      aria-orientation="vertical" aria-valuenow={Math.round(ratio*100)} tabIndex={0}
      onKeyDown={e=>{if(e.key==="ArrowLeft"||e.key==="ArrowRight") {e.preventDefault();e.stopPropagation();setRatio(v=>bound(v+(e.key==="ArrowLeft"?-.025:.025)));}}}
      onDoubleClick={()=>setRatio(bound(.5))}
      onPointerDown={e=>{if(e.button!==0)return;e.preventDefault();drag.current=e.pointerId;e.currentTarget.setPointerCapture(e.pointerId);}}
      onPointerMove={e=>{const box=host.current?.getBoundingClientRect();if(drag.current===e.pointerId&&box&&box.width>1)setRatio(bound((e.clientX-box.left-.5)/(box.width-1)));}}
      onPointerUp={()=>{drag.current=null;}} onLostPointerCapture={()=>{drag.current=null;}}/>
      <section className="study-reference" data-reference-document-id={reference.id} aria-label={t("对照文档","Reference document")}>
        <DocumentReaderPane key={reference.id} role="reference" initialPage={pair ? undefined : positions.current.get(reference.id)} document={reference} studySetId={study.id} committedExcerpts={committedExcerpts} committedExcerptsReady={committedExcerptsReady}
          {...mapBindings} onNavigateTopic={(nodeID,edit,ownsSelection)=>onNavigateTopic(reference.id,nodeID,edit,ownsSelection)}
          toolMode={allowed.includes(tool)?tool:(allowed[0]??"hand")} activeColorIndex={color} immersive={immersive}
          onToolChange={onToolChange} onSelectColor={onSelectColor} onExcerptChanged={onExcerptChanged}
          onExcerptCreated={onExcerptChanged?async()=>{await onExcerptChanged();}:undefined} onDocumentUpdated={onDocumentUpdated}
          headerToolbar={()=><>
            <label className="study-reference-picker" title={reference.title}>
              {pair?.notebookDocumentID===reference.id?<Book size={13}/>:<Columns2 size={13}/>}
              <select aria-label={t("对照文档","Reference document")} value={reference.id} onChange={e=>onReferenceChange(e.target.value)}>
                {available.map(d=><option key={d.id} value={d.id}>{d.title}</option>)}
              </select>
            </label>
            <button type="button" aria-label={t("关闭双文对照","Close comparison")} title={t("关闭双文对照","Close comparison")} onClick={()=>onReferenceChange(null)}><X size={14}/></button>
          </>}/>
      </section></>}
  </div></ReaderComparisonContext.Provider>;
}
