/** Case/diacritic insensitive literal matching with source UTF-16 offsets.
 * The offset map keeps emoji and decomposed accents aligned with DOM Ranges. */
export interface TextMatch { start:number; end:number }
export type FoldedText = ReturnType<typeof foldedText>;
export function foldedText(text:string) {
  let value="",offset=0;
  const starts:number[]=[],ends:number[]=[];
  for(const point of text) {
    const next=offset+point.length;
    const folded=point.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase().replace(/ς/g,"σ");
    if(!folded && ends.length)ends[ends.length-1]=next;
    for(let i=0;i<folded.length;i++){value+=folded[i];starts.push(offset);ends.push(next);}
    offset=next;
  }
  return {value,starts,ends};
}
export function foldPlain(text:string):string {
  return text.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase().replace(/ς/g,"σ");
}
/** Fast occurrence count without allocating per-character UTF-16 offset arrays. */
export function countLiteralMatches(text:string,query:string,limit=10_001):number {
  const needle=foldPlain(query.trim());if(!needle||!text)return 0;
  const haystack=foldPlain(text);
  let cursor=0,count=0;
  while(cursor<haystack.length&&count<limit) {
    const at=haystack.indexOf(needle,cursor);if(at<0)break;
    count++;cursor=at+needle.length;
  }
  return count;
}
export function literalMatchesFromFolded(haystack:FoldedText,query:string,limit=10_001):TextMatch[] {
  const needle=foldedText(query.trim()).value;if(!needle)return [];
  const hits:TextMatch[]=[];
  let cursor=0;
  while(cursor<haystack.value.length&&hits.length<limit) {
    const at=haystack.value.indexOf(needle,cursor);if(at<0)break;
    hits.push({start:haystack.starts[at],end:haystack.ends[at+needle.length-1]});
    cursor=at+needle.length;
  }
  return hits;
}
export function literalMatches(text:string,query:string,limit=10_001):TextMatch[] {
  const needle=foldedText(query.trim()).value;if(!needle)return [];
  return literalMatchesFromFolded(foldedText(text),query,limit);
}
export function domText(root:HTMLElement,separator="") {
  const nodes:{node:Text;start:number;end:number}[]=[];let text="";
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{
    acceptNode:node=>node.parentElement?.closest('script,style,button,.ar-find-highlights,.katex-mathml')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT,
  });
  for(let node=walker.nextNode();node;node=walker.nextNode()) {
    if(nodes.length&&separator)text+=separator;
    const start=text.length;text+=node.textContent??"";nodes.push({node:node as Text,start,end:text.length});
  }
  return {text,nodes};
}
export function matchRange(nodes:ReturnType<typeof domText>["nodes"],match:TextMatch) {
  const first=nodes.find(row=>row.end>match.start),last=nodes.find(row=>row.end>=match.end);
  if(!first||!last)return null;
  const range=document.createRange();
  range.setStart(first.node,Math.max(0,match.start-first.start));
  range.setEnd(last.node,Math.min(last.node.length,match.end-last.start));
  return range;
}
