import {useEffect,useRef,useState} from 'react';
import type {Bootstrap} from '../../domain/types';
import type {CardExtract} from '../../domain/card-extract';
import type {PaperCapture} from '../../domain/paper-card';
import {loadCardOriginal,renderCardPage} from '../card-page';

function areaLabel(part:CardExtract){
 if(part.width===part.sourceWidth&&part.height===part.sourceHeight)return '';
 const across=(part.x+part.width/2)/part.sourceWidth,down=(part.y+part.height/2)/part.sourceHeight;
 const vertical=down<.4?'Top':down>.6?'Bottom':'';
 const side=across<.4?'left':across>.6?'right':'';
 return vertical+(side&&vertical?' ':'')+(side&&!vertical?side[0].toUpperCase()+side.slice(1):side)||'Centre';
}
function describe(data:Bootstrap,part:CardExtract){
 const source=data.evidence.find(item=>item.id===part.originalId);
 return [source?.name??'Scan','Page '+part.page,areaLabel(part)].filter(Boolean).join(' · ');
}
export function cardSource(data:Bootstrap,capture:PaperCapture){
 return describe(data,capture.parts[0])+(capture.parts.length>1?' + '+(capture.parts.length-1)+' more':'');
}

// Keep only this card's reviewed region in the DOM. Abort and clear it on
// navigation, permission loss, or a changed file. Never cache private images.
export function PaperCardPreview({data,capture,title,onReady}:{
 data:Bootstrap;capture:PaperCapture;title:string;onReady:(value:boolean)=>void;
}){
 const [index,setIndex]=useState(0),[zoom,setZoom]=useState(1),[attempt,setAttempt]=useState(0);
 const [state,setState]=useState<'loading'|'failed'|'ready'>('loading');
 const host=useRef<HTMLDivElement>(null);
 const part=capture.parts[index],source=data.evidence.find(item=>item.id===part.originalId);
 const page=part.page,version=(source as { _version?:number }|undefined)?._version;
 const dimensions=JSON.stringify(part);
 useEffect(()=>{
  const controller=new AbortController(),el=host.current!;
  const timer=window.setTimeout(()=>controller.abort(),30000);
  let active=true;
  onReady(false);setState('loading');setZoom(1);
  // Hold the scan's space from the start, so the buttons below don't move under a finger.
  const canvas=document.createElement('canvas');
  canvas.width=part.width;canvas.height=part.height;el.replaceChildren(canvas);
  void(async()=>{
   if(!source||source.deletion||source.hash!==part.originalHash)throw Error();
   const bytes=await loadCardOriginal(source,controller.signal);
   const sheet=await renderCardPage(source,bytes,page,part.rotation,controller.signal);
   if(!active||controller.signal.aborted)throw Error();
   const sx=sheet.width/part.sourceWidth,sy=sheet.height/part.sourceHeight;
   const context=canvas.getContext('2d');if(!context)throw Error();
   context.drawImage(sheet,part.x*sx,part.y*sy,part.width*sx,part.height*sy,0,0,part.width,part.height);
   canvas.setAttribute('role','img');canvas.setAttribute('aria-label','Page '+page);
   setState('ready');onReady(true);
  })().catch(()=>{if(active)setState('failed');}).finally(()=>window.clearTimeout(timer));
  return ()=>{active=false;window.clearTimeout(timer);controller.abort();el.replaceChildren();onReady(false);};
 },[source?.id,source?.hash,source?.bytes,source?.mimeType,version,page,dimensions,attempt,onReady]);
 const move=(to:number)=>{onReady(false);setIndex(to);};
 return <section className="card-choice-preview" aria-label={title}>
  <h4>{title}</h4>
  <span>{describe(data,part)}</span>
  {capture.parts.length>1&&<div className="card-choice-row">
   <button className="btn" type="button" aria-label="Previous area" disabled={index===0} onClick={()=>move(index-1)}>‹</button>
   <span>Area {index+1} of {capture.parts.length}</span>
   <button className="btn" type="button" aria-label="Next area" disabled={index===capture.parts.length-1} onClick={()=>move(index+1)}>›</button>
  </div>}
  {state==='failed'&&<><p role="alert">Couldn’t open this scan. Check your connection and access.</p>
   <button className="btn" type="button" onClick={()=>setAttempt(n=>n+1)}>Retry preview</button></>}
  <div className="card-choice-window" tabIndex={0} hidden={state==='failed'} data-zoom={zoom}>
   <div ref={host} style={{width:zoom*100+'%'}}/>
  </div>
  {state!=='failed'&&<div className="card-choice-row">
   <button className="btn" type="button" aria-label="Zoom out" disabled={state==='loading'||zoom===1} onClick={()=>setZoom(z=>z-1)}>−</button>
   {state==='loading'?<span role="status">Opening scan…</span>:<span>{zoom*100}%</span>}
   <button className="btn" type="button" aria-label="Zoom in" disabled={state==='loading'||zoom===5} onClick={()=>setZoom(z=>z+1)}>+</button>
  </div>}
 </section>;
}
