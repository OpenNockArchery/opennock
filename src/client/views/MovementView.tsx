import {useEffect,useRef,useState} from 'react';
import {assignmentAt,capturedDivision,effectiveGroupEntries} from '../../domain/assignments';
import {actionGrants} from '../../domain/checkin';
import {roundIdOf} from '../../domain/types';
import type {Bootstrap,Entry,LaneVisit,Movement,Preset,Round} from '../../domain/types';
import {roundPreset,roundsForEvent} from '../../domain/rounds';
import {ApiFailure,post} from '../api';
import {useCoachingDraft,type CoachingCommandDraft} from '../coaching-drafts';
import {formDraftKey,storedForms} from '../form-drafts';
import type {Vault} from '../persistence';
import {DraftState,refreshAfterConflict} from './DraftState';
import {HoldNotice} from './HoldNotice';
import {dateTime,Field,id,useAction,type ViewProps} from './shared';

/** `follows`: the division was added after acceptance and is not part of this setup, so it keeps showing the entry's current one. */
type SetupDraft={entryId:string;expectedVisitId:string|null;bow:string;division:string;follows:boolean;distance:number;unit:'m'|'yd';face:string};
type Kind=Movement['kind'];
const kindNames:Record<Kind,string>={'entry-assignment':'Change group','group-move':'Change group lane','entry-setup':'Change shooting details'};
function membersAt(data:Bootstrap,eventId:string,roundId:string,groupId:string|null,end:number){
 const effective=effectiveGroupEntries(data,{eventId,roundId,groupId,end});
 return [...effective,...data.entries.filter(entry=>entry.eventId===eventId&&entry.groupId===groupId&&!data.laneVisits.some(visit=>visit.entryId===entry.id&&roundIdOf(visit)===roundId))];
}
function draftFor(data:Bootstrap,entry:Entry,roundId:string,end:number,preset:Preset):SetupDraft{
 const context=assignmentAt(data,{eventId:entry.eventId,roundId,entryId:entry.id,end});
 const visit=context.status==='resolved'?context.visit:undefined;
 // This is a new explicit declaration. Historical displays never use these current defaults.
 return {entryId:entry.id,expectedVisitId:visit?.id??null,bow:visit?.setup?.bow??entry.bow,division:visit?.setup?.division??entry.division,follows:!!entry.divisionAdded&&!visit?.setup?.division,distance:visit?.distance??entry.distance,unit:visit?.unit??entry.unit??preset.unit,face:visit?.face??entry.face??preset.face};
}
const rowDivision=(row:SetupDraft,entry:Entry)=>row.follows?entry.division:row.division;
function laneLabel(data:Bootstrap,laneId:string|null){return laneId?' · '+(data.lanes.find(lane=>lane.id===laneId)?.name??'Lane unknown'):'';}
function eventGroups(data:Bootstrap,eventId:string){
 return data.groups.filter(group=>group.eventId===eventId).sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true}));
}
function groupLabel(data:Bootstrap,groupId:string|null){
 return groupId?data.groups.find(group=>group.id===groupId)?.name??'Group unavailable':'No group';
}
function AssignmentHistory({data,history,ends}:{data:Bootstrap;history:LaneVisit[];ends:number}){
 if(!history.length)return <p className="muted">No assignments yet.</p>;
 const successors=new Map(data.laneVisits.filter(row=>row.previousVisitId).map(row=>[row.previousVisitId,row]));
 const entries=new Map(data.entries.map(row=>[row.id,row]));
 const reasons=new Map([
  ['Starting setup prepared before capture access.','Initial assignment'],
  ['Change archer assignment.','Group changed'],
  ['Move shooting group.','Group lane changed'],
  ['Update shooting setup.','Shooting details changed'],
 ]);
 return <ol aria-label="Assignment history" className="assignment-history">
  {history.map(visit=>{
   const successor=successors.get(visit.id);
   const last=Math.min(visit.lastEnd??ends,successor?successor.firstEnd-1:ends);
   const range=last<visit.firstEnd?'Replaced before scoring':last===visit.firstEnd?'End '+last:'Ends '+visit.firstEnd+'–'+last;
   const setup=visit.setup,entry=entries.get(visit.entryId);
   const reason=visit.reason?reasons.get(visit.reason)??visit.reason:'Initial assignment';
   return <li key={visit.id}>
    <div>
     <strong>{groupLabel(data,visit.groupId)}{laneLabel(data,visit.laneId)}</strong>
     <span>{range}{visit.laneId&&visit.kind==='visit'&&visit.sequence?' · Visit '+visit.sequence:''}</span>
    </div>
    <div>
     <strong>{entry?.name??'Archer'}{setup?.archerNumber?' · #'+setup.archerNumber:''}</strong>
     <span>{[setup?.bow,setup&&entry?capturedDivision(entry,setup.division):setup?.division,visit.distance+' '+visit.unit,visit.face].filter(Boolean).join(' · ')}</span>
    </div>
    <div>
     <span>{reason}</span>
     <span className="muted">{visit.actorId===data.user.id?'You':'Another member'} · {dateTime(visit.at)}</span>
    </div>
   </li>;
  })}
 </ol>;
}
// Recheck the same members and inherited lane at save time, including
// groups with no members yet. The server checks the assignment again.
function groupDestination(data:Bootstrap,eventId:string,roundId:string,groupId:string,end:number){
 const group=data.groups.find(item=>item.id===groupId&&item.eventId===eventId);
 if(!group)return null;
 const members=membersAt(data,eventId,roundId,groupId,end).map(member=>{
  const current=assignmentAt(data,{eventId,roundId,entryId:member.id,end});
  const visit=current.status==='resolved'?current.visit:undefined;
  return {id:member.id,visit:visit?.id,laneId:visit?visit.laneId:group.laneId};
 }).sort((a,b)=>a.id.localeCompare(b.id));
 return {
  laneId:members.length?members[0].laneId:group.laneId,
  ambiguous:new Set(members.map(member=>member.laneId)).size>1,
  signature:JSON.stringify([groupId,group.laneId,members])
 };
}
type Destination=NonNullable<ReturnType<typeof groupDestination>>;
/** `from` holds the shooting details this change began with. */
interface MovementDraft extends CoachingCommandDraft {rows:SetupDraft[];from:SetupDraft[];destination:string;snapshot:Pick<Destination,'laneId'|'signature'>|null;laneChoice:string}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
/** Carry over only what the person changed. Everything else follows the current assignment. */
function carried(now:SetupDraft,from:SetupDraft|undefined,yours:SetupDraft|undefined):SetupDraft{
 if(!from||!yours)return now;
 const changed=(...fields:(keyof SetupDraft)[])=>fields.some(field=>from[field]!==yours[field]);
 return {...now,...(changed('bow')?{bow:yours.bow}:{}),...(changed('division','follows')?{division:yours.division,follows:yours.follows}:{}),
  ...(changed('distance','unit')?{distance:yours.distance,unit:yours.unit}:{}),...(changed('face')?{face:yours.face}:{})};
}
const movementKey=(data:Bootstrap,eventId:string,roundId:string,kind:Kind,target:string,firstEnd:number)=>formDraftKey(data,'movement',eventId,roundId,kind,target,String(firstEnd));
function MovementForm({data,vault,refresh,eventId,round,preset,kind,firstEnd,groupId,entry,affected,draftKey}:{data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;eventId:string;round:Round;preset:Preset;kind:Kind;firstEnd:number;groupId:string;entry?:Entry;affected:Entry[];draftKey:string}){
 const placeOf=(row:Entry)=>{const at=assignmentAt(data,{eventId,roundId:round.id,entryId:row.id,end:firstEnd}),visit=at.status==='resolved'?at.visit:undefined;return {groupId:visit?visit.groupId:row.groupId,laneId:visit?visit.laneId:row.groupId?data.groups.find(group=>group.id===row.groupId)?.laneId??null:row.laneId};};
 const currentRows=affected.map(row=>draftFor(data,row,round.id,firstEnd,preset)),blank={rows:currentRows,from:currentRows,destination:'',snapshot:null,laneChoice:''};
 const {controller,value:stored,error}=useCoachingDraft<MovementDraft>(vault,draftKey,()=>({commandId:id(),...blank}));
 const dirty=!controller.unedited(),pending=!!stored.submitted&&!stored.rejection,value:MovementDraft=dirty?stored:{...stored,...blank},{rows,destination,snapshot:destinationSnapshot,laneChoice}=value;
 const [warnings,setWarnings]=useState<string[]>([]),shown=useRef(true),action=useAction(refresh);
 useEffect(()=>{shown.current=true;return ()=>{shown.current=false;};},[]);
 const {groupId:currentGroup,laneId:currentLane}=entry?placeOf(entry):{groupId:null,laneId:null};
 const current=entry?assignmentAt(data,{eventId,roundId:round.id,entryId:entry.id,end:firstEnd}):undefined;
 const destinationGroup=kind==='group-move'?groupId:kind==='entry-setup'?currentGroup:destination&&!destination.startsWith('__')?destination:null;
 const target=kind==='entry-assignment'&&destinationGroup?groupDestination(data,eventId,round.id,destinationGroup,firstEnd):null;
 const destinationChanged=kind==='entry-assignment'&&!!destinationGroup&&(!target||!destinationSnapshot||destinationSnapshot.signature!==target.signature);
 // This page has to have seen the assignments a change starts from. A returning
 // draft, or one overtaken by another change, is reviewed before it can be applied.
 const assignments=JSON.stringify(affected.map((row,index)=>[currentRows[index],placeOf(row)])),[checked,setChecked]=useState<string|null>(null);
 const review=dirty&&!pending&&(checked!==assignments||destinationChanged);
 function edit(patch:Partial<MovementDraft>){
  if(!dirty)setChecked(assignments);
  const next={commandId:id(),rows,from:value.from,destination,snapshot:destinationSnapshot,laneChoice,...patch};
  const finished=!stored.submitted&&!next.destination&&!next.laneChoice&&same(next.rows,currentRows);
  void (finished?controller.discard({...next,...blank},{...stored,...next}):controller.persist(next)).catch(()=>{});
 }
 const discard=()=>{void controller.discard({commandId:id(),...blank}).catch(()=>{});};
 const chooseDestination=(value:string)=>edit({destination:value,laneChoice:'',snapshot:value&&!value.startsWith('__')?groupDestination(data,eventId,round.id,value,firstEnd):null});
 const keptRows=currentRows.map(now=>carried(now,value.from.find(row=>row.entryId===now.entryId),rows.find(row=>row.entryId===now.entryId)));
 // A destination that no longer exists has to be chosen again.
 const keptDestination=destinationGroup&&kind==='entry-assignment'&&!target?'':destination,keptLane=data.lanes.some(lane=>lane.id===laneChoice)||laneChoice==='__none'?laneChoice:'';
 function keep(){setChecked(assignments);void controller.persist({commandId:id(),rows:keptRows,from:currentRows,destination:keptDestination,snapshot:keptDestination?target:null,laneChoice:keptLane}).catch(()=>{});}
 const nextLane=kind==='entry-setup'?currentLane:kind==='entry-assignment'&&destinationGroup?((review?target:destinationSnapshot)?.laneId??null):laneChoice==='__none'||destination==='__unassigned'?null:laneChoice||null;
 const destinationChosen=kind==='entry-setup'||(kind==='group-move'?!!laneChoice:!!destination&&(destination!=='__individual'||!!laneChoice));
 const unchanged=kind==='entry-assignment'&&current?.status==='resolved'&&currentGroup===destinationGroup&&currentLane===nextLane;
 const ambiguous=affected.some(row=>assignmentAt(data,{eventId,roundId:round.id,entryId:row.id,end:firstEnd}).status==='ambiguous')||!!target?.ambiguous;
 // The server also keeps bow, division, distance and target face for organizers.
 const editsSetup=data.user.roles.includes('admin');
 const allowed=affected.length>0&&affected.every(row=>data.user.roles.includes('admin')||actionGrants(data.user,row,data.grants,'assign-lane').some(grant=>!grant.roundId||grant.roundId===round.id));
 const blocked=['closed','published'].includes(data.events.find(event=>event.id===eventId)?.status??'')||round.status==='closed';
 const editRow=(entryId:string,values:Partial<SetupDraft>)=>edit({rows:rows.map(row=>row.entryId===entryId?{...row,...values}:row)});
 const locked=action.busy||review||blocked||!allowed,saveDisabled=action.busy||!pending&&(locked||ambiguous||!destinationChosen||unchanged);
 async function save(){
  const body={id:id(),eventId,roundId:round.id,kind,firstEnd,groupId:destinationGroup,...(kind==='group-move'?{}:{entryId:entry!.id}),laneId:nextLane,reason:kind==='group-move'?'Move shooting group.':kind==='entry-assignment'?'Change archer assignment.':'Update shooting setup.',entries:rows.map(({follows,...row})=>follows?{...row,division:''}:row)};
  controller.resetUnedited(()=>({commandId:id(),...blank}));
  try{
   const response=await refreshAfterConflict(controller.send(()=>body,request=>post<{movement:Movement;visits:LaneVisit[];warnings?:string[]}>('/api/movements',request),()=>({commandId:id(),...blank})),refresh);
   if(shown.current)setWarnings(response.warnings??response.movement.warnings??[]);
  }catch(cause){if(cause instanceof ApiFailure&&[400,403,409].includes(cause.status))setChecked(null);throw cause;}
 }
 const nameOf=(entryId:string)=>{const item=data.entries.find(entry=>entry.id===entryId);return item?`${item.name} (${item.bow})`:'Archer no longer here';};
 const place=(groupId:string|null,laneId:string|null)=>groupLabel(data,groupId)+laneLabel(data,laneId),before=value.from.map(row=>nameOf(row.entryId)).join('\n'),after=currentRows.map(row=>nameOf(row.entryId)).join('\n');
 const laneName=(laneId:string|null)=>laneId?data.lanes.find(lane=>lane.id===laneId)?.name??'Lane unknown':'No lane',groupLanes=[...new Set(affected.map(row=>laneName(placeOf(row).laneId)))].join(', ')||laneName(data.groups.find(group=>group.id===groupId)?.laneId??null);
 const setup=(row:SetupDraft)=>{const item=data.entries.find(entry=>entry.id===row.entryId);return {Bow:row.bow,Division:item?rowDivision(row,item):row.division,Distance:row.distance+' '+row.unit,Face:row.face};};
 const rowsToReview=!review?[]:[
  ...(kind==='entry-assignment'?[{label:'Assignment',now:place(currentGroup,currentLane),yours:!keptDestination?'Choose again':destination==='__individual'&&!keptLane?'Choose a lane':destination==='__unassigned'?'No group':place(destinationGroup,nextLane)}]:[]),
  ...(kind==='group-move'?[{label:'Lane',now:groupLanes,yours:keptLane?laneName(nextLane):'Choose a lane'},...(before===after?[]:[{label:'Archers',now:after,yours:before}])]:[]),
  ...currentRows.flatMap((now,index)=>{const mine=setup(keptRows[index]);return Object.entries(setup(now)).filter(([label,text])=>mine[label as keyof typeof mine]!==text).map(([label,text])=>({label:label+(currentRows.length>1?' for '+nameOf(now.entryId):''),now:text,yours:mine[label as keyof typeof mine]}));}),
 ];
 return <form className="stack" aria-label="Assignment change" onChange={()=>action.setMessage('')} onSubmit={event=>{event.preventDefault();if(!saveDisabled)void action.run(save,'Assignment saved.');}}>
  {review&&<div className="notice stack draft-compare" role="group" aria-label="Review this change">
   <p>{checked===null?'You haven’t saved this change. Check it against the current assignments first.':'The assignments changed. Your change is not saved.'}</p>
   {rowsToReview.length>0&&<table><thead><tr><td/><th scope="col">Saved now</th><th scope="col">Yours</th></tr></thead><tbody>{rowsToReview.map(row=><tr key={row.label}><th scope="row">{row.label}</th><td>{row.now}</td><td>{row.yours}</td></tr>)}</tbody></table>}
   <div className="row"><button className="btn" type="button" disabled={action.busy} onClick={keep}>Keep my change</button><button className="btn" type="button" disabled={action.busy} onClick={discard}>Reload assignments</button></div>
  </div>}
  {kind==='entry-assignment'&&<>
   <p>Current assignment <strong>{groupLabel(data,currentGroup)}{laneLabel(data,currentLane)}</strong></p>
   <Field label="New group">
    <select required disabled={locked} value={destination} onChange={event=>chooseDestination(event.target.value)}>
     <option value="">Choose a group</option>
     {eventGroups(data,eventId).map(group=><option key={group.id} value={group.id}>{group.name}</option>)}
     <option value="__unassigned">No group</option>
     {data.lanes.length>0&&<option value="__individual">Individual lane</option>}
    </select>
   </Field>
   {destinationGroup&&nextLane&&<p>Group lane <strong>{data.lanes.find(lane=>lane.id===nextLane)?.name??'Unknown'}</strong></p>}
   {unchanged&&destinationChosen&&<p role="status">This is the current assignment.</p>}
  </>}
  {(kind==='group-move'||kind==='entry-assignment'&&destination==='__individual')&&<Field label="Destination lane">
   <select required disabled={locked} value={laneChoice} onChange={event=>edit({laneChoice:event.target.value})}>
    <option value="">Choose a lane</option>
    {kind==='group-move'&&<option value="__none">No lane</option>}
    {data.lanes.map(lane=><option value={lane.id} key={lane.id}>{lane.name}</option>)}
   </select>
  </Field>}
  {kind!=='entry-assignment'&&<>
  <h3>{editsSetup?'Shooting details':'Archers'}</h3>
  {!rows.length&&<p className="notice">This group has no archers for end {firstEnd}.</p>}
  {rows.map(row=>{const item=data.entries.find(value=>value.id===row.entryId);if(!item)return null;const assignment=assignmentAt(data,{eventId,roundId:round.id,entryId:row.entryId,end:firstEnd});const prior=assignment.status==='resolved'?assignment.visit:undefined;return <fieldset key={row.entryId} disabled={locked}><legend>{item.name} · #{item.archerNumber} · {item.bow}</legend>{item.checkIn?.needsReview&&<p className="notice">Equipment or classification needs review before this entry can be marked ready.</p>}{(row.bow!==(prior?.setup?.bow??item.bow)||rowDivision(row,item)!==(prior?.setup?capturedDivision(item,prior.setup.division):item.division)||row.distance!==(prior?.distance??item.distance)||row.unit!==(prior?.unit??item.unit??preset.unit)||row.face!==(prior?.face??item.face??preset.face))&&<p className="notice">Check the equipment again after this change.</p>}<p>Current at end {firstEnd}: {groupLabel(data,prior?prior.groupId:item.groupId)}{laneLabel(data,prior?prior.laneId:(item.groupId?data.groups.find(group=>group.id===item.groupId)?.laneId:item.laneId)??null)}</p>{editsSetup&&<div className="grid"><Field label={`Bow for ${item.name} (${item.bow})`}><input required value={row.bow} onChange={event=>editRow(row.entryId,{bow:event.target.value})}/></Field><Field label={`Division for ${item.name} (${item.bow})`}><input value={rowDivision(row,item)} onChange={event=>editRow(row.entryId,{division:event.target.value,follows:false})}/></Field><Field label={`Distance for ${item.name} (${item.bow})`}><input required type="number" min={0.01} step="any" value={row.distance} onChange={event=>editRow(row.entryId,{distance:Number(event.target.value)})}/></Field><Field label={`Unit for ${item.name} (${item.bow})`}><select value={row.unit} onChange={event=>editRow(row.entryId,{unit:event.target.value as 'm'|'yd'})}><option value="m">Metres</option><option value="yd">Yards</option></select></Field><Field label={`Target face for ${item.name} (${item.bow})`}><input required value={row.face} onChange={event=>editRow(row.entryId,{face:event.target.value})}/></Field></div>}</fieldset>;})}
  </>}
  {ambiguous&&<p className="notice">Ask the organizer to resolve the conflicting assignments for this end.</p>}
  {!allowed&&rows.length>0&&<p className="notice">You need permission to change these assignments.</p>}{blocked&&<p className="notice">Reopen the round for review before changing its assignments.</p>}
  <button className="btn primary" disabled={saveDisabled}>{action.busy?'Saving…':'Save assignment'}</button><DraftState draft={{versions:[],dirty:dirty&&!review,stale:false,pending,error,rejection:stored.rejection,discard}} action={action} what="This assignment" noun="assignment" rows={[]} mark/>{warnings.map(warning=><p className="notice" key={warning}>{warning}</p>)}
 </form>;
}
export function MovementView({data,vault,refresh,initialGroupId,initialEntryId}:ViewProps&{vault:Vault;initialGroupId?:string;initialEntryId?:string}){
 const initialGroup=data.groups.find(group=>group.id===initialGroupId),initialEntry=data.entries.find(entry=>entry.id===initialEntryId);
 const [eventId,setEventId]=useState(initialGroup?.eventId??initialEntry?.eventId??data.events[0]?.id??''),[roundId,setRoundId]=useState(''),[requestedKind,setKind]=useState<Kind>(initialGroup&&!initialEntry&&data.lanes.length?'group-move':'entry-assignment'),[groupId,setGroupId]=useState(initialGroupId??''),[entryId,setEntryId]=useState(initialEntryId??''),[firstEnd,setFirstEnd]=useState(1);
 const event=data.events.find(value=>value.id===eventId),rounds=event?roundsForEvent(data,event):[],round=rounds.find(value=>value.id===roundId)??rounds[0],preset=round?roundPreset(data,round):undefined;
 const groups=eventGroups(data,eventId),group=groups.find(value=>value.id===groupId)??groups[0],entries=data.entries.filter(entry=>entry.eventId===eventId),entry=entries.find(value=>value.id===entryId)??entries[0];
 const canMoveGroup=groups.length>0&&data.lanes.length>0,editsSetup=data.user.roles.includes('admin');
 const kind=requestedKind==='group-move'&&!canMoveGroup||requestedKind==='entry-setup'&&!editsSetup?'entry-assignment':requestedKind;
 const affected=round?(kind==='group-move'&&group?membersAt(data,eventId,round.id,group.id,firstEnd):kind!=='group-move'&&entry?[entry]:[]):[];
 const history=data.laneVisits.filter(visit=>visit.eventId===eventId&&roundIdOf(visit)===round?.id&&(kind==='group-move'?visit.groupId===group?.id:visit.entryId===entry?.id)).sort((a,b)=>a.firstEnd-b.firstEnd||(a.sequence??0)-(b.sequence??0));
 const byGroup=kind==='group-move',draftKey=movementKey(data,eventId,round?.id??'',kind,(byGroup?group?.id:entry?.id)??'',firstEnd);
 const unfinished=storedForms(data,vault.snapshot().drafts,'movement').filter(({key})=>key!==draftKey).map(({key,record})=>{
  const [eventId,roundId,kind,target,end]=record as [string,string,Kind,string,string],event=data.events.find(value=>value.id===eventId),round=event&&roundsForEvent(data,event).find(value=>value.id===roundId),preset=round&&roundPreset(data,round);
  const moved=kind==='group-move'?data.lanes.length>0&&data.groups.find(value=>value.id===target&&value.eventId===eventId):data.entries.find(value=>value.id===target&&value.eventId===eventId);
  const open=event&&round&&preset&&Number(end)<=preset.ends&&moved&&(kind!=='entry-setup'||editsSetup)?()=>{setEventId(eventId);setRoundId(roundId);setKind(kind);if(kind==='group-move')setGroupId(target);else setEntryId(target);setFirstEnd(Number(end));}:undefined;
  return {key,open,text:[moved?moved.name:'No longer available',event?.name,kindNames[kind],'from end '+end].filter(Boolean).join(' · ')};
 });
 return <section className="panel stack movement-editor" aria-label="Groups and lanes">
  <h2>Groups &amp; lanes</h2>
  <HoldNotice hold={data.events.find(event=>event.id===eventId)?.hold}/>
  {unfinished.length>0&&<section className="notice stack" aria-label="Unsaved changes"><p>Changes you haven’t saved</p>{unfinished.map(({key,open,text})=><div className="row" key={key}><span>{text}</span>{open?<button type="button" className="btn" aria-label={'Open '+text} onClick={open}>Open</button>:<button type="button" className="btn" aria-label={'Discard '+text} onClick={()=>void vault.saveDraft(key,undefined).catch(()=>{})}>Discard</button>}</div>)}</section>}
  {data.events.length>0?<div className="grid">
   <Field label="Event">
    <select value={eventId} onChange={event=>{
     setEventId(event.target.value);setRoundId('');setGroupId('');setEntryId('');setFirstEnd(1);setKind('entry-assignment');
    }}>{data.events.map(event=><option value={event.id} key={event.id}>{event.name}</option>)}</select>
   </Field>
   {round&&rounds.length>1&&<Field label="Round">
    <select value={round.id} onChange={event=>{setRoundId(event.target.value);setFirstEnd(1);}}>
     {rounds.map(round=><option value={round.id} key={round.id}>{round.name}</option>)}
    </select>
   </Field>}
  </div>:<p>No events yet.</p>}
  {event&&(!round||!preset)&&<p>Set up a round to assign groups.</p>}
  {round&&preset&&(!entries.length?<p>Add an archer to this event to get started.</p>:<>
  <div className="grid">
   <Field label="Action">
    <select value={kind} onChange={event=>setKind(event.target.value as Kind)}>
     <option value="entry-assignment">{kindNames['entry-assignment']}</option>
     {canMoveGroup&&<option value="group-move">{kindNames['group-move']}</option>}
     {editsSetup&&<option value="entry-setup">{kindNames['entry-setup']}</option>}
    </select>
   </Field>
   {byGroup?<Field label="Group">
    <select value={group?.id??''} onChange={event=>setGroupId(event.target.value)}>
     {groups.map(group=><option value={group.id} key={group.id}>{group.name}</option>)}
    </select>
   </Field>:<Field label="Archer">
    <select value={entry?.id??''} onChange={event=>setEntryId(event.target.value)}>
     {entries.map(entry=><option value={entry.id} key={entry.id}>{entry.name} · #{entry.archerNumber} · {entry.bow}</option>)}
    </select>
   </Field>}
   <Field label="From end">
    <select value={firstEnd} onChange={event=>setFirstEnd(Number(event.target.value))}>
     {Array.from({length:preset.ends},(_,index)=><option value={index+1} key={index+1}>{index+1}</option>)}
    </select>
   </Field>
  </div>
  <MovementForm key={draftKey} draftKey={draftKey} data={data} vault={vault} refresh={refresh} eventId={eventId} round={round} preset={preset} kind={kind} firstEnd={firstEnd} groupId={group?.id??''} entry={byGroup?undefined:entry} affected={affected}/>
  <h3>Assignment history</h3>
  {(data.movements??[]).filter(movement=>history.some(visit=>visit.movementId===movement.id)).flatMap(movement=>movement.warnings.map(warning=><p className="notice" key={movement.id+warning}>Recorded at end {movement.firstEnd}: {warning}</p>))}
  <AssignmentHistory data={data} history={history} ends={preset.ends}/>
  </>)}
 </section>;
}
