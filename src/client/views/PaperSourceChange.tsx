import {useRef,useState,useSyncExternalStore} from 'react';
import {findRound} from '../../domain/rounds';
import {PAPER_CHECK_MAX_ENDS} from '../../domain/paper-check';
import {distinctPaperPages,paperReopening,type PaperPageRef,type PaperSourceChange as Change} from '../../domain/paper-source-change';
import {grantAllows,roundIdOf,scoreRecordKey,type Bootstrap,type Evidence,type ScoreEnd} from '../../domain/types';
import {ApiFailure,post} from '../api';
import type {Vault} from '../persistence';
import {pendingOrderSettings} from '../order-settings';
import {pendingPaperCardCommands} from '../paper-card-commands';
import type {ScoreCaptureQueue} from '../score-capture';
import {PaperOriginal} from './PaperOriginal';
import {Field,id,type ViewProps} from './shared';
import './PaperSourceChange.css';

type Versioned=Evidence&{_version?:number};
type Page={item:Evidence;ref:PaperPageRef;key:string};
type Props=ViewProps&{
 score:ScoreEnd;scores:ScoreEnd[];vault:Vault;captures?:ScoreCaptureQueue;
 original:(data:Bootstrap,score:ScoreEnd,item?:Evidence)=>Versioned|undefined;
 open:boolean;onOpen:(open:boolean)=>void;busy:boolean;
};
function pageRef(item:Versioned|undefined,page:number|undefined):Page|undefined{
 if(!item?._version||!page||!Number.isSafeInteger(item._version)||item._version<1)return;
 const ref={evidenceId:item.id,page,version:item._version};
 return {item,ref,key:JSON.stringify([ref,item.hash])};
}
function sameEntry(row:{eventId:string;roundId?:string;entryId:string},score:ScoreEnd){
 return row.eventId===score.eventId&&roundIdOf(row)===roundIdOf(score)&&row.entryId===score.entryId;
}
function pages({data,score,original}:Props){
 const round=findRound(data,score);
 const entry=data.entries.find(e=>e.id===score.entryId&&e.eventId===score.eventId);
 if(!round||round.status==='draft'||round.legacyCaptureAmbiguous||entry?.status!=='accepted')return;
 const from=pageRef(original(data,score),score.evidencePage);
 if(!from)return;
 // Start with the correction picker’s scope. An extra coaching or admin role
 // must not expose another keeper's original while independently scoring.
 const active=data.grants.filter(g=>g.userId===data.user.id&&g.eventId===score.eventId&&roundIdOf(g)===roundIdOf(score)&&
  !g.revoked&&Date.parse(g.expiresAt)>Date.now());
 const scoring=active.filter(g=>grantAllows(g,'score'));
 const matching=active.filter(g=>g.entryIds.includes(score.entryId)&&g.slot===score.slot&&g.keeperId===score.keeperId);
 if(!data.user.roles.includes('admin')&&!matching.some(g=>grantAllows(g,'correct')))return;
 if(scoring.length&&!matching.some(g=>grantAllows(g,'score')))return;
 const alternatives:Page[]=[];
 for(const item of data.evidence){
  if(item.kind!=='scorecard'||item.cardPart||item.withdrawal||item.eventId!==score.eventId||roundIdOf(item)!==round.id||item.slot!==score.slot)continue;
  for(const page of item.pages){
   if(page.status!=='bound'||page.entryId!==score.entryId||
     !distinctPaperPages(from.item,from.ref.page,item,page.page))continue;
   const candidate=original(data,{...score,evidenceId:item.id,evidencePage:page.page},item);
   const replacement=pageRef(candidate,page.page);
   if(replacement)alternatives.push(replacement);
  }
 }
 const event=data.events.find(e=>e.id===score.eventId);
 const published=!!round.publication||event?.status==='published';
 const approval=event&&paperReopening(event,round);
 return {from,alternatives,entry,published,approval};
}

function onlineChanges(update:()=>void){
 window.addEventListener('online',update);window.addEventListener('offline',update);
 return ()=>{window.removeEventListener('online',update);window.removeEventListener('offline',update);};
}
const noSubscription=()=>()=>{};
const noCapture=()=>undefined;

export function PaperSourceChange(props:Props){
 const {score,scores,busy,onOpen,open,vault,pendingRounds,captures}=props;
 const [notice,setNotice]=useState('');
 const online=useSyncExternalStore(onlineChanges,()=>navigator.onLine);
 const capture=useSyncExternalStore(captures?.subscribe??noSubscription,captures?.snapshot??noCapture);
 const choices=pages(props);
 if(!open&&!choices?.alternatives.length)return notice?<p role="status" className="notice">{notice}</p>:null;
 const local=vault.state;
 const unsynced=capture?.outstanding||pendingRounds?.some(r=>r.eventId===score.eventId&&r.roundId===roundIdOf(score))||
  local.outbox.some(q=>sameEntry(q.operation,score))||
  Object.values(local.records).some(r=>sameEntry(r.score,score)&&r.status!=='received')||
  pendingOrderSettings(local).some(item=>sameEntry(item.scope,score))||
  pendingPaperCardCommands(vault).some(({command,before,target})=>{
   const card=command.kind==='create'?command:before?.card;
   return card?.eventId===score.eventId&&card.roundId===roundIdOf(score)&&
    (card.entryId===score.entryId||target?.entryId===score.entryId||command.kind==='associate'&&command.entryId===score.entryId);
  });
 const drafts=new Set(scores.filter(row=>sameEntry(row,score)&&vault.readDraft('correction:'+row.id)).map(row=>row.end));
 const rows=scores.filter(row=>row.source==='paper'&&sameEntry(row,score)&&row.keeperId===score.keeperId&&row.slot===score.slot&&
   row.evidenceId===score.evidenceId&&row.evidencePage===score.evidencePage&&row.receivedAt&&!row.conflict&&!row.contextReview&&
   row.revision>0&&scoreRecordKey(row)===row.id&&!drafts.has(row.end)).sort((a,b)=>a.end-b.end);
 const hold=!online?'Connect to change scans.':unsynced?'Sync your scores first.':
  drafts.has(score.end)?'Finish or discard the correction first.':'';
 if(open)return <Comparison {...props} rows={rows} choices={choices} hold={hold} onClose={saved=>{
  onOpen(false);setNotice(saved?'Scan replaced.':'');
 }}/>;
 return <>
  {notice&&<p role="status" className="notice">{notice}</p>}
  {!!choices?.alternatives.length&&(rows.some(r=>r.id===score.id)||drafts.has(score.end))&&
   <div className="paper-tools"><button type="button" className="btn" disabled={busy||!!hold}
    onClick={()=>{setNotice('');onOpen(true);}}>Change scan</button>{hold&&<span>{hold}</span>}</div>}
 </>;
}

type ComparisonProps=Props&{choices:ReturnType<typeof pages>;rows:ScoreEnd[];hold:string;onClose:(saved:boolean)=>void};
type Phase='edit'|'sending'|'retry'|'changed'|'saved'|'refreshing';
const guidance=new Set([
 'Check the record and original scorer on the paper card.',
 'More than one paper card matches. Review the cards first.',
 'Choose Replace scan on this paper card first, then select its new page.',
 'Check that the replacement scan is readable first.',
 'Use the original card instead of a duplicate.',
 'The other record already uses this page.',
 'Choose a different scan or page.',
 'Choose a page for the same archer, round and record.',
]);
function validReceipt(value:unknown,request:Change){
 const result=value as {id?:unknown;changed?:{id:string;revision:number}[]}|null;
 return result?.id===request.id&&Array.isArray(result.changed)&&result.changed.length===request.scores.length&&
  result.changed.every((item,index)=>item?.id===request.scores[index].id&&item.revision===request.scores[index].revision+1);
}

function Comparison({choices,rows,score,data,hold,busy,onClose,refresh}:ComparisonProps){
 const [chosen,setChosen]=useState(()=>new Set([score.id]));
 const [target,setTarget]=useState(''),[reason,setReason]=useState('');
 const [before,setBefore]=useState(false),[after,setAfter]=useState(false);
 const [phase,setPhase]=useState<Phase>('edit'),[message,setMessage]=useState('');
 const running=useRef(false),command=useRef<Change|null>(null);
 const from=choices?.from,to=choices?.alternatives.find(p=>p.key===target);
 // A refresh may replace objects without changing any of the reviewed versions.
 // Never silently adopt a revised score, page, or publication while the form is open.
 const version=JSON.stringify([data.siteId,data.generation,data.user.id,from?.key,choices?.published,choices?.approval,
  rows.map(row=>[row.id,row.revision])]);
 const [opened]=useState(version);
 const stale=version!==opened||!from||!choices?.alternatives.length||!!target&&!to;
 const selected=rows.filter(row=>chosen.has(row.id));
 const all=selected.length===rows.length,tooMany=selected.length>PAPER_CHECK_MAX_ENDS;
 const sending=phase==='sending'||phase==='refreshing';
 const locked=phase!=='edit'||stale;
 // An unconfirmed change may be the one that moved these scores on, so it can always be sent again.
 const retrying=phase==='retry';
 const blocked=busy||!!hold||!retrying&&(stale||!before||!after||!from||!to||!reason.trim()||!selected.length||tooMany);
 const recheck=selected.some(row=>row.paperCheck),ruling=selected.some(row=>row.writtenTotalRuling);
 const cardOrder=selected.some(row=>row.paperCardOrder);
 async function reload(saved:boolean){
  setPhase('refreshing');setMessage('');
  try{await refresh();onClose(saved);}
  catch{setPhase(saved?'saved':phase==='retry'?'retry':'changed');setMessage(saved?'Scan replaced. Refresh to see the change.':'Couldn’t refresh the scores. Try again.');}
 }
 async function submit(){
  if(running.current||blocked||phase!=='edit'&&!retrying)return;
  const request=command.current??(from&&to?{
   id:id(),siteId:data.siteId,generation:data.generation,actorId:data.user.id,from:from.ref,to:to.ref,reopen:choices?.approval,
   scores:selected.map(row=>({id:row.id,revision:row.revision})),reason:reason.trim(),
  }:null);
  if(!request)return;
  command.current=request;running.current=true;setPhase('sending');setMessage('');
  try{
   const reply=await post<unknown>('/api/paper-source-changes',request);
   if(!validReceipt(reply,request))throw Error();
   await reload(true);
  }catch(error){
   if(error instanceof ApiFailure&&[400,401,403,404,409,413].includes(error.status)){
    command.current=null;
    if(error.status===413||guidance.has(error.message)){
     setMessage(error.status===413?'Select fewer ends and change the rest separately.':error.message);
     setPhase('edit');
    }else{
     setMessage('The scores or your access changed. Refresh before trying again.');
     setPhase('changed');
    }
   }else{
    setMessage('Couldn’t confirm the change. Retry to check it.');setPhase('retry');
   }
  }finally{running.current=false;}
 }
 return <section className="source-change" aria-label="Change scan">
  <header><h3>Change scan</h3>{choices&&<span>{choices.entry.name} · Record {score.slot} · {score.keeperName}</span>}</header>
  {!stale&&choices&&from&&<>
   <Field label="Replacement scan">
    <select aria-label="Replacement scan" value={target} disabled={locked} onChange={e=>{
     setTarget(e.target.value);setAfter(false);setMessage('');
    }}>
     <option value="">Choose a scan</option>
     {choices.alternatives.map(option=><option key={option.key} value={option.key}>
      {option.item.name} · Page {option.ref.page}
     </option>)}
    </select>
   </Field>
   <div className="source-pages">
    <section aria-label="Current scan">
     <h4>Current scan</h4><span>{from.item.name} · Page {from.ref.page}</span>
     <PaperOriginal key={from.key} item={from.item} page={from.ref.page} onReady={setBefore}/>
    </section>
    {to&&<section aria-label="Replacement preview">
     <h4>Replacement preview</h4><span>{to.item.name} · Page {to.ref.page}</span>
     <PaperOriginal key={to.key} item={to.item} page={to.ref.page} onReady={setAfter}/>
    </section>}
   </div>
   <fieldset disabled={locked}>
    <legend>Ends to update</legend>
    {rows.length>1&&<label><input type="checkbox" checked={all} ref={node=>{if(node)node.indeterminate=selected.length>0&&!all;}}
     onChange={e=>{setChosen(new Set(e.target.checked?rows.map(row=>row.id):[]));setMessage('');}}/>Select all ends</label>}
    <div className="source-ends">
     {rows.map(row=><label key={row.id}><input type="checkbox" checked={chosen.has(row.id)} onChange={e=>{
      const next=new Set(chosen);if(e.target.checked)next.add(row.id);else next.delete(row.id);
      setChosen(next);setMessage('');
     }}/>End {row.end}</label>)}
    </div>
   </fieldset>
   <Field label="Reason for change">
    <textarea aria-label="Reason for change" rows={2} value={reason} required maxLength={500} disabled={locked}
     onChange={e=>{setReason(e.target.value);setMessage('');}}/>
   </Field>
   {!!selected.length&&<div className="source-effects">
    <p>{recheck?'Recheck the selected ends against the new scan.':'The arrows won’t change.'}</p>
    {ruling&&<p>Replacing the scan clears the decision on the written total.</p>}
    {cardOrder&&<p>Confirm the card order again.</p>}
    {choices.published?<p>This unpublishes the results and reopens the round.</p>:choices.approval&&<p>The round will reopen.</p>}
   </div>}
  </>}
  {tooMany&&!retrying&&<p role="alert">Select up to {PAPER_CHECK_MAX_ENDS} ends.</p>}
  {!sending&&(message||stale||hold)&&<p role="alert" className="error">{message||(stale?'The scorecard changed. Refresh to review it again.':hold)}</p>}
  <div className="source-actions">
   {(phase==='edit'||phase==='changed')&&<button type="button" className="btn" onClick={()=>onClose(false)}>Cancel</button>}
   {!sending&&(phase!=='edit'||stale)&&<button type="button" className="btn" onClick={()=>void reload(phase==='saved')}>Refresh scores</button>}
   {(!stale&&phase==='edit'||retrying||sending)&&
    <button type="button" className="btn primary" disabled={blocked||sending} onClick={()=>void submit()}>
     {phase==='sending'?'Replacing…':phase==='refreshing'?'Refreshing…':phase==='retry'?'Retry scan change':'Replace scan'}
    </button>}
  </div>
 </section>;
}
