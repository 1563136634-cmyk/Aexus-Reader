import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useAexusStore } from "../../store/useAexusStore";
import { useText } from "../../store/i18n";
import "./ReaderImmersiveLocator.css";

export function ReaderImmersiveLocator({fraction,step,enabled,label,previewLabel,onCommit}:{fraction:number;step:number;enabled:boolean;label:string;previewLabel:(fraction:number)=>string;onCommit:(fraction:number)=>void}){
  const t=useText(),headless=useAexusStore(s=>s.headlessHost),[scrub,setScrub]=useState<number|null>(null),[hover,setHover]=useState<number|null>(null),[awake,setAwake]=useState(true),[focused,setFocused]=useState(false);
  const dragging=useRef(false),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),input=useRef<HTMLInputElement>(null);
  useEffect(()=>{setAwake(true);if(timer.current)clearTimeout(timer.current);if(!headless&&!focused&&hover===null&&scrub===null)timer.current=setTimeout(()=>setAwake(false),1800);return()=>{if(timer.current)clearTimeout(timer.current);};},[fraction,hover,scrub,headless,focused]);
  const current=scrub??fraction,preview=scrub??hover;
  return <div className="reader-immersive-locator" data-control-id="reader.immersive.locator">
    <div className="reader-immersive-locator-track" data-awake={awake||hover!==null||scrub!==null} style={{"--locator-fraction":current} as CSSProperties}>
      <span className="reader-immersive-locator-clip" aria-hidden="true"><span className="reader-immersive-locator-knob" data-disabled={!enabled}/></span>
      <input ref={input} type="range" min="0" max="1" step={step} value={current} disabled={!enabled} aria-label={t("沉浸阅读进度","Immersive reading progress")} aria-valuetext={label} data-control-id="reader.immersive.locator.slider"
        onFocus={()=>setFocused(true)} onBlur={()=>{setFocused(false);setHover(null);}}
        onPointerDown={e=>{dragging.current=true;e.currentTarget.setPointerCapture(e.pointerId);setAwake(true);}}
        onPointerMove={e=>{const box=e.currentTarget.getBoundingClientRect();setHover(Math.max(0,Math.min(1,(e.clientY-box.top-9)/Math.max(1,box.height-18))));}}
        onPointerLeave={()=>setHover(null)} onChange={e=>{const value=e.currentTarget.valueAsNumber;if(dragging.current)setScrub(value);else onCommit(value);}}
        onPointerUp={e=>{if(dragging.current)onCommit(e.currentTarget.valueAsNumber);dragging.current=false;setScrub(null);setHover(null);}}
        onPointerCancel={()=>{dragging.current=false;setScrub(null);setHover(null);}}
        onLostPointerCapture={()=>{dragging.current=false;setScrub(null);setHover(null);}}/>
      {preview!==null&&<output className="reader-immersive-locator-preview" style={{top:(preview*100)+"%"}}>{previewLabel(preview)}</output>}
    </div>
  </div>;
}
