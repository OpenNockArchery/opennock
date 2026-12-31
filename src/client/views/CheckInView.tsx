import {memo,useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {ArrowLeft,ClipboardCheck} from 'lucide-react';
import {bowChoices} from '../../domain/bows';
import type {Arrival,Bootstrap,Entry,Event} from '../../domain/types';
import {actionGrants,canCheckIn,checkInArchers,checkInCounts,checkInStatus,equipmentProblems,startingLane,type ArcherCheckIn,type ArcherEntries,type EquipmentInput} from '../../domain/checkin';
import {api,post} from '../api';
import {checkInDraftKey,useCheckInDraft,storedCheckIns} from '../check-in-drafts';
import type {Vault} from '../persistence';
import {MovementView} from './MovementView';
import {DraftState,refreshAfterConflict} from './DraftState';
import {HoldNotice} from './HoldNotice';
import {Field,useAction,type ViewProps} from './shared';
import './EventEmpty.css';
import './CheckIn.css';

const collator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
function versionOf(value:unknown){return typeof value==='object'&&value!==null&&'_version' in value?Number(value._version):0;}
export function checkTime(value:string,now=new Date()){
  const date=new Date(value),time=date.toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});
  return date.toDateString()===now.toDateString()?time:date.toLocaleDateString(undefined,{day:'numeric',month:'short'})+', '+time;
}
const statusLabels:Record<ArcherCheckIn,string>={
  'not-arrived':'Not arrived',arrived:'Arrived',attention:'Equipment needs attention',ready:'Ready',inactive:'Not shooting',
};

const yesNo=(value:boolean)=>value?'Yes':'No';

/** Keep an archer's forms mounted while they hold work, even when another
 * archer is open. A failed save keeps its message as well as its values. */
type Hold=(form:string,state:'unsaved'|'open'|null)=>void;
function useHold(hold:Hold,form:string,state:'unsaved'|'open'|null){
  useEffect(()=>{hold(form,state);},[hold,form,state]);
  useEffect(()=>()=>hold(form,null),[hold,form]);
}
const holding=(dirty:boolean,action:ReturnType<typeof useAction>)=>dirty?'unsaved':action.busy||action.error?'open':null;

type Checker=(actorId:string)=>string|undefined;
function Checked({by,at,checker}:{by:string;at:string;checker:Checker}){
  const name=checker(by);
  return <p className="muted">{name?'Checked by '+name:'Checked'} · {checkTime(at)}</p>;
}
function ArrivalForm({eventId,archerId,arrival,allowed,data,vault,refresh,hold,checker}:{
  eventId:string;archerId:string;arrival?:Arrival;allowed:boolean;data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;hold:Hold;checker:Checker;
}){
  const current={arrived:arrival?.arrived??false,notes:arrival?.notes??''};
  const draft=useCheckInDraft(vault,checkInDraftKey(data,eventId,archerId,'arrival'),current,[versionOf(arrival)]);
  const action=useAction(refresh),{value,stale}=draft,disabled=!allowed||action.busy||stale;
  useHold(hold,'arrival',holding(draft.dirty,action));
  return <form className="stack" onSubmit={event=>{
    event.preventDefault();
    void action.run(()=>refreshAfterConflict(draft.send((value,expectedVersion)=>({eventId,archerId,...value,expectedVersion}),
      body=>post<{arrival:Arrival&{_version:number}}>('/api/arrivals',body),
      ({arrival:saved})=>({value:{arrived:saved.arrived,notes:saved.notes},version:saved._version})),refresh),'Arrival saved.');
  }}>
    <h3>Arrival</h3>
    <label className="check-label"><input type="checkbox" checked={value.arrived} disabled={disabled} onChange={event=>draft.edit({arrived:event.target.checked})}/>Arrived</label>
    <Field label="Arrival notes"><input value={value.notes} maxLength={2000} disabled={disabled} onChange={event=>draft.edit({notes:event.target.value})}/></Field>
    {arrival&&<Checked by={arrival.actorId} at={arrival.at} checker={checker}/>}
    {allowed?<button className="btn" disabled={action.busy||stale}>Save arrival</button>:<p className="muted">A check-in assignment is required to update arrival.</p>}
    <DraftState draft={draft} action={action} what="Arrival" noun="arrival" keep={allowed?()=>draft.keep(value):undefined} rows={[
      {label:'Arrived',now:yesNo(current.arrived),yours:yesNo(value.arrived)},{label:'Notes',now:current.notes,yours:value.notes}]}/>
  </form>;
}
function LaneAssignment({entry,available,data,vault,refresh,hold}:{entry:Entry;available:boolean;data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;hold:Hold}){
  const current={laneId:entry.laneId??''};
  const draft=useCheckInDraft(vault,checkInDraftKey(data,entry.eventId,entry.archerId,'lane:'+entry.id),current,[versionOf(entry)]);
  const action=useAction(refresh),disabled=action.busy||draft.stale,name=(id:string)=>id?data.lanes.find(lane=>lane.id===id)?.name??'Lane unavailable':'Unassigned';
  useHold(hold,'lane:'+entry.id,holding(draft.dirty,action));
  if(!available)return draft.dirty?<div className="notice stack">
    <p>The starting lane can’t be set here now. Your choice of {name(draft.value.laneId)} is not saved.</p>
    <div className="row"><button type="button" className="btn" onClick={draft.discard}>Discard starting lane changes</button></div>
    {draft.error&&<p className="error" role="alert">{draft.error}</p>}
  </div>:null;
  return <form className="stack" onSubmit={event=>{
    event.preventDefault();
    void action.run(()=>refreshAfterConflict(draft.send((value,expectedVersion)=>({entryId:entry.id,expectedVersion,laneId:value.laneId||null,reason:'Assign starting lane.'}),
      body=>post<{entry:Entry&{_version:number}}>('/api/starting-lane',body),
      ({entry:saved})=>({value:{laneId:saved.laneId??''},version:saved._version})),refresh),'Starting lane received.');
  }}>
    <Field label="Individual starting lane"><select value={draft.value.laneId} disabled={disabled} onChange={event=>draft.edit({laneId:event.target.value})}>
      <option value="">Unassigned</option>
      {data.lanes.map(lane=><option key={lane.id} value={lane.id}>{lane.name} · {lane.distance} {lane.unit}</option>)}
    </select></Field>
    <button className="btn" disabled={disabled}>Save starting lane</button>
    <DraftState draft={draft} action={action} what="This entry" noun="starting lane" keep={()=>draft.keep(draft.value)} rows={[{label:'Starting lane',now:name(current.laneId),yours:name(draft.value.laneId)}]}/>
  </form>;
}
function initialEquipment(entry:Entry,event:Event):EquipmentInput{
  return {bow:entry.checkIn?.bow??entry.bow,arrowsBrought:entry.checkIn?.arrowsBrought??0,ready:entry.checkIn?.ready??false,notes:entry.checkIn?.notes??'',
    checks:Object.fromEntries((event.checkIn?.checklist??[]).map(check=>[check.id,entry.checkIn?.checks?.[check.id]??false]))};
}
/** Warnings from the latest move of this entry. They stay visible beside the
 * original event check because saving that check does not resolve them. */
function setupWarnings(data:Bootstrap,entryId:string){
  const followed=new Set(data.laneVisits.map(visit=>visit.previousVisitId));
  const latest=new Set(data.laneVisits.filter(visit=>visit.entryId===entryId&&visit.movementId&&!followed.has(visit.id)).map(visit=>visit.movementId));
  return [...new Set((data.movements??[]).filter(movement=>latest.has(movement.id)).flatMap(movement=>movement.warnings.filter(warning=>/equipment|readiness|setup/i.test(warning))))];
}
function EquipmentForm({entry,event,arrival,data,vault,refresh,hold,checker}:{
  entry:Entry;event:Event;arrival?:Arrival;data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;hold:Hold;checker:Checker;
}){
  const current=initialEquipment(entry,event);
  const draft=useCheckInDraft(vault,checkInDraftKey(data,event.id,entry.archerId,'equipment:'+entry.id),current,[versionOf(entry),versionOf(event)],
    // A ready answer is about this bow, division and checklist.
    [entry.bow,entry.division,entry.checkIn?.needsReview??false,event.checkIn?.checklist??[]]);
  const [movement,setMovement]=useState<'group'|'entry'|null>(null);
  const action=useAction(refresh),allowed=canCheckIn(data.user,entry,data.grants);
  const canAssign=data.user.roles.includes('admin')||actionGrants(data.user,entry,data.grants,'assign-lane').length>0;
  const {value,stale,edit}=draft,status=checkInStatus(entry,event,arrival),lane=startingLane(entry,data.groups,data.lanes),problems=equipmentProblems(entry,event,value);
  const prepared=data.grants.some(grant=>grant.entryIds.includes(entry.id)&&(grant.actions??['score']).some(action=>action==='score'||action==='correct'))||
    data.laneVisits.some(visit=>visit.entryId===entry.id&&!!visit.movementId)||data.scores.some(score=>score.entryId===entry.id);
  const warnings=setupWarnings(data,entry.id);
  useHold(hold,'equipment:'+entry.id,holding(draft.dirty,action));
  useHold(hold,'movement:'+entry.id,movement?'open':null);
  return <section className="panel stack">
    <h3>{entry.bow} · #{entry.archerNumber}</h3>
    <div className="check-in-facts"><p className="muted">{[entry.division,entry.status].filter(Boolean).join(' · ')}</p>
    <p>{lane.group?.name??(entry.groupId?'Group unavailable':'No group')}{lane.lane&&<> · {lane.inherited?'Group lane':'Starting lane'} <strong>{lane.lane.name}</strong></>}</p></div>
    <LaneAssignment entry={entry} available={!lane.inherited&&canAssign&&!prepared&&(data.lanes.length>0||!!entry.laneId)} data={data} vault={vault} refresh={refresh} hold={hold}/>
    {canAssign&&<div className="row">
      {lane.group&&data.lanes.length>0&&<button className="btn" type="button" onClick={()=>setMovement('group')}>Change group lane</button>}
      <button className="btn" type="button" onClick={()=>setMovement('entry')}>Change assignment</button>
    </div>}
    {movement&&<div className="stack">
      <button className="btn" type="button" onClick={()=>setMovement(null)}>Close assignments</button>
      <MovementView key={movement} vault={vault} data={data} refresh={refresh} {...(movement==='group'?{initialGroupId:entry.groupId??undefined}:{initialEntryId:entry.id})}/>
    </div>}
    {warnings.map(warning=><p className="notice" key={warning}>{warning} The check below describes this entry’s original event equipment.</p>)}
    <div className="check-in-facts"><p role="status">{status.needsReview?'Classification or equipment needs review':status.equipmentReady?(warnings.length?'Original entry equipment ready · changed shooting setup needs review':'Equipment ready'):'Equipment needs attention'}{status.required&&!status.arrived?' · Arrival pending':''}</p>
    {entry.checkIn&&<Checked by={entry.checkIn.actorId} at={entry.checkIn.at} checker={checker}/>}</div>
    <form className="stack" onSubmit={submit=>{
      submit.preventDefault();
      void action.run(()=>refreshAfterConflict(draft.send((value,expectedVersion)=>({entryId:entry.id,expectedVersion,...value}),
        body=>post<{entry:Entry&{_version:number}}>('/api/check-in',body),
        ({entry:saved})=>({value:initialEquipment(saved,event),version:saved._version})),refresh),'Entry equipment check received.');
    }}>
      <fieldset className="stack" disabled={!allowed||action.busy||stale}><legend>Entry equipment check</legend>
        <div className="grid">
          <Field label="Bow brought for this entry"><select required value={value.bow} onChange={event=>edit({bow:event.target.value})}>
            <option value="">Choose a bow</option>
            {[...new Set([...bowChoices,entry.bow])].map(bow=><option key={bow} value={bow}>{bow}</option>)}
          </select></Field>
          <Field label="Arrows brought"><input type="number" min={0} max={1000} step={1} value={value.arrowsBrought} onChange={event=>edit({arrowsBrought:Number(event.target.value)})}/></Field>
        </div>
        <div>
          {(event.checkIn?.checklist??[]).map(check=><label className="check-label" key={check.id}><input type="checkbox" checked={value.checks[check.id]??false} onChange={event=>edit({checks:{...value.checks,[check.id]:event.target.checked}})}/>{check.label}{check.required?' (required for ready)':''}</label>)}
          <label className="check-label"><input type="checkbox" checked={value.ready} onChange={event=>edit({ready:event.target.checked})}/>Equipment ready</label>
        </div>
        <Field label="Equipment notes"><textarea maxLength={2000} value={value.notes} onChange={event=>edit({notes:event.target.value})}/></Field>
      </fieldset>
      {!stale&&problems.map(problem=><p className="notice" key={problem}>{problem}</p>)}
      {allowed?<button className="btn primary" disabled={action.busy||stale||!draft.pending&&problems.length>0}>Save equipment check</button>:<p className="muted">A check-in assignment is required to update this entry.</p>}
      <DraftState draft={draft} action={action} what="This entry or its checks" noun="equipment check" note={status.needsReview?`This entry is now ${[entry.bow,entry.division].filter(Boolean).join(' · ')} and needs another equipment check.`:undefined} rows={[
        {label:'Bow',now:current.bow,yours:value.bow},{label:'Arrows',now:String(current.arrowsBrought),yours:String(value.arrowsBrought)},
        ...(event.checkIn?.checklist??[]).map(check=>({label:check.label,now:yesNo(current.checks[check.id]),yours:yesNo(value.checks[check.id]??false)})),
        {label:'Ready',now:yesNo(current.ready),yours:yesNo(value.ready)},{label:'Notes',now:current.notes,yours:value.notes}]}
        // The event may have a different checklist now.
        keep={allowed?()=>draft.keep({...value,checks:Object.fromEntries(Object.keys(current.checks).map(id=>[id,value.checks[id]??false]))}):undefined}/>
      <p className="hint">These are the event’s own checks, not formal equipment certification.</p>
    </form>
  </section>;
}
function ArcherDetail({id,row,name,event,data,vault,refresh,hidden,visit,unsaved,onHold,onBack,checker}:{
  id:string;row:ArcherEntries;name:string;event:Event;data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;hidden:boolean;visit:number;unsaved:boolean;
  onHold:(id:string,form:string,state:'unsaved'|'open'|null)=>void;onBack:()=>void;checker:Checker;
}){
  const hold=useCallback<Hold>((form,state)=>onHold(id,form,state),[onHold,id]);
  const heading=useRef<HTMLHeadingElement>(null),back=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    if(hidden)return;
    // The back row only shows when the detail has replaced the list.
    (back.current?.offsetParent?back.current:heading.current)?.scrollIntoView({block:back.current?.offsetParent?'start':'nearest'});
    heading.current?.focus({preventScroll:true});
  },[hidden,visit]);
  return <article className="panel stack check-in-detail" hidden={hidden}>
    <div className="check-in-back" ref={back}><button type="button" className="btn" onClick={onBack}><ArrowLeft size={17} aria-hidden="true"/>All archers</button><span>{event.name}</span></div>
    <header>
      <h2 tabIndex={-1} ref={heading}>{name}</h2>
      <span className="check-in-states">{unsaved&&<span className="badge unsaved">Not saved</span>}<span className={'badge '+row.status}>{statusLabels[row.status]}</span></span>
    </header>
    <ArrivalForm eventId={event.id} archerId={row.archerId} arrival={row.arrival} allowed={row.entries.some(entry=>canCheckIn(data.user,entry,data.grants))} data={data} vault={vault} refresh={refresh} hold={hold} checker={checker}/>
    {row.entries.map(entry=><EquipmentForm key={entry.id} entry={entry} event={event} arrival={row.arrival} data={data} vault={vault} refresh={refresh} hold={hold} checker={checker}/>)}
  </article>;
}
const ArcherRow=memo(function ArcherRow({id,name,lines,status,unsaved,current,onOpen}:{
  id:string;name:string;lines:string;status:ArcherCheckIn;unsaved:boolean;current:boolean;onOpen:(id:string)=>void;
}){
  return <li><button type="button" className="check-in-row" data-archer={id} aria-current={current||undefined} onClick={()=>onOpen(id)}>
    <span><strong>{name}</strong>{lines.split('\n').map((line,index)=><small key={index}>{line}</small>)}</span>
    <span className="check-in-states">{unsaved&&<span className="badge unsaved">Not saved</span>}<span className={'badge '+status}>{statusLabels[status]}</span></span>
  </button></li>;
});
/** Names are read separately because arrival and equipment records hold an
 * account only. Without a connection the time still shows. */
function useCheckers(data:Bootstrap,eventId:string|undefined,archers:ArcherEntries[]):Checker{
  const [names,setNames]=useState<Record<string,string>>({}),[attempt,retry]=useState(0);
  const missing=[...new Set(archers.flatMap(row=>[row.arrival?.actorId,...row.entries.map(entry=>entry.checkIn?.actorId)]))]
    .filter((id):id is string=>!!id&&id!==data.user.id&&names[id]===undefined).sort().join('\n');
  useEffect(()=>{
    if(!missing||!eventId)return;
    const controller=new AbortController();
    void api<{checkers:{id:string;name:string}[]}>('/check-in/checkers?'+new URLSearchParams({eventId}),{signal:controller.signal,cache:'no-store'}).then(({checkers})=>{
      if(!controller.signal.aborted)setNames(old=>({...old,...Object.fromEntries(missing.split('\n').map(id=>[id,''])),...Object.fromEntries(checkers.map(row=>[row.id,row.name]))}));
    }).catch(()=>{/* The time is still useful. Try again on the next change or connection. */});
    return ()=>controller.abort();
  },[missing,eventId,data.revision,attempt]);
  useEffect(()=>{
    const online=()=>retry(value=>value+1);
    window.addEventListener('online',online);
    return ()=>window.removeEventListener('online',online);
  },[]);
  const {id:userId,name:userName}=data.user;
  return useCallback(id=>id===userId?userName:names[id]||undefined,[names,userId,userName]);
}
const detailId=(eventId:string,archerId:string)=>JSON.stringify([eventId,archerId]);
const equipmentLabel=(entry:Entry,event:Event)=>{
  const status=checkInStatus(entry,event);
  return entry.status!=='accepted'?'Not shooting':status.equipmentReady?'Ready':entry.checkIn?'Needs attention':'Not checked';
};
export function CheckInView({data,vault,refresh,onOpen,initialEventId}:ViewProps&{vault:Vault;initialEventId?:string;onManageGroup?:(groupId:string)=>void;onOpen?:(destination:'shooting'|'setup'|'events')=>void}){
  // Several events can be listed. Start with today's shoot when only one is running.
  const [selected,setEventId]=useState(()=>{if(initialEventId&&data.events.some(event=>event.id===initialEventId))return initialEventId;const active=data.events.filter(event=>event.status==='active');return (active.length===1?active[0]:data.events[0])?.id??'';});
  const [search,setSearch]=useState(''),[needed,setNeeded]=useState(false),[opened,setOpened]=useState<string|null>(null),[visit,setVisit]=useState(0);
  const [held,setHeld]=useState<Record<string,Record<string,'unsaved'|'open'>>>({});
  const {drafts}=vault.snapshot(),stored=useMemo(()=>storedCheckIns(data,drafts),[data,drafts]);
  const list=useRef<HTMLUListElement>(null),returnTo=useRef<{id:string;y:number}|null>(null),listPosition=useRef(0);
  const event=data.events.find(row=>row.id===selected)??data.events[0],eventId=event?.id;
  const admin=data.user.roles.includes('admin');
  const people=useMemo(()=>new Map(data.people.map(person=>[person.id,person.name])),[data.people]);
  const nameOf=(row:ArcherEntries)=>people.get(row.archerId)??row.entries[0].name;
  const archers=useMemo(()=>event?checkInArchers(event,data.entries,data.arrivals)
    .sort((a,b)=>collator.compare(nameOf(a),nameOf(b))||collator.compare(a.entries[0].archerNumber,b.entries[0].archerNumber)):[],[event,data.entries,data.arrivals,people]);
  const groups=useMemo(()=>new Map(data.groups.map(group=>[group.id,group.name])),[data.groups]);
  const rows=useMemo(()=>event?archers.map(row=>{
    const lines=row.entries.map(entry=>['#'+entry.archerNumber,entry.bow,entry.groupId?groups.get(entry.groupId)??'Group unavailable':'No group',
      ...(row.entries.length>1?[equipmentLabel(entry,event)]:[])].join(' · ')).join('\n');
    return {id:detailId(event.id,row.archerId),row,name:nameOf(row),lines,text:(nameOf(row)+' '+row.entries.map(entry=>entry.name).join(' ')+' '+lines).toLowerCase()};
  }):[],[archers,groups,event,people]);
  const checker=useCheckers(data,eventId,archers);
  const onHold=useCallback((id:string,form:string,state:'unsaved'|'open'|null)=>setHeld(old=>{
    if((old[id]?.[form]??null)===state)return old;
    const {[form]:_removed,...forms}=old[id]??{};
    if(state)forms[form]=state;
    const next={...old,[id]:forms};
    if(!Object.keys(forms).length)delete next[id];
    return next;
  }),[]);
  const open=useCallback((id:string)=>{listPosition.current=window.scrollY;setOpened(id);setVisit(count=>count+1);},[]);
  const close=useCallback(()=>setOpened(id=>{if(id)returnTo.current={id,y:listPosition.current};return null;}),[]);
  useLayoutEffect(()=>{
    const target=returnTo.current;
    if(opened||!target)return;
    returnTo.current=null;window.scrollTo(0,target.y);
    [...list.current?.querySelectorAll<HTMLElement>('[data-archer]')??[]].find(row=>row.dataset.archer===target.id)?.focus({preventScroll:true});
  },[opened]);
  const openEvents=onOpen&&(admin||data.hasEventAccess)&&<button className="btn primary" onClick={()=>onOpen('events')}>Open events</button>;
  if(!event)return <div className="stack">
    <h1>Check-in</h1>
    <section className="panel event-empty">
      <ClipboardCheck aria-hidden="true" size={24}/>
      <h2>No events to check in</h2>
      {openEvents}
    </section>
  </div>;
  const query=search.trim().toLowerCase(),counts=checkInCounts(archers),remaining=counts.total-counts.ready;
  const visible=rows.filter(({row,text})=>text.includes(query)&&(!needed||row.status!=='ready'&&row.status!=='inactive'));
  const current=rows.some(row=>row.id===opened)?opened:null;
  // Work held for another event stays mounted too, so changing the picker is safe.
  const details=[...new Set([...(current?[current]:[]),...Object.keys(held)])].sort().flatMap(id=>{
    const [heldEvent,archerId]=JSON.parse(id) as [string,string],owner=data.events.find(row=>row.id===heldEvent);
    const row=owner&&(owner.id===eventId?archers:checkInArchers(owner,data.entries.filter(entry=>entry.archerId===archerId),data.arrivals)).find(row=>row.archerId===archerId);
    return owner&&row?[{id,row,event:owner}]:[];
  });
  const unsaved=(id:string)=>stored.has(id)||Object.values(held[id]??{}).includes('unsaved');
  return <div className="stack"><h1>Check-in</h1>
    <HoldNotice hold={event.hold}/>
    <div className="check-in"><div className={'check-in-body'+(current?' open':'')}>
      <div className="check-in-tools">
        <div className="grid">
          <Field label="Check-in event"><select value={eventId} onChange={change=>{setEventId(change.target.value);setOpened(null);setSearch('');setNeeded(false);}}>{data.events.map(row=><option value={row.id} key={row.id}>{row.name}</option>)}</select></Field>
          {rows.length>0&&<Field label="Find archer"><input type="search" value={search} onChange={change=>setSearch(change.target.value)} placeholder="Name, number, bow or group"/></Field>}
        </div>
        {rows.length>0&&<>
          <p className="check-in-summary"><strong role="status">{counts.ready} of {counts.total} ready</strong><span className="muted">{event.checkIn?.required?'Archers need to check in for this event.':'Check-in is optional for this event.'}</span></p>
          <div className="check-in-filter" role="group" aria-label="Show archers">
            <button type="button" className="btn" aria-pressed={!needed} onClick={()=>setNeeded(false)}>All · {rows.length}</button>
            <button type="button" className="btn" aria-pressed={needed} onClick={()=>setNeeded(true)}>Still needed · {remaining}</button>
          </div>
        </>}
      </div>
      {!rows.length?<section className="panel event-empty">
        <h2>No archers to check in yet</h2>
        {admin&&<p>Register archers in Events to see them here.</p>}
        {openEvents}
      </section>:<>
        {visible.length>0?<ul className="check-in-list" aria-label="Archers" ref={list}>
          {visible.map(({id,row,name,lines})=><ArcherRow key={id} id={id} name={name} lines={lines} status={row.status} unsaved={unsaved(id)} current={id===current} onOpen={open}/>)}
        </ul>:<div className="panel stack check-in-list">
          <p>{needed&&!query?'Everyone is ready.':'No matching archers.'}</p>
          <button type="button" className="btn" onClick={()=>{setSearch('');setNeeded(false);}}>{query?'Clear search':'Show all archers'}</button>
        </div>}
        {!current&&<p className="panel check-in-choose">Choose an archer to check in.</p>}
      </>}
      {details.map(({id,row,event:owner})=><ArcherDetail key={id} id={id} row={row} name={nameOf(row)} event={owner} data={data} vault={vault} refresh={refresh}
        hidden={id!==current} visit={visit} unsaved={unsaved(id)} onHold={onHold} onBack={close} checker={checker}/>)}
    </div></div>
  </div>;
}
