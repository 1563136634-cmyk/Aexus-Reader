import { type ReactNode, createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { FileText } from "lucide-react";
import type { AexusDocument, ParsedEpub, ThemePreset } from "../../types/aexus";
import { api } from "../../api/tauri";
import { usePdfTileUrl } from "../../api/pdfRaster";
import { useAexusStore } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import { useResource } from "../common/useResource";
import { pdfPageSource } from "./pdfSelectionLines";
export const EpubThumbnailSource=createContext<ParsedEpub|null>(null);
const wordSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

// The native cache validates the physical file stamp and paper settings. Offscreen rows own no raster.
const thumbTargets=new WeakMap<Element,(visible:boolean)=>void>();
let thumbObserver:IntersectionObserver|undefined;
// Export page pickers preview original PDF paper independently of reader appearance.
interface ThumbnailProps {doc:AexusDocument;page:number;themeOverride?:ThemePreset}
export function ReaderThumbnailSlot({children}:{children:ReactNode}){
  const host=useRef<HTMLSpanElement>(null),[visible,setVisible]=useState(false);
  useEffect(()=>{
    const target=host.current;
    if(!target)return;
    thumbObserver??=new IntersectionObserver(entries=>{
      for(const entry of entries)thumbTargets.get(entry.target)?.(entry.isIntersecting);
    },{rootMargin:"120px"});
    thumbTargets.set(target,setVisible);thumbObserver.observe(target);
    return ()=>{thumbObserver?.unobserve(target);thumbTargets.delete(target);};
  },[]);
  return <span ref={host} className="ar-thumb-image">{visible?children:<FileText size={18}/>}</span>;
}

export function ReaderThumbnailImage(props:ThumbnailProps){
  return <ReaderThumbnailSlot>{props.doc.format==="pdf"?<VisibleThumbnail {...props}/>:props.doc.format==="epub"?<TextThumbnail page={props.page}/>:<FileText size={18}/>}</ReaderThumbnailSlot>;
}

function VisibleThumbnail({doc,page,themeOverride}:ThumbnailProps){
  const appTheme=useAexusStore(s=>s.theme),db=useAexusStore(s=>s.dbPath);
  const theme=themeOverride??appTheme;
  const preserve=useAexusStore(s=>s.settings["reader.preserve-image-colors"]!=="false");
  const {sourceId,sourcePage}=pdfPageSource(doc,page);
  const load=useMemo(()=>()=>api.renderPdfPage(sourceId,sourcePage,.35,theme,true),
    [doc.id,doc.filePath,doc.fileSize,doc.virtualPDF?.pages[page]?.id,sourceId,sourcePage,theme,db,preserve]);
  const result=useResource(load);
  const url=usePdfTileUrl(result?.data);
  return url?<img alt="" src={url} onLoad={e=>{
    const img=e.currentTarget,slot=img.parentElement;
    // Keep the scroll rail steady after releasing a portrait or landscape thumbnail.
    if(slot?.closest(".ar-page-preview"))slot.style.aspectRatio=img.naturalWidth+"/"+img.naturalHeight;
  }}/>:<span title={result?.error}><FileText size={18}/></span>;
}

function TextThumbnail({page}:{page:number}) {
  const chapter=useContext(EpubThumbnailSource)?.chapters[page],theme=useAexusStore(s=>s.theme);
  const t=useText();
  const host=useRef<HTMLImageElement>(null),[raster,setRaster]=useState("");
  useEffect(()=>{
    if(!chapter){setRaster("");return;}
    let alive=true;
    void document.fonts.ready.then(()=>{
      if(!alive||!host.current)return;
      const css=getComputedStyle(host.current),canvas=document.createElement("canvas");canvas.width=336;canvas.height=456;
      const ctx=canvas.getContext("2d");if(!ctx)return;
      const color=(name:string)=>css.getPropertyValue(name).trim();
      ctx.fillStyle=color("--reader-paper-bg");ctx.fillRect(0,0,336,456);ctx.strokeStyle=color("--divider");ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(22,52);ctx.lineTo(314,52);ctx.stroke();
      ctx.save();ctx.beginPath();ctx.rect(22,20,292,416);ctx.clip();ctx.textBaseline="top";
      let y=20;
      const write=(text:string,font:string,ink:string,lineHeight:number)=>{
        ctx.font=font;ctx.fillStyle=ink;
        for(const paragraph of text.split("\n")){
          let line="";
          const tokens = wordSegmenter ? Array.from(wordSegmenter.segment(paragraph), p => p.segment) : Array.from(paragraph);
          for(const token of tokens){
            if(line&&ctx.measureText(line+token).width>292){ctx.fillText(line,22,y);y+=lineHeight;line="";}
            for(const char of token){if(line&&ctx.measureText(line+char).width>292){ctx.fillText(line,22,y);y+=lineHeight;line="";}line+=char;}
          }
          ctx.fillText(line,22,y);y+=lineHeight;
        }
      };
      write(t("EPUB · 节 "+(page+1),"EPUB · Ch. "+(page+1)),"500 22px ui-monospace, monospace",color("--accent"),26);
      write(chapter.title||t("章节预览","Chapter preview"),"600 26px system-ui",color("--reader-paper-ink"),35);y+=31;
      write(Array.from(chapter.plainText).slice(0,260).join(""),"400 24px system-ui",color("--reader-paper-ink"),33);
      ctx.restore();if(alive)setRaster(canvas.toDataURL("image/png"));
    });
    return()=>{alive=false;};
  },[chapter,page,theme,t]);
  return <img ref={host} alt="" width="336" height="456" src={raster||undefined} data-thumbnail-ready={Boolean(raster)} style={{visibility:raster?undefined:"hidden",aspectRatio:"336 / 456"}}/>;
}
