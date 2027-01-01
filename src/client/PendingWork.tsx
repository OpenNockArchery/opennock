import {useState} from 'react';
import {acceptCurrentScore,changedScore,savedBranches} from './changed-score';
import {blockedByEarlier,closeDecidedEnd,decidedCopies,decidedEnd,savedCards} from './submission-outcomes';
import {hasRetiredEdits} from './retired-scores';
import type {LocalState,QueuedOperation,Vault} from './persistence';
import {ScoreVersions,versionOf} from './views/ScoreVersions';
import {PendingUploads} from './views/EvidenceUpload';
import {PendingPaperCards} from './views/PaperCards';
import {pendingPaperCardCommands,paperCardCommandsNeedingRecovery} from './paper-card-commands';
import {pendingEvidenceUploads,evidenceUploadsNeedingRecovery} from './evidence-uploads';
import {acceptReviewedScore,pendingWorkItem,reviewedScore,scoringAccessEnded} from './pending-work';
import {PendingOrderSettings} from './PendingOrderSettings';
import {pendingOrderSettings} from './order-settings';

type Props={state:LocalState;vault?:Vault;refresh?:()=>Promise<void>;onClose?:()=>void};
const arrows=(values:string[])=>values.map(value=>value||'Blank').join(' · ')||'No arrows';

function SavedEnd({state,vault,refresh,queued}:Props&{queued:QueuedOperation}){
 const item=pendingWorkItem(state,queued),decision=vault&&reviewedScore(state,queued);
 const replacement=vault&&refresh&&changedScore(state,queued),end=decidedEnd(state,queued);
 const [confirm,setConfirm]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
 const status={pending:'Waiting to sync',rejected:'Not accepted',conflict:'Conflicting edits',blocked:'Needs review'}[item.status];
 async function copy(){
  try{await navigator.clipboard.writeText(JSON.stringify(item.evidence,null,2));setNotice('Copied. Share only with the person reviewing this end.');}
  catch{setNotice('Open Saved details and copy the text.');}
 }
 async function accept(){
  if(!vault||!decision||decision.lastOperationId!==confirm||busy)return;
  setBusy(true);setNotice('');
  try{await acceptReviewedScore(vault,item.id,decision);}
  catch(error){setConfirm('');setNotice(error instanceof Error?error.message:'Couldn’t save the reviewed score. Try again.');}
  finally{setBusy(false);}
 }
 async function useCurrent(){
  if(!vault||!refresh||!replacement||confirm!==replacement.signature||busy)return;
  setBusy(true);setNotice('');
  try{await acceptCurrentScore(vault,item.id,confirm,refresh);}
  catch(error){setConfirm('');setNotice(error instanceof Error?error.message:'Couldn’t save the current score. Try again.');}
  finally{setBusy(false);}
 }
 async function finish(){
  if(!vault||!refresh||!end?.ready||confirm!==end.signature||busy)return;
  setBusy(true);setNotice('');
  try{await closeDecidedEnd(vault,item.id,confirm,refresh);}
  catch(error){setConfirm('');setNotice(error instanceof Error?error.message:'Couldn’t close this score. Try again.');}
  finally{setBusy(false);}
 }
 return <article className="panel stack">
  <div>
   <h3>{item.archer&&item.archer+' · '}End {item.end}</h3>
   <p>{item.event&&item.event+' · '}Record {item.slot}
    {(!item.archer||!item.event)&&<> · <time dateTime={queued.operation.clientAt}>{new Date(queued.operation.clientAt).toLocaleString()}</time></>}
   </p>
  </div>
  {end?<section aria-label="Organizer’s decision" className="stack">
   {(end.ready?end.decisions:[queued]).map(row=><div key={row.operation.id}>
    <strong>{arrows(row.operation.marks.map(mark=>mark.symbol))}</strong>
    <p>{row.decision!.outcome==='accepted'?'Accepted as the score':'Not used'} · <time dateTime={row.decision!.at}>{new Date(row.decision!.at).toLocaleString()}</time></p>
    <p>Organizer’s note: {row.decision!.reason}</p>
   </div>)}
   {!end.ready?<p>{end.unsent?'Later edits to this end haven’t been sent. Keep this device online to send them.':'Later edits to this end are still waiting for review.'}</p>:vault&&refresh&&(confirm===end.signature?<div className="stack">
    <p>Close this score? A copy will stay in Saved copies on this device.</p>
    <div className="row">
     <button className="btn primary" disabled={busy} onClick={()=>void finish()}>Confirm close</button>
     <button className="btn" disabled={busy} onClick={()=>setConfirm('')}>Cancel</button>
    </div>
   </div>:<div className="row"><button className="btn primary" disabled={busy} onClick={()=>{setNotice('');setConfirm(end.signature);}}>Close this score</button></div>)}
  </section>:replacement?<section aria-label="Updated score" className="stack">
   <p>{replacement.scanChanged&&'The original scan changed.'}{replacement.scanChanged&&replacement.setupChanged&&' '}{replacement.setupChanged&&'The shooting setup changed.'}</p>
   <ScoreVersions rows={[
    {label:'On this device',value:versionOf(queued.operation),...replacement.before,paper:queued.operation.source==='paper'},
    {label:'Current score',value:versionOf(replacement.current),...replacement.after,paper:replacement.current.source==='paper'}
   ]}/>
   {confirm===replacement.signature?<div className="stack">
    <p>Use the current score for end {item.end}? Your edits will stay in Saved copies on this device.</p>
    {replacement.blocked&&<p>Some edits haven’t been sent. They’ll stay in the copy only.</p>}
    <div className="row">
     <button className="btn primary" disabled={busy} onClick={()=>void useCurrent()}>Confirm current score</button>
     <button className="btn" disabled={busy} onClick={()=>setConfirm('')}>Cancel</button>
    </div>
   </div>:<div className="row"><button className="btn primary" disabled={busy} onClick={()=>{setNotice('');setConfirm(replacement.signature);}}>Use current score</button></div>}
  </section>:decision?<section aria-label="Reviewed score" className="stack">
   <ScoreVersions rows={[
    {label:'On this device',value:versionOf(queued.operation)},
    {label:'After review',value:versionOf(decision)}
   ]}/>
   {confirm===decision.lastOperationId?<div className="stack">
    <p>Replace this end on this device? Both versions stay in the event history.</p>
    <div className="row">
     <button className="btn primary" disabled={busy} onClick={()=>void accept()}>Confirm reviewed score</button>
     <button className="btn" disabled={busy} onClick={()=>setConfirm('')}>Cancel</button>
    </div>
   </div>:<div className="row"><button className="btn primary" onClick={()=>setConfirm(decision.lastOperationId)}>Use reviewed score</button></div>}
  </section>:<>
   <strong>{arrows(item.marks)}</strong>
   {scoringAccessEnded(queued)?<p>{item.reason}</p>:<p>{status}{item.status==='conflict'?' · Check with the organizer before changing this end.':item.reason?' · '+(item.reason===blockedByEarlier?'An earlier change to this end needs review first.':item.reason):''}</p>}
  </>}
  {!item.sameGeneration&&<p className="notice">This score belongs to an earlier copy of the site.</p>}
  <details><summary>Saved details</summary>
   <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:'.8rem'}}>{JSON.stringify(item.evidence,null,2)}</pre>
   <button className="btn" onClick={()=>void copy()}>Copy saved details</button>
  </details>
  {notice&&<p role="status" className="notice">{notice}</p>}
 </article>;
}

export function PendingWork({state,vault,refresh,onClose}:Props){
 const cards=savedCards(state),copies=onClose&&vault?[...savedBranches(state),...decidedCopies(state)].sort((a,b)=>b.savedAt.localeCompare(a.savedAt)):[];
 const [limit,setLimit]=useState(20);
 const empty=!state.outbox.length&&!pendingOrderSettings(state).length&&(!vault||
  !pendingPaperCardCommands(vault).length&&!paperCardCommandsNeedingRecovery(vault).length&&
  !pendingEvidenceUploads(vault).length&&!evidenceUploadsNeedingRecovery(vault).length);
 return <section className="panel stack saved-work" aria-label="Saved work review">
  <div className="row spread"><h2>Saved work</h2>{onClose&&<button className="btn" aria-label="Close saved work review" onClick={onClose}>Close</button>}</div>
  {vault&&<><PendingUploads vault={vault} canRetry={false}/><PendingPaperCards vault={vault} canRetry={false}/></>}
  <PendingOrderSettings state={state} vault={vault} canRetry={!!onClose}/>
  {empty?<p>Nothing waiting to sync.</p>:<p className="hint">Keep this device’s data until you’ve reviewed these changes.</p>}
  {onClose&&vault&&hasRetiredEdits(state)&&<p className="notice">A paper card moved to another archer. Your earlier edits stayed on this device.</p>}
  {cards.slice(0,limit).map(queued=><SavedEnd state={state} refresh={refresh} vault={onClose?vault:undefined} key={queued.operation.id} queued={queued}/>)}
  {cards.length>limit&&<button className="btn" onClick={()=>setLimit(value=>value+20)}>Show more</button>}
  {copies.length>0&&<details><summary>Saved copies ({copies.length})</summary>
   {copies.map(copy=>{
    const item=pendingWorkItem(state,copy.edits.at(-1)!);
    return <div key={item.id} className="panel stack">
     <strong>{[item.event,item.archer,'End '+item.end,'Record '+item.slot].filter(Boolean).join(' · ')}</strong>
     <p>{arrows(item.marks)}</p>
     {copy.edits.at(-1)!.decision&&<p>{copy.edits.at(-1)!.decision!.outcome==='accepted'?'Accepted as the score':'Not used'}</p>}
     <time dateTime={copy.savedAt}>{new Date(copy.savedAt).toLocaleString()}</time>
     <details><summary>Saved details</summary>
      <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:'.8rem'}}>{JSON.stringify(copy.edits,null,2)}</pre>
     </details>
    </div>;
   })}
  </details>}
 </section>;
}
