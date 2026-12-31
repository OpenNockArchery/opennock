import {useEffect,useRef,useState} from 'react';
import {Check,ChevronLeft,ChevronRight,Minus,Plus} from 'lucide-react';
import {grantAllows,roundIdOf,type Bootstrap,type Entry,type Evidence} from '../../domain/types';
import type {CardExtract,CardPart} from '../../domain/card-extract';
import {encodeCardRaster} from '../../domain/card-raster';
import {matchesPart} from '../../domain/card-parts';
import type {VersionedFile} from '../../domain/evidence-pages';
import {ApiFailure} from '../api';
import {loadCardOriginal,renderCardPage} from '../card-page';
import {pendingEvidenceUploads,queueEvidenceUpload} from '../evidence-uploads';
import {pendingPaperCardCommands,type PaperCardBefore} from '../paper-card-commands';
import type {Vault} from '../persistence';
import {sameCard} from './PaperCardDecision';
import './PaperCardCopies.css';

function sourceFor(data:Bootstrap,{card}:PaperCardBefore,part:CardExtract){
 const file:VersionedFile|undefined=data.evidence.find(item=>item.id===part.originalId);
 if(!file||file.kind!=='scorecard'||file.deletion||file.extract||file.hash!==part.originalHash||
    file.eventId!==card.eventId||roundIdOf(file)!==card.roundId||file.entryId!==null&&file.entryId!==card.entryId||
    file.slot!==null&&file.slot!==card.slot||!file._version||!Number.isSafeInteger(file._version)||file._version<part.originalVersion)return;
 const page=file.pages.find(row=>row.page===part.page);
 if(!page||page.entryId!==undefined&&page.entryId!==card.entryId||
   !(page.status==='pending'||page.status==='split'||page.status==='bound'&&page.entryId===card.entryId))return;
 return {file,version:file._version};
}
export function shareRecipient(data:Bootstrap,value:PaperCardBefore){
 const {card,capture}=value;
 if(card.status!=='readable'||!card.slot||!card.entryId||capture.parts.length<2||capture.parts.length>200||
   !data.user.roles.includes('admin')||data.grants.some(grant=>grant.userId===data.user.id&&grant.eventId===card.eventId&&
   roundIdOf(grant)===card.roundId&&!grant.revoked&&Date.parse(grant.expiresAt)>Date.now()&&grantAllows(grant,'score')))return;
 if(!capture.parts.every(part=>sourceFor(data,value,part)))return;
 return data.entries.find(entry=>entry.id===card.entryId&&entry.eventId===card.eventId&&entry.status==='accepted');
}

type PartState='queued'|'blocked'|'shared'|'unavailable';
function partStates(data:Bootstrap,vault:Vault,{card,capture}:PaperCardBefore){
 const states=new Map<number,PartState>();
 // Status changes can increment the revision without changing the approved
 // capture. Never offer the same part a second time for that recipient.
 function matches(item:Pick<Evidence,'eventId'|'roundId'|'entryId'|'slot'|'cardPart'>){
  const part=item.cardPart;
  return item.eventId===card.eventId&&roundIdOf(item)===card.roundId&&item.entryId===card.entryId&&item.slot===card.slot&&
   part?.cardId===card.id&&part.captureId===capture.id?part.number:undefined;
 }
 for(const {command,status} of pendingEvidenceUploads(vault)){
  if(command.siteId!==data.siteId||command.generation!==data.generation||command.actorId!==data.user.id)continue;
  const n=matches(command);if(n)states.set(n,status==='blocked'?'blocked':'queued');
 }
 for(const item of data.evidence){
  if(item.withdrawal)continue;
  const n=matches(item);if(n)states.set(n,matchesPart(item,card,capture,false)?'shared':'unavailable');
 }
 return states;
}

type Props={
 data:Bootstrap;vault:Vault;value:PaperCardBefore;recipient:Entry;busy:boolean;loading:boolean;
 retry?:()=>Promise<void>;onSaving:(busy:boolean)=>void;onDone:()=>void;onUnavailable:()=>void;
};
export function PaperCardCopies(props:Props){
 const {data,vault,value,recipient,busy,onDone}=props;
 const {card,capture}=value,total=capture.parts.length;
 const [number,setNumber]=useState(1);
 // Hold a local acknowledgement across the brief interval between upload
 // removal from the encrypted queue and refresh of the issued copies.
 const [submitted,setSubmitted]=useState<number[]>([]);
 const states=partStates(data,vault,value);
 for(const n of submitted)if(!states.has(n))states.set(n,'queued');
 const count=[...states.values()].filter(state=>state==='shared').length;
 const part=capture.parts[number-1],source=sourceFor(data,value,part),state=states.get(number);
 if(!source)return null;
 return <section className="card-copies" aria-label="Share card">
  <header>
   <div><h3>Share card</h3><p>{recipient.name} · Record {card.slot}</p></div>
   <button type="button" className="btn" disabled={busy} onClick={onDone}>Done</button>
  </header>
  <div className="copy-progress"><progress max={total} value={count} aria-label="Shared parts"/><span>{count} of {total} shared</span></div>
  <div className="copy-pager">
   <button className="btn" type="button" aria-label="Previous part" disabled={busy||number===1} onClick={()=>setNumber(number-1)}><ChevronLeft/></button>
   {total<=5?<strong aria-live="polite">Part {number} of {total}</strong>:
    <select aria-label="Card part" disabled={busy} value={number} onChange={event=>setNumber(Number(event.target.value))}>
     {capture.parts.map((_,index)=><option key={index} value={index+1}>Part {index+1} of {total}{states.has(index+1)?' · '+states.get(index+1):''}</option>)}
    </select>}
   <button className="btn" type="button" aria-label="Next part" disabled={busy||number===total} onClick={()=>setNumber(number+1)}><ChevronRight/></button>
  </div>
  {state==='blocked'?<p role="alert">Part {number} couldn’t be shared. Choose Done to check the upload.</p>:
   state==='unavailable'?<p role="status">Part {number} is no longer available.</p>:
   <CopyPart {...props} key={number+':'+source.version} part={part} source={source.file} version={source.version}
    number={number} state={state} onQueued={()=>setSubmitted(old=>[...old,number])}/>}
 </section>;
}

type PartProps=Props&{
 part:CardExtract;source:Evidence;version:number;number:number;state?:'queued'|'shared';onQueued:()=>void;
};
function CopyPart({data,vault,value,recipient,part,source,version,number,state,onQueued,busy,loading,onSaving,retry,onUnavailable}:PartProps){
 const {card,capture}=value;
 const [attempt,setAttempt]=useState(0),[zoom,setZoom]=useState(1),[preview,setPreview]=useState<'loading'|'ready'|'failed'>('loading');
 const [error,setError]=useState('');
 const canvas=useRef<HTMLCanvasElement>(null),pixels=useRef<ImageData|null>(null);
 const sending=useRef(false),checking=useRef<AbortController|null>(null);
 const dimensions=JSON.stringify(part);
 useEffect(()=>{
  const target=canvas.current!,request=new AbortController(),{signal}=request;
  let active=true;
  const timer=window.setTimeout(()=>request.abort(),30000);
  setPreview('loading');setZoom(1);
  void(async()=>{
   if(!await sameCard(value,signal)){if(active)onUnavailable();return;}
   const bytes=await loadCardOriginal(source,signal);
   const sheet=await renderCardPage(source,bytes,part.page,part.rotation,signal);
   try{
    if(!active||signal.aborted)return;
    // Never rescale a changed rendering or expose the rest of the sheet.
    if(sheet.width!==part.sourceWidth||sheet.height!==part.sourceHeight)throw Error();
    const crop=sheet.getContext('2d')?.getImageData(part.x,part.y,part.width,part.height);
    if(!crop)throw Error();
    target.width=crop.width;target.height=crop.height;
    const context=target.getContext('2d');if(!context)throw Error();
    context.putImageData(crop,0,0);pixels.current=crop;setPreview('ready');
   }finally{sheet.width=sheet.height=0;}
  })().catch(reason=>{
   if(!active)return;
   if(reason instanceof ApiFailure&&[401,403,404].includes(reason.status))onUnavailable();
   else setPreview('failed');
  }).finally(()=>window.clearTimeout(timer));
  return ()=>{
   active=false;window.clearTimeout(timer);request.abort();checking.current?.abort();
   pixels.current=null;target.width=target.height=0;
  };
 },[card.id,card.revision,capture.id,source.id,source.hash,source.bytes,source.mimeType,version,dimensions,attempt,onUnavailable]);

 async function share(){
  const image=pixels.current;
  if(!image||state||busy||loading||sending.current)return;
  sending.current=true;onSaving(true);setError('');
  const request=new AbortController();checking.current=request;
  const timer=window.setTimeout(()=>request.abort(),15000);
  try{
   if(navigator.onLine&&!await sameCard(value,request.signal)){onUnavailable();return;}
   if(pixels.current!==image||request.signal.aborted)return;
   const latest=vault.state.bootstrap,entry=shareRecipient(latest,value);
   if(latest.user.id!==data.user.id||latest.siteId!==data.siteId||latest.generation!==data.generation||
     !entry||entry.archerId!==recipient.archerId||entry.name!==recipient.name||sourceFor(latest,value,part)?.version!==version||
     pendingPaperCardCommands(vault).some(item=>item.command.cardId===card.id||item.target?.id===card.id)){
    onUnavailable();return;
   }
   if(partStates(latest,vault,value).has(number))return;
   const cardPart:CardPart={cardId:card.id,revision:card.revision,captureId:capture.id,number,total:capture.parts.length};
   const encoded=encodeCardRaster(image.data,image.width,image.height);
   const file=new File([encoded],'Card '+card.slot+' part '+number+'.png',{type:'image/png'});
   await queueEvidenceUpload(vault,file,{eventId:card.eventId,roundId:card.roundId,entryId:card.entryId,slot:card.slot,
    kind:'scorecard',cardPart,extract:{...part,originalVersion:version}});
   onQueued();void retry?.();
  }catch(reason){
   if(reason instanceof ApiFailure&&[401,403,404].includes(reason.status))onUnavailable();
   else if(pixels.current===image)setError('Couldn’t save this part. Try again.');
  }finally{
   window.clearTimeout(timer);checking.current=null;sending.current=false;onSaving(false);
  }
 }
 return <>
  {preview==='loading'&&<p role="status">Opening part {number}…</p>}
  {preview==='failed'&&<div><p role="alert">Couldn’t open this part. Check your connection or refresh the card.</p>
   <button type="button" className="btn" onClick={()=>setAttempt(value=>value+1)}>Retry preview</button></div>}
  <div className="copy-window" hidden={preview!=='ready'} data-zoom={zoom} tabIndex={0}>
   <div style={{width:zoom*100+'%'}}><canvas ref={canvas} role="img" aria-label={'Part '+number}/></div>
  </div>
  <div className="copy-actions">
   {preview==='ready'&&<div className="copy-zoom">
    <button className="btn" type="button" aria-label="Zoom out" disabled={zoom===1} onClick={()=>setZoom(zoom-1)}><Minus/></button>
    <span>{zoom*100}%</span>
    <button className="btn" type="button" aria-label="Zoom in" disabled={zoom===5} onClick={()=>setZoom(zoom+1)}><Plus/></button>
   </div>}
   {state?<p className="copy-status" role="status">{state==='shared'&&<Check/>}Part {number} {state}</p>:
    <button className="btn primary" type="button" disabled={preview!=='ready'||loading||busy} onClick={()=>void share()}>Share part {number}</button>}
  </div>
  {error&&!state&&<p role="alert" className="error">{error}</p>}
 </>;
}
