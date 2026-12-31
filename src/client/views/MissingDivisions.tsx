import {useEffect,useId,useRef,useState} from 'react';
import type {AddedDivision,MissingDivision,MissingDivisions as View} from '../../domain/entry-divisions';
import type {Bootstrap} from '../../domain/types';
import {api,ApiFailure,post} from '../api';
import {useAuthCooldown} from '../auth-cooldown';
import {buildCorrectionCommand,buildDivisionCommand,checkedDivisionReceipt,checkedMissingDivisions,chosenDivisions,correctedDivision,divisionsPath,type DivisionCommand,type DivisionDraft} from '../entry-divisions';
import type {Vault} from '../persistence';
import {EventCommandForm,useEventEditor} from './EventCommandForm';
import {Field} from './shared';

const entryName=(row:MissingDivision|AddedDivision)=>`${row.name} · ${row.bow} · #${row.archerNumber}`;
const waiting=(row:MissingDivision)=>row.status==='withheld'?'Finish your own scorecard first.'
 :row.status==='mixed'?'Shot under more than one division, so it can’t be set here.'
 :`Needs an organizer who can manage entries${row.scored?' and correct records':''}.`;
const fixed=(row:AddedDivision)=>({ready:'',ask:`Only an organizer who can manage entries${row.scored?' and correct records':''} can change this.`,withheld:'Finish your own scorecard first.',
 captured:'The recorded setup already names a division, so this can’t be changed.',published:'Published results use this division, so it can’t be changed.',rules:'This event’s division rules decide the ranking.'})[row.status];
type Shared={data:Bootstrap;vault:Vault;eventId:string;entryId?:string;onSaved:(message:string)=>Promise<void>};
/** Divisions added after acceptance, each with a way to fix a mistake while nothing else relies on it. */
function AddedDivisions({data,vault,eventId,entryId,onSaved,rows,more,choices,read}:Shared&{rows:readonly AddedDivision[];more:boolean;choices:string;read:(signal?:AbortSignal)=>Promise<View|undefined>}){
 const [expanded,setExpanded]=useState(false),fresh=():DivisionDraft=>({id:eventId,commandId:crypto.randomUUID(),expectedVersion:0,reason:'',values:{}});
 const editor=useEventEditor({data,vault,scope:['operations','correct-division',eventId,...(entryId?[entryId]:[])],currentVersion:0,fresh,
  build:draft=>buildCorrectionCommand(draft,rows,data,eventId) as unknown as Record<string,unknown>,
  send:async(body,signal)=>checkedDivisionReceipt(await post<unknown>(divisionsPath(eventId),body,{signal}),data,body as unknown as DivisionCommand),
  after:fresh,
  review:async(draft,signal)=>{
   const next=await read(signal),row=next?.added.find(item=>item.id in draft.values);
   return {value:draft,description:row?`The division is ${row.division} now.`:'This division can’t be changed now.'};
  },
  onReceived:async()=>{await read();await onSaved('Division changed.');},onDenied:()=>{}});
 const {values}=editor.value,recovering=editor.pending||!!editor.value.rejection||!!editor.error,target=rows.find(row=>row.id in values),open=!!target&&(target.status==='ready'||recovering);
 const form=open&&<EventCommandForm editor={editor} compact requireReason label="Change division" submitLabel="Save change" canSubmit={!!correctedDivision(rows,values)} reviewText="" onCancel={editor.pending?undefined:()=>void editor.edit({values:{},reason:''})}>
  {editor.pending&&!editor.value.rejection&&!editor.busy&&<p>The last save wasn’t confirmed. Retry to check it.</p>}
  <Field label={entryName(target)}><input autoFocus maxLength={200} list={choices} value={values[target.id]} onChange={event=>void editor.edit({values:{[target.id]:event.target.value}})}/></Field>
 </EventCommandForm>;
 if(!rows.length)return null;
 const line=(row:AddedDivision)=><>{row.division} {row.status==='ready'&&!open&&<button type="button" aria-label={'Change division for '+entryName(row)} disabled={editor.draft.saving} onClick={()=>void editor.edit({values:{[row.id]:row.division},reason:''})}>Change</button>}{fixed(row)&&<><br/><small className="muted">{fixed(row)}</small></>}</>;
 if(entryId)return <>{rows.map(row=><p key={row.id}><strong>Division</strong> · {line(row)}{row.status==='ready'&&!open&&<><br/><small className="muted">Added after acceptance</small></>}</p>)}{form}</>;
 return <details open={expanded||open} onToggle={event=>setExpanded(event.currentTarget.open)}><summary>Divisions added after acceptance</summary>
  <ul>{rows.map(row=><li key={row.id}>{entryName(row)} · {line(row)}</li>)}</ul>{more&&<p className="hint">Open an entry’s registration to see others.</p>}{form}
 </details>;
}
/** Adds a division to accepted entries that have none, before or after scoring. */
export function MissingDivisions({data,vault,eventId,entryId,onSaved,missing=true}:Shared&{missing?:boolean}){
 const [view,setView]=useState<View|null>(null),[error,setError]=useState(''),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown(),choices=useId();
 const read=async(signal:AbortSignal)=>checkedMissingDivisions(await api<unknown>(divisionsPath(eventId,entryId),{signal}),data,eventId,entryId);
 async function load(){
  if(!cooldown.ready())return;
  request.current?.abort();const controller=new AbortController();request.current=controller;setError('');
  try{const next=await read(controller.signal);if(!controller.signal.aborted)setView(next);}
  catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(cause instanceof Error?cause.message:'Entries could not be checked.');if(cause instanceof ApiFailure&&[401,403].includes(cause.status))setView(null);}}
  finally{if(request.current===controller)request.current=null;}
 }
 useEffect(()=>{void load();return()=>request.current?.abort();},[eventId,entryId,data.siteId,data.generation,data.user.id,data.revision]);
 const fresh=():DivisionDraft=>({id:eventId,commandId:crypto.randomUUID(),expectedVersion:0,reason:'',values:{}});
 const rows=view?.entries??[],ready=rows.filter(row=>row.status==='ready'),others=rows.filter(row=>row.status!=='ready');
 const editor=useEventEditor({data,vault,scope:['operations','add-division',eventId,...(entryId?[entryId]:[])],currentVersion:0,fresh,
  build:draft=>buildDivisionCommand(draft,rows,data,eventId) as unknown as Record<string,unknown>,
  send:async(body,signal)=>checkedDivisionReceipt(await post<unknown>(divisionsPath(eventId),body,{signal}),data,body as unknown as DivisionCommand),
  after:fresh,
  review:async(draft,signal)=>{
   const next=await read(signal);signal.throwIfAborted();setView(next);
   return {value:draft,description:next.entries.length?'The list below shows the entries that still need a division.':'No entry here needs a division now.'};
  },
  onReceived:async receipt=>{await load();await onSaved(receipt.result.entries.length===1?'Division saved.':'Divisions saved.');},onDenied:()=>{}});
 const {values}=editor.value,chosen=chosenDivisions(ready,values),recovering=editor.pending||!!editor.value.rejection||!!editor.error;
 return <>
  {missing&&error&&<div className="row"><p role="alert" className="error">{error}</p><button type="button" className="btn" disabled={cooldown.seconds>0} onClick={()=>void load()}>Check divisions again</button></div>}
  {missing&&others.length>0&&<div><h3>{others.length===1?'Entry without a division':'Entries without a division'}</h3><ul>{others.map(row=><li key={row.id}>{entryName(row)}<br/><small className="muted">{waiting(row)}</small></li>)}</ul></div>}
  {missing&&(ready.length>0||recovering)&&<EventCommandForm editor={editor} compact requireReason label={entryId?'Missing division':'Missing divisions'} submitLabel={chosen.length>1?'Save divisions':'Save division'} canSubmit={chosen.length>0} reviewText="">
   {editor.pending&&!editor.value.rejection&&!editor.busy&&<p>The last save wasn’t confirmed. Retry to check it.</p>}
   {ready.map(row=><div key={row.id}>
    <Field label={entryName(row)}><input maxLength={200} list={choices} placeholder="Division" readOnly={row.known!==null} value={row.known??values[row.id]??''} onChange={event=>void editor.edit({values:{...values,[row.id]:event.target.value}})}/></Field>
    {row.known!==null&&<small className="muted">Already used for part of this event.</small>}
   </div>)}
  </EventCommandForm>}
  {missing&&view?.more&&<p className="hint">More entries appear after these are saved.</p>}
  <datalist id={choices}>{view?.divisions.map(name=><option key={name} value={name}/>)}</datalist>
  {view&&<AddedDivisions {...{data,vault,eventId,entryId,onSaved,choices}} rows={view.added} more={view.moreAdded} read={async signal=>{
   if(!signal){await load();return;}
   const next=await read(signal);signal.throwIfAborted();setView(next);return next;
  }}/>}
 </>;
}
