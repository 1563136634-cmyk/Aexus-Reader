import { useEffect,useMemo,useState } from "react";
import "./StudyCardRich.css";
import { api } from "../../api/tauri";
import { useText } from "../../store/i18n";
import type { Excerpt,Topic } from "../../types/aexus";
import { splitClozes,RichText,useResource } from "../review/ReviewContent";
import { sourcesFor } from "../mindmap/SourceMerge";
import { rawDetail,sourceOf } from "./StudyCardModel";

export function useCardSources(study:string,topic:Topic|undefined,revision:number){
  const [rows,setRows]=useState<Excerpt[]>([]),[error,setError]=useState("");
  const ids=useMemo(()=>{
    if(!topic)return [];
    const primary=sourceOf(topic).excerptID;
    const additional=rawDetail(topic).mergedExcerptIDs;
    return [...new Set([primary,...sourcesFor(topic).map(p=>p.extras.aexusExcerptID),...(Array.isArray(additional)?additional:[])].filter((v):v is string=>typeof v==="string"&&!!v))];
  },[topic]);
  const identity=JSON.stringify(ids);
  useEffect(()=>{
    let active=true;setRows([]);setError("");
    if(ids.length)api.listExcerpts(study).then(all=>{if(active)setRows(all.filter(ex=>ex.studySetID===study&&ids.includes(ex.id)));})
      .catch(e=>{if(active)setError(String(e));});
    return()=>{active=false;};
  },[identity,study,revision]);
  const primary=rows.find(ex=>ex.id===ids[0]),merged=ids.slice(1).map(id=>rows.find(ex=>ex.id===id)).filter((ex):ex is Excerpt=>!!ex);
  return {primary,merged,error};
}

// Match NSRange's UTF-16 addressing. When OCR moved an answer, choose its nearest unused occurrence.
export function cardBodyMarkup(body:string,excerpt?:Excerpt){
  if(!excerpt||excerpt.text!==body||!excerpt.clozeSpans?.length||splitClozes(body).some(x=>x.group!==undefined))return body;
  const used:{start:number;end:number;markup:string}[]=[];
  const safe=(i:number)=>i===body.length||i>=0&&i<body.length&&!(body.charCodeAt(i)>=0xdc00&&body.charCodeAt(i)<=0xdfff);
  function available(start:number,end:number){return end>start&&safe(start)&&safe(end)&&!used.some(x=>start<x.end&&end>x.start);}
  for(const span of [...excerpt.clozeSpans].sort((a,b)=>a.location-b.location||a.clozeIndex-b.clozeIndex)){
    const answer=span.answerText;
    let start=span.location,end=start+span.length;
    const direct=available(start,end);
    if(!direct || (answer && body.slice(start,end)!==answer)){
      let best=-1;
      if(answer)for(let i=body.indexOf(answer);i>=0;i=body.indexOf(answer,i+answer.length)){
        if(available(i,i+answer.length)&&(best<0||Math.abs(i-span.location)<Math.abs(best-span.location)))best=i;
      }
      if(best>=0){start=best;end=start+answer.length;}
      else if(!direct)continue;
    }
    used.push({start,end,markup:"{{c"+span.clozeIndex+"::"+(answer||body.slice(start,end))+(span.hint?"::"+span.hint:"")+"}}"});
  }
  for(const part of used.sort((a,b)=>b.start-a.start))body=body.slice(0,part.start)+part.markup+body.slice(part.end);
  return body;
}

export function CardImage({path,onJump}:{path:string;onJump?:()=>void}){
  const t=useText(),load=useMemo(()=>()=>api.readMediaBase64(path),[path]),resource=useResource(load);
  if(resource?.error)return <p role="alert">{resource.error}</p>;
  if(!resource?.data)return <p role="status">{t("正在读取摘录图片…","Loading excerpt image…")}</p>;
  const image=<img className="study-card-image" src={resource.data} alt={t("摘录图片","Excerpt image")}/>;
  return onJump?<button className="study-card-source-image" onClick={onJump} title={t("返回原文","Open source")}>{image}</button>:image;
}

function CardCloze({text,hint,group,recall}:{text:string;hint?:string;group:number;recall:boolean}){
  const t=useText(),[revealed,setRevealed]=useState(false);
  const answer=<><RichText text={text}/>{group>1&&<sup>{group}</sup>}</>;
  if(!recall)return <mark className="study-card-cloze" title={hint||"C"+group}>{answer}</mark>;
  return <button type="button" className="study-card-cloze" aria-pressed={revealed} title={revealed?t("重新遮挡","Hide answer"):t("揭晓填空","Reveal answer")}
    onClick={()=>setRevealed(!revealed)}>{revealed?answer:hint?"["+hint+"]":"[ ••• ]"}</button>;
}

export function CardExcerpt({text,recall=false}:{text:string;recall?:boolean}){
  const parts=useMemo(()=>splitClozes(text),[text]);
  return <>{parts.map((part,i)=>part.group===undefined?<RichText key={i} text={part.text}/>:
    <CardCloze key={JSON.stringify([i,part.group,part.text,recall])} group={part.group} text={part.text} hint={part.hint} recall={recall}/>)}</>;
}
