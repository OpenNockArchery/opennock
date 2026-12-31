import {ClubCode} from './ArcherProfile';
import {ChevronRight} from 'lucide-react';
import './Clubs.css';
import {bowChoices} from '../../domain/bows';
import {useEffect,useRef,useState,type ReactNode} from 'react';
import {CLUB_ACTIONS,type ClubAction,type ClubDefinition,type ClubMembershipDefinition,type ClubAuthorityDefinition} from '../../domain/clubs';
import type {Bootstrap} from '../../domain/types';
import {api,ApiFailure,post} from '../api';
import {useAuthCooldown} from '../auth-cooldown';
import {expiryInstant,localExpiry} from '../event-operations';
import {useCoachingDraft} from '../coaching-drafts';
import {checkedClubList,checkedClubDetail,checkedClubReceipt,checkedClubHistory,checkedClubRelationship,clubDraftKey,clubMetadataDraftScope,clubRelationshipDraftScope,clubRequest,mergeClubPage,reviewClubDraft,type ClubKind,type ClubDraft,type ClubReceipt,type ClubCurrent,type MembershipCurrent,type AuthorityCurrent,type ClubDetail,type ClubList,type ClubHistory,type ClubDefinitionInput} from '../club-commands';
import type {Vault} from '../persistence';
import {Field,dateTime,type ViewProps} from './shared';
import {archerNames} from '../labels';

type Props=ViewProps&{vault:Vault};
type Current=ClubCurrent|MembershipCurrent|AuthorityCurrent;
const actionLabels:Record<ClubAction,string>={metadata:'Edit club details',roster:'Manage members', 'manage-access':'Manage permissions'};
const uuid=()=>crypto.randomUUID(),today=()=>{const date=new Date();return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;};
const errorText=(cause:unknown)=>cause instanceof Error?cause.message:'The club request could not be completed.';
const denied=(cause:unknown)=>cause instanceof ApiFailure&&[401,403].includes(cause.status);
function definitionOf(record:ClubReceipt['record']):ClubDefinitionInput {
 if('personId'in record)return {clubId:record.clubId,personId:record.personId,periods:structuredClone(record.periods)};
 if('userId'in record)return {clubId:record.clubId,userId:record.userId,actions:[...record.actions],revoked:record.revoked,expiresAt:record.expiresAt};
 return {name:record.name,active:record.active};
}
function useClubEditor({data,vault,kind,draftScope,creates,current,fresh,combine,onReceipt,onDenied}:{data:Bootstrap;vault:Vault;kind:ClubKind;draftScope:string;creates?:boolean;current?:Current;fresh:()=>ClubDraft;/** Sends the latest value of anything this form doesn’t change. */combine?:(definition:ClubDefinition,latest:ClubDefinition)=>ClubDefinition;onReceipt:(receipt:ClubReceipt)=>Promise<void>;onDenied:()=>void}){
 const draft=useCoachingDraft(vault,clubDraftKey(data,kind,draftScope),fresh),[busy,setBusy]=useState(false),[reviewing,setReviewing]=useState(false),[reviewedCurrent,setReviewedCurrent]=useState<Current|null>(),[error,setError]=useState(''),[notice,setNotice]=useState(''),[reviewed,setReviewed]=useState(false),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 useEffect(()=>()=>request.current?.abort(),[]);
 useEffect(()=>{draft.controller.resetUnedited(fresh);setReviewed(false);},[current?.id,current?.revision]);
 const pending=!!draft.value.submitted,stale=!pending&&draft.value.expectedVersion!==Math.max(current?.revision??0,reviewedCurrent?.revision??0);
 const edit=(patch:Partial<ClubDraft>)=>{setReviewed(false);setNotice('');void draft.controller.edit(patch).catch(cause=>setError(errorText(cause)));};
 const define=(definition:ClubDefinitionInput)=>edit({definition});
 async function submit(event:React.SyntheticEvent,remove=false){
  event.preventDefault();if(request.current||draft.saving||stale||draft.value.rejection||!cooldown.ready())return;
  setBusy(true);setError('');setNotice('');const controller=new AbortController();request.current=controller;
  try{
    const latest=reviewedCurrent&&reviewedCurrent.revision>(current?.revision??0)?reviewedCurrent:current;
    const receipt=await draft.controller.send(draftValue=>{
    const value=combine&&latest&&'active'in latest?{...draftValue,definition:combine(draftValue.definition as ClubDefinition,latest)}:draftValue;
    const change=kind!=='authority'?value:{...value,definition:{...(remove&&current&&'userId' in current?{clubId:current.clubId,userId:current.userId,actions:current.actions,expiresAt:current.expiresAt}:value.definition),revoked:remove}};
    return clubRequest(kind,{...change,reason:value.reason.trim()||(remove?'Removed club access.':automaticReason(kind,value,latest))} as ClubDraft,data) as unknown as Record<string,unknown>;
   },async body=>{
    const path=kind==='club'?'/clubs':`/clubs/${encodeURIComponent((body.definition as {clubId:string}).clubId)}/${kind==='membership'?'membership':'access'}`;
    const response=await post<unknown>(path,body,{signal:controller.signal});
    return checkedClubReceipt(response,data,kind,body as unknown as ReturnType<typeof clubRequest>,data.user.id);
   },receipt=>creates?fresh():({...fresh(),id:receipt.record.id,expectedVersion:receipt.record.revision,definition:definitionOf(receipt.record),reason:'',newPerson:undefined}));
   if(controller.signal.aborted)return;setReviewed(false);setNotice('Saved.');await onReceipt(receipt);
  }catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(errorText(cause));if(cause instanceof ApiFailure&&[401,403].includes(cause.status))onDenied();}}
  finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setBusy(false);}
 }
 async function review(){
  if(request.current||draft.saving||!cooldown.ready())return;setError('');setNotice('');setReviewed(false);setBusy(true);setReviewing(true);const controller=new AbortController();request.current=controller;
  try{const latest=await reviewClubDraft(draft.controller,kind,data,async path=>{const result=await api<unknown>(path,{signal:controller.signal});controller.signal.throwIfAborted();return result;});if(controller.signal.aborted)return;setReviewedCurrent(latest);setNotice('Review the changes before saving.');}
  catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(errorText(cause));if(cause instanceof ApiFailure&&cause.status===401)onDenied();}}
  finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted){setBusy(false);setReviewing(false);}}
 }
 return {draft,value:draft.value,pending,stale,busy,reviewing,reviewedCurrent,error,notice,reviewed,setReviewed,edit,define,submit,review,cooldown,disabled:busy||pending};
}
function automaticReason(kind:ClubKind,draft:ClubDraft,current?:Current){
 if(kind==='club'){const active=(draft.definition as ClubDefinition).active;if(current&&'active'in current&&active!==current.active)return active?'Reactivated club.':'Deactivated club.';return draft.expectedVersion===0?'Created club.':'Updated club name.';}
 if(kind==='membership')return draft.expectedVersion===0?'Added archer to club roster.':'Updated club membership dates.';
 return draft.expectedVersion===0?'Added club access.':'Updated club access.';
}
type Editor=ReturnType<typeof useClubEditor>;
function EditorShell({editor:e,label,children,submitLabel}:{editor:Editor;label:string;children:ReactNode;submitLabel:string}){
 return <form className="panel stack" aria-label={label} onSubmit={event=>void e.submit(event)}>
  <fieldset className="stack" disabled={e.disabled}><legend>{label}</legend>{children}<Field label="Note (optional)"><textarea rows={1} maxLength={2000} value={e.value.reason} onChange={event=>e.edit({reason:event.target.value})}/></Field></fieldset>
  {e.draft.error&&<p className="notice error" role="alert">{e.draft.error}</p>}{e.pending&&<p className="hint" role="status">Waiting for confirmation.</p>}
  {e.stale&&<p className="notice">Someone else made changes. Review them before saving.</p>}{e.value.rejection&&<p className="notice error" role="alert">{e.value.rejection}</p>}
  {e.reviewedCurrent!==undefined&&<details><summary>Latest details checked</summary>{!e.reviewedCurrent?<p>No current record was found. Review this draft; the server checks for conflicts when saving.</p>:'periods'in e.reviewedCurrent?<ul>{e.reviewedCurrent.periods.map(period=><li key={period.id}>Joined {period.joinedOn}; {period.leftOn?'left '+period.leftOn+' (exclusive)':'no leaving date'}.</li>)}{!e.reviewedCurrent.periods.length&&<li>No recorded membership periods.</li>}</ul>:'actions'in e.reviewedCurrent?<p>{e.reviewedCurrent.revoked?'Revoked':'Recorded grant'}: {e.reviewedCurrent.actions.map(action=>actionLabels[action]).join(', ')}. {e.reviewedCurrent.expiresAt?'Expires '+dateTime(e.reviewedCurrent.expiresAt):'No expiry recorded'}.</p>:<p>{e.reviewedCurrent.name} · {e.reviewedCurrent.active?'Active':'Inactive'}</p>}</details>}
  {e.error&&<p className="notice error" role="alert">{e.error}</p>}{e.notice&&<p className="notice" role="status">{e.notice}</p>}
  <div className="row"><button className="btn primary" disabled={e.busy||e.draft.saving||e.stale||!!e.value.rejection||e.cooldown.seconds>0}>{e.busy?(e.reviewing?'Checking latest details…':'Saving change…'):e.pending?'Retry change':submitLabel}</button>{(e.stale||e.value.rejection)&&<button type="button" className="btn" disabled={e.busy||e.draft.saving||e.cooldown.seconds>0} onClick={()=>void e.review()}>Check latest details</button>}</div>{e.cooldown.seconds>0&&<p className="hint">Try again in {e.cooldown.seconds} seconds.</p>}
 </form>;
}
function History({data,kind,clubId,recordId,version}:{data:Bootstrap;kind:ClubKind;clubId:string;recordId:string;version:number}){
 const [page,setPage]=useState<ClubHistory|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(false),request=useRef<AbortController|null>(null),opened=useRef(false),cooldown=useAuthCooldown();
 // A list left open reloads when its record changes, rather than going blank.
 useEffect(()=>{request.current?.abort();request.current=null;setPage(null);setError('');setLoading(false);if(opened.current)void load();return()=>request.current?.abort();},[kind,clubId,recordId,version]);
 // Being asked to wait can hold that reload back. Load once the wait ends.
 useEffect(()=>{if(!cooldown.seconds&&opened.current&&!page&&!error)void load();},[!cooldown.seconds]);
 async function load(before?:number){if(request.current||!cooldown.ready())return;const controller=new AbortController();request.current=controller;setLoading(true);setError('');try{
  const next=checkedClubHistory(await api<unknown>(`/clubs/${encodeURIComponent(clubId)}/history?kind=${kind}&id=${encodeURIComponent(recordId)}${before?'&before='+before:''}`,{signal:controller.signal}),data,kind,clubId,recordId,before);
  if(controller.signal.aborted)return;if(before&&page&&(page.recordVersion!==next.recordVersion||page.revision!==next.revision))throw new Error('The record changed. Close and reopen history to review the latest details.');
  setPage(before&&page?{...next,history:[...page.history,...next.history]}:next);
 }catch(cause){if(!controller.signal.aborted){if(denied(cause))setPage(null);cooldown.failed(cause);setError(errorText(cause));}}finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setLoading(false);}}
 return <details onToggle={event=>{opened.current=event.currentTarget.open;if(opened.current&&!page&&!request.current)void load();}}><summary>{kind==='membership'?'Membership history':'History'}</summary><div className="stack" style={{marginTop:'.5rem'}}>{page?.history.map(row=><article className="notice" key={row.id}><h3>{dateTime(row.at)} · {row.actorName}</h3><p>{row.reason}</p>{'periods'in row.definition?<ul>{row.definition.periods.map(period=><li key={period.id}>Joined {period.joinedOn}; {period.leftOn?'left '+period.leftOn+' (exclusive)':'no leaving date'}.</li>)}{!row.definition.periods.length&&<li>No membership periods in this record.</li>}</ul>:'actions'in row.definition?<p>{row.definition.revoked?'Revoked':'Granted'}: {row.definition.actions.map(value=>actionLabels[value]).join(', ')}. {row.definition.expiresAt?'Expires '+dateTime(row.definition.expiresAt):'No expiry recorded'}.</p>:<p>{row.definition.name} · {row.definition.active?'Active':'Inactive'}</p>}</article>)}{loading&&<p role="status">Loading history…</p>}{error&&<p role="alert" className="error">{error}</p>}{!loading&&(!page||error)&&<button type="button" onClick={()=>void load()} disabled={cooldown.seconds>0}>Reload history</button>}{page?.nextBefore&&<button type="button" disabled={loading||cooldown.seconds>0} onClick={()=>void load(page.nextBefore!)}>Load earlier history</button>}</div></details>;
}
type FormProps=Props&{onReceipt:(receipt:ClubReceipt)=>Promise<void>;onDenied:()=>void};
function MetadataForm({data,vault,onReceipt,onDenied,club,setActive}:FormProps&{club?:ClubCurrent;setActive?:boolean}){
 const fresh=():ClubDraft=>({commandId:uuid(),id:club?.id??uuid(),expectedVersion:club?.revision??0,definition:{name:club?.name??'',active:setActive??club?.active??true},reason:''});
 const editor=useClubEditor({data,vault,kind:'club',draftScope:clubMetadataDraftScope(club?.id,setActive!==undefined),creates:!club,current:club,fresh,
  combine:(definition,latest)=>setActive===undefined?{name:definition.name,active:latest.active}:{name:latest.name,active:setActive},onReceipt,onDenied}),definition=editor.value.definition as ClubDefinition;
 return <EditorShell editor={editor} label={club?(setActive===undefined?'Club details editor':'Change club status'):'Create club'} submitLabel={club?(setActive===undefined?'Save club name':setActive?'Reactivate club':'Deactivate club'):'Create'}><Field label="Club name"><input required maxLength={200} value={setActive===undefined?definition.name:club?.name??''} readOnly={setActive!==undefined} onChange={event=>editor.define({...definition,name:event.target.value})}/></Field></EditorShell>;
}
function MembershipForm({data,vault,onReceipt,onDenied,detail,current,personId,newPerson}:FormProps&{detail:ClubDetail;current?:MembershipCurrent;personId?:string;newPerson?:boolean}){
 const fresh=():ClubDraft=>{const profileId=personId??uuid();return {commandId:uuid(),id:current?.id??uuid(),expectedVersion:current?.revision??0,definition:{clubId:detail.clubId,personId:profileId,periods:structuredClone(current?.periods??[{id:uuid(),joinedOn:today(),leftOn:null}])},reason:'',...(newPerson?{newPerson:{id:profileId,name:'',bowTypes:[]}}:{})};};
 const editor=useClubEditor({data,vault,kind:'membership',draftScope:clubRelationshipDraftScope(detail.clubId,'membership',newPerson?undefined:personId),creates:newPerson,current,fresh,onReceipt,onDenied}),definition=editor.value.definition as ClubMembershipDefinition;
 const name=detail.people.find(row=>row.id===definition.personId)?.name??'Selected club member';
 return <EditorShell editor={editor} label={newPerson?'Add archer':'Membership dates'} submitLabel={newPerson?'Add archer':'Save dates'}>
  {editor.value.newPerson?<><Field label="Archer name"><input required maxLength={200} value={editor.value.newPerson.name} onChange={event=>editor.edit({newPerson:{...editor.value.newPerson!,name:event.target.value}})}/></Field><Field label="Bow type"><select required value={editor.value.newPerson.bowTypes[0]??''} onChange={event=>editor.edit({newPerson:{...editor.value.newPerson!,bowTypes:event.target.value?[event.target.value]:[]}})}>
   <option value="">Choose a bow</option>{bowChoices.map(bow=><option key={bow}>{bow}</option>)}
  </select></Field></>:<h3>{name}</h3>}
  {definition.periods.map((period,index)=><div className="stack" key={period.id}>
   {definition.periods.length>1&&<strong>{index===0?'First membership':'Rejoined'}</strong>}
   <div className="grid">
    <Field label={newPerson&&index===0?'Joining date':'Joined on'}><input type="date" required value={period.joinedOn} onChange={event=>editor.define({...definition,periods:definition.periods.map(row=>row.id===period.id?{...row,joinedOn:event.target.value}:row)})}/></Field>
    {(!newPerson||period.leftOn||definition.periods.length>1)&&<Field label="Leaving date (optional)"><input type="date" value={period.leftOn??''} onChange={event=>editor.define({...definition,periods:definition.periods.map(row=>row.id===period.id?{...row,leftOn:event.target.value||null}:row)})}/></Field>}
   </div>
   {(definition.periods.length>1||!!current)&&<button type="button" className="score-link" onClick={()=>editor.define({...definition,periods:definition.periods.filter(row=>row.id!==period.id)})}>Remove this period</button>}
  </div>)}
  {!definition.periods.length&&<p className="notice">Saving will remove this membership.</p>}
  {(!newPerson||!definition.periods.length)&&<button type="button" className="btn" disabled={definition.periods.length>=100} onClick={()=>editor.define({...definition,periods:[...definition.periods,{id:uuid(),joinedOn:today(),leftOn:null}]})}>{definition.periods.length?'Add rejoining date':'Add joining date'}</button>}
 </EditorShell>;
}
function AccessForm({data,vault,onReceipt,onDenied,detail,current,userId}:FormProps&{detail:ClubDetail;current?:AuthorityCurrent;userId:string}){
 const fresh=():ClubDraft=>({commandId:uuid(),id:current?.id??uuid(),expectedVersion:current?.revision??0,definition:{clubId:detail.clubId,userId,actions:[...(current?.actions??[])],revoked:current?.revoked??false,expiresAt:current?.expiresAt??null},reason:''});
 const editor=useClubEditor({data,vault,kind:'authority',draftScope:clubRelationshipDraftScope(detail.clubId,'authority',userId),current,fresh,onReceipt,onDenied}),definition=editor.value.definition as Omit<ClubAuthorityDefinition,'issuedSiteId'|'issuedGeneration'>;
 const label=detail.accounts.find(account=>account.id===userId)?.name??'Current club account';
 const removing=(editor.value.submitted?.definition as {revoked?:boolean}|undefined)?.revoked;
 return <EditorShell editor={editor} label="Club access" submitLabel={current&&!current.revoked?'Save permissions':'Grant access'}>
  <h3>{label}</h3>
  <fieldset><legend>Permissions</legend>{CLUB_ACTIONS.map(action=><label className="check-label" key={action}>
   <input type="checkbox" checked={definition.actions.includes(action)} disabled={!detail.canAddAccount&&!current?.actions.includes(action)}
    onChange={event=>editor.define({...definition,actions:event.target.checked?[...definition.actions,action]:definition.actions.filter(value=>value!==action)})}/>
   {actionLabels[action]}
  </label>)}</fieldset>
  <Field label="Expires (optional, local time)"><input type="datetime-local" value={definition.expiresAt?localExpiry(definition.expiresAt):''} onChange={event=>editor.define({...definition,expiresAt:event.target.value?expiryInstant(event.target.value,current?.expiresAt??undefined)||definition.expiresAt:null})}/></Field>
  {current&&!current.revoked&&<button className="btn remove-club-access" type="button" disabled={editor.draft.saving||editor.stale||!!editor.value.rejection||editor.cooldown.seconds>0} onClick={event=>{
   if(window.confirm('Remove '+label+'’s access to '+detail.club.name+'?'))void editor.submit(event,true);
  }}>Remove access</button>}
  {removing&&<p role="status">Removing access for {label}…</p>}
 </EditorShell>;
}
function RelationshipEditor(props:FormProps&{detail:ClubDetail;kind:'membership'|'authority';targetId:string}){
 const {data,detail,kind,targetId,onDenied}=props,[current,setCurrent]=useState<MembershipCurrent|AuthorityCurrent|null>(),[loading,setLoading]=useState(false),[error,setError]=useState(''),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 async function load(){if(!cooldown.ready())return;request.current?.abort();const controller=new AbortController();request.current=controller;setLoading(true);setError('');try{const result=checkedClubRelationship(await api<unknown>(`/clubs/${encodeURIComponent(detail.clubId)}/relationship?kind=${kind}&targetId=${encodeURIComponent(targetId)}`,{signal:controller.signal}),data,detail.clubId,kind,targetId);if(!controller.signal.aborted)setCurrent(result.record);}catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(errorText(cause));if(denied(cause)){setCurrent(undefined);onDenied();}}}finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setLoading(false);}}
 useEffect(()=>{void load();return()=>request.current?.abort();},[detail.clubId,kind,targetId,detail.revision]);
 return <div className="stack">{loading&&<p role="status">Loading…</p>}{error&&<p className="error" role="alert">{error}</p>}{error&&<button className="btn" disabled={loading||cooldown.seconds>0} onClick={()=>void load()}>Review selected relationship</button>}{current!==undefined&&(kind==='membership'?<MembershipForm {...props} current={current as MembershipCurrent??undefined} personId={targetId}/>:<AccessForm {...props} current={current as AuthorityCurrent??undefined} userId={targetId}/>)}</div>;
}

export function ClubsView({data,vault,refresh}:Props){
 const [list,setList]=useState<ClubList|null>(null),[selected,setSelected]=useState(''),[detail,setDetail]=useState<ClubDetail|null>(null),[creating,setCreating]=useState(false),[statusChange,setStatusChange]=useState<boolean|null>(null),[loading,setLoading]=useState(false),[error,setError]=useState(''),[personId,setPersonId]=useState(''),[userId,setUserId]=useState(''),[newPerson,setNewPerson]=useState(false),[adding,setAdding]=useState(false),[byCode,setByCode]=useState(false),[asOf,setAsOf]=useState(today),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 const scopeKey=JSON.stringify([data.siteId,data.generation,data.user.id]);
 function clearDenied(){setList(null);setDetail(null);setCreating(false);setSelected('');setPersonId('');setUserId('');setNewPerson(false);setAdding(false);setError('Club access is unavailable. Refresh after access is restored.');}
 async function load(clubId=selected,page?:'members'|'access'|'people'|'accounts'){
  if(!cooldown.ready())return;request.current?.abort();const controller=new AbortController();request.current=controller;setLoading(true);setError('');
  try{
   if(!clubId){const result=checkedClubList(await api<unknown>('/clubs',{signal:controller.signal}),data);if(controller.signal.aborted)return;setList(result);}
   else {const cursor=page&&detail?.[(page+'Next') as 'membersNext'],next=checkedClubDetail(await api<unknown>('/clubs/'+encodeURIComponent(clubId)+(page&&cursor?'?'+page+'After='+encodeURIComponent(cursor):''),{signal:controller.signal}),data,clubId);if(controller.signal.aborted)return;setDetail(page&&detail?mergeClubPage(detail,next,page):next);}
  }catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);if(denied(cause))clearDenied();setError(errorText(cause));}}finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setLoading(false);}
 }
 useEffect(()=>{setList(null);setDetail(null);setSelected('');setCreating(false);void load('');return()=>request.current?.abort();},[scopeKey]);
 useEffect(()=>{if(selected)void load(selected);},[selected]);
 // A newer authenticated bootstrap invalidates the displayed permission snapshot.
 useEffect(()=>{if(list&&data.revision>list.revision&&!selected)void load('');if(detail&&data.revision>detail.revision&&selected)void load(selected);},[data.revision]);
 async function received(receipt:ClubReceipt){setCreating(false);setStatusChange(null);setNewPerson(false);setAdding(false);setPersonId('');if(receipt.kind==='authority')setUserId('');if(receipt.kind==='club'&&!selected)setSelected(receipt.record.id);else await load(selected);await refresh();}
 const common={data,vault,refresh,onReceipt:received,onDenied:clearDenied};
 const action=(value:ClubAction)=>!!detail?.actions.includes(value);
 return <div className="stack" aria-label="Club management"><div className="row"><button className="btn" disabled={loading||cooldown.seconds>0} onClick={()=>void load(selected)}>Refresh clubs</button>{selected&&<button className="btn" onClick={()=>{request.current?.abort();setSelected('');setDetail(null);setPersonId('');setUserId('');setNewPerson(false);setAdding(false);void load('');}}>Back to clubs</button>}{!selected&&list?.canCreate&&<button className="btn primary" onClick={()=>setCreating(!creating)}>{creating?'Close new club':'New club'}</button>}</div>{error&&<p className="notice error" role="alert">{error}</p>}{loading&&<p role="status">Loading clubs…</p>}{cooldown.seconds>0&&<p className="hint">Try again in {cooldown.seconds} seconds.</p>}
  {!selected&&<>{creating&&list?.canCreate&&<MetadataForm {...common}/>}<section className="stack" aria-label="Clubs">{list?.clubs.map(row=><button className="club-row" key={row.club.id} aria-label={row.club.name} onClick={()=>{setDetail(null);setSelected(row.club.id);setCreating(false);}}><strong>{row.club.name}</strong><span>{row.club.active?'Active':'Inactive'}</span><ChevronRight size={19}/></button>)}{list&&!list.clubs.length&&<p>No clubs are available.</p>}</section></>}
  {selected&&detail&&<section className="stack" aria-label="Selected club"><header><h2>{detail.club.name}</h2><p>{detail.club.active?'Active club':'Inactive club'}</p></header>{action('metadata')&&<><MetadataForm key={detail.clubId} {...common} club={detail.club}/><button className="btn" onClick={()=>setStatusChange(detail.club.active?false:true)}>{detail.club.active?'Deactivate club':'Reactivate club'}</button>{statusChange!==null&&<MetadataForm key={detail.clubId+'-'+statusChange} {...common} club={detail.club} setActive={statusChange}/>}</>}<History data={data} kind="club" clubId={detail.clubId} recordId={detail.clubId} version={detail.club.revision}/>
   {action('roster')&&<section className="panel stack" aria-label="Club roster"><h2>Club roster</h2><Field label="Roster date"><input type="date" value={asOf} onChange={event=>setAsOf(event.target.value)}/></Field>{detail.memberships.map(row=>{const member=row.periods.some(period=>period.joinedOn<=asOf&&(period.leftOn===null||asOf<period.leftOn)),name=detail.people.find(person=>person.id===row.personId)?.name??'Unavailable archer';return <article key={row.id} className="stack" style={{gap:'.5rem'}}><div className="row" style={{alignItems:'center',justifyContent:'space-between'}}><div><h3>{name}</h3><p>{asOf?member?'Member':'Not a member':'Choose a roster date'}{asOf&&asOf!==today()?' on '+asOf:''}</p></div><button className="btn" aria-label={'Edit membership for '+name} onClick={()=>{setAdding(false);setPersonId(row.personId);setNewPerson(false);}}>Edit</button></div><History data={data} kind="membership" clubId={detail.clubId} recordId={row.id} version={row.revision}/></article>;})}{!detail.memberships.length&&<p>No members yet.</p>}{detail.membersNext&&<button className="btn" disabled={loading} onClick={()=>void load(selected,'members')}>Load more members</button>}
    {detail.canCreatePerson&&<button className="btn club-add" onClick={()=>{setByCode(false);setAdding(!adding);setNewPerson(!adding);setPersonId('');}}>{adding?'Cancel':'Add archer'}</button>}
    {adding&&<div className="stack">
     <div className="row">
     <label className="check-label"><input type="checkbox" checked={newPerson&&!byCode} onChange={e=>{setPersonId('');setNewPerson(e.target.checked);setByCode(false);}}/>New archer</label>
     <button type="button" className="btn" aria-pressed={byCode} onClick={()=>{setPersonId('');setNewPerson(false);setByCode(!byCode);}}>{byCode?'Choose from roster':'Use club code'}</button></div>
     {byCode&&<ClubCode data={data} clubId={detail.clubId} onAdded={async()=>{setByCode(false);setAdding(false);setPersonId('');await load(selected);await refresh();}}/>}
     {!newPerson&&!byCode&&<>
      <Field label="Existing archer"><select value={personId} onChange={event=>setPersonId(event.target.value)}>
       <option value="">Choose an archer</option>
       {[...archerNames(detail.people.filter(p=>!detail.memberships.some(m=>m.personId===p.id)),data.entries)].map(([id,name])=><option value={id} key={id}>{name}</option>)}
      </select></Field>
      {detail.peopleNext&&<button className="btn" disabled={loading} onClick={()=>void load(selected,'people')}>Load more archers</button>}
     </>}
    </div>}
    {adding&&newPerson&&detail.canCreatePerson?<MembershipForm key={clubRelationshipDraftScope(detail.clubId,'membership')} {...common} detail={detail} newPerson/>:personId&&<RelationshipEditor key={clubRelationshipDraftScope(detail.clubId,'membership',personId)} {...common} detail={detail} kind="membership" targetId={personId}/>}
   </section>}
   {action('manage-access')&&<section className="panel stack" aria-label="Club account administration"><h2>Club access</h2>{detail.authorities.map(row=>{const name=detail.accounts.find(account=>account.id===row.userId)?.name??'Unavailable account';return <article className="stack" style={{gap:'.5rem'}} key={row.id}><h3>{name}</h3><p>{row.revoked?'Access removed':row.expiresAt&&row.expiresAt<=new Date().toISOString()?'Access expired':row.actions.map(value=>actionLabels[value]).join(' · ')}</p>{!row.revoked&&row.expiresAt&&row.expiresAt>new Date().toISOString()&&<p className="hint">Expires {dateTime(row.expiresAt)}</p>}{(detail.canAddAccount||row.userId!==data.user.id)&&<button className="btn club-add" aria-label={'Review club access for '+name} onClick={()=>setUserId(row.userId)}>Edit access</button>}<History data={data} kind="authority" clubId={detail.clubId} recordId={row.id} version={row.revision}/></article>;})}{detail.accessNext&&<button className="btn" disabled={loading} onClick={()=>void load(selected,'access')}>Load more club access records</button>}
    <Field label="Account"><select value={userId} onChange={event=>setUserId(event.target.value)}><option value="">Choose an account</option>{detail.accounts.filter(account=>detail.canAddAccount||account.id!==data.user.id).map(account=><option key={account.id} value={account.id}>{account.name}</option>)}</select></Field>{detail.accountsNext&&<button className="btn" disabled={loading} onClick={()=>void load(selected,'accounts')}>Load more accounts</button>}{userId&&<RelationshipEditor key={clubRelationshipDraftScope(detail.clubId,'authority',userId)} {...common} detail={detail} kind="authority" targetId={userId}/>}
   </section>}
  </section>}
 </div>;
}
