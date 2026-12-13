import { useLayoutEffect, useRef } from "react";
import { api } from "../../api/tauri";
import { useLiveCommands } from "../../store/liveCommands";
import { useAexusStore } from "../../store/useAexusStore";
import type { Sheet, Workbook } from "../../types/aexus";
import type { StudyRecordScene } from "./StudyMapRecordEditor";
import type { StudyGraphPanel } from "./StudyGraphOptions";
import { eligibleStudyExcerptIDs, findStudyMapSceneTarget, studyPanels, type StudyMapPanel } from "./StudyMapSceneTargets";

export { studyPanels } from "./StudyMapSceneTargets";
interface Owner {
  study?:string;host:()=>HTMLElement|null;book:()=>Workbook;sheet:()=>Sheet|undefined;
  openRecord:(scene:StudyRecordScene,id:string,signal?:AbortSignal)=>Promise<void>;graph:(panel:StudyGraphPanel)=>void;
  filter:()=>void;clear:()=>void;inspectMode:()=>string;
}
function measured(node:HTMLElement|null|undefined){
  if(!node?.isConnected||!node.getClientRects().length)return false;
  const b=node.getBoundingClientRect(),style=getComputedStyle(node);
  return b.width>0&&b.height>0&&b.right>0&&b.bottom>0&&b.left<innerWidth&&b.top<innerHeight&&style.visibility==="visible"&&style.display!=="none";
}
export function useStudyMapSnapshot(owner:Owner){
  const current=useRef(owner);
  useLayoutEffect(()=>{current.current=owner;});
  useLiveCommands(req=>{
    const discover=req.command==="mind.study-snapshot-target";
    if(!discover&&req.command!=="mind.study-snapshot-panel")return undefined;
    const start=current.current,scene=req.args.scene as StudyMapPanel,study=start.study,host=start.host(),sheet=start.sheet();
    if(!study||!host||!sheet)return undefined;
    if(!studyPanels.includes(scene))throw new Error("Unknown study map snapshot panel");
    const mode=scene.startsWith("outline-")?"outline":"map";
    const sheetID=sheet.id,book=start.book();
    const {route,dbPath}=useAexusStore.getState();
    function check(){
      const app=useAexusStore.getState(),o=current.current;
      if(app.route!==route||app.dbPath!==dbPath||req.signal?.aborted||!app.headlessHost||app.route.kind!=="study"||app.route.studySetId!==study||o.study!==study||
         (req.studySetID&&req.studySetID!==study)||(req.args.studySetID&&req.args.studySetID!==study)||o.host()!==host||
         !measured(host)||o.sheet()?.id!==sheetID||o.book()!==book||(!discover&&o.inspectMode()!==mode))
        throw new Error("The active study, workbook, sheet or requested view changed");
      return app;
    }
    check();
    return (async()=>{
      let excerptIDs:Set<string>|undefined;
      if(scene==="mindmap-node-editor"){
        const catalog=await api.studyExcerptCatalog(study);
        const {studySets,documents}=check();
        if(catalog.studySetID!==study)throw new Error("The excerpt catalog belongs to a different study");
        const liveStudy=studySets.find(item=>item.id===study&&!item.isTrashed);
        if(!liveStudy)throw new Error("The study is no longer available");
        excerptIDs=eligibleStudyExcerptIDs(liveStudy,documents,catalog.excerpts);
      }
      const target=findStudyMapSceneTarget(book,scene,sheetID,excerptIDs);
      if(!target)throw new Error("No worksheet in the active study has the records required for "+scene);
      if(discover)return {scene,studySetID:study,...target};
      if(target.sheetID!==sheetID||(req.args.sheetID&&req.args.sheetID!==sheetID)||(req.args.recordID&&req.args.recordID!==target.recordID))
        throw new Error("The requested panel target no longer matches the active worksheet");
      const {recordID,topicIDs}=target;
      const query=()=>host.querySelector<HTMLElement>('[data-map-study-scene="'+scene+'"]')??document.querySelector<HTMLElement>('[data-map-study-scene="'+scene+'"]');
      const button=()=>host.querySelector<HTMLButtonElement>('[data-outline-open="'+scene+'"]');
      const rows=()=>[...host.querySelectorAll<HTMLElement>(".mm-outline [role=treeitem][data-topic-id]")].filter(row=>row.dataset.sheetId===sheetID);
      const rowFor=(id:string)=>rows().find(row=>row.dataset.topicId===id);
      const marked=()=>rows().filter(row=>row.dataset.marked==="true"&&row.getAttribute("aria-selected")==="true");
      const matchesRecord=(node:HTMLElement)=>!recordID||(node.dataset.mapRecord??node.dataset.ownerId)===recordID;
      const matchesSelection=()=>!topicIDs||(marked().length===topicIDs.length&&topicIDs.every(id=>marked().some(row=>row.dataset.topicId===id)));
      const deadline=performance.now()+6500;
      async function wait<T>(read:()=>T|undefined|null|false):Promise<T>{
        for(;;){check();const result=read();if(result)return result;if(performance.now()>=deadline)throw new Error("Study panel did not become ready: "+scene);
          await new Promise(resolve=>setTimeout(resolve,16));}
      }
      if(host.querySelector("[data-workbook-editing=true],.gs-editor,.mm-tree-text input"))throw new Error("The study map has an active draft");
      const existing=query(),ready=existing&&measured(existing)&&matchesRecord(existing)&&matchesSelection();
      if(!ready){
        const o=current.current;
        if(existing&&scene.startsWith("outline-")&&button()?.getAttribute("aria-expanded")==="true")button()?.click();
        o.clear();
        if(existing)await wait(()=>!query());
        if(scene==="mindmap-filter-panel")o.filter();
        else if(scene==="mindmap-node-editor"||scene==="mindmap-frame-editor"||scene==="mindmap-cross-link-editor"){
          if(!recordID)throw new Error("The active study record is unavailable");
          await o.openRecord(scene,recordID,req.signal);
        }else if(scene.startsWith("outline-")){
          if(topicIDs&&!matchesSelection()){
            const [firstID,secondID]=topicIDs;
            const pick=async(id:string)=>{
              const row=await wait(()=>rowFor(id));
              row.scrollIntoView({block:"nearest",inline:"nearest"});
              return await wait(()=>{const el=rowFor(id);return measured(el)?el:null;});
            };
            (await pick(firstID)).click();
            await wait(()=>rowFor(firstID)?.dataset.marked==="true"&&marked().length<=1);
            (await pick(secondID)).dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true,ctrlKey:true}));
            await wait(matchesSelection);
          }
          const action=await wait(()=>{const b=button();return b&&!b.disabled&&measured(b)?b:null;});
          action.click();
        }else o.graph(scene as StudyGraphPanel);
      }
      let prior="";
      return await wait(()=>{
        const surface=query();
        if(!surface||!measured(surface)||!matchesRecord(surface)||!matchesSelection()||surface.getAttribute("aria-busy")==="true"||
          (scene.startsWith("outline-")&&surface.dataset.outlineReady!=="ready")||surface.querySelector('[role=alert]'))return null;
        const b=surface.getBoundingClientRect(),bounds={x:b.x,y:b.y,width:b.width,height:b.height};
        const signature=JSON.stringify(bounds);
        if(prior!==signature||document.fonts.status==="loading"){prior=signature;return null;}
        return {scene,studySetID:study,sheetID,...(recordID?{recordID}:{}),...(topicIDs?{topicIDs}:{}),bounds};
      });
    })();
  });
}
