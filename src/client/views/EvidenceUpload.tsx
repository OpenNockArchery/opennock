import {useRef,useState} from 'react';
import type {Bootstrap} from '../../domain/types';
import {emptyPhotoChoice,photoOptions} from '../photo-selection';
import {PhotoFields,PhotoMode} from './PhotoFields';
import {roundsForEvent,roundPreset} from '../../domain/rounds';
import type {Vault} from '../persistence';
import {downloadEvidenceRecovery,downloadEvidenceUpload,evidenceUploadsNeedingRecovery,pendingEvidenceUploads,queueEvidenceUpload,retryEvidenceUpload} from '../evidence-uploads';
import {Feedback,Field,useAction} from './shared';

export function EvidenceUpload({data,vault,eventId,roundId,entryId,onEvent,onRound,onEntry,retry}:{data:Bootstrap;vault?:Vault;eventId:string;roundId:string;entryId:string;onEvent:(id:string)=>void;onRound:(id:string)=>void;onEntry:(id:string)=>void;retry?:()=>Promise<void>}){
 const [open,setOpen]=useState<boolean>();
 const [slot,setSlot]=useState<''|'A'|'B'>(''),[kind,setKind]=useState<'scorecard'|'photo'>('scorecard');
 const [choice,setChoice]=useState(()=>emptyPhotoChoice());
 const [file,setFile]=useState<File|null>(null),input=useRef<HTMLInputElement>(null),action=useAction();
 const event=data.events.find(value=>value.id===eventId),rounds=event?roundsForEvent(data,event):[];
 const round=rounds.find(value=>value.id===roundId),maxEnd=round&&roundPreset(data,round)?.ends||1000;
 const entries=data.entries.filter(value=>value.eventId===eventId);
 const options=kind==='photo'?photoOptions(data,eventId,roundId,maxEnd,choice):null;
 const context=options?.context;
 const hasUploads=data.evidence.some(item=>item.eventId===eventId&&(item.roundId??item.eventId)===roundId);
 function resetFile(){
  setFile(null);
  if(input.current)input.current.value='';
  setChoice(emptyPhotoChoice());
 }
 async function save(){
  if(!vault)throw Error('Sign in to save an upload.');
  if(!file)throw Error('Choose a file first.');
  if(!round)throw Error('Choose a round first.');
  if(kind==='photo'&&!context)throw Error('Choose who’s in the photo.');
  const primaryEntry=context?.kind==='end'?context.entryId:context?.kind==='visit'?
   options?.visits.find(item=>item.visit.id===context.visitId)?.entry.id??null:null;
  await queueEvidenceUpload(vault,file,{
   eventId,roundId,entryId:kind==='photo'?primaryEntry:entryId||null,slot:kind==='photo'?null:slot||null,
   kind,...(context?{photoContext:context}:{})
  });
  setOpen(false);resetFile();void retry?.();
 }
 return <section className="panel stack"><h2>Score sheets &amp; photos</h2>
  <form className="stack evidence-upload" aria-label="Upload original" onSubmit={event=>{event.preventDefault();void action.run(save,'');}}>
   <fieldset className="stack" disabled={action.busy||!vault}>
    <div className="grid">
     <Field label="Event"><select required value={eventId} onChange={event=>onEvent(event.target.value)}>
      {data.events.map(value=><option key={value.id} value={value.id}>{value.name}</option>)}
     </select></Field>
     <Field label="Round"><select required value={roundId} onChange={event=>onRound(event.target.value)}>
      {rounds.map(value=><option key={value.id} value={value.id}>{value.name}</option>)}
     </select></Field>
    </div>
    <details open={open??!hasUploads} onToggle={event=>setOpen(event.currentTarget.open)}>
     <summary>Upload a score sheet or photo</summary>
     <div className="stack">
      <div className="grid">
       <Field label="File type"><select value={kind} onChange={event=>{resetFile();setKind(event.target.value as typeof kind);}}>
        <option value="scorecard">Paper scorecard</option><option value="photo">Target photo</option>
       </select></Field>
       {options?<PhotoMode choice={choice} options={options} change={setChoice}/>:<>
        <Field label="Archer (optional for shared pages)"><select value={entryId} onChange={event=>onEntry(event.target.value)}>
         <option value="">Shared or unassigned</option>
         {entries.map(value=><option key={value.id} value={value.id}>{value.name} · #{value.archerNumber}</option>)}
        </select></Field>
        <Field label="Record copy"><select value={slot} onChange={event=>setSlot(event.target.value as typeof slot)}>
         <option value="">Not yet assigned</option><option value="A">A</option><option value="B">B</option>
        </select></Field>
       </>}
      </div>
      {options&&<PhotoFields data={data} maxEnd={maxEnd} choice={choice} options={options} change={setChoice}/>}
      <Field label="Original file"><input ref={input} type="file" accept={kind==='photo'?'image/jpeg,image/png,image/webp':'image/jpeg,image/png,image/webp,application/pdf'} onChange={event=>setFile(event.target.files?.[0]??null)}/></Field>
      <small className="muted">{kind==='photo'?'Photo':'PDF or photo'} · up to 10 MB</small>
      <button className="btn primary" disabled={action.busy||!file||!eventId||!round||kind==='photo'&&!context}>
       {action.busy?'Saving…':kind==='photo'?'Upload photo':'Upload original'}
      </button>
     </div>
    </details>
   </fieldset>
  </form>
  <Feedback action={action}/>
  {vault&&<PendingUploads vault={vault} retry={retry}/>}
 </section>;
}

export function PendingUploads({vault,retry,canRetry=true}:{vault:Vault;retry?:()=>Promise<void>;canRetry?:boolean}){
 const pending=pendingEvidenceUploads(vault),recovery=evidenceUploadsNeedingRecovery(vault),data=vault.state.bootstrap,action=useAction();
 return <>{pending.length+recovery.length>0&&<section className="stack" aria-label="Pending uploads">{pending.map(upload=>{
  const original=upload.command,wrongScope=original.siteId!==data.siteId||original.generation!==data.generation||original.actorId!==data.user.id;
  return <article className="notice stack" key={original.id}><strong>{original.name}</strong><p role="status">{wrongScope?'The club or account changed, so this file can’t upload. Download it to keep a copy.':upload.status==='blocked'?upload.error:navigator.onLine?'Uploading…':'Waiting for connection.'}</p><div className="row">
   {!wrongScope&&canRetry&&<button className="btn" type="button" disabled={action.busy} onClick={()=>void action.run(async()=>{await retryEvidenceUpload(vault,original.id);void retry?.();},'')}>Retry upload</button>}
   <button className="btn" type="button" disabled={action.busy} onClick={()=>void action.run(()=>downloadEvidenceUpload(vault,upload),'')}>Download original</button>
  </div></article>;
 })}{recovery.map(key=><article className="notice stack" key={key}><strong>Upload stopped</strong><p>This file can’t upload. Download it to keep a copy.</p><button className="btn" type="button" disabled={action.busy} onClick={()=>void action.run(()=>downloadEvidenceRecovery(vault,key),'')}>Download original</button></article>)}</section>}<Feedback action={action}/></>;
}
