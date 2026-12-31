import {useEffect,useState,type ReactNode} from 'react';
import {movedSince,pickArchers,type ArcherPick} from '../../domain/group-picks';
import {findRound,roundsForEvent} from '../../domain/rounds';
import {type Bootstrap,type Grant,type GrantAction,type Group,type User} from '../../domain/types';
import {api,post} from '../api';
import {useCheckInDraft} from '../check-in-drafts';
import {checkedEventDetail,type EventScope} from '../event-commands';
import {expiryInstant,groupNumber,groupNumberError,localExpiry,nextGroupName,taskActionLabels as tasks} from '../event-operations';
import {formDraftKey,unsavedMark,useNewDraft} from '../form-drafts';
import type {Vault} from '../persistence';
import {AlreadySaved,DraftState,refreshAfterConflict} from './DraftState';
import {HoldNotice} from './HoldNotice';
import {MovedArchers} from './MovedArchers';
import {dateTime,Feedback,Field,useAction,type ViewProps} from './shared';
import './AdminAssignments.css';

type Item=(Grant|Group)&{_version?:number};
type Props=ViewProps&{vault:Vault;kind:'groups'|'grants';users:User[];directory:'loading'|'ready'|'failed'};
type Saved<T>=T&{_version:number};
/** `onSaved` holds a receipt until the refreshed site arrives. `onOpen` shows a saved record. */
type FormProps=ViewProps&{vault:Vault;onSaved?:(item:Item)=>void;onOpen?:(id:string)=>void};
const versionOf=(item:Item|undefined)=>item?._version??0;
const newKey=(data:Bootstrap,kind:Props['kind'])=>formDraftKey(data,kind+'-new'),savedKey=(data:Bootstrap,kind:Props['kind'],id:string)=>formDraftKey(data,kind,id);
async function saveItem<T extends Item>(kind:Props['kind'],{seen,...rest}:T&{seen?:ArcherPick[]}):Promise<{item:Saved<T>}>{
 const item=rest as unknown as T,result=await post<{item:Saved<T>}>('/api/admin/'+kind,{item,...(seen?.length?{expectedAssignments:seen}:{})}),saved=result.item;
 if(saved?.id!==item.id||('revoked'in item&&(!('revoked'in saved)||saved.revoked!==item.revoked||saved.selfScoring!==item.selfScoring)))throw new Error('Couldn’t confirm this change. Refresh and try again.');
 return result;
}
const archerNames=(data:Bootstrap,ids:string[])=>ids.map(id=>data.entries.find(entry=>entry.id===id)?.name??'Archer no longer here').sort().join('\n')||'None';

type PolicyLocation='standalone'|'managed'|'checking'|'failed';
export function SelfScoringField({siteId,generation,eventId,allowed,change}:EventScope&{
 eventId?:string;allowed:boolean;change:(allowed:boolean)=>void;
}){
 const [location,setLocation]=useState<PolicyLocation>(eventId?'checking':'standalone');
 const [attempt,retry]=useState(0);
 useEffect(()=>{
  if(!eventId)return;
  const request=new AbortController();
  setLocation('checking');
  // Bootstrap omits host details. Use the signed-in event view for the selected event only.
  void api<unknown>('/event-management/'+encodeURIComponent(eventId),{signal:request.signal}).then(result=>{
   if(request.signal.aborted)return;
   const {host}=checkedEventDetail(result,{siteId,generation},eventId);
   setLocation(host?'managed':'standalone');
  }).catch(()=>{if(!request.signal.aborted)setLocation('failed');});
  return ()=>request.abort();
 },[siteId,generation,eventId,attempt]);
 return <div className="admin-self-scoring" aria-busy={location==='checking'}>
  <label className="check-label"><input type="checkbox" checked={allowed} disabled={location!=='standalone'}
   onChange={e=>change(e.target.checked)}/>Allow self-scoring</label>
  {location==='managed'&&<p className="muted">Change this in Events → Event details.</p>}
  {location==='failed'&&<div className="row"><p role="status">Couldn’t check this setting.</p>
   <button type="button" onClick={()=>retry(value=>value+1)}>Try again</button></div>}
 </div>;
}

export function endedAccess(grant:Grant,now=Date.now()){
 return grant.revoked?'Access removed':Date.parse(grant.expiresAt)>now?null:'Access expired';
}
export function removeAccess(saved:Grant,now=Date.now()){
 return endedAccess(saved,now)?undefined:{...saved,revoked:true};
}

export function extendSelfScoring(saved:Grant,expiresAt:string,event:Bootstrap['events'][number]|undefined,now=Date.now()){
 if(!saved.selfScoring||endedAccess(saved,now)||event?.id!==saved.eventId||!event.allowSelfScoring||!(Date.parse(expiresAt)>now))return;
 // The event's linked archer, record and actions cannot be reassigned here.
 return {...saved,expiresAt};
}

function EventChoice({data,value,locked,change}:{data:Bootstrap;value:string;locked:boolean;change:(eventId:string)=>void}){
 return <Field label="Event"><select required value={value} disabled={locked} onChange={e=>change(e.target.value)}>
  {!value&&<option value="">Choose an event</option>}
  {data.events.map(event=><option key={event.id} value={event.id}>{event.name}</option>)}
 </select></Field>;
}
function Archers({data,eventId,selected,locked,readOnly,change}:{data:Bootstrap;eventId:string;selected:string[];locked?:string[];readOnly?:boolean;change:(ids:string[])=>void}){
 const entries=data.entries.filter(entry=>entry.eventId===eventId);
 return <fieldset><legend>Archers</legend>
  {!entries.length?<p className="muted">{eventId?'No archers in this event.':'Choose an event first.'}</p>:
   <div className="assignment-options">{entries.map(entry=><label key={entry.id}>
    <input type="checkbox" checked={selected.includes(entry.id)} disabled={readOnly||locked?.includes(entry.id)}
     onChange={e=>change(e.target.checked?[...selected,entry.id]:selected.filter(id=>id!==entry.id))}/>
    <span>{entry.name} · {entry.archerNumber} · {entry.bow}</span>
   </label>)}</div>}
  {!!locked?.length&&<p className="muted">To move an archer, use Groups &amp; lanes.</p>}
 </fieldset>;
}
type GroupValue=Pick<Group,'name'|'laneId'|'entryIds'>&{seen?:ArcherPick[]};
const groupValue=({name,laneId,entryIds}:Group):GroupValue=>({name,laneId,entryIds});
const peersOf=(data:Bootstrap,eventId:string,id?:string)=>data.groups.filter(row=>row.eventId===eventId&&row.id!==id);
function GroupFields({data,value,edit,eventId,changeEvent,saved,id,busy,stale,pending,submit,children}:{data:Bootstrap;value:GroupValue;edit:(patch:Partial<GroupValue>)=>void;eventId:string;changeEvent:(eventId:string)=>void;
 saved?:Group;id:string;busy:boolean;stale:boolean;pending:boolean;submit:()=>void;children?:ReactNode}){
 const numeric=saved?groupNumber(saved.name):null,named=!!saved&&(numeric===null||!/^group\s/i.test(value.name));
 const number=saved&&value.name===saved.name?String(numeric):value.name.slice(6);
 const issue=named||value.name===saved?.name?'':groupNumberError(value.name,peersOf(data,eventId,id));
 const added=(ids:string[])=>ids.filter(id=>!saved?.entryIds.includes(id)),moved=pending||stale?[]:movedSince(data.entries,id,value.entryIds,value.seen);
 const pick=(entryIds:string[],seen=value.seen)=>edit({entryIds,seen:pickArchers(data.entries,added(entryIds),seen)});
 const ready=pending||!stale&&!!eventId&&!issue&&!!value.name.trim()&&!moved.length;
 return <form aria-label="Group details" onSubmit={e=>{e.preventDefault();if(ready&&!busy)submit();}}>
  <fieldset className="assignment-fields" disabled={busy||stale}>
   <div className="assignment-inputs">
    {named?<Field label="Group name"><input required value={value.name} onChange={e=>edit({name:e.target.value})}/></Field>:
     <Field label="Group number"><input type="number" required min={1} step={1} inputMode="numeric" value={number}
      onChange={e=>{const next=e.target.value.replace(/^0+(?=\d)/,'');edit({name:saved&&next===String(numeric)?saved.name:'Group '+next});}}/></Field>}
    <EventChoice data={data} value={eventId} locked={!!saved} change={changeEvent}/>
    <Field label="Lane"><select value={value.laneId??''} onChange={e=>edit({laneId:e.target.value||null})}>
     <option value="">No lane</option>{data.lanes.map(lane=><option key={lane.id} value={lane.id}>{lane.name}</option>)}
    </select></Field>
   </div>
   <HoldNotice hold={data.events.find(event=>event.id===eventId)?.hold}/>
   {issue&&!pending&&<p role="alert" className="error">{issue}</p>}
   <Archers data={data} eventId={eventId} selected={value.entryIds} locked={saved?.entryIds} change={pick}/>
   <MovedArchers moved={moved} groups={data.groups} lanes={data.lanes} leave={id=>pick(value.entryIds.filter(row=>row!==id))} move={id=>pick(value.entryIds,value.seen?.filter(row=>row.entryId!==id))}/>
   <button className="btn primary" disabled={!ready}>Save group</button>
  </fieldset>
  {children}
 </form>;
}
function NewGroup({data,vault,refresh,onOpen}:FormProps){
 const eventId=data.events[0]?.id??'',suggested=(eventId:string)=>nextGroupName(peersOf(data,eventId));
 const draft=useNewDraft<GroupValue&{eventId:string}>(vault,newKey(data,'groups'),{eventId,name:suggested(eventId),laneId:null,entryIds:[]},id=>data.groups.some(row=>row.id===id));
 const {value,edit}=draft,action=useAction(refresh),created=data.groups.find(row=>row.id===value.id);
 return <GroupFields data={data} value={value} edit={edit} eventId={value.eventId} id={value.id} busy={action.busy} stale={draft.stale} pending={draft.pending}
  changeEvent={eventId=>edit({eventId,laneId:null,entryIds:[],seen:undefined,...(value.name===suggested(value.eventId)?{name:suggested(eventId)}:{})})}
  submit={()=>void action.run(()=>refreshAfterConflict(draft.send(value=>({...value}),body=>saveItem('groups',body as unknown as Group)),refresh),'Group saved.')}>
  {created&&draft.stale&&<AlreadySaved name={created.name} noun="group" open={()=>{draft.discard();onOpen?.(created.id);}} again={draft.again}/>}
  <DraftState draft={{...draft,stale:false,dirty:draft.dirty&&!draft.stale}} action={action} what="This group" noun="group" rows={[]} mark/>
 </GroupFields>;
}
function EditGroup({data,vault,refresh,saved,onSaved}:FormProps&{saved:Group}){
 const version=versionOf(saved),draft=useCheckInDraft(vault,savedKey(data,'groups',saved.id),groupValue(saved),[version]),{value,edit}=draft,action=useAction(refresh);
 const lane=(laneId:string|null)=>laneId?data.lanes.find(lane=>lane.id===laneId)?.name??'Lane unknown':'No lane';
 // Archers leave a group through Groups & lanes, so only the ones added here carry over.
 const kept={...value,entryIds:[...saved.entryIds,...value.entryIds.filter(id=>!draft.from.entryIds.includes(id)&&!saved.entryIds.includes(id))]};
 return <GroupFields data={data} value={value} edit={edit} eventId={saved.eventId} changeEvent={()=>{}} saved={saved} id={saved.id} busy={action.busy} stale={draft.stale} pending={draft.pending}
  submit={()=>void action.run(()=>refreshAfterConflict(draft.send((value,_version)=>({...saved,...value,_version}),async body=>{
   const result=await saveItem('groups',body as unknown as Group);onSaved?.(result.item);return result;
  },({item})=>({value:groupValue(item),version:item._version})),refresh),'Group saved.')}>
  <DraftState draft={draft} action={action} what="This group" noun="group" mark keep={()=>draft.keep(kept)} rows={[
   {label:'Name',now:saved.name,yours:value.name},{label:'Lane',now:lane(saved.laneId),yours:lane(value.laneId)},{label:'Archers',now:archerNames(data,saved.entryIds),yours:archerNames(data,kept.entryIds)}]}/>
 </GroupFields>;
}
export function GroupForm({saved,...props}:FormProps&{saved?:Group}){
 return saved?<EditGroup {...props} saved={saved}/>:<NewGroup {...props}/>;
}

function memberName(grant:Grant,users:User[]){
 return users.find(user=>user.id===grant.userId)?.name??(grant.userId===grant.keeperId?grant.keeperName:'Member unavailable');
}
function assignmentName(item:Item,data:Bootstrap,users:User[]){
 const event=data.events.find(event=>event.id===item.eventId)?.name??'Event unavailable';
 if('name'in item)return item.name+' · '+event;
 const round=findRound(data,item);
 const capture=(item.actions??['score']).some(action=>action==='score'||action==='correct');
 const scope=!capture&&!item.roundId?'All rounds':round?.name;
 const first=data.entries.find(entry=>entry.eventId===item.eventId&&entry.id===item.entryIds[0]);
 const archers=first?first.name+(item.entryIds.length>1?' + '+(item.entryIds.length-1):''):undefined;
 const record=capture?(item.selfScoring?'Self-scoring ':item.mode==='paper'?'Paper ':'Digital ')+item.slot:undefined;
 return [memberName(item,users),event,scope,record,archers,endedAccess(item)].filter(Boolean).join(' · ');
}
/** `expires` is an exact time once it is a valid one, so it can't shift with this device's time zone. */
type AccessValue=Pick<Grant,'userId'|'keeperId'|'eventId'|'entryIds'|'slot'|'revoked'>&{mode:NonNullable<Grant['mode']>;actions:GrantAction[];roundId:string;expires:string};
const accessValue=(grant:Grant):AccessValue=>({userId:grant.userId,keeperId:grant.keeperId,eventId:grant.eventId,entryIds:grant.entryIds,slot:grant.slot,revoked:grant.revoked,
 mode:grant.mode??'digital',actions:grant.actions??['score'],roundId:grant.roundId??'',expires:grant.expiresAt});
const exactTime=(value:string)=>value.endsWith('Z')?value:'';
const isCapture=(actions:GrantAction[])=>actions.includes('score')||actions.includes('correct');
type AccessProps=FormProps&Pick<Props,'users'|'directory'>;
function AccessFields({data,users,directory,saved,value:draft,edit,busy,stale,pending,submit,extra,children}:Pick<AccessProps,'data'|'users'|'directory'>&{saved?:Grant;value:AccessValue;edit:(patch:Partial<AccessValue>)=>void;
 busy:boolean;stale:boolean;pending:boolean;submit:(keeperName:string)=>void;extra?:ReactNode;children?:ReactNode}){
 const [,tick]=useState(0);
 useEffect(()=>{
  if(!saved||saved.revoked)return;
  let timer:number;
  const until=Date.parse(saved.expiresAt);
  function check(){
   const remaining=until-Date.now();
   if(remaining>0)timer=window.setTimeout(check,Math.min(remaining,2147483647));
   else tick(value=>value+1);
  }
  check();
  return ()=>window.clearTimeout(timer);
 },[saved]);
 const ended=saved&&endedAccess(saved),{actions}=draft,capture=isCapture(actions);
 const original=capture&&(draft.mode==='paper'||!actions.includes('score'));
 const event=data.events.find(event=>event.id===draft.eventId),rounds=event?roundsForEvent(data,event):[];
 const roundId=capture&&!draft.roundId?draft.eventId:draft.roundId;
 const members=users.length?users:[data.user],member=members.find(user=>user.id===draft.userId);
 const memberIds=new Set(members.map(user=>user.id)),memberNames=new Set(members.map(user=>user.name));
 const keepers=original?[...members,...data.people.filter(person=>!memberIds.has(person.id))]:[];
 const keeper=original?keepers.find(person=>person.id===draft.keeperId):member;
 const expiresAt=exactTime(draft.expires),future=!!expiresAt&&Date.parse(expiresAt)>Date.now();
 const self=saved?.selfScoring===true,policyOff=self&&!event?.allowSelfScoring;
 const mismatch=!!saved&&draft.mode!=='paper'&&actions.includes('score')&&draft.keeperId!==draft.userId;
 const ownPaper=actions.includes('score')&&draft.mode==='paper'&&data.entries.some(entry=>
  entry.eventId===draft.eventId&&entry.archerId===draft.keeperId&&draft.entryIds.includes(entry.id));
 const ready=!stale&&!ownPaper&&!policyOff&&!ended&&event&&actions.length>0&&draft.entryIds.length>0&&future&&member&&keeper&&!mismatch;
 return <form aria-label="Scoring assignment" onSubmit={e=>{e.preventDefault();if(!busy&&(pending||ready&&!(saved&&endedAccess(saved))))submit(keeper?.name??'');}}>
  {self&&<strong>Self-scoring</strong>}
  {ended&&<p role="status">{ended}</p>}
  {!ended&&policyOff&&<p role="status">Self-scoring is off for this event.</p>}
  <fieldset className="assignment-fields" disabled={busy||stale||!!ended}>
   <div className="assignment-inputs">
    <Field label="Member"><select required disabled={!!saved} value={draft.userId} onChange={e=>edit({userId:e.target.value})}>
     {!member&&<option value={draft.userId}>{saved?memberName(saved,members):'Member unavailable'}</option>}
     {members.map(user=><option key={user.id} value={user.id}>{user.name}</option>)}
    </select></Field>
    <EventChoice data={data} value={draft.eventId} locked={!!saved} change={eventId=>edit({eventId,roundId:eventId,entryIds:[]})}/>
    <Field label="Round"><select required={capture} disabled={!!saved} value={roundId}
     onChange={e=>edit({roundId:e.target.value})}>
     {!capture&&<option value="">All rounds</option>}
     {rounds.map(round=><option key={round.id} value={round.id}>{round.name}</option>)}
    </select></Field>
    <Field label="Access ends"><input required type="datetime-local" disabled={policyOff} value={expiresAt?localExpiry(expiresAt):draft.expires} onChange={e=>edit({expires:expiryInstant(e.target.value,saved?.expiresAt)||e.target.value})}/></Field>
   </div>
   <HoldNotice hold={data.events.find(event=>event.id===draft.eventId)?.hold}/>
   {directory==='failed'&&<p className="error" role="alert">Couldn’t load the member list.</p>}
   {!ended&&!future&&<p role="alert" className="error">Choose a future date and time.</p>}
   <fieldset disabled={self}><legend>Tasks</legend><div className="assignment-options">{(Object.keys(tasks) as GrantAction[]).map(task=>
    <label key={task}><input type="checkbox" checked={actions.includes(task)}
     onChange={e=>edit({actions:e.target.checked?[...actions,task]:actions.filter(action=>action!==task)})}/>
     <span>{tasks[task]}</span>
    </label>)}</div></fieldset>
   {capture&&<div className="assignment-inputs">
    <Field label="Recording method"><select disabled={!!saved} value={draft.mode} onChange={e=>edit({mode:e.target.value as AccessValue['mode']})}>
     <option value="digital">Digital</option><option value="paper">Paper</option>
    </select></Field>
    {original&&<Field label="Original scorer"><select required disabled={!!saved} value={draft.keeperId} onChange={e=>edit({keeperId:e.target.value})}>
     {!keeper&&<option value={draft.keeperId}>{saved?saved.keeperName:'Choose a scorer'}</option>}
     {keepers.map(person=><option key={person.id} value={person.id}>{person.name}{!('roles'in person)&&memberNames.has(person.name)?' · Archer':''}</option>)}
    </select></Field>}
    <Field label="Record"><select disabled={!!saved} value={draft.slot} onChange={e=>edit({slot:e.target.value as Grant['slot']})}>
     <option value="A">Record A</option><option value="B">Record B</option>
    </select></Field>
   </div>}
   {!saved&&capture&&event&&!rounds.find(round=>round.id===roundId)?.sealedAt&&<p className="muted">Saving locks the scoring format for this round.</p>}
   {ownPaper&&<p className="error" role="alert">Choose someone else to score this archer’s paper card.</p>}
   {mismatch&&<p className="error" role="alert">Create a new assignment for this scorer.</p>}
   {!saved&&event?.allowSelfScoring&&<p className="muted">For self-scoring, open the event and choose Preparation → Assignments.</p>}
   <Archers data={data} readOnly={self} eventId={draft.eventId} selected={draft.entryIds} change={entryIds=>edit({entryIds})}/>
  </fieldset>
  {(!ended||pending)&&<div className="row">
   <button className="btn primary" disabled={busy||!pending&&!ready}>Save access</button>
   {!ended&&extra}
  </div>}
  {children}
 </form>;
}
function NewAccess({data,vault,refresh,onOpen,...props}:AccessProps){
 const [expires]=useState(()=>new Date((Math.floor(Date.now()/60_000)+1440)*60_000).toISOString()),eventId=data.events[0]?.id??'';
 const draft=useNewDraft<AccessValue>(vault,newKey(data,'grants'),{userId:data.user.id,keeperId:'',eventId,entryIds:[],slot:'A',revoked:false,mode:'digital',actions:['score'],roundId:eventId,expires},id=>data.grants.some(row=>row.id===id));
 const action=useAction(refresh),created=data.grants.find(row=>row.id===draft.value.id);
 return <AccessFields {...props} data={data} value={draft.value} edit={draft.edit} busy={action.busy} stale={draft.stale} pending={draft.pending}
  submit={keeperName=>void action.run(()=>refreshAfterConflict(draft.send(({expires,...value})=>{
   const capture=isCapture(value.actions),original=capture&&(value.mode==='paper'||!value.actions.includes('score'));
   return {...value,expiresAt:exactTime(expires),roundId:value.roundId||(capture?value.eventId:undefined),keeperId:original?value.keeperId:value.userId,keeperName,mode:capture?value.mode:'digital',slot:capture?value.slot:'A'};
  },body=>saveItem('grants',body as unknown as Grant)),refresh),'Access saved.')}>
  {created&&draft.stale&&<AlreadySaved name={assignmentName(created,data,props.users)} noun="assignment" open={()=>{draft.discard();onOpen?.(created.id);}} again={draft.again}/>}
  <DraftState draft={{...draft,stale:false,dirty:draft.dirty&&!draft.stale}} action={action} what="This assignment" noun="assignment" rows={[]} mark/>
 </AccessFields>;
}
function EditAccess({data,vault,refresh,saved,onSaved,startNew,...props}:AccessProps&{saved:Grant;startNew:()=>void}){
 const version=versionOf(saved),draft=useCheckInDraft(vault,savedKey(data,'grants',saved.id),accessValue(saved),[version]),{value}=draft,action=useAction(refresh);
 const [confirm,setConfirm]=useState(false),ended=endedAccess(saved),members=props.users.length?props.users:[data.user];
 // Confirm against the saved assignment alone. Cancel returns to the untouched draft.
 if(confirm&&!ended)return <div className="stack" role="group" aria-label="Remove scoring access">
  <h3>Remove scoring access?</h3>
  <p>{assignmentName(saved,data,members)}</p>
  <p>{(saved.actions??['score']).map(task=>tasks[task]).join(' · ')}</p>
  <div className="row">
   <button type="button" className="btn" disabled={action.busy} autoFocus onClick={()=>setConfirm(false)}>Cancel</button>
   <button type="button" className="btn remove" disabled={action.busy} onClick={()=>{
    const removal=removeAccess(saved);
    if(removal)void action.run(async()=>{
     const {item}=await refreshAfterConflict(saveItem('grants',removal),refresh);
     // Nothing more can be changed here, so unfinished changes go too.
     onSaved?.(item);draft.discard();setConfirm(false);
    },'');
   }}>Confirm removal</button>
  </div>
  <Feedback action={action}/>
 </div>;
 const tasksOf=(actions:GrantAction[])=>(Object.keys(tasks) as GrantAction[]).filter(task=>actions.includes(task)).map(task=>tasks[task]).join('\n')||'None';
 return <AccessFields {...props} data={data} saved={saved} value={value} edit={draft.edit} busy={action.busy} stale={draft.stale} pending={draft.pending}
  submit={()=>void action.run(()=>refreshAfterConflict(draft.send(({expires,actions,entryIds},_version)=>{
   if(!saved.selfScoring)return {...saved,expiresAt:exactTime(expires),actions,entryIds,_version};
   const update=extendSelfScoring(saved,exactTime(expires),data.events.find(event=>event.id===saved.eventId));if(!update)throw Error('Self-scoring can’t be extended now.');
   return {...update,_version};
  },async body=>{const result=await saveItem('grants',body as unknown as Grant);onSaved?.(result.item);return result;},({item})=>({value:accessValue(item),version:item._version})),refresh),'Access saved.')}
  extra={<button type="button" className="btn remove" disabled={action.busy} onClick={()=>setConfirm(true)}>Remove access</button>}>
  <DraftState draft={draft} action={action} what="This assignment" noun="assignment" mark keep={ended?undefined:()=>draft.keep(value)} rows={[
   {label:'Status',now:ended??'Active',yours:value.revoked?'Access removed':'Active'},{label:'Tasks',now:tasksOf(saved.actions??['score']),yours:tasksOf(value.actions)},
   {label:'Archers',now:archerNames(data,saved.entryIds),yours:archerNames(data,value.entryIds)},{label:'Access ends',now:dateTime(saved.expiresAt),yours:dateTime(exactTime(value.expires))}]}/>
  <button type="button" className="btn" disabled={action.busy} onClick={startNew}>New assignment</button>
 </AccessFields>;
}
export function AccessForm({saved,startNew,...props}:AccessProps&{saved?:Grant;startNew:()=>void}){
 return saved?<EditAccess {...props} saved={saved} startNew={startNew}/>:<NewAccess {...props}/>;
}

export function AdminAssignments({data,vault,refresh,users,directory,kind}:Props){
 const [selected,setSelected]=useState(''),[received,setReceived]=useState<Item>();
 const group=kind==='groups',rows:Item[]=group?data.groups:data.grants,listed=rows.find(row=>row.id===selected);
 // A receipt can arrive before the refreshed site does.
 const saved=received?.id===selected&&versionOf(received)>versionOf(listed)?received:listed;
 const form={data,vault,refresh,onSaved:setReceived,onOpen:setSelected};
 return <section className="panel stack admin-assignments" aria-label={group?'Groups':'Scoring access'}>
  <h2>{group?'Groups':'Scoring access'}</h2>
  <Field label={group?'Group':'Assignment'}><select value={saved?.id??''} onChange={e=>setSelected(e.target.value)}>
   <option value="">{group?'New group':'New assignment'}{unsavedMark(vault,newKey(data,kind))}</option>
   {rows.map(row=><option key={row.id} value={row.id}>{assignmentName(row,data,users)}{unsavedMark(vault,savedKey(data,kind,row.id))}</option>)}
  </select></Field>
  {group?<GroupForm key={saved?.id??'new'} {...form} saved={saved as Group|undefined}/>:
   <AccessForm key={saved?.id??'new'} {...form} saved={saved as Grant|undefined} users={users} directory={directory} startNew={()=>setSelected('')}/>}
 </section>;
}
