export const epubLineHeight=1.125;
export const epubFaces:Record<string,string>={system:'-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI","Microsoft YaHei UI",sans-serif',serif:'ui-serif,Georgia,"Songti SC","Noto Serif CJK SC","STSong","SimSun",serif',sans:'"Helvetica Neue","PingFang SC","Microsoft YaHei UI",Arial,sans-serif',rounded:'ui-rounded,system-ui,"Microsoft YaHei UI",sans-serif',monospaced:"ui-monospace,SFMono-Regular,Consolas,monospace"};

/** AppKit places the extra line leading above the baseline. CSS divides it on
 * both sides. Measure the browser's actual font baseline so changing the font,
 * size or WebView engine keeps the reader aligned with the native line model. */
const browserBaselines=new Map<string,number>();
if(typeof document!=="undefined" && document.fonts?.ready){
  void document.fonts.ready.then(()=>{ browserBaselines.clear(); });
}
const cjk=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
function browserBaseline(element:HTMLElement):number {
  const style=getComputedStyle(element),key=[style.fontFamily,style.fontSize,style.fontWeight,style.fontStyle,style.lineHeight].join("|");
  const cached=browserBaselines.get(key);if(cached!==undefined)return cached;
  const probe=document.createElement("span"),marker=document.createElement("span");
  Object.assign(probe.style,{position:"fixed",visibility:"hidden",pointerEvents:"none",display:"block",left:"-9999px",top:"0",width:"500px",height:"auto",padding:"0",margin:"0",border:"0",whiteSpace:"nowrap",fontFamily:style.fontFamily,fontSize:style.fontSize,fontWeight:style.fontWeight,fontStyle:style.fontStyle,lineHeight:style.lineHeight});
  probe.textContent="中Ab文";marker.style.cssText="display:inline-block;width:0;height:0;padding:0;margin:0;border:0;vertical-align:baseline";probe.append(marker);
  document.body.append(probe);
  const result=marker.getBoundingClientRect().top-probe.getBoundingClientRect().top;probe.remove();
  if(browserBaselines.size>256)browserBaselines.clear();browserBaselines.set(key,result);return result;
}
export function alignEpubBaselines(article:HTMLElement,baseSize:number,lineHeight:number,family:string) {
  for(const element of article.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,p")) {
    const level=/^H([1-6])$/.exec(element.tagName);
    let target:number|undefined;
    if(level&&cjk.test(element.textContent??"")){
      const size=baseSize*([1.64,1.38,1.2,1.08,1.08,1.08][Number(level[1])-1]);
      // Songti SC fallback: ascent 1.06 em, descent .34 em. TextKit rounds the
      // line fragment before applying the fixed 1.5 heading multiplier.
      const height=Math.ceil(size*1.4)*1.5;
      element.style.lineHeight=height+"px";target=height-Math.ceil(size*.34);
    }else if(!level&&family==="system"){
      // NativeEPUBRendererView's system 16 pt paragraph and quote both use an
      // 18 pt line fragment. The source font's descent is 3.375 pt at that size.
      const height=Math.round(baseSize*1.125)*lineHeight;
      element.style.lineHeight=height+"px";target=height-Math.round(baseSize*.2109375);
    }
    if(target===undefined){element.style.top="";element.style.lineHeight="";continue;}
    element.style.top=(target-browserBaseline(element))+"px";
  }
}
