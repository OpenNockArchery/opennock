import {useEffect,useRef,useState} from 'react';
import {api,ApiFailure,post} from './api';
import {useAuthCooldown} from './auth-cooldown';

export interface OwnershipContext {commandId:string;workspaceId:string;siteId:string;generation:number;fromUserId:string;toUserId:string}
export interface PendingOwnership extends OwnershipContext {workspaceName:string;createdAt:string}
export interface OwnershipOutcome extends OwnershipContext {status:'transferred'|'cancelled'|'reserved';revision?:number;at:string}
export interface RecentOwnership extends OwnershipOutcome {status:'transferred'|'cancelled';workspaceName:string}
const invalid=()=>new Error('The ownership result could not be verified. Keep the original transfer reference and check its result again.');
export const ownershipCommandId=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const key=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=200&&value.trim()===value&&!/[\u0000-\u001f\u007f]/.test(value);
const date=(value:unknown):value is string=>typeof value==='string'&&Number.isFinite(Date.parse(value));
function object(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function context(value:Record<string,unknown>):OwnershipContext {
 if(!ownershipCommandId(value.commandId)||!key(value.workspaceId)||!key(value.siteId)||!Number.isSafeInteger(value.generation)||Number(value.generation)<1||!key(value.fromUserId)||!key(value.toUserId)||value.fromUserId===value.toUserId)throw invalid();
 return {commandId:value.commandId,workspaceId:value.workspaceId,siteId:value.siteId,generation:value.generation as number,fromUserId:value.fromUserId,toUserId:value.toUserId};
}
export function readOwnershipFragment(fragment:string):string|null {
 if(!fragment)return null;const params=new URLSearchParams(fragment.slice(1)),commandId=params.get('ownership');
 if(!fragment.startsWith('#')||[...params.keys()].length!==1||params.getAll('ownership').length!==1||!ownershipCommandId(commandId))throw new Error('This ownership recovery reference is invalid. Return to the original transfer or review pending transfers below.');return commandId;
}
export function checkedPendingOwnership(input:unknown):PendingOwnership[] {
 const value=object(input);if(!Array.isArray(value.transfers)||value.transfers.length>1000)throw invalid();
 const transfers=value.transfers.map(input=>{const row=object(input),scope=context(row);if(typeof row.workspaceName!=='string'||!row.workspaceName.trim()||row.workspaceName.length>100||!date(row.createdAt))throw invalid();return {...scope,workspaceName:row.workspaceName,createdAt:row.createdAt};});
 if(new Set(transfers.map(item=>item.commandId)).size!==transfers.length)throw invalid();return transfers;
}
export function checkedOwnershipOutcome(input:unknown,expected:Pick<OwnershipContext,'commandId'>&Partial<OwnershipContext>,minimumRevision?:number):OwnershipOutcome {
 const value=object(input),scope=context(value);
 for(const name of ['commandId','workspaceId','siteId','generation','fromUserId','toUserId'] as const)if(expected[name]!==undefined&&scope[name]!==expected[name])throw invalid();
 if(!['transferred','cancelled','reserved'].includes(String(value.status))||!date(value.at)||value.revision!==undefined&&(!Number.isSafeInteger(value.revision)||Number(value.revision)<1)||value.status==='transferred'&&(value.revision===undefined||minimumRevision!==undefined&&Number(value.revision)<=minimumRevision))throw invalid();
 return {...scope,status:value.status as OwnershipOutcome['status'],...(value.revision!==undefined?{revision:value.revision as number}:{}),at:value.at};
}
export function checkedOwnershipHistory(input:unknown):{transfers:PendingOwnership[];recent:RecentOwnership[]} {
 const value=object(input),transfers=checkedPendingOwnership(value);
 if(!Array.isArray(value.recent)||value.recent.length>50)throw invalid();
 const recent=value.recent.map(input=>{const row=object(input),scope=context(row),outcome=checkedOwnershipOutcome(row,scope);
  if(outcome.status==='reserved'||typeof row.workspaceName!=='string'||!row.workspaceName.trim()||row.workspaceName.length>100)throw invalid();return {...outcome,status:outcome.status,workspaceName:row.workspaceName};
 });
 const ids=[...transfers,...recent].map(item=>item.commandId);if(new Set(ids).size!==ids.length)throw invalid();
 return {transfers,recent};
}
export function checkedOwnershipRecheck(input:unknown,expected:PendingOwnership|RecentOwnership):OwnershipOutcome {
 const outcome=checkedOwnershipOutcome(input,expected);
 if('status'in expected&&(outcome.status!==expected.status||outcome.at!==expected.at||outcome.revision!==expected.revision))throw invalid();return outcome;
}
function Outcome({outcome}:{outcome:OwnershipOutcome}){
 return <p className="notice" role="status">{outcome.status==='transferred'?'Ownership transfer confirmed. Both owners must sign in to the workspace again. Their roles, access links, records and device passwords remain unchanged.':outcome.status==='cancelled'?'Pending ownership transfer cancelled. This command cannot transfer the workspace later.':'The transfer is still pending. No completed local result was found; that does not prove an in-flight transfer cannot finish. Check again or explicitly cancel the pending transfer.'}</p>;
}

export function HostedOwnershipRecovery({accountId,handoff={commandId:null,error:''}}:{accountId:string;handoff?:{commandId:string|null;error:string}}){
 const [items,setItems]=useState<PendingOwnership[]>([]),[recent,setRecent]=useState<RecentOwnership[]>([]),[outcomes,setOutcomes]=useState<Record<string,OwnershipOutcome>>({}),[confirm,setConfirm]=useState<string|null>(null),[busy,setBusy]=useState(false),[loading,setLoading]=useState(false),[error,setError]=useState(handoff.error),[listError,setListError]=useState(''),[attempted,setAttempted]=useState<Record<string,'reconcile'|'cancel'>>({});
 const listing=useRef<AbortController|null>(null),mutation=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 useEffect(()=>()=>{listing.current?.abort();mutation.current?.abort();},[]);
 function failed(cause:unknown){cooldown.failed(cause);if(cause instanceof ApiFailure&&[401,403].includes(cause.status)){listing.current?.abort();setLoading(false);setItems([]);setRecent([]);setOutcomes({});setConfirm(null);}return cause instanceof Error?cause.message:'The ownership request could not be confirmed. Retry its original reference.';}
 async function load(){if(mutation.current||!cooldown.ready())return;listing.current?.abort();const controller=new AbortController();listing.current=controller;setLoading(true);setListError('');try{const result=checkedOwnershipHistory(await api<unknown>('/hosted/ownership',{signal:controller.signal}));if(!controller.signal.aborted){setItems(result.transfers);setRecent(result.recent);}}catch(cause){if(!controller.signal.aborted)setListError(failed(cause));}finally{if(!controller.signal.aborted)setLoading(false);}}
 useEffect(()=>{void load();return()=>listing.current?.abort();},[accountId]);
 async function resolve(commandId:string,action:'reconcile'|'cancel',item?:PendingOwnership|RecentOwnership){
  if(mutation.current||!cooldown.ready()||action==='cancel'&&confirm!==commandId)return;listing.current?.abort();setLoading(false);const controller=new AbortController();mutation.current=controller;setBusy(true);setError('');setAttempted(previous=>({...previous,[commandId]:action}));
  try{const result=await post<unknown>('/hosted/ownership/'+encodeURIComponent(commandId)+'/'+action,{},{signal:controller.signal}),outcome=item?checkedOwnershipRecheck(result,item):checkedOwnershipOutcome(result,{commandId});if(controller.signal.aborted)return;
   setOutcomes(previous=>({...previous,[commandId]:outcome}));setAttempted(previous=>{const next={...previous};delete next[commandId];return next;});setConfirm(null);
  }catch(cause){if(!controller.signal.aborted)setError(failed(cause));}finally{if(mutation.current===controller)mutation.current=null;if(!controller.signal.aborted)setBusy(false);}
 }
 const handoffItem=items.find(item=>item.commandId===handoff.commandId);
 const handoffRecent=recent.find(item=>item.commandId===handoff.commandId);
 const displayed=items.filter(item=>item.commandId!==handoff.commandId);
 const controls=(commandId:string,item?:PendingOwnership,recorded?:RecentOwnership,label?:string)=>{
  const outcome=outcomes[commandId],terminal=!!recorded||outcome&&outcome.status!=='reserved';
  return <>{outcome?<Outcome outcome={outcome}/>:recorded?<p className="notice">Recorded outcome: {recorded.status==='transferred'?'ownership transferred':'transfer cancelled'} · {new Date(recorded.at).toLocaleString()}. Check the result to verify this original command.</p>:null}<p className="hint" style={{overflowWrap:'anywhere'}}>Transfer reference: {commandId}</p>{(!terminal||!!recorded)&&<>
   <button className="btn" disabled={busy||cooldown.seconds>0} aria-label={label??(item?'Check result for '+item.workspaceName:'Check transfer result')} onClick={()=>void resolve(commandId,'reconcile',item??recorded)}>{attempted[commandId]==='reconcile'?'Retry checking result':'Check result'}</button>
   {item&&!terminal&&<>{confirm===commandId?<div className="stack notice"><p>Cancel this pending transfer only if ownership should stay with the previous owner. A transfer that already committed cannot be undone here; its actual result will be shown.</p><button className="btn danger" disabled={busy||cooldown.seconds>0} onClick={()=>void resolve(commandId,'cancel',item)}>{attempted[commandId]==='cancel'?'Retry cancellation':'Confirm cancellation'}</button><button className="btn" disabled={busy||!!attempted[commandId]} onClick={()=>setConfirm(null)}>Keep pending transfer</button></div>:<button className="btn" disabled={busy||cooldown.seconds>0} aria-label={'Cancel pending transfer for '+item.workspaceName} onClick={()=>setConfirm(commandId)}>Cancel pending transfer</button>}</>}
   {attempted[commandId]&&<p className="hint">The last response was not confirmed. Retry uses this original transfer reference. No new transfer is created.</p>}
  </> }</>;
 };
 return <section className="panel stack" aria-label="Ownership transfer recovery"><header><h2>Ownership transfer recovery</h2><p className="muted">Review transfers started by this hosted account. Checking a result does not start a new transfer. Cancelling requires a separate decision.</p></header>
  {handoff.commandId&&<article className="stack"><h3>{handoffItem?.workspaceName??handoffRecent?.workspaceName??'Original ownership transfer'}</h3>{controls(handoff.commandId,handoffItem,handoffRecent)}</article>}
  {error&&<p className="notice error" role="alert">{error}</p>}{listError&&<p className="notice error" role="alert">{listError}</p>}{loading&&<p role="status">Loading ownership transfers…</p>}
  {!loading&&!listError&&!items.length&&<p>No pending ownership transfers are listed. {handoff.commandId?'Use the original transfer reference above to confirm its result.':'Recent completed transfers are listed below.'}</p>}
  {displayed.map(item=><article className="panel stack" key={item.commandId}><h3>{item.workspaceName}</h3><p className="hint">Started {new Date(item.createdAt).toLocaleString()}</p>{controls(item.commandId,item)}</article>)}
  <section className="stack" aria-label="Recent ownership transfers"><h3>Recent completed transfers</h3><p className="hint">Up to 50 recent transferred or cancelled commands started by this account. A recorded outcome is history, not a new transfer.</p>{!loading&&!listError&&!recent.length&&<p>No recent completed transfers are listed.</p>}{recent.filter(item=>item.commandId!==handoff.commandId).map(item=><article className="panel stack" key={item.commandId} aria-label={'Completed transfer '+item.commandId}><h3>{item.workspaceName}</h3>{controls(item.commandId,undefined,item,'Check result for '+item.workspaceName+' · '+item.commandId)}</article>)}</section>
  <button className="btn" disabled={busy||loading||cooldown.seconds>0} onClick={()=>void load()}>Refresh pending transfers</button>{cooldown.seconds>0&&<p className="hint">Try again in {cooldown.seconds} seconds.</p>}
 </section>;
}
