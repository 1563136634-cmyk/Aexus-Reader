import { useLayoutEffect, type RefObject } from "react";
import { useAexusStore } from "../../store/useAexusStore";
import { excerptPage, excerptRegion, type ExcerptSelection } from "./ReaderExcerptMenuActions";

/** Anchor the bar to the whole selection, including wrapped lines and folded slices. */
export function useExcerptToolbar(root:RefObject<HTMLElement|null>,hud:RefObject<HTMLElement|null>,selection:ExcerptSelection|null){
  useLayoutEffect(()=>{
    const host=root.current,bar=hud.current,port=host?.querySelector<HTMLElement>(".ar-reader-scroll");
    if(!host||!bar||!port||!selection)return;
    const motion=!useAexusStore.getState().headlessHost&&!matchMedia("(prefers-reduced-motion: reduce)").matches;
    let flip:Animation|undefined;
    const place=()=>{
      const base=host.getBoundingClientRect(),view=port.getBoundingClientRect();
      const hits="id" in selection?Array.from(port.querySelectorAll<HTMLElement>('[data-excerpt-id="'+CSS.escape(selection.id)+'"]'))
        .map(el=>el.getBoundingClientRect()).filter(r=>r.bottom>view.top&&r.top<view.bottom&&r.right>view.left&&r.left<view.right)
        :Array.from(port.querySelectorAll<Element>('[data-reader-sheet="'+excerptPage(selection)+'"] [data-draft-selection]'))
          .map(el=>{
            const r=el.getBoundingClientRect(),clip=el.closest(".ar-page-slice")?.getBoundingClientRect();
            if(!r.width||!r.height)return null;
            if(!clip)return r;
            const left=Math.max(r.left,clip.left),top=Math.max(r.top,clip.top),right=Math.min(r.right,clip.right),bottom=Math.min(r.bottom,clip.bottom);
            return right>left&&bottom>top?new DOMRect(left,top,right-left,bottom-top):null;
          }).filter((r):r is DOMRect=>Boolean(r&&r.bottom>view.top&&r.top<view.bottom&&r.right>view.left&&r.left<view.right));
      if(!hits.length){
        const paper=port.querySelector<HTMLElement>('[data-reader-sheet="'+excerptPage(selection)+'"] .ar-reader-page');
        const p=paper?.getBoundingClientRect(),rect=excerptRegion(selection,port);
        if(p&&rect)hits.push(new DOMRect(p.left+rect.x*p.width,p.top+rect.y*p.height,rect.width*p.width,rect.height*p.height));
      }
      if(!hits.length){
        bar.style.removeProperty("left");bar.style.removeProperty("top");delete bar.dataset.anchored;return;
      }
      const center=(Math.min(...hits.map(r=>r.left))+Math.max(...hits.map(r=>r.right)))/2;
      const first=Math.min(...hits.map(r=>r.top)),last=Math.max(...hits.map(r=>r.bottom));
      bar.style.setProperty("--excerpt-room",Math.max(0,view.width-16)+"px");
      const w=bar.offsetWidth,h=bar.offsetHeight;
      const x=Math.max(view.left+8,Math.min(view.right-w-8,center-w/2));
      // The arrow is 7pt high and leaves 10pt between its tip and the text.
      const topLimit=Math.max(base.top+8,view.top+8);
      const above=first-h-17>=topLimit;
      const y=Math.max(topLimit-base.top,Math.min(view.bottom-h-8,above?first-h-17:last+17)-base.top);
      if(motion&&bar.dataset.anchored&&bar.dataset.above!==String(above)){
        flip?.cancel();
        flip=bar.animate([{transform:"translateY("+(bar.offsetTop-y)+"px)"},{transform:"none"}],
          {duration:220,easing:"cubic-bezier(.2,.9,.25,1.05)"});
      }
      bar.dataset.above=String(above);bar.style.setProperty("--excerpt-arrow",(center-x)+"px");
      bar.dataset.anchored="true";bar.style.left=(x-base.left)+"px";bar.style.top=y+"px";
    };
    place();
    if(motion)bar.animate([{opacity:0,scale:".96"},{opacity:1,scale:"1"}],{duration:140,easing:"ease-out"});
    const observer=new ResizeObserver(place);observer.observe(bar);observer.observe(port);
    port.addEventListener("scroll",place,{passive:true});
    return()=>{flip?.cancel();observer.disconnect();port.removeEventListener("scroll",place);};
  },[root,hud,selection]);
}
