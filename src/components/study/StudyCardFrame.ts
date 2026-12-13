import { useLayoutEffect,useRef,useState,type RefObject,type KeyboardEvent,type PointerEvent } from "react";

type Box={x:number;y:number;width:number;height:number};
type Stage=Box;
const margin=12;
function clamped(box:Box,stage:Stage):Box{
  const top=Math.min(42,Math.max(margin,stage.height-margin-320));
  const w=Math.max(1,stage.width-2*margin),h=Math.max(1,stage.height-top-margin);
  const width=Math.min(w,Math.max(Math.min(320,w),box.width)),height=Math.min(h,Math.max(Math.min(320,h),box.height));
  return {width,height,x:Math.min(Math.max(margin,box.x),Math.max(margin,stage.width-margin-width)),
    y:Math.min(Math.max(top,box.y),Math.max(top,stage.height-margin-height))};
}
export function useStudyCardFrame(host:RefObject<HTMLElement|null>){
  const [stage,setStage]=useState<Stage|null>(null),[custom,setCustom]=useState<Box|null>(null);
  const drag=useRef<{x:number;y:number;box:Box;kind:"move"|"resize"}|null>(null);
  useLayoutEffect(()=>{
    const el=host.current?.closest(".study-shell")?.querySelector(".study-stage");if(!el)return;
    function measure(){const b=el!.getBoundingClientRect();if(b.width&&b.height)setStage(prev=>prev&&prev.x===b.x&&prev.y===b.y&&prev.width===b.width&&prev.height===b.height?prev:{x:b.x,y:b.y,width:b.width,height:b.height});}
    measure();const ob=new ResizeObserver(measure);ob.observe(el);window.addEventListener("resize",measure);window.addEventListener("scroll",measure,true);
    return()=>{ob.disconnect();window.removeEventListener("resize",measure);window.removeEventListener("scroll",measure,true);};
  },[host]);
  const box=stage?clamped(custom??{x:stage.width-424,y:46,width:412,height:Math.min(640,Math.max(420,stage.height-92))},stage):null;
  function move(from:Box,kind:"move"|"resize",dx:number,dy:number){
    if(!stage)return;
    const next=kind==="move"?{...from,x:from.x+dx,y:from.y+dy}:{...from,width:Math.min(stage.width-margin-from.x,from.width+dx),height:Math.min(stage.height-margin-from.y,from.height+dy)};
    setCustom(clamped(next,stage));
  }
  function handle(kind:"move"|"resize"){return {
    onPointerDown:(e:PointerEvent<HTMLButtonElement>)=>{if(!box||e.button!==0)return;e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);drag.current={x:e.clientX,y:e.clientY,box,kind};},
    onPointerMove:(e:PointerEvent<HTMLButtonElement>)=>{const old=drag.current;if(old?.kind===kind&&e.currentTarget.hasPointerCapture(e.pointerId))move(old.box,kind,e.clientX-old.x,e.clientY-old.y);},
    onLostPointerCapture:()=>{drag.current=null;},
    onKeyDown:(e:KeyboardEvent<HTMLButtonElement>)=>{if(!box||!["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key))return;e.preventDefault();const n=e.shiftKey?16:4;move(box,kind,e.key==="ArrowRight"?n:e.key==="ArrowLeft"?-n:0,e.key==="ArrowDown"?n:e.key==="ArrowUp"?-n:0);}
  };}
  return {handle,frame:box&&stage?{left:stage.x+box.x,top:stage.y+box.y,width:box.width,height:box.height}:{visibility:"hidden" as const},
    scrim:stage?{left:stage.x,top:stage.y+34,width:stage.width,height:Math.max(0,stage.height-34)}:{display:"none"}};
}
