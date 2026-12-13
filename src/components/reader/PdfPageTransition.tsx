import { Component, createRef, type CSSProperties, type ReactNode } from "react";
import { epubAnchor, restoreEpubPosition } from "./epubPagination";
import { afterPdfPaint } from "./pdfPresentation";

interface PdfTransitionProps {
  enabled:boolean;
  epubLayout?:string;
  scope:object;
  layoutKey:string;
  target:string;
  pages:readonly number[];
  className:string;
  style:CSSProperties;
  children:ReactNode;
}
function pdfImageClip(image:HTMLElement,port:HTMLElement) {
  const view=port.getBoundingClientRect(),rect=image.getBoundingClientRect();
  let left=Math.max(view.left,rect.left),right=Math.min(view.left+port.clientWidth,rect.right);
  let top=Math.max(view.top,rect.top),bottom=Math.min(view.top+port.clientHeight,rect.bottom);
  for(let node=image.parentElement;node&&node!==port;node=node.parentElement){
    const css=getComputedStyle(node),clip=node.getBoundingClientRect();
    if(css.display==="none"||css.visibility!=="visible")return null;
    if(/hidden|clip|auto|scroll/.test(css.overflowX)){left=Math.max(left,clip.left);right=Math.min(right,clip.right);}
    if(/hidden|clip|auto|scroll/.test(css.overflowY)){top=Math.max(top,clip.top);bottom=Math.min(bottom,clip.bottom);}
  }
  return right>left&&bottom>top?{left,top,width:right-left,height:bottom-top,rect}:null;
}

/** Snapshot the committed sheets before React removes keyed pages. One viewport raster survives a fast sequence of jumps. */
export class PdfPageTransition extends Component<PdfTransitionProps> {
  private host=createRef<HTMLDivElement>();
  private canvas:HTMLCanvasElement|null=null;
  private pending:AbortController|null=null;
  private port:HTMLElement|null=null;
  private changes:MutationObserver|null=null;
  componentDidMount(){
    this.port=this.host.current?.parentElement??null;
    this.changes=new MutationObserver(this.onFrame);
    if(this.host.current)this.changes.observe(this.host.current,{subtree:true,childList:true,attributes:true,attributeFilter:["data-crop-state","data-pdf-paint-key","data-pdf-paint-ready","data-tile-error","src"]});
    this.port?.addEventListener("aexus-pdf-painted",this.onFrame);
    this.port?.addEventListener("aexus-pdf-paint-error",this.onFrame);
    document.addEventListener("visibilitychange",this.onFrame);
  }
  componentWillUnmount(){
    this.changes?.disconnect();
    this.port?.removeEventListener("aexus-pdf-painted",this.onFrame);
    this.port?.removeEventListener("aexus-pdf-paint-error",this.onFrame);
    document.removeEventListener("visibilitychange",this.onFrame);
    this.clear();
  }
  getSnapshotBeforeUpdate(previous:PdfTransitionProps):HTMLCanvasElement|number|null {
    // Capture before React changes the text metrics or replaces the continuous stack.
    if(this.port&&this.props.epubLayout&&previous.epubLayout!==this.props.epubLayout&&previous.pages[0]===this.props.pages[0]){
      return epubAnchor(this.port,previous.pages[0])?.offset??0;
    }
    if(!previous.enabled||!this.props.enabled||previous.scope!==this.props.scope||previous.target===this.props.target||this.canvas)return null;
    // The same sheet is already displaying this locally previewed width. A real page turn still snapshots.
    if(this.port?.dataset.readerWheelZoom==="preview" && previous.layoutKey===this.props.layoutKey &&
      previous.className===this.props.className)return null;
    const host=this.host.current,port=this.port;
    if(!host||!port?.clientWidth||!port.clientHeight)return null;
    const images=[...host.querySelectorAll<HTMLImageElement>(".ar-reader-page>img")].flatMap(image=>{
      const clip=pdfImageClip(image,port);
      return clip?[{image,clip}]:[];
    });
    if(!images.length||images.some(({image})=>!image.dataset.pdfPaintKey||image.dataset.pdfPaintReady!==image.dataset.pdfPaintKey||!image.complete||!image.naturalWidth))return null;
    const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
    if(!ctx)return null;
    const width=port.clientWidth,height=port.clientHeight;
    const scale=Math.min(devicePixelRatio||1,2,Math.sqrt(4_000_000/(width*height)));
    canvas.width=Math.max(1,Math.floor(width*scale));canvas.height=Math.max(1,Math.floor(height*scale));
    ctx.scale(scale,scale);
    ctx.fillStyle=getComputedStyle(port.closest(".ar-reader")??port).backgroundColor;
    ctx.fillRect(0,0,width,height);
    const view=port.getBoundingClientRect();
    try{
      for(const {image,clip} of images){
        ctx.save();ctx.beginPath();ctx.rect(clip.left-view.left,clip.top-view.top,clip.width,clip.height);ctx.clip();
        ctx.drawImage(image,clip.rect.left-view.left,clip.rect.top-view.top,clip.rect.width,clip.rect.height);ctx.restore();
      }
    }catch{canvas.width=0;canvas.height=0;return null;}
    canvas.className="ar-pdf-transition";
    canvas.setAttribute("aria-hidden","true");canvas.inert=true;
    canvas.style.width=width+"px";canvas.style.height=height+"px";
    canvas.style.left=port.offsetLeft+"px";canvas.style.top=port.offsetTop+"px";
    canvas.style.filter=getComputedStyle(port).filter;
    return canvas;
  }
  componentDidUpdate(previous:PdfTransitionProps,_state:unknown,snapshot:HTMLCanvasElement|number|null){
    if(typeof snapshot==="number"){
      if(this.port)restoreEpubPosition(this.port,this.props.pages[0],snapshot);
      return;
    }
    if(!this.props.enabled||previous.scope!==this.props.scope){this.clear();return;}
    if(previous.target!==this.props.target){
      this.pending?.abort();this.pending=null;
      if(snapshot){this.canvas=snapshot;this.port?.parentElement?.append(snapshot);}
      if(this.canvas)this.hold();
    }
    this.onFrame();
  }
  private holdTimer: number | null = null;
  private hold(){
    if(!this.canvas||!this.port||!this.host.current)return;
    this.canvas.hidden=false;this.canvas.dataset.pdfTransition="holding";
    this.port.dataset.pdfTransition="holding";this.host.current.inert=true;
    if(this.holdTimer!==null)window.clearTimeout(this.holdTimer);
    this.holdTimer=window.setTimeout(()=>{this.holdTimer=null;this.clear();},9000);
  }
  private clear(){
    if(this.holdTimer!==null){window.clearTimeout(this.holdTimer);this.holdTimer=null;}
    this.pending?.abort();this.pending=null;
    if(this.canvas){this.canvas.remove();this.canvas.width=0;this.canvas.height=0;this.canvas=null;}
    if(this.port)delete this.port.dataset.pdfTransition;
    if(this.host.current)this.host.current.inert=false;
  }
  private receipts(){
    const host=this.host.current,port=this.port;
    if(!host||!port)return null;
    const receipts:{image:HTMLElement;key:string;src:string;geometry:string}[]=[];
    for(const page of this.props.pages){
      const sheet=host.querySelector<HTMLElement>('[data-reader-sheet="'+page+'"]');
      if(!sheet||sheet.dataset.cropState==="loading")return null;
      if(!pdfImageClip(sheet,port))continue;
      const first=receipts.length;
      const surfaces=[...sheet.querySelectorAll<HTMLElement>(".ar-reader-page")];
      if(!surfaces.length&&!sheet.querySelector(".ar-fold-band"))return null;
      for(const surface of surfaces){
        if(!pdfImageClip(surface,port))continue;
        const image=surface.querySelector<HTMLImageElement>(":scope>img"),key=image?.dataset.pdfPaintKey;
        if(!image||!key||image.dataset.pdfPaintReady!==key||surface.dataset.pdfPaintKey!==key||!image.complete||!image.naturalWidth)return null;
        const clip=pdfImageClip(image,port);
        if(!clip)return null;
        receipts.push({image,key,src:image.currentSrc,geometry:[clip.left,clip.top,clip.width,clip.height].join("/")});
      }
      if(receipts.length===first){
        const fold=[...sheet.querySelectorAll<HTMLElement>(".ar-fold-band")].find(el=>pdfImageClip(el,port));
        if(!fold)return null;
        const clip=pdfImageClip(fold,port)!;
        receipts.push({image:fold,key:this.props.target,src:"",geometry:[clip.left,clip.top,clip.width,clip.height].join("/")});
      }
    }
    return receipts.length?receipts:null;
  }
  private onFrame=()=>{
    if(!this.canvas||this.pending||!this.port)return;
    if(this.host.current?.querySelector("[data-tile-error]")){this.clear();return;}
    const before=this.receipts();
    if(!before)return;
    const canvas=this.canvas,port=this.port,controller=new AbortController();
    this.pending=controller;
    canvas.hidden=true;canvas.dataset.pdfTransition="revealing";port.dataset.pdfTransition="revealing";
    void afterPdfPaint(port,controller.signal,performance.now()+8000).then(()=>{
      if(controller.signal.aborted||this.canvas!==canvas)return;
      const after=this.receipts();
      if(!after||after.length!==before.length||after.some((receipt,i)=>receipt.image!==before[i].image||receipt.key!==before[i].key||receipt.src!==before[i].src||receipt.geometry!==before[i].geometry)){
        this.pending=null;this.hold();this.onFrame();return;
      }
      this.clear();
      port.dispatchEvent(new Event("aexus-pdf-painted",{bubbles:true}));
    }).catch(()=>{
      if(!controller.signal.aborted&&this.canvas===canvas){this.clear();}
    });
  };
  render(){
    const {style,className,children}=this.props;
    const width=typeof style.width==="number" ? "var(--ar-wheel-width, "+style.width+"px)" : style.width;
    return <div ref={this.host} className={className} style={{...style,width}}>{children}</div>;
  }
}
