import {noteReaders,resultState} from '../labels';
import {useId,useState} from 'react';
import type {Bootstrap} from '../../domain/types';
import {roundIdOf} from '../../domain/types';
import {post} from '../api';
import {Vault} from '../persistence';
import {useCoachingDraft} from '../coaching-drafts';
import {continueNote,editNote,freshNote,noteCommand,noteSide,readersChanged,type NoteDraft,type NoteHead} from '../coaching-note-draft';
import {checkedNoteReceipt,type NoteCommand,type NoteScope} from '../coaching-note-receipt';
import {dateTime,Field,Feedback,useAction} from './shared';

type Kind=NoteCommand['kind'];
function NoteEditor({data,scope,note,vault,refresh,blocked=false}:{data:Bootstrap;scope:NoteScope;note?:NoteHead;vault:Vault;refresh:()=>Promise<void>;blocked?:boolean}){
 const key='coaching-note:'+JSON.stringify([data.siteId,data.generation,data.user.id,scope.eventId,scope.roundId,scope.entryId,scope.end,note?.id??'new']);
 const local=useCoachingDraft(vault,key,()=>freshNote(note)),{controller,value:draft}=local,action=useAction(refresh),stale=!!note&&(note._version??0)!==draft.expectedVersion;
 const round=scope.end===null,label=round?'Round note':'Note',kindLabel=round?'Round note kind':'Note kind';
 const now=noteSide(data,scope,note),moved=readersChanged(draft,now,note),sharingId=useId();
 // A waiting command keeps the side and choice it was sent with. One from an older version has no choice, which means private.
 const sent=draft.submitted as Partial<NoteCommand>|undefined,side=sent?sent.side??(sent.shared===undefined?now:'coach'):now;
 const offered=side==='coach'&&!moved,shared=offered&&!!(sent??draft).shared;
 const edit=(patch:Partial<NoteDraft>)=>{void controller.edit(patch).catch(()=>{});},change=(patch:Partial<NoteDraft>)=>edit(editNote(controller.snapshot().value,patch,now));
 async function submit(){await controller.send(value=>({...noteCommand(value,scope,now,note)}),async request=>checkedNoteReceipt(await post<unknown>('/api/notes',request),request as unknown as NoteCommand,data.user.id),receipt=>freshNote(note?receipt.note:undefined));}
 return <form className="stack" onSubmit={e=>{e.preventDefault();if(blocked||moved)return;void action.run(submit,note?round?'Note updated.':'Note saved.':(offered?(shared?'Shared':'Private')+(round?' round note':' note'):label)+' saved.');}}>
  <p className="muted">{data.entries.find(e=>e.id===scope.entryId)?.name} · {round?'Whole round':`End ${scope.end}`}</p>
  <Field label={kindLabel}><select disabled={!!note||action.busy||!!draft.submitted} value={draft.kind} onChange={e=>change({kind:e.target.value as Kind})}><option value="observation">Observation</option><option value="reflection">Reflection</option><option value="trigger">Trigger note</option></select></Field>
  <Field label={label}><textarea required maxLength={10000} disabled={action.busy||!!draft.submitted} value={draft.text} onChange={e=>change({text:e.target.value})}/></Field>
  {moved?<div className="notice stack" role="status">
   <p>{now==='coach'?'You wrote this for the archer to read. You can coach them now, so choose who can read it.'
    :(draft.side?'You wrote this as a coach, but you can’t coach this archer now.':'This draft doesn’t say who it was for.')+' If you save it, the archer and their guardians can read it.'}</p>
   <div className="row">{now==='coach'?<><button type="button" className="btn" onClick={()=>edit({side:now,shared:false})}>Keep it private</button><button type="button" className="btn" onClick={()=>edit({side:now,shared:true})}>Share with archer</button></>
    :<button type="button" className="btn" onClick={()=>edit({side:now,shared:false})}>Let the archer read it</button>}</div>
  </div>:<div>
   {offered&&<label className="check-label"><input type="checkbox" checked={shared} disabled={action.busy||!!draft.submitted} aria-describedby={sharingId} onChange={e=>change({shared:e.target.checked})}/>Share with archer</label>}
   <p id={sharingId} className="muted">{!offered?'The archer, their guardians, their coaches and administrators can read it.':shared?'The archer and their guardians can read it.':'Only you, this archer’s coaches and administrators can read it.'}</p>
  </div>}
  {note&&round&&<Field label="Round note revision reason"><input placeholder="Optional" maxLength={500} disabled={action.busy||!!draft.submitted} value={draft.reason} onChange={e=>change({reason:e.target.value})}/></Field>}
  {!draft.submitted&&!local.error&&(local.saving||local.saved)&&<p role="status" aria-label={label+' draft status'} className="muted">
    {local.saving?'Saving draft on this device…':label+' draft saved on this device.'}
  </p>}
  {local.error&&<p role="alert" className="error">{local.error}</p>}
  {draft.rejection&&<p className="notice">{draft.rejection} Your original command is retained.<button type="button" className="btn" onClick={()=>{void controller.review().catch(()=>{});}}>Review retained {label.toLowerCase()} draft</button></p>}
  {stale&&!draft.submitted&&<p className="notice">This note changed. Compare the latest note before saving.<button type="button" className="btn" onClick={()=>{if(!controller.resetUnedited(()=>freshNote(note)))edit(continueNote(controller.snapshot().value,note));}}>Use latest note</button></p>}
  {draft.submitted&&<p className="notice">The note command is retained until its receipt is confirmed. Retry sends the same content and identity.</p>}
  <button className="btn primary" disabled={blocked||moved||action.busy||local.saving||!!local.error&&!draft.submitted||!!draft.rejection||!draft.text.trim()||stale&&!draft.submitted}>{draft.submitted?round?'Retry round note receipt':'Retry note receipt':note?round?'Save round note revision':'Save note':'Add '+(offered?shared?'shared ':'private ':'')+(round?'round note':'note')}</button>
  {blocked&&draft.text&&<p className="muted">You can save this note once both scores sync.</p>}<Feedback action={action}/>
 </form>;
}
function NoteContext({context}:{context:unknown}){
 if(!context||typeof context!=='object')return <p className="muted">Historical note context was not captured.</p>;
 const value=context as {sourceRevision:number;scoreRefs:{id:string;revision:number}[];total:number|null;status:string};
 return <details><summary>Original observation context</summary><p className="muted">This snapshot is retained independently of later score corrections.</p><p>{resultState(value.status)} · {value.total===null?'Score unavailable':`Observed received total ${value.total}`} · source revision {value.sourceRevision}</p>{value.scoreRefs.map(s=><p key={s.id}>Received record revision {s.revision}</p>)}</details>;
}
export function CoachingNotes({data,scope,vault,refresh,blocked=false}:{data:Bootstrap;scope:NoteScope;vault:Vault;refresh:()=>Promise<void>;blocked?:boolean}){
 const [selected,setSelected]=useState(''),notes=(data.notes as NoteHead[]).filter(n=>n.entryId===scope.entryId&&n.eventId===scope.eventId&&roundIdOf(n)===scope.roundId&&n.end===scope.end),note=notes.find(n=>n.id===selected&&n.authorId===data.user.id),round=scope.end===null;
 return <section className="stack" aria-label={round?'Round notes':'End notes'}><h3>{round?'Round note':'End note'}</h3>{notes.some(n=>n.authorId===data.user.id)&&<Field label={round?'Round note to write or revise':'Note to write or revise'}><select value={note?.id??''} onChange={e=>setSelected(e.target.value)}><option value="">Write a new note</option>{notes.filter(n=>n.authorId===data.user.id).map(n=><option key={n.id} value={n.id}>{n.kind??'observation'} · {dateTime(n.createdAt)} · {noteReaders(n)}</option>)}</select></Field>}<NoteEditor key={`${scope.eventId}:${scope.roundId}:${scope.entryId}:${scope.end}:${note?.id??'new'}`} data={data} scope={scope} note={note} vault={vault} refresh={refresh} blocked={blocked}/>{notes.map(n=><article key={n.id} className="panel stack"><strong>{n.kind??'observation'} · {n.authorName}</strong><span className="badge">{noteReaders(n)}</span><p>{n.text}</p><small className="muted">Received {dateTime(n.updatedAt)}</small><NoteContext context={n.history?.[0]?.context}/>{!!n.history?.length&&<details><summary>Note revision history</summary>{n.history.map((version,index)=><article key={index}><strong>Revision {version.version??index+1} · {n.kind??'observation'}</strong><p>{version.text}</p><p className="muted">{version.actorName} · {version.reason} · {dateTime(version.at)}{n.side!=='archer'&&' · '+noteReaders(version)}</p></article>)}</details>}</article>)}</section>;
}
