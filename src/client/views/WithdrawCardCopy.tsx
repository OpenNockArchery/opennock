import {useLayoutEffect,useRef,useState} from 'react';
import {withdrawalSchema,type Withdrawal} from '../../domain/card-areas';
import {validateCardRaster} from '../../domain/card-raster';
import type {VersionedFile} from '../../domain/evidence-pages';
import {evidenceDigest} from '../../domain/evidence-upload';
import type {Entry} from '../../domain/types';
import {ApiFailure,post} from '../api';
import {dateTime,Field,type ViewProps} from './shared';
import './WithdrawCardCopy.css';

type Reason=Withdrawal['reason'];
const reasons:Record<Reason,string>={'wrong-archer':'Wrong archer','wrong-area':'Wrong area',duplicate:'Duplicate'};
const path=(copy:VersionedFile)=>'/api/evidence/'+encodeURIComponent(copy.id);
type Props=ViewProps&{
 original:VersionedFile;
 onSaving:(id:string,busy:boolean)=>void;
 onStopped:(copy:VersionedFile,withdrawal:Withdrawal)=>void;
};
type Selection=Props&{copy:VersionedFile;label:string;close:()=>void};

// Preview the exact copy about to be withdrawn. Never fall back to the
// original sheet, a neighbouring part or the recipient's download endpoint.
async function previewCopy(copy:VersionedFile,siteId:string,userId:string,signal:AbortSignal){
 if(!copy.extract||copy.mimeType!=='image/png'||copy.bytes>10_000_000)throw Error();
 const response=await fetch(path(copy)+'/file',{
  credentials:'same-origin',mode:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal,
  headers:{'X-OpenNock-User':userId,'X-OpenNock-Site':siteId},
 });
 if(response.status!==200||response.redirected||response.headers.get('Content-Type')?.split(';')[0]!=='image/png')throw Error();
 const bytes=new Uint8Array(await response.arrayBuffer());
 if(bytes.length!==copy.bytes||await evidenceDigest(bytes)!==copy.hash)throw Error();
 await validateCardRaster(bytes,copy.extract.width,copy.extract.height);
 return new Blob([bytes],{type:'image/png'});
}

function WithdrawCardCopy({copy,label,original,data,close,refresh,onSaving,onStopped}:Selection){
 const [reason,setReason]=useState<Reason|''>(''),[busy,setBusy]=useState(false);
 const [image,setImage]=useState(''),[ready,setReady]=useState(false),[error,setError]=useState('');
 const [attempt,retry]=useState(0),section=useRef<HTMLElement>(null),posting=useRef(false);
 const controller=useRef<AbortController|null>(null);
 const {siteId,user:{id:userId}}=data;
 useLayoutEffect(()=>{
  const current=new AbortController();
  controller.current=current;
  section.current?.focus({preventScroll:true});
  const timeout=setTimeout(()=>current.abort(),30_000);
  let active=true,url='';
  const release=()=>{if(url)URL.revokeObjectURL(url);url='';};
  current.signal.addEventListener('abort',release,{once:true});
  previewCopy(copy,siteId,userId,current.signal).then(blob=>{
   if(!active)return;
   current.signal.throwIfAborted();
   url=URL.createObjectURL(blob);setImage(url);
  }).catch(()=>{
   if(active)setError('Couldn’t open this copy. Check your connection and try again.');
  }).finally(()=>clearTimeout(timeout));
  return ()=>{active=false;clearTimeout(timeout);current.abort();};
 },[attempt,copy.id,copy.hash,siteId,userId]);

 function fail(message:string){
  controller.current?.abort();setImage('');setReady(false);setError(message);
 }
 async function confirm(){
  const signal=controller.current?.signal;
  if(!signal||signal.aborted||!reason||!ready||posting.current||!copy._version||!original._version)return;
  const key='withdraw:'+copy.id;
  posting.current=true;setBusy(true);onSaving(key,true);
  try{
   const {evidence}=await post<{evidence:VersionedFile}>(path(copy)+'/withdraw-copy',{
    _version:copy._version,originalVersion:original._version,reason,
   },{signal});
   if(signal.aborted)return;
   const receipt=withdrawalSchema.parse(evidence.withdrawal);
   if(evidence.id!==copy.id||evidence.hash!==copy.hash||evidence.entryId!==copy.entryId||evidence.slot!==copy.slot||
    evidence.extract?.originalId!==original.id||evidence._version!==copy._version+1||
    receipt.actorId!==userId||receipt.reason!==reason||receipt.originalVersion!==original._version)throw Error();
   // The original version also advances. Wait for that version before the
   // organizer can crop a replacement or confirm an updated set of areas.
   controller.current?.abort();setImage('');setReady(false);
   await refresh().catch(()=>onStopped(copy,receipt));
   close();
  }catch(error){
   if(signal.aborted)return;
   fail(error instanceof ApiFailure&&[403,404,409].includes(error.status)?
    'This copy changed or is no longer available. Check the list before trying again.':
    'Couldn’t confirm the change. Check this copy before trying again.');
   await refresh().catch(()=>{});
  }finally{
   posting.current=false;setBusy(false);onSaving(key,false);
  }
 }
 return <section ref={section} className="withdraw-copy" aria-label="Stop sharing this copy" tabIndex={-1}>
  <h4>Stop sharing this copy?</h4>
  <strong>{label}</strong>
  {!error&&!ready&&!busy&&<p role="status">Opening copy…</p>}
  {image&&<img src={image} alt={'Copy for '+label} hidden={!ready} onLoad={()=>setReady(true)}
   onError={()=>fail('Couldn’t open this copy. Try again.')}/>}
  {error?<p className="error" role="alert">{error}</p>:<>
   <Field label="Reason"><select value={reason} required disabled={busy} onChange={event=>setReason(event.target.value as Reason|'')}>
    <option value="">Choose a reason</option>
    {Object.entries(reasons).map(([value,name])=><option key={value} value={value}>{name}</option>)}
   </select></Field>
   <p>Scores won’t change. People keep any copies they’ve already downloaded.</p>
  </>}
  <div className="copy-actions">
   <button type="button" disabled={busy} onClick={close}>Cancel</button>
   {error?<button type="button" disabled={busy} onClick={()=>{setError('');setReason('');retry(n=>n+1);}}>Try again</button>:
    <button type="button" className="stop-copy" disabled={!reason||!ready||busy} onClick={()=>void confirm()}>
     {busy?'Stopping…':'Stop sharing'}
    </button>}
  </div>
 </section>;
}

export function IndividualCardCopies({admin,copies,entries,needsRefresh,...props}:Props&{admin:boolean;copies:VersionedFile[];entries:Entry[];needsRefresh?:boolean}){
 const [selection,select]=useState(''),last=useRef<HTMLElement|null>(null);
 const keyFor=(copy:VersionedFile)=>JSON.stringify([copy.id,copy._version,copy.hash,copy.entryId,copy.slot]);
 const selected=admin&&selection&&copies.some(copy=>!copy.withdrawal&&!copy.deletion&&keyFor(copy)===selection)?selection:'';
 useLayoutEffect(()=>{
  if(!selected){if(selection)select('');return;}
  const clear=()=>select('');
  window.addEventListener('pagehide',clear);window.addEventListener('popstate',clear);
  return ()=>{window.removeEventListener('pagehide',clear);window.removeEventListener('popstate',clear);};
 },[selected,selection]);
 function close(){
  const row=last.current;
  select('');
  requestAnimationFrame(()=>row?.querySelector<HTMLElement>('[role=status],button')?.focus({preventScroll:true}));
 }
 return <section aria-label="Individual card copies" className="individual-copies">
  <h3>Card copies</h3>
  {copies.map(copy=>{
   const archer=entries.find(entry=>entry.id===copy.entryId),part=copy.cardPart,stopped=copy.withdrawal;
   if(!copy.extract||stopped&&!admin)return null;
   const who=archer?archer.name+' · #'+archer.archerNumber:'Archer';
   const detail='Record '+copy.slot+' · Page '+copy.extract.page+(part?' · Part '+part.number+' of '+part.total:'');
   const label=who+' · '+detail;
   const key=keyFor(copy);
   const editable=admin&&!needsRefresh&&!stopped&&!copy.deletion&&!!copy._version&&!!props.original._version;
   return <div key={key} role="group" aria-label={label} className="individual-copy">
    {editable&&selected===key?<WithdrawCardCopy {...props} copy={copy} label={label} close={close}/>:<>
     <div className="copy-info"><strong>{who}</strong><small>{archer?.bow&&archer.bow+' · '}{detail}</small>
      {stopped&&<div className="copy-stopped">
       <strong role="status" tabIndex={-1}>Sharing stopped</strong>
       <small>{reasons[stopped.reason]} · {dateTime(stopped.at)}</small>
      </div>}
     </div>
     <div className="copy-actions">
      <a href={path(copy)+'/file'} download={part?'Scorecard-'+copy.slot+'-part-'+part.number+'.png':copy.name}>
       {part?'Download part '+part.number:'Download card copy'}
      </a>
      {editable&&<button type="button" disabled={!!selected} onClick={event=>{
       last.current=event.currentTarget.closest('.individual-copy');select(key);
      }}>Stop sharing</button>}
     </div>
    </>}
   </div>;
  })}
  {admin&&!needsRefresh&&copies.some(copy=>copy.withdrawal)&&<p className="muted">For a replacement, choose Create card copy.</p>}
 </section>;
}
