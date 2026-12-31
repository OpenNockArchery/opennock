import {useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {Download} from 'lucide-react';
import type {ArcherChoices} from '../../domain/archer-export';
import {exportFailure,loadArchers,makeArcherZip} from '../archer-export';
import {saveFile} from '../archive';
import {ApiFailure} from '../api';
import {archerNames} from '../labels';
import type {Vault} from '../persistence';
import {localPractices} from '../quick-practice';
import {Field} from './shared';

function watchConnection(changed:()=>void){
 window.addEventListener('online',changed);window.addEventListener('offline',changed);
 return ()=>{window.removeEventListener('online',changed);window.removeEventListener('offline',changed);};
}
export function ArcherExport({vault}:{vault:Vault}){
 const state=useSyncExternalStore(vault.subscribe,vault.snapshot),online=useSyncExternalStore(watchConnection,()=>navigator.onLine);
 const {siteId,user}=state.bootstrap,account=siteId+' '+state.bootstrap.generation+' '+user.id;
 const [open,setOpen]=useState(false),[archers,setArchers]=useState<ArcherChoices['archers']>(),[person,setPerson]=useState('');
 const [progress,setProgress]=useState(''),[error,setError]=useState(''),[saved,setSaved]=useState('');
 const [attempt,setAttempt]=useState(0),job=useRef<AbortController>(undefined);
 // A file for one account must never finish under another.
 useEffect(()=>()=>job.current?.abort(),[account]);
 useEffect(()=>{
  if(!open||!online)return;
  const request=new AbortController();
  loadArchers(request.signal).then(list=>{
   if(request.signal.aborted)return;
   setArchers(list);setPerson(current=>list.some(row=>(row.person??'')===current)?current:'');
  }).catch(failure=>{if(!request.signal.aborted)setError(exportFailure(failure));});
  return ()=>request.abort();
 },[open,online,account,attempt]);
 async function download(){
  if(progress)return;
  const request=job.current=new AbortController();
  setError('');setSaved('');
  try{
   const {name,blob}=await makeArcherZip({siteId,userId:user.id},person||null,request.signal,text=>{if(!request.signal.aborted)setProgress(text);});
   request.signal.throwIfAborted();
   saveFile(name,blob);setSaved('Saved '+name+'.');
  }catch(failure){
   if(request.signal.aborted)return;
   setError(exportFailure(failure));
   // A link that ended shouldn't stay in the list.
   if(failure instanceof ApiFailure&&failure.status===403)setAttempt(value=>value+1);
  }finally{if(job.current===request)setProgress('');}
 }
 function cancel(){
  job.current?.abort();job.current=undefined;
  setProgress('');setSaved('Download cancelled. No file was saved.');
 }
 // Two archers with one name need more than the name to choose by.
 const names=archerNames(state.bootstrap.people,state.bootstrap.entries);
 const unsent=state.outbox.length>0||localPractices(state).some(draft=>draft.dirty);
 return <div className="stack">
  <button type="button" className="score-link" aria-expanded={open} disabled={!!progress} onClick={()=>{setOpen(!open);setError('');setSaved('');}}><Download size={18}/>Download my scores</button>
  {open&&<section className="panel stack" aria-label="Download my scores">
   <h2>Download my scores</h2>
   <p>Save a private copy of your scores, results, practice, goals, notes and any scorecards shared with you. A coach’s private notes aren’t included. It’s a ZIP file with spreadsheets you can open anywhere.</p>
   {archers&&archers.length>1&&<Field label="Whose scores"><select value={person} disabled={!!progress} onChange={event=>{setPerson(event.target.value);setSaved('');setError('');}}>
    {archers.map(row=><option key={row.person??''} value={row.person??''}>{row.person===null?row.name+' (me)':names.get(row.person)??row.name}</option>)}
   </select></Field>}
   {!online&&<p role="status" className="notice">You’re offline. Connect to download your scores.</p>}
   {unsent&&<p role="status" className="notice">This device still has scores to send. They won’t be in the file until they’re sent.</p>}
   {!archers&&online&&!error&&<p role="status">Loading…</p>}
   {error?<div className="stack"><p role="alert" className="error">{error}</p>
     <button type="button" className="btn primary" disabled={!online||!!progress} onClick={()=>{if(archers)void download();else{setError('');setAttempt(value=>value+1);}}}>Retry</button></div>
    :<button type="button" className="btn primary" disabled={!online||!archers||!!progress} onClick={()=>void download()}>{progress?'Making your file…':'Download ZIP'}</button>}
   <p role="status" aria-live="polite" className="muted">{progress||saved}</p>
   {progress&&<button type="button" className="btn" onClick={cancel}>Cancel</button>}
  </section>}
 </div>;
}
