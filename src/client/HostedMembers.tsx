import {useEffect,useRef,useState} from 'react';
import type {Bootstrap,Role} from '../domain/types';
import type {HostedMember,HostedMemberChange,HostedMemberImpact,HostedMemberReceipt,HostedMemberReview,HostedMemberScope} from '../server/hosted-member-lifecycle';
import {api,ApiFailure,post} from './api';
import {useAuthCooldown} from './auth-cooldown';
import {checkedOwnershipOutcome,type OwnershipOutcome} from './HostedOwnershipRecovery';

export type MemberScope=Pick<HostedMemberScope,'workspaceId'|'siteId'|'generation'|'ownerId'>;
export type MemberList=HostedMemberScope&{members:HostedMember[];nextCursor?:string};
export type OwnershipReview=HostedMemberReview&{ownerEpoch:number};
export interface OwnershipRequest {commandId:string;userId:string;expectedGeneration:number;expectedRevision:number;expectedOwnerEpoch:number;expectedTargetEpoch:number;reviewHash:string;reason:string}
const roles:Role[]=['scorer','coach','participant','admin'];
const impactKeys=['activeGrantIds','coachPersonIds','guardianPersonIds','cohortIds','clubAuthorityIds','eventAuthorityIds'] as const;
const invalid=()=>new Error('The membership response could not be verified. Keep this screen open and retry the same request.');
function object(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
function key(value:unknown):value is string{return typeof value==='string'&&value.length>0&&value.length<=200&&value.trim()===value&&!/[\u0000-\u001f\u007f]/.test(value);}
function integer(value:unknown,minimum=0):value is number{return Number.isSafeInteger(value)&&Number(value)>=minimum;}
const sameSet=(a:readonly string[],b:readonly string[])=>a.length===b.length&&[...a].sort().join('\u0000')===[...b].sort().join('\u0000');
function checkedRoles(value:unknown):Role[]{if(!Array.isArray(value)||!value.length||value.length>roles.length||value.some(item=>!roles.includes(item))||new Set(value).size!==value.length)throw invalid();return [...value];}
export function checkedHostedMember(input:unknown):HostedMember {
 const value=object(input);
 if(!key(value.userId)||typeof value.name!=='string'||!value.name.trim()||value.name.length>200||typeof value.email!=='string'||value.email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email)||typeof value.active!=='boolean'||typeof value.owner!=='boolean'||!integer(value.epoch))throw invalid();
 const member={userId:value.userId,name:value.name,email:value.email,roles:checkedRoles(value.roles),active:value.active,owner:value.owner,epoch:value.epoch};
 if(member.owner&&(!member.active||!member.roles.includes('admin')))throw invalid();return member;
}
function checkedScope(value:Record<string,unknown>,expected:MemberScope):HostedMemberScope {
 if(value.workspaceId!==expected.workspaceId||value.siteId!==expected.siteId||value.generation!==expected.generation||value.ownerId!==expected.ownerId||!integer(value.revision))throw invalid();
 return {workspaceId:expected.workspaceId,siteId:expected.siteId,generation:expected.generation,ownerId:expected.ownerId,revision:value.revision};
}
function checkedImpact(input:unknown):HostedMemberImpact {
 const value=object(input),result={} as HostedMemberImpact;
 for(const name of impactKeys){const ids=(name==='clubAuthorityIds'||name==='eventAuthorityIds')&&value[name]===undefined?[]:value[name];if(!Array.isArray(ids)||ids.length>2048||ids.some(id=>!key(id))||new Set(ids).size!==ids.length)throw invalid();result[name]=[...ids];}return result;
}
function checkedOwner(member:HostedMember,ownerId:string){if(member.owner!==(member.userId===ownerId))throw invalid();}
export function checkedHostedMemberList(input:unknown,expected:MemberScope):MemberList {
 const value=object(input),scope=checkedScope(value,expected);
 if(!Array.isArray(value.members)||value.members.length>100||value.nextCursor!==undefined&&!key(value.nextCursor))throw invalid();
 const members=value.members.map(checkedHostedMember);members.forEach(member=>checkedOwner(member,scope.ownerId));
 if(new Set(members.map(member=>member.userId)).size!==members.length||value.nextCursor!==undefined&&value.nextCursor!==members.at(-1)?.userId)throw invalid();
 return {...scope,members,...(value.nextCursor?{nextCursor:value.nextCursor as string}:{})};
}
export function checkedHostedMemberReview(input:unknown,expected:MemberScope,userId:string):HostedMemberReview {
 const value=object(input),scope=checkedScope(value,expected),member=checkedHostedMember(value.member);
 if(member.userId!==userId||typeof value.reviewHash!=='string'||!/^[a-f0-9]{64}$/.test(value.reviewHash))throw invalid();checkedOwner(member,scope.ownerId);
 return {...scope,member,impact:checkedImpact(value.impact),reviewHash:value.reviewHash};
}
export function newHostedMemberChange(review:HostedMemberReview,action:HostedMemberChange['action'],chosenRoles:Role[],reason:string):HostedMemberChange {
 if(review.member.owner)throw new Error('Transfer ownership before changing the current owner’s access.');
 if(action==='restore'?review.member.active:!review.member.active)throw new Error('Review the current membership before choosing this action.');
 const text=reason.trim();if(!text||text.length>2000)throw new Error('Describe the reason for this access change.');
 const selected=action==='remove'?undefined:checkedRoles(chosenRoles).sort();
 if(action==='roles'&&sameSet(selected!,review.member.roles))throw new Error('Choose different roles before applying a role change.');
 return {commandId:crypto.randomUUID(),userId:review.member.userId,action,...(selected?{roles:selected}:{}),expectedGeneration:review.generation,expectedRevision:review.revision,expectedMemberEpoch:review.member.epoch,reviewHash:review.reviewHash,reason:text};
}
export function checkedHostedMemberReceipt(input:unknown,request:HostedMemberChange,review:HostedMemberReview):HostedMemberReceipt {
 const value=object(input),scope=checkedScope(value,review),member=checkedHostedMember(value.member),impact=checkedImpact(value.impact);
 if(value.version!==1||value.commandId!==request.commandId||value.action!==request.action||scope.revision<=request.expectedRevision||member.userId!==request.userId||member.name!==review.member.name||member.email!==review.member.email||member.owner||member.epoch<=request.expectedMemberEpoch||member.active!==(request.action!=='remove')||!sameSet(member.roles,request.roles??review.member.roles)||impactKeys.some(name=>!sameSet(impact[name],review.impact[name]))||typeof value.at!=='string'||!Number.isFinite(Date.parse(value.at)))throw invalid();
 return {...scope,version:1,commandId:request.commandId,action:request.action,member,impact,at:value.at};
}

/** Keeps one immutable reviewed command across uncertain responses. A changed
 * form or a later list snapshot must never rewrite the submitted request. */
export class HostedMemberAttempt {
 private reviewed:HostedMemberReview;
 private command:HostedMemberChange;
 constructor(review:HostedMemberReview,action:HostedMemberChange['action'],chosenRoles:Role[],reason:string){this.reviewed=structuredClone(review);this.command=newHostedMemberChange(this.reviewed,action,chosenRoles,reason);}
 request(){return structuredClone(this.command);}
 review(){return structuredClone(this.reviewed);}
 receipt(input:unknown){return checkedHostedMemberReceipt(input,this.command,this.reviewed);}
}

export function checkedOwnershipReview(input:unknown,scope:MemberScope,userId:string):OwnershipReview {
 const value=object(input),review=checkedHostedMemberReview(input,scope,userId);
 if(!integer(value.ownerEpoch)||review.member.owner||!review.member.active||!review.member.roles.includes('admin'))throw invalid();return {...review,ownerEpoch:value.ownerEpoch};
}
export class HostedOwnershipAttempt {
 private reviewed:OwnershipReview;
 private command:OwnershipRequest;
 constructor(review:OwnershipReview,reason:string){
  this.reviewed=checkedOwnershipReview(structuredClone(review),review,review.member.userId);
  const text=reason.trim();if(!text||text.length>2000)throw new Error('Describe the reason for transferring ownership.');
  this.command={commandId:crypto.randomUUID(),userId:review.member.userId,expectedGeneration:review.generation,expectedRevision:review.revision,expectedOwnerEpoch:review.ownerEpoch,expectedTargetEpoch:review.member.epoch,reviewHash:review.reviewHash,reason:text};
 }
 request(){return structuredClone(this.command);}
 outcome(value:unknown){return checkedOwnershipOutcome(value,{commandId:this.command.commandId,workspaceId:this.reviewed.workspaceId,siteId:this.reviewed.siteId,generation:this.reviewed.generation,fromUserId:this.reviewed.ownerId,toUserId:this.reviewed.member.userId},this.reviewed.revision);}
}

function OwnershipTransfer({data,scope,userId,onCancel,onHostedAccount}:{data:Bootstrap;scope:MemberScope;userId:string;onCancel:()=>void;onHostedAccount?:(commandId?:string)=>Promise<void>}){
 const [review,setReview]=useState<OwnershipReview|null>(null),[busy,setBusy]=useState(false),[pending,setPending]=useState(false),[outcome,setOutcome]=useState<OwnershipOutcome|null>(null),[error,setError]=useState('');
 const request=useRef<AbortController|null>(null),attempt=useRef<HostedOwnershipAttempt|null>(null),cooldown=useAuthCooldown();
 async function load(){if(request.current||attempt.current||!cooldown.ready())return;const controller=new AbortController();request.current=controller;setBusy(true);setError('');try{const current=checkedOwnershipReview(await api<unknown>('/admin/hosted/ownership/review/'+encodeURIComponent(userId),{signal:controller.signal}),scope,userId);if(!controller.signal.aborted){setReview(current);}}catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError((cause as Error).message);}}finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setBusy(false);}}
 useEffect(()=>{void load();return()=>request.current?.abort();},[userId]);
 async function transfer(event:React.FormEvent){event.preventDefault();if(request.current||!review||!cooldown.ready()||outcome?.status==='transferred'||outcome?.status==='cancelled')return;
  try{attempt.current??=new HostedOwnershipAttempt(review,'Transfer workspace ownership.');}catch(cause){setError((cause as Error).message);return;}
  setPending(true);setBusy(true);setError('');const controller=new AbortController();request.current=controller;
  try{const result=attempt.current.outcome(await post<unknown>('/admin/hosted/ownership',attempt.current.request(),{signal:controller.signal}));if(!controller.signal.aborted)setOutcome(result);}catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError((cause as Error).message);}}finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setBusy(false);}
 }
 async function recover(){if(!onHostedAccount||!attempt.current||request.current)return;try{await onHostedAccount(attempt.current.request().commandId);}catch(cause){setError((cause as Error).message);}}
 const stale=review&&data.revision>review.revision,terminal=outcome&&outcome.status!=='reserved';
 return <form className="panel stack" aria-label="Ownership transfer review" onSubmit={transfer}><h3>Transfer workspace ownership</h3>{!review&&busy&&<p role="status">Reviewing ownership…</p>}{review&&<>
  <p>Current owner: <strong>{data.user.name}</strong></p><p style={{overflowWrap:'anywhere'}}>New owner: <strong>{review.member.name}</strong> · {review.member.email}</p><p>New owner’s existing roles: {review.member.roles.join(', ')}</p>
  <p className="notice">Ownership changes to this existing administrator. Both owners keep their current roles and scoring, coaching and guardian access. Both must sign in to the workspace again. Queued records keep their original device, account and workspace context.</p>
  {stale&&!pending&&<p className="notice">Workspace data changed. Review ownership again before applying this transfer.</p>}
  {!terminal&&<button className="btn danger" disabled={busy||cooldown.seconds>0||!pending&&!!stale}>{busy?'Transferring ownership…':pending?'Retry ownership transfer':'Transfer workspace ownership'}</button>}
 </>}{error&&<p className="notice error" role="alert">{error}</p>}{outcome&&<p className="notice" role="status">{outcome.status==='transferred'?'Ownership transferred. Both owners must sign in to this workspace again. Open account transfer recovery to confirm the original command.':outcome.status==='cancelled'?'This ownership transfer was cancelled. A new transfer requires a fresh review.':'The transfer remains pending. Check its result or explicitly cancel it from account transfer recovery.'}</p>}
 {pending&&<><p className="hint">A missing response does not mean the transfer failed. Retry retains the original command. If workspace access has ended, use the initiating hosted account to check or cancel that same transfer.</p><p className="hint" style={{overflowWrap:'anywhere'}}>Transfer reference: {attempt.current?.request().commandId}</p><button type="button" className="btn primary" disabled={busy||!onHostedAccount} onClick={()=>void recover()}>Open account transfer recovery</button><p className="hint">The workspace locks before account recovery opens. Unsaved score changes must be resolved first.</p></>}
 {!pending&&<><button type="button" className="btn" disabled={busy||cooldown.seconds>0} onClick={()=>void load()}>Review ownership again</button><button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel ownership review</button></>}
 {outcome?.status==='cancelled'&&<button type="button" className="btn" disabled={busy} onClick={onCancel}>Close transfer result</button>}{cooldown.seconds>0&&<p className="hint">Try again in {cooldown.seconds} seconds.</p>}
 </form>;
}

function Impact({impact,data}:{impact:HostedMemberImpact;data:Bootstrap}){
 const groups=[
  ['activeGrantIds','Scoring and task assignments', (id:string)=>{const grant=data.grants.find(item=>item.id===id);return grant?`${data.events.find(event=>event.id===grant.eventId)?.name??'Event'} · record ${grant.slot} · ${grant.actions?.join(', ')??'score'}`:null;}],
  ['coachPersonIds','Direct coaching links',(id:string)=>data.people.find(item=>item.id===id)?.name],
  ['guardianPersonIds','Guardian links',(id:string)=>data.people.find(item=>item.id===id)?.name],
  ['cohortIds','Coaching team access',(id:string)=>data.cohorts.find(item=>item.id===id)?.name],
  ['clubAuthorityIds','Club administration permissions',(_id:string)=>null],
  ['eventAuthorityIds','Event organizer permissions',(_id:string)=>null],
 ] as const;
 return <div className="stack" aria-label="Access links to clear">{groups.map(([name,label,lookup])=><details key={name} open={impact[name].length>0}><summary>{label}: {impact[name].length}</summary>{impact[name].length?<ul>{impact[name].map(id=><li key={id} style={{overflowWrap:'anywhere'}}>{lookup(id)?<>{lookup(id)} — </>:null}<span>{id}</span></li>)}</ul>:<p className="hint">None in this review.</p>}</details>)}</div>;
}

export function HostedMembers({data,refresh,onHostedAccount}:{data:Bootstrap;refresh:()=>Promise<void>;onHostedAccount?:(commandId?:string)=>Promise<void>}){
 const auth=data.auth;
 const scope:MemberScope={workspaceId:auth?.mode==='hosted'?auth.workspace.id:'',siteId:data.siteId,generation:data.generation,ownerId:data.user.id};
 const [list,setList]=useState<MemberList|null>(null),[review,setReview]=useState<HostedMemberReview|null>(null),[action,setAction]=useState<HostedMemberChange['action']>('roles'),[chosenRoles,setRoles]=useState<Role[]>([]);
 const [loading,setLoading]=useState(false),[busy,setBusy]=useState(false),[pending,setPending]=useState(false),[conflict,setConflict]=useState(false),[denied,setDenied]=useState(false),[error,setError]=useState(''),[listError,setListError]=useState(''),[notice,setNotice]=useState('');
 const [transferTarget,setTransferTarget]=useState<string|null>(null);
 const listing=useRef<AbortController|null>(null),reviewing=useRef<AbortController|null>(null),mutation=useRef<AbortController|null>(null),attempt=useRef<HostedMemberAttempt|null>(null),cooldown=useAuthCooldown();
 const cursors=useRef(new Set<string>());
 useEffect(()=>()=>{listing.current?.abort();reviewing.current?.abort();mutation.current?.abort();},[]);
 useEffect(()=>{const warn=(event:BeforeUnloadEvent)=>{if(attempt.current){event.preventDefault();event.returnValue='';}};window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);},[]);
 function failure(cause:unknown){cooldown.failed(cause);if(cause instanceof ApiFailure&&[401,403].includes(cause.status)){listing.current?.abort();reviewing.current?.abort();setLoading(false);setBusy(false);setDenied(true);setList(null);setReview(null);setNotice('');}return cause instanceof Error?cause.message:'Membership could not be loaded. Retry the connection.';}
 async function load(after?:string){
  if(!cooldown.ready()||mutation.current)return;listing.current?.abort();const controller=new AbortController();listing.current=controller;setLoading(true);setListError('');
  try{const result=checkedHostedMemberList(await api<unknown>('/admin/hosted/members'+(after?'?cursor='+encodeURIComponent(after):''),{signal:controller.signal}),scope);if(controller.signal.aborted)return;
   if(after&&(!list||result.revision!==list.revision)||result.nextCursor&&(result.nextCursor===after||!!after&&cursors.current.has(result.nextCursor)))throw new Error('Membership changed while paging. Refresh members to review the current list.');
   if(!after)cursors.current.clear();if(after)cursors.current.add(after);
   setList(previous=>({...result,members:after&&previous?[...new Map([...previous.members,...result.members].map(member=>[member.userId,member])).values()]:result.members}));setDenied(false);
  }catch(cause){if(!controller.signal.aborted)setListError(failure(cause));}finally{if(!controller.signal.aborted)setLoading(false);}
 }
 useEffect(()=>{void load();return()=>listing.current?.abort();},[scope.workspaceId,scope.siteId,scope.generation,scope.ownerId]);
 async function reviewMember(userId:string,rebase=false){
  if(mutation.current||!cooldown.ready()||attempt.current&&!rebase)return;reviewing.current?.abort();const controller=new AbortController();reviewing.current=controller;setBusy(true);setError('');setNotice('');
  try{const current=checkedHostedMemberReview(await api<unknown>('/admin/hosted/members/'+encodeURIComponent(userId),{signal:controller.signal}),scope,userId);if(controller.signal.aborted)return;
   if(current.member.owner)throw new Error('The current owner’s access is managed through ownership transfer.');
   attempt.current=null;setPending(false);setConflict(false);setReview(current);setAction(current.member.active?'roles':'restore');setRoles(current.member.active?[...current.member.roles]:[]);setDenied(false);
  }catch(cause){if(!controller.signal.aborted)setError(failure(cause));}finally{if(!controller.signal.aborted)setBusy(false);}
 }
 async function apply(event:React.FormEvent){
  event.preventDefault();if(!review||mutation.current||!cooldown.ready()||conflict)return;
  let current=attempt.current;try{current??=new HostedMemberAttempt(review,action,chosenRoles,'Update workspace access.');}catch(cause){setError((cause as Error).message);return;}
  attempt.current=current;setPending(true);setBusy(true);setError('');setNotice('');const controller=new AbortController();mutation.current=controller;
  let confirmed=false;try{const receipt=current.receipt(await post<unknown>('/admin/hosted/members/changes',current.request(),{signal:controller.signal}));if(controller.signal.aborted)return;
   confirmed=true;
   attempt.current=null;setPending(false);setReview(null);setConflict(false);setNotice(receipt.action==='remove'?'Workspace access removed. Original records and attribution are retained.':receipt.action==='restore'?'Membership restored with the selected roles only. Assign scoring and relationship access separately after review.':'Member roles changed. Scoring assignments and relationship access were cleared for separate review.');
   setList(previous=>previous?{...previous,revision:Math.max(previous.revision,receipt.revision),members:previous.members.map(member=>member.userId===receipt.member.userId&&member.epoch<=receipt.member.epoch?receipt.member:member)}:previous);
   try{await refresh();}catch{setListError('The change was confirmed. Refresh workspace data when the connection returns.');}
  }catch(cause){if(!controller.signal.aborted){setError(failure(cause));if(cause instanceof ApiFailure&&cause.status===409)setConflict(true);}}
  finally{if(mutation.current===controller)mutation.current=null;if(!controller.signal.aborted){setBusy(false);if(confirmed)void load();}}
 }
 if(auth?.mode!=='hosted')return null;
 const frozen=pending||busy,changedRoles=!review||!sameSet(chosenRoles,review.member.roles),stale=review&&data.revision>review.revision;
 return <section className="panel stack" aria-label="Hosted members"><header><h2>Workspace members</h2><p className="muted">Only the current workspace owner can change membership. Workspace roles and each person’s scoring or relationship access are reviewed separately.</p></header>
  <button className="btn" disabled={loading||busy||pending||!!transferTarget||cooldown.seconds>0} onClick={()=>void load()}>Refresh members</button>
  {denied?<p className="notice error" role="alert">Current workspace owner access is required. Existing device records were not changed. Sign in with the owner account or ask the current owner to review membership.</p>:<>
   {listError&&<p className="notice error" role="alert">{listError}</p>}{loading&&<p role="status">Loading members…</p>}{notice&&<p className="notice" role="status">{notice}</p>}
   {transferTarget&&<OwnershipTransfer key={transferTarget} data={data} scope={scope} userId={transferTarget} onCancel={()=>setTransferTarget(null)} onHostedAccount={onHostedAccount}/>}
   {review&&<form className="panel stack" aria-label="Member access review" onSubmit={apply}><div><h3>Review access for {review.member.name}</h3><p style={{overflowWrap:'anywhere'}}>{review.member.email}</p><p>Current membership: {review.member.active?'active':'removed'} · {review.member.roles.join(', ')}</p></div>
    <label className="field">Member action<select disabled={frozen} value={action} onChange={event=>{setAction(event.target.value as typeof action);}}>{review.member.active?<><option value="roles">Change roles</option><option value="remove">Remove access</option></>:<option value="restore">Restore access</option>}</select></label>
    {action!=='remove'&&<fieldset disabled={frozen}><legend>Roles after this change</legend><div className="stack">{roles.map(role=><label className="check-label" key={role}><input type="checkbox" checked={chosenRoles.includes(role)} onChange={event=>{setRoles(previous=>event.target.checked?[...previous,role]:previous.filter(value=>value!==role));}}/>{role}</label>)}</div></fieldset>}
    <p className="notice">{action==='remove'?'This adult will lose workspace access.':'This change ends the adult’s current workspace sessions.'} Every access link listed below will be cleared. Historical scores and attribution remain. Restoring membership does not restore these links; old queued scores still require review.</p>
    <Impact impact={review.impact} data={data}/>
    {stale&&!pending&&<p className="notice">Workspace data changed after this review. Review current access before applying.</p>}
    {pending&&<p className="notice">{conflict?'The reviewed state changed. Review current access explicitly before creating a new request.':'The result is not yet confirmed. Retry keeps the exact reviewed request.'} Keep this screen open; this request is held only in page memory.</p>}
    {!conflict&&<button className={'btn '+(action==='remove'?'danger':'primary')} disabled={busy||cooldown.seconds>0||!pending&&(!!stale||action!=='remove'&&!chosenRoles.length||action==='roles'&&!changedRoles)}>{busy?'Applying member change…':pending?'Retry member change':'Apply member change'}</button>}
    {(conflict||!pending)&&<button type="button" className="btn" disabled={busy||cooldown.seconds>0} onClick={()=>void reviewMember(review.member.userId,true)}>Review current access</button>}
    {!pending&&<button type="button" className="btn" disabled={busy} onClick={()=>{setReview(null);setError('');}}>Cancel member review</button>}
   </form>}
   {error&&<p className="notice error" role="alert">{error}</p>}
   {list?.members.map(member=><article className="panel stack" key={member.userId}><div><h3>{member.name}{member.owner?' · Workspace owner':''}</h3><p style={{overflowWrap:'anywhere'}}>{member.email}</p></div><p>{member.active?'Active':'Removed'} · {member.roles.join(', ')}</p>{member.owner?<p className="hint">The current owner cannot be removed or have roles changed here.</p>:<><button className="btn" disabled={busy||pending||!!transferTarget||cooldown.seconds>0} aria-label={'Review access for '+member.email} onClick={()=>void reviewMember(member.userId)}>Review access</button>{member.active&&member.roles.includes('admin')&&<button className="btn" disabled={busy||pending||!!transferTarget||cooldown.seconds>0} aria-label={'Review ownership transfer for '+member.email} onClick={()=>{listing.current?.abort();setLoading(false);setReview(null);setNotice('');setError('');setTransferTarget(member.userId);}}>Review ownership transfer</button>}</>}</article>)}
   {list?.nextCursor&&<button className="btn" disabled={loading||busy||pending||!!transferTarget||cooldown.seconds>0} onClick={()=>void load(list.nextCursor)}>Load more members</button>}
  </>}{cooldown.seconds>0&&<p className="hint">Try again in {cooldown.seconds} seconds.</p>}
 </section>;
}
