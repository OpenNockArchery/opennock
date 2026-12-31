import {useEffect,useRef,useState} from 'react';
import type {SubmissionInput,SubmissionItem,SubmissionView} from '../../domain/submission-review';
import type {Bootstrap} from '../../domain/types';
import type {EventCommand} from '../../server/event-command';
import {api,ApiFailure,post} from '../api';
import {useAuthCooldown} from '../auth-cooldown';
import type {Vault} from '../persistence';
import {buildSubmissionCommand,checkedReviewReceipt,checkedSubmissions,reviewPath} from '../review-operations';
import {EventCommandForm,useEventEditor,type EventDraftBase} from './EventCommandForm';
import {ScoreVersions} from './ScoreVersions';
import {dateTime} from './shared';

type Props={data:Bootstrap;vault:Vault;eventId:string;refresh:()=>Promise<void>;onDenied:()=>void};
type Outcome=SubmissionInput['outcome'];
interface Draft extends EventDraftBase {outcome:Outcome;current:SubmissionInput['current']}
const heads=(item:SubmissionItem):SubmissionInput['current']=>item.current.map(({scoreId,revision,version})=>({scoreId,revision,version}));
/** Any change to the compared score makes a started decision stale. */
const comparedVersion=(item:SubmissionItem)=>item.current.reduce((sum,row)=>sum+row.version,0);
const symbols=(values:string[])=>values.map(value=>value||'Blank').join(' · ')||'No arrows';
const title=(item:SubmissionItem)=>`${item.archer??'Unknown archer'} · End ${item.end}`;

function Comparison({item}:{item:SubmissionItem}){
 const version=(value:SubmissionItem|SubmissionItem['current'][number])=>({symbols:value.symbols,orderKnown:value.orderKnown,outOfOrder:value.outOfOrder,writtenTotal:value.writtenTotal});
 // Name the setups only when they differ, so a difference stands out.
 const differs=item.current.some(row=>row.setup!==item.setup),detail=(keeper:string,setup:string|null)=>differs||item.setupReview?keeper+' · '+(setup??'Setup unknown'):keeper;
 return <ScoreVersions rows={[
  {label:'New score',value:version(item),total:item.total,detail:detail(item.keeper,item.setup),paper:item.source==='paper'},
  ...item.current.map(row=>({label:'Current score',value:version(row),total:row.total,detail:detail(row.keeper,row.setup),paper:row.source==='paper'}))
 ]}/>;
}
function DecisionForm({data,vault,eventId,item,outcome,load,onDone,onDenied}:Props&{item:SubmissionItem;outcome:Outcome;load:(signal:AbortSignal)=>Promise<SubmissionView>;onDone:(done?:Outcome)=>Promise<void>}){
 const fresh=():Draft=>({id:item.id,expectedVersion:comparedVersion(item),commandId:crypto.randomUUID(),reason:'',outcome,current:heads(item)});
 const editor=useEventEditor<Draft,Outcome>({data,vault,scope:['operations','submission',eventId,item.id,outcome],currentVersion:comparedVersion(item),fresh,
  build:draft=>buildSubmissionCommand(data,eventId,draft.commandId,{submissionId:item.id,outcome,current:draft.current,reason:draft.reason}),
  send:async(body,signal)=>{checkedReviewReceipt(await post(reviewPath(eventId,'submissions'),body,{signal}),data,body as unknown as EventCommand);return outcome;},
  after:fresh,
  review:async(draft,signal)=>{
   const latest=(await load(signal)).items.find(row=>row.id===item.id);
   if(!latest)throw new Error('This score has been reviewed or has a later edit. Cancel to see what’s left.');
   return {value:{...draft,expectedVersion:comparedVersion(latest),current:heads(latest)},description:latest.current.length?`The current score is ${latest.current.map(row=>symbols(row.symbols)).join(' and ')}.`:'This end has no current score.'};
  },onReceived:onDone,onDenied});
 const accept=outcome==='accepted';
 return <EventCommandForm editor={editor} label={accept?'Accept this score':'Dismiss this score'} requireReason reviewText="" submitLabel={accept?'Accept score':'Dismiss score'}
  canSubmit={!accept||!item.acceptIssue} onCancel={()=>void onDone()}>
  <p>{accept?item.current.length?'This replaces the current score. The scorer stays on record.':'This becomes the score. The scorer stays on record.':'The current score won’t change. This score stays in the event history.'}</p>
  {accept&&item.published&&<p className="notice">Results will go back to review. Publish them again when you’re ready.</p>}
  <p className="hint">The scorer will see your reason.</p>
 </EventCommandForm>;
}

export function SubmissionReview(props:Props){
 const {data,eventId,refresh,onDenied}=props;
 const [view,setView]=useState<SubmissionView|null>(null),[offset,setOffset]=useState(0),[loading,setLoading]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [open,setOpen]=useState<{item:SubmissionItem;outcome:Outcome}|null>(null),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 const read=async(signal:AbortSignal)=>{const next=checkedSubmissions(await api(reviewPath(eventId,'submissions')+'?offset='+offset,{signal}),data,eventId);if(!signal.aborted)setView(next);return next;};
 async function load(){
  if(!cooldown.ready())return;request.current?.abort();const controller=new AbortController();request.current=controller;setLoading(true);setError('');
  try{await read(controller.signal);}
  catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(cause instanceof Error?cause.message:'Unaccepted scores are unavailable.');if(cause instanceof ApiFailure&&[401,403].includes(cause.status)){setView(null);if(cause.status===401)onDenied();}}}
  finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setLoading(false);}
 }
 useEffect(()=>{void load();return()=>request.current?.abort();},[eventId,offset,data.generation,data.user.id,data.revision]);
 async function done(outcome?:Outcome){
  setOpen(null);
  setNotice(outcome==='accepted'?'Score accepted.':outcome?'Score dismissed.':'');
  await load();if(outcome)await refresh();
 }
 // Keep an open decision on screen even if the list moves on underneath it.
 const items=view?.items??[],shown=open&&!items.some(item=>item.id===open.item.id)?[open.item,...items]:items;
 return <section className="stack late-scores" aria-label="Unaccepted scores">
  <div className="section-header"><p className="muted">These scores arrived but couldn’t be used, for example because the round was closed or the scorer’s assignment had ended. Accept each one or dismiss it.</p><button type="button" className="btn" disabled={loading||cooldown.seconds>0} onClick={()=>void load()}>Refresh unaccepted scores</button></div>
  {loading&&!view&&<p role="status">Loading unaccepted scores…</p>}
  {error&&<p className="notice error" role="alert">{error}</p>}{notice&&<p className="notice" role="status">{notice}</p>}
  {view?.scoring&&<p className="notice">You’re scoring in this event. Scores for your own archers aren’t listed here. Another official can review them, or you can when your scoring ends.</p>}
  {view&&!shown.length&&<p>No unaccepted scores.</p>}
  {shown.map(item=>{
   const active=open?.item.id===item.id?open.outcome:undefined;
   return <article className="panel stack" key={item.id} aria-label={title(item)}>
    <div><h3>{title(item)}</h3>
     <p className="muted">{[item.archerNumber&&'#'+item.archerNumber,item.roundName,item.group,'Record '+item.slot].filter(Boolean).join(' · ')}</p></div>
    <p><strong>Not accepted:</strong> {item.why}</p>
    <Comparison item={item}/>
    <p className="muted">Scored by {item.keeper}{item.enteredBy&&', entered by '+item.enteredBy} on {dateTime(item.clientAt)}. Received {dateTime(item.receivedAt)}.</p>
    {item.unfinished&&<p className="notice">This end has {item.unfinished.arrows} of {item.unfinished.of} arrows. The scorer’s phone may have more to send.</p>}
    {item.setupReview&&!item.acceptIssue&&<p className="notice">The archer’s setup for this end is different. If you accept this score, confirm the setup in Corrections before publishing.</p>}
    {item.follows&&<p>An earlier edit to this end was already {item.follows}.</p>}
    {item.earlierCount>0&&<details><summary>Earlier edits ({item.earlierCount})</summary><ol>{item.earlier.map((row,index)=><li key={index}>{symbols(row)}</li>)}</ol></details>}
    {item.acceptIssue&&<p className="notice">{item.acceptIssue}</p>}
    {active?<DecisionForm key={active} {...props} item={item} outcome={active} load={read} onDone={done}/>:
     <div className="row">{!item.acceptIssue&&<button type="button" className="btn primary" disabled={!!open} onClick={()=>{setNotice('');setOpen({item,outcome:'accepted'});}}>Accept</button>}
      <button type="button" className="btn" disabled={!!open} onClick={()=>{setNotice('');setOpen({item,outcome:'dismissed'});}}>Dismiss</button></div>}
   </article>;
  })}
  {view&&(view.offset>0||view.more)&&<div className="row"><span className="muted">{view.offset+1}–{view.offset+view.items.length} of {view.total}</span>
   {view.offset>0&&<button type="button" className="btn" disabled={!!open||loading} onClick={()=>setOffset(Math.max(0,view.offset-20))}>Previous</button>}
   {view.more&&<button type="button" className="btn" disabled={!!open||loading} onClick={()=>setOffset(view.offset+20)}>Next</button>}</div>}
 </section>;
}
