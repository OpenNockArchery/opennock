import {assignmentActive,captureAssignments} from '../domain/scoring-assignments';
import {progressAccess,type ReviewTarget} from '../domain/season';
import {useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent} from 'react';
import {ChevronLeft, ChevronRight, Undo2, CloudCheck, ChevronDown, Search, Check, AlertTriangle, ArrowLeft, ArrowRight, MoreHorizontal} from 'lucide-react';
import {grantAllows, roundIdOf, scoreRecordKey, type Mark, type ScoreEnd, type Entry, type ScoreOperation} from '../domain/types';
import {roundsForEvent, roundPreset, roundPolicy} from '../domain/rounds';
import {assignmentAt,capturedDivision,scoreContext} from '../domain/assignments';
import {sortMarks, validateMarks} from '../domain/scoring';
import {deviceId, type Vault} from './persistence';
import {ScoreCaptureQueue} from './score-capture';
import {ScoringStart,type ScoringStartDestination} from './ScoringStart';
import {orderDeclarationAt} from '../domain/shooting-order';
import {effectiveOrderRecord,pendingOrderSettings} from './order-settings';
import {ArrowDifferences,EnteredTotal,OrderSwitch,readKeeperScores,Scorecard,ScoringSheet} from './ScoringReview';
import {OrderOptions} from './OrderOptions';
import {ScoringHold} from './views/HoldNotice';
import {FullChoice} from './views/shared';

function revealScoreControl(control:HTMLElement){
  control.focus({preventScroll:true});
  control.scrollIntoView({block:'center',inline:'nearest'});
}

// A save temporarily disables edit buttons, and some controls disappear
// altogether. Restore keyboard focus only if the scorer hasn't moved on.
function useScoreFocus(waiting:boolean,failed:boolean){
  const card=useRef<HTMLElement>(null);
  const retry=useRef<HTMLButtonElement>(null);
  const pending=useRef<{source:HTMLButtonElement;destination:'same'|'move'|'archer'|number}|null>(null);
  function after(event:MouseEvent<HTMLButtonElement>,destination:'same'|'move'|'archer'|number='same'){
    pending.current=event.detail===0?{source:event.currentTarget,destination}:null;
  }
  useLayoutEffect(()=>{
    const task=pending.current;
    if(!task)return;
    const active=document.activeElement;
    if(active&&active!==document.body&&active!==task.source&&active!==retry.current){
      pending.current=null;return;
    }
    if(failed){
      if(retry.current&&active!==retry.current)revealScoreControl(retry.current);
      return;
    }
    if(waiting)return;
    pending.current=null;
    const panel=card.current;
    if(!panel)return;
    const {source,destination}=task;
    let target:HTMLElement|null=source.isConnected&&!source.disabled?source:null;
    if(destination==='archer')target=panel.querySelector('h2');
    else if(typeof destination==='number'){
      const arrows=panel.querySelectorAll<HTMLButtonElement>('button.mark:enabled');
      target=arrows[Math.min(destination,arrows.length-1)]??null;
    }else if(!target&&destination==='move'){
      target=panel.querySelector('.arrow-movement button:enabled');
    }
    target??=panel.querySelector('.score-key:enabled')??panel.querySelector('h2');
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'nearest',inline:'nearest'});
  });
  return {card,retry,after};
}

export function Scoring({vault,captures, sync, onUnsavedChange,onOpen,onReviewSavedWork,onRoundReview}:{onRoundReview?:(target:ReviewTarget)=>void;vault:Vault;captures:ScoreCaptureQueue;sync:()=>Promise<void>;onUnsavedChange?:(unsaved:boolean)=>void;onOpen:(destination:ScoringStartDestination)=>void;onReviewSavedWork:()=>void}) {
  const state=useSyncExternalStore(vault.subscribe,vault.snapshot), data=state.bootstrap;
  const [device,setDevice]=useState(''),[error,setError]=useState(''),[selectedMark,setSelectedMark]=useState<string|null>(null),[displayOrder,setDisplayOrder]=useState<'low'|'entered'>('low'),[contextOpen,setContextOpen]=useState(false);
  const [options,setOptions]=useState<'group'|'archer'|null>(null),[settingsSaving,setSettingsSaving]=useState(false);
  const settingsBusy=useRef(false);
  const [changing,setChanging]=useState(false);
  const changingRef=useRef(false);
  const [switchFailed,setSwitchFailed]=useState(false);
  const switchAlert=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    if(switchFailed&&!changing&&switchAlert.current)revealScoreControl(switchAlert.current);
  },[switchFailed,changing]);
  const callbacks=useRef({sync,onUnsavedChange});callbacks.current={sync,onUnsavedChange};
  useLayoutEffect(()=>captures.connect(value=>callbacks.current.onUnsavedChange?.(value||settingsBusy.current),()=>{void callbacks.current.sync().catch(()=>{});}),[captures]);
  const recovery=useSyncExternalStore(captures.subscribe,captures.snapshot),navigationBlocked=recovery.outstanding||settingsSaving||changing;
  const focus=useScoreFocus(navigationBlocked,!!recovery.error);
  function savingSettings(saving:boolean){settingsBusy.current=saving;setSettingsSaving(saving);callbacks.current.onUnsavedChange?.(saving||captures.snapshot().outstanding);}
  const selectedMarkRef=useRef<string|null>(null);
  useEffect(()=>{const warn=(event:BeforeUnloadEvent)=>{if(captures.snapshot().outstanding||settingsBusy.current){event.preventDefault();event.returnValue='';}};window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);},[captures]);
  useEffect(()=>{void deviceId().then(setDevice).catch(e=>setError(String(e)));},[]);
  const now=Date.now();
  const digitalGrants=data.grants.filter(grant=>grant.userId===data.user.id&&assignmentActive(grant,now)&&grantAllows(grant,'score')&&grant.mode!=='paper');
  const events=data.events.filter(event=>digitalGrants.some(grant=>grant.eventId===event.id));
  const event=events.find(event=>event.id===state.selection.eventId)??events[0];
  const rounds=event?roundsForEvent(data,event).filter(round=>digitalGrants.some(grant=>grant.eventId===event.id&&roundIdOf(grant)===round.id)):[];
  const round=rounds.find(round=>round.id===(state.selection.roundId??event?.id))??rounds[0];
  const preset=round&&roundPreset(data,round),policy=round&&roundPolicy(round);
  const grants=digitalGrants.filter(g=>g.eventId===event?.id&&roundIdOf(g)===round?.id);
  const selectedGrant=grants.find(g=>g.id===state.selection.grantId)??grants[0];
  const byEntry=captureAssignments(grants,selectedGrant,now);
  const entries=data.entries.filter(entry=>entry.eventId===event?.id&&entry.status==='accepted'&&byEntry.has(entry.id));
  // Group position follows the keeper across their own card and team cards.
  // Only navigation shares a key. Capture and order changes use the row's grant.
  const groupGrant=[...byEntry.values()].find(g=>!g.selfScoring)??selectedGrant;
  const sameRoster=new Set([...byEntry.values()].map(grant=>grant.id));
  const positionKey=(id?:string)=>id&&sameRoster.has(id)?groupGrant?.id:id;
  const end=Math.min(state.selection.end??1,preset?.ends??1);
  const effective=(entry:Entry)=>assignmentAt(data,{eventId:entry.eventId,roundId:round?.id,entryId:entry.id,end});
  const workspaceGroup=(entry:Entry)=>{const current=effective(entry);return current.status==='resolved'?current.visit.groupId:undefined;};
  const groups=data.groups.filter(group=>group.eventId===event?.id&&entries.some(entry=>workspaceGroup(entry)===group.id||data.laneVisits.some(v=>v.entryId===entry.id&&roundIdOf(v)===round?.id&&v.groupId===group.id)));

  const groupId=state.selection.groupId??'all';
  const entryScore=(entry:Entry)=>state.records[scoreRecordKey({...selectedGrant!,entryId:entry.id,end})]?.score??data.scores.find(score=>score.eventId===event?.id&&roundIdOf(score)===round?.id&&score.entryId===entry.id&&score.keeperId===selectedGrant?.keeperId&&score.end===end);
  const capturedGroup=(entry:Entry)=>{const record=entryScore(entry);return record?scoreContext(data,record).visit?.groupId:undefined;};
  const groupEntries=entries.filter(entry=>groupId==='all'||(groupId==='ungrouped'?workspaceGroup(entry)===null||capturedGroup(entry)===null:workspaceGroup(entry)===groupId||capturedGroup(entry)===groupId));
  const entry=groupEntries.find(entry=>entry.id===state.selection.entryId)??
    groupEntries.find(entry=>byEntry.get(entry.id)?.id===selectedGrant?.id)??groupEntries[0];
  const grant=entry?byEntry.get(entry.id):selectedGrant;
  const capturePolicy=round?.policyDeclarations.find(declaration=>declaration.id===grant?.policyDeclarationId)?.policy;
  const recordLabel=(item:typeof grants[number])=>{
    const original=round?.policyDeclarations.find(declaration=>declaration.id===item.policyDeclarationId)?.policy;
    return (original??policy)==='double'?'Record '+item.slot:'Single record';
  };
  const key=entry&&grant?scoreRecordKey({...grant,entryId:entry.id,end}):'';
  const remote=data.scores.find(score=>score.eventId===event?.id&&roundIdOf(score)===round?.id&&score.entryId===entry?.id&&score.keeperId===grant?.keeperId&&score.end===end);
  const local=state.records[key];
  const orderRecord=grant&&entry?effectiveOrderRecord(state,grant,entry.id):undefined;
  const declaration=orderDeclarationAt(orderRecord,end);
  const score:ScoreEnd|undefined=entry&&event&&round&&grant?local?.score??remote??{id:key,eventId:event.id,roundId:round.id,policyDeclarationId:grant.policyDeclarationId,entryId:entry.id,keeperId:grant.keeperId,keeperName:grant.keeperName,slot:grant.slot,end,marks:[],revision:0,lastOperationId:'',orderKnown:declaration?.enabled??false,...(orderRecord&&declaration?{orderDeclaration:{recordId:orderRecord.id,declarationId:declaration.id}}:{}),outOfOrder:false,source:'digital',actorId:data.user.id,clientAt:'',receivedAt:''}:undefined;
  const assignment=entry?effective(entry):undefined;
  const captured=score&&(score.lastOperationId||score.marks.length)?scoreContext(data,score):undefined;
  const currentVisit=captured?.visit??(!(score?.lastOperationId||score?.marks.length)&&assignment?.status==='resolved'?assignment.visit:undefined);
  // Before the first arrow, an entry with no recorded assignment has its own setup.
  const shownSetup=currentVisit?.setup??(entry&&!captured&&assignment?.status!=='ambiguous'?entry:undefined);
  const laneName=(visitId:string|undefined)=>{const visit=data.laneVisits.find(v=>v.id===visitId);return visit&&!visit.laneId?'':data.lanes.find(l=>l.id===visit?.laneId)?.name??'Lane unknown';};
  const validation=score&&preset?validateMarks(score.marks,preset):undefined;
  const ambiguous=!!round?.legacyCaptureAmbiguous&&!grant?.policyDeclarationId;
  const archerPosition=entry?groupEntries.findIndex(candidate=>candidate.id===entry.id)+1:0;
  const [sheet,setSheet]=useState<'groups'|'archers'|'exceptions'|'card'|null>(null);
  const [query,setQuery]=useState('');
  const rosterRef=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    // Scroll only the roster. The keypad and page stay in place on navigation.
    const list=rosterRef.current,selected=list?.querySelector<HTMLElement>('[aria-current=true]');
    if(!list||!selected)return;
    function reveal(list:HTMLElement,selected:HTMLElement){
      const bounds=list.getBoundingClientRect(),row=selected.getBoundingClientRect();
      if(list.scrollWidth>list.clientWidth)list.scrollLeft+=row.left<bounds.left?row.left-bounds.left:Math.max(0,row.right-bounds.right);
      if(list.scrollHeight>list.clientHeight)list.scrollTop+=row.top<bounds.top?row.top-bounds.top:Math.max(0,row.bottom-bounds.bottom);
    }
    reveal(list,selected);
    // A phone rotation can resize the queue or turn the strip into a table.
    // Leave manual scrolling alone between selections and layout changes.
    const observer=new ResizeObserver(()=>reveal(list,selected));
    observer.observe(list);observer.observe(selected);
    return()=>observer.disconnect();
  },[entry?.id,groupId,archerPosition]);
  const settingsNeedReview=!!entry&&!!grant&&pendingOrderSettings(state).some(item=>item.status!=='pending'&&item.scope.eventId===event?.id&&item.scope.roundId===round?.id&&item.scope.entryId===entry.id&&item.scope.keeperId===grant.keeperId&&item.scope.slot===grant.slot);
  const blocked=settingsNeedReview||ambiguous||score?.source==='paper'||!!score?.contextReview||!!local&&['conflict','blocked','rejected'].includes(local.status);
  async function select(selection:Partial<typeof state.selection>){
    if(changingRef.current)return;
    if(captures.snapshot().outstanding||settingsBusy.current){setError('Finish saving before switching.');return;}
    // The old row remains on screen until its replacement is saved locally.
    // Ignore a second navigation and prevent taps landing on either card in between.
    changingRef.current=true;setChanging(true);
    setSwitchFailed(false);setError('');
    try{
      await vault.mutate(s=>{
        const previous={...s.selection,eventId:event?.id,roundId:round?.id,grantId:grant?.id,groupId,entryId:entry?.id,end};
        const scope=(v:typeof state.selection)=>JSON.stringify([v.eventId,v.roundId??v.eventId,positionKey(v.grantId),v.groupId]);
        s.selections??={};s.selections[scope(previous)]={entryId:previous.entryId,end};
        const next:typeof state.selection={...previous,...selection};
        const nextEvent=events.find(candidate=>candidate.id===next.eventId)??events[0];
        const nextRounds=nextEvent?roundsForEvent(data,nextEvent).filter(candidate=>digitalGrants.some(assignment=>assignment.eventId===nextEvent.id&&roundIdOf(assignment)===candidate.id)):[];
        const nextRound=nextRounds.find(candidate=>candidate.id===(next.roundId??nextEvent?.id))??nextRounds[0];
        const nextGrants=digitalGrants.filter(assignment=>assignment.eventId===nextEvent?.id&&roundIdOf(assignment)===nextRound?.id);
        next.eventId=nextEvent?.id;next.roundId=nextRound?.id;next.grantId=(nextGrants.find(assignment=>assignment.id===next.grantId)??nextGrants[0])?.id;
        if(scope(next)!==scope(previous)){const remembered=s.selections[scope(next)]??((next.roundId??next.eventId)===next.eventId?s.selections[JSON.stringify([next.eventId,next.grantId,next.groupId])]:undefined);if(remembered){next.entryId=remembered.entryId;next.end=remembered.end;}}
        if(next.eventId===event?.id&&next.roundId===round?.id&&next.entryId&&positionKey(next.grantId)===groupGrant?.id){
          next.grantId=byEntry.get(next.entryId)?.id??next.grantId;
        }
        s.selection=next;
      });
      selectedMarkRef.current=null;setSelectedMark(null);
    }catch{
      // Keep the original card selected, including the arrow being edited.
      // Do not accept a new score until the scorer confirms the target.
      setSwitchFailed(true);
    }finally{
      changingRef.current=false;setChanging(false);
    }
  }
  function capture(edit:(score:ScoreEnd)=>Pick<ScoreEnd,'marks'|'orderKnown'|'outOfOrder'>,kind:ScoreOperation['kind']='marks',description='Change score',enteredTotal?:number){
    if(!score||!event||!round||!entry||!grant||!device||settingsBusy.current||changingRef.current||switchFailed)return;
    if(!assignmentActive(grant)){setError('This assignment ended. Ask the organizer for a new one.');return;}
    if(score.source==='paper'){setError('This record belongs to an original paper scorecard. Continue in Paper & photos.');return;}
    if(ambiguous){setError('Ask the organizer to confirm the rules before scoring.');return;}
    if(round.status==='closed'){setError('This round is closed. Existing saved work is retained; ask an official to reopen it before entering more arrows.');return;}
    setError('');
    const context={siteId:data.siteId,generation:data.generation,deviceId:device,grantId:grant.id,eventId:event.id,roundId:round.id,policyDeclarationId:grant.policyDeclarationId,entryId:entry.id,keeperId:grant.keeperId,keeperName:grant.keeperName,actorId:data.user.id,slot:grant.slot,end,source:'digital' as const,writtenTotal:enteredTotal??score.writtenTotal,orderDeclaration:score.orderDeclaration,laneVisitId:score.lastOperationId||score.marks.length?score.laneVisitId:assignment?.status==='resolved'?assignment.visit.id:undefined};
    const scope=`${event.name} · ${round.name} · ${entry.name} #${entry.archerNumber} · Keeper ${grant.keeperName}, ${recordLabel(grant)} · End ${end}${laneName(context.laneVisitId)?' · '+laneName(context.laneVisitId):''}`;
    captures.enqueue({context,initial:score,edit,kind,description,scope,validate:currentVault=>{
      const current=currentVault.state.bootstrap,currentGrant=current.grants.find(candidate=>candidate.id===context.grantId);
      const currentEvent=current.events.find(candidate=>candidate.id===context.eventId);
      const currentRound=currentEvent&&roundsForEvent(current,currentEvent).find(candidate=>candidate.id===context.roundId);
      if(!currentGrant||!assignmentActive(currentGrant)||!grantAllows(currentGrant,'score')||currentGrant.mode==='paper'||currentGrant.userId!==context.actorId||currentGrant.keeperId!==context.keeperId||currentGrant.slot!==context.slot||currentGrant.eventId!==context.eventId||roundIdOf(currentGrant)!==context.roundId||currentGrant.policyDeclarationId!==context.policyDeclarationId||!currentGrant.entryIds.includes(context.entryId)||!current.entries.some(candidate=>candidate.id===context.entryId&&candidate.eventId===context.eventId&&candidate.status==='accepted')||!currentRound||currentRound.status==='closed')throw new Error('The original scoring assignment is no longer available for capture. Keep these intended changes for an official to review, or record them separately before discarding.');
    }});
  }
  function mark(symbol:string){
    const target=selectedMarkRef.current,newMarkId=crypto.randomUUID();selectedMarkRef.current=null;setSelectedMark(null);
    const position=target?score?.marks.findIndex(mark=>mark.id===target):undefined;
    capture(current=>{
      let marks:Mark[];
      if(target){if(!current.marks.some(m=>m.id===target))throw new Error('The selected arrow changed. Select it again.');marks=current.marks.map(m=>m.id===target?{...m,symbol}:m);}
      else{if(current.marks.length>=(preset?.arrowsPerEnd??0))throw new Error('This end is complete. The extra tap was not saved. Discard it, then select an arrow to correct it or choose another archer.');marks=[...current.marks,{id:newMarkId,symbol}];}
      return {...current,marks};
    },'marks',target?`Replace arrow ${(position??-1)+1} with ${symbol}`:`Add ${symbol}`);
  }
  const selectedPosition=score?.marks.findIndex(mark=>mark.id===selectedMark)??-1;
  function removeSelected(){
    const target=selectedMarkRef.current;if(!target)return;
    selectedMarkRef.current=null;setSelectedMark(null);
    capture(current=>{
      if(!current.marks.some(mark=>mark.id===target))throw new Error('The selected arrow changed. Select it again.');
      return {...current,marks:current.marks.filter(mark=>mark.id!==target)};
    },'delete',`Remove arrow ${selectedPosition+1}`);
  }
  function moveSelected(direction:-1|1){
    const target=selectedMarkRef.current;if(!target)return;
    capture(current=>{
      const from=current.marks.findIndex(mark=>mark.id===target),to=from+direction;
      if(from<0||to<0||to>=current.marks.length)throw new Error('The selected arrow cannot move there. Review its entered position.');
      const marks=[...current.marks];[marks[from],marks[to]]=[marks[to],marks[from]];
      return {...current,marks};
    },'sequence',`Move arrow ${selectedPosition+1} ${direction<0?'earlier':'later'} in entered order`);
  }
  const recoveryPanel=recovery.outstanding?<section className="panel stack" aria-label="Unsaved score changes">
    <h2>{recovery.recovered?'Recovered UNSAVED score changes':recovery.error?'Score changes not saved':'Saving score changes'}</h2>
    {recovery.recovered&&<p className="notice">This surviving page retained these unsaved actions while the device was locked. Nothing was retried automatically. Review the original archer, end, keeper and marks before retrying or discarding.</p>}
    {recovery.error?<p className="notice error" role="alert">{recovery.error}</p>:<p role="status">Saving {recovery.items.length} {recovery.items.length===1?'change':'changes'} on this device…</p>}
    <p>Keep this page open. These changes are held only in this open page until saving succeeds. Closing, reloading, or losing this page can lose them.</p>
    <ol>{recovery.items.map((item,index)=><li key={item.id}><strong>{item.description}</strong> · {index===0?(recovery.error?'Not saved':'Saving'):'Waiting to save'}<p className="muted">{item.scope}</p>{item.prepared&&<p>Intended marks in entered order: {item.prepared.marks.length?item.prepared.marks.map(mark=>mark.symbol||'?').join(' · '):'No marks'} · {item.prepared.orderKnown?'Shooting order known':'Shooting order unknown'}{item.prepared.outOfOrder?' · Out of order declared':''}</p>}</li>)}</ol>
    {recovery.error&&<><p>Retry keeps the original archer, end, keeper, and shooting context. Before discarding, record any changes you need separately. Discard removes only these unsaved changes.</p><div className="row"><button ref={focus.retry} className="btn primary" disabled={recovery.saving} onClick={()=>{setError('');void captures.retry();}}>Retry saving score changes</button><button className="btn" disabled={recovery.saving} onClick={()=>{if(captures.discard()){selectedMarkRef.current=null;setSelectedMark(null);setError('');}}}>Discard unsaved score changes</button></div></>}
  </section>:null;
  // Never turn the next tap into an arrow for a different assignment when
  // the active one expires or the organizer removes this archer mid-end.
  const [lastTarget,setLastTarget]=useState<{grantId:string;entryId?:string}>();
  const lostTarget=lastTarget&&!digitalGrants.some(g=>g.id===lastTarget.grantId&&(!lastTarget.entryId||
    g.entryIds.includes(lastTarget.entryId)&&data.entries.some(e=>e.id===lastTarget.entryId&&e.eventId===g.eventId&&e.status==='accepted')));
  useLayoutEffect(()=>{
    if(!lostTarget&&grant)setLastTarget({grantId:grant.id,entryId:entry?.id});
  },[lostTarget,grant?.id,entry?.id]);
  if(lostTarget)return <div className="stack">
    {recoveryPanel}
    <section className="panel stack">
      <h1>This assignment ended</h1>
      <p>{digitalGrants.length?'Open your next assignment from Home.':'Ask the organizer for a new assignment.'}</p>
      <div><button className="btn" disabled={navigationBlocked} onClick={()=>onOpen('home')}>Back to home</button></div>
    </section>
  </div>;
  if(!event||!round||!preset||!grant)return <div className="stack">{recoveryPanel}<ScoringStart data={data} onOpen={onOpen}/></div>;
  const read=readKeeperScores(state,grant,preset,policy==='double',displayOrder);
  const groupName=(id:string)=>id==='all'?'All assigned archers':id==='ungrouped'?'Ungrouped':groups.find(group=>group.id===id)?.name??'Unavailable group';
  const editDisabled=navigationBlocked||switchFailed||blocked||!device||round.status==='closed';
  const shownMarks=score?sortMarks(score.marks,preset,displayOrder):[];
  const roster=groupEntries.map((candidate,index)=>{
    const row=read(candidate.id,end);
    const visit=effective(candidate);
    const setup=row.score?scoreContext(data,row.score).visit?.setup:visit.status==='resolved'?visit.visit.setup:undefined;
    const label=sharesName(candidate)?candidate.name+' · #'+(setup?.archerNumber??candidate.archerNumber)+' · '+(setup?.bow??candidate.bow):candidate.name;
    return {...row,id:candidate.id,label,position:index+1};
  });
  const history=entry?Array.from({length:preset.ends},(_,i)=>read(entry.id,i+1)):[];
  const recent=history.slice(Math.max(0,end-3),end-1);
  const current=history[end-1];
  const running=history.some(row=>row.total!==null)?history.reduce((total,row)=>total+(row.total??0),0):null;
  const incomplete=roster.filter(row=>!row.complete);
  // The last archer leads back to anyone unfinished, then on to the next end.
  const groupDone=archerPosition===roster.length&&!incomplete.length;
  const received=roster.filter(row=>row.received).length;
  const matches=roster.filter(row=>row.matched).length;
  const activeGroup=groupName(groupId);
  // A second bow or a namesake counts wherever this keeper scores it in the round,
  // including another group or a separate assignment.
  function sharesName(of:Entry){
    return data.entries.some(other=>other.id!==of.id&&other.eventId===of.eventId&&other.status==='accepted'&&
      (other.archerId===of.archerId||other.name===of.name)&&grants.some(g=>g.entryIds.includes(other.id)));
  }
  // One person may score separate sets of archers in the same round and record.
  function assignmentLabel(item:typeof grants[number]){
    if(item.selfScoring){
      const entry=data.entries.find(e=>e.eventId===item.eventId&&e.id===item.entryIds[0]);
      if(entry)return entry.bow+' · #'+entry.archerNumber+' · '+recordLabel(item);
    }
    if(grants.length===1)return item.keeperName+' · '+recordLabel(item);
    const archer=data.entries.find(e=>e.id===item.entryIds[0]&&e.eventId===item.eventId);
    const count=item.entryIds.length;
    const who=archer?archer.name+' #'+archer.archerNumber+(sharesName(archer)?' · '+archer.bow:'')+(count>1?' + '+(count-1):''):count+' archers';
    return who+' · '+recordLabel(item);
  }
  const details=(saved:ScoreEnd)=>{
    const source=scoreContext(data,saved);
    return source.status==='resolved'?[laneName(source.visit.id),source.setup.bow,source.setup.distance+source.setup.unit,source.setup.face].filter(Boolean).join(' · '):'Historical setup unknown';
  };
  const normalized=query.trim().toLocaleLowerCase();
  const isMatch=(label:string)=>label.toLocaleLowerCase().includes(normalized);
  function openSheet(next:typeof sheet){setQuery('');setSheet(next);}
  function go(selection:Parameters<typeof select>[0]){openSheet(null);void select(selection);}
  const nextEnd=()=>{
    if(end>=preset.ends)return;
    if(incomplete.length){openSheet('exceptions');return;}
    go({end:end+1,entryId:groupEntries[0]?.id});
  }
  const orderSwitch=<OrderSwitch value={displayOrder} onChange={setDisplayOrder}/>;
  const switchGroup=sheet==='groups'?['all',...groups.map(g=>g.id),'ungrouped'].map(id=>{
    const remembered=state.selections?.[JSON.stringify([event.id,round.id,groupGrant.id,id])];
    const number=id===groupId?end:remembered?.end??end;
    const members=entries.filter(candidate=>{
      if(id==='all')return true;
      const scheduled=assignmentAt(data,{eventId:event.id,roundId:round.id,entryId:candidate.id,end:number});
      const saved=read(candidate.id,number).score;
      const expected=id==='ungrouped'?null:id;
      return scheduled.status==='resolved'&&scheduled.visit.groupId===expected||!!saved&&scoreContext(data,saved).visit?.groupId===expected;
    });
    const active=members.find(item=>item.id===(id===groupId?entry?.id:remembered?.entryId))??members[0];
    const lane=data.lanes.find(l=>l.id===groups.find(g=>g.id===id)?.laneId);
    return {id,number,members,active,lane};
  }).filter(item=>isMatch(groupName(item.id))||item.members.some(m=>isMatch(m.name))):[];
  const summary=<span className="keeper-progress" aria-label="Group progress">
    {roster.length-incomplete.length}/{roster.length} complete · {received} received{policy==='double'?' · '+matches+' matched':''}
  </span>;
  const endControls=<div className="end-navigation">
    <button aria-label="Previous end" disabled={navigationBlocked||end<=1} onClick={()=>go({end:end-1})}><ChevronLeft size={18}/></button>
    <label>End<select disabled={navigationBlocked} aria-label="Current end" value={end} onChange={e=>go({end:Number(e.target.value)})}>
      {Array.from({length:preset.ends},(_,i)=><option key={i+1}>{i+1}</option>)}
    </select>of {preset.ends}</label>
    <button aria-label="Next end" disabled={navigationBlocked||end>=preset.ends} onClick={nextEnd}><ChevronRight size={18}/></button>
  </div>;
  const archerDetails=entry&&currentVisit?[laneName(currentVisit.id),currentVisit.distance+currentVisit.unit].filter(Boolean).join(' · '):'Shooting details unavailable';
  const sheetContext=[event.name,round.name,activeGroup,recordLabel(grant)].join(' · ');
  const rosterLabel=(row:typeof roster[number])=>row.label+', '+row.count+' of '+preset.arrowsPerEnd+' arrows, '+row.status;
  const receiptTime=score?.receivedAt&&Number.isFinite(Date.parse(score.receivedAt))?new Date(score.receivedAt).toLocaleTimeString(undefined,{hour12:false}):'';
  return <div className="stack scoring">
    <ScoringHold hold={event.hold}/>
    {(recovery.error||recovery.outstanding&&recovery.recordKey!==key||!entry||!score)&&recoveryPanel}
    {entry&&assignment?.status!=='resolved'&&!score?.lastOperationId&&<div className="notice">The shooting context is unavailable or ambiguous. Arrow scores remain saved on this device and require official context review when received.</div>}
    {ambiguous&&<div className="notice">Ask the organizer to confirm the rules before scoring.</div>}
    {round.status==='closed'&&<div className="notice">This round is closed. Saved records remain available for review.</div>}
    {capturePolicy&&capturePolicy!==policy&&<div className="notice">An official changed this round’s record policy. Your assignment keeps its original {capturePolicy==='double'?'two-record':'single-record'} capture declaration; results use the recorded ruling.</div>}
    <h1 className="capture-heading">{event.name}</h1>
    <div className="scoring-tools">
    <header className="capture-bar">
      <button type="button" className="scoring-context-toggle score-link" aria-label="Change scoring context" aria-expanded={contextOpen} aria-controls="scoring-context" onClick={()=>setContextOpen(!contextOpen)}>
        {event.name}<ChevronDown size={16}/>
      </button>
      <button type="button" className="score-link" aria-label="Group options" disabled={navigationBlocked||round.status==='closed'} onClick={()=>setOptions(options==='group'?null:'group')}>Group options <ChevronRight size={16}/></button>
    </header>
    <section id="scoring-context" className={`panel scoring-context ${contextOpen?'expanded':''}`}><label className="field">Event<select disabled={navigationBlocked} aria-label="Scoring event" value={event.id} onChange={e=>void select({eventId:e.target.value,roundId:undefined,entryId:undefined,groupId:'all',end:1,grantId:undefined})}>{events.map(e=><option key={e.id} value={e.id}>{e.name}</option>)}</select></label><label className="field">Round<select disabled={navigationBlocked} aria-label="Scoring round" value={round.id} onChange={e=>void select({roundId:e.target.value,entryId:undefined,groupId:'all',end:1,grantId:undefined})}>{rounds.map(r=><option key={r.id} value={r.id}>{r.name}{r.status==='closed'?' · closed':''}</option>)}</select></label><label className="field">Group<select disabled={navigationBlocked} aria-label="Scoring group" value={groupId} onChange={e=>void select({groupId:e.target.value,entryId:undefined})}><option value="all">All assigned archers</option>{groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}<option value="ungrouped">Ungrouped</option></select></label><label className="field">Scoring assignment<select disabled={navigationBlocked} value={grant.id} onChange={e=>void select({grantId:e.target.value,entryId:undefined})}>{grants.map(g=><option key={g.id} value={g.id}>{assignmentLabel(g)}</option>)}</select><FullChoice text={assignmentLabel(grant)}/></label></section>
    </div>
    <div className="capture-scope">
      <div><button className="score-link choose-group" aria-label={'Change group, '+activeGroup} disabled={navigationBlocked} onClick={()=>openSheet('groups')}><span className="narrow-group">{activeGroup}</span><span className="wide-group">Find group</span><ChevronDown size={17}/></button>
        <span className="scope-info">{round.name} · {archerDetails}</span>
      </div>
      <div>{endControls}</div>
    </div>
    {sheet==='groups'&&<ScoringSheet title="Change group" context={event.name+' · '+round.name} onClose={()=>openSheet(null)}>
      <input type="search" aria-label="Find a group" placeholder="Find a group or archer" value={query} onChange={e=>setQuery(e.target.value)}/>
      {switchGroup.map(({id,number,members,active,lane})=>
        <button className="sheet-row" aria-current={id===groupId?true:undefined} key={id} disabled={navigationBlocked} onClick={()=>go({groupId:id,entryId:undefined})}>
          <strong>{groupName(id)}</strong>
          <span>{lane?lane.name+' · ':''}{members.length} {members.length===1?'archer':'archers'} · End {number}</span>
          {active&&<small>{active.name} · {read(active.id,number).status}</small>}
        </button>
      )}
      {!switchGroup.length&&<p>No matching groups.</p>}
    </ScoringSheet>}
    {sheet==='archers'&&<ScoringSheet title={activeGroup.toLowerCase().endsWith('archers')?activeGroup:activeGroup+' · Archers'} context={round.name+' · End '+end} onClose={()=>openSheet(null)}>
      {summary}
      <input type="search" aria-label="Find an archer" placeholder="Find an archer" value={query} onChange={e=>setQuery(e.target.value)}/>
      {roster.filter(row=>isMatch(row.label)).map(row=>
        <button className="sheet-row" aria-current={entry?.id===row.id?true:undefined} key={row.id} disabled={navigationBlocked} onClick={()=>go({entryId:row.id})}>
          <strong>{row.position}. {row.label}</strong><span>{row.count}/{preset.arrowsPerEnd} arrows · {row.status}</span>
        </button>
      )}
      {!roster.some(row=>isMatch(row.label))&&<p>No matching archers.</p>}
    </ScoringSheet>}
    {sheet==='exceptions'&&<ScoringSheet compact title={'Finish end '+end}
      context={[activeGroup,round.name,roster.length-incomplete.length+'/'+roster.length+' complete'].join(' · ')}
      onClose={()=>openSheet(null)}>
      {incomplete.map(row=>
        <button className="unfinished-archer" key={row.id} disabled={navigationBlocked} onClick={()=>go({entryId:row.id})}>
          <strong>{row.label}</strong>
          <span>{row.count} of {preset.arrowsPerEnd} {preset.arrowsPerEnd===1?'arrow':'arrows'}{row.review?' · Needs review':''}</span>
          <ChevronRight size={20} aria-hidden="true"/>
        </button>
      )}
      <button className="btn" disabled={navigationBlocked||end>=preset.ends} onClick={()=>go({end:end+1,entryId:groupEntries[0]?.id})}>
        Continue to end {end+1}
      </button>
    </ScoringSheet>}
    {sheet==='card'&&entry&&<ScoringSheet title={entry.name+' · Scorecard'} context={sheetContext} onClose={()=>openSheet(null)}>
      {orderSwitch}
      {onRoundReview&&data.people.some(p=>p.id===entry.archerId&&progressAccess(data,p))&&<button
        className="score-link" disabled={navigationBlocked}
        onClick={()=>onRoundReview({archerId:entry.archerId,entryId:entry.id,roundId:round.id,end})}>Open round review <ChevronRight size={17}/></button>}
      <Scorecard rows={history} end={end} detail={details} disabled={navigationBlocked} onSelect={number=>go({end:number})}/>
    </ScoringSheet>}
    {settingsNeedReview&&<div className="notice error">A shooting order setting needs review. Your saved scores are retained. <button className="btn" disabled={navigationBlocked} onClick={onReviewSavedWork}>Review saved work</button></div>}
    {options&&<OrderOptions vault={vault} assignments={byEntry} entries={options==='archer'&&entry?[entry]:groupEntries} end={end} onClose={()=>setOptions(null)} onSaving={savingSettings} onSaved={()=>void sync().catch(()=>{})}/>}
    {!entry||!score?<section className="panel empty">No assigned archers in this group.</section>:<div className="capture-grid">
      <aside className="keeper-roster" aria-label="Assigned archers">
        <div className="roster-caption">{summary}<button className="score-link" disabled={navigationBlocked} aria-label={"Find an archer, "+archerPosition+" of "+roster.length} onClick={()=>openSheet('archers')}>
          <Search size={16}/> {archerPosition} of {roster.length}
        </button></div>
        <div className="roster-line roster-labels"><span>Archer</span><span>Arrows</span><span>Total</span><span>State</span></div>
        <div className="roster-scroll" ref={rosterRef}>
          {roster.map(row=><button type="button" key={row.id} className="archer-option roster-line"
            aria-label={rosterLabel(row)} aria-current={entry.id===row.id?true:undefined}
            disabled={navigationBlocked} onClick={e=>{focus.after(e,'archer');go({entryId:row.id});}}>
            <strong>{row.label}</strong><span>{row.values}</span><span>{row.total??'—'}</span>
            <span className={row.review||row.disputed?'attention':row.received?'confirmed':''}>{row.status}{row.count>0&&!row.complete?' · '+row.count+'/'+preset.arrowsPerEnd:''}</span>
          </button>)}
        </div>
      </aside>
      <section ref={focus.card} className="score-card" aria-busy={changing}>
        <div className="active-archer">
          <h2 tabIndex={-1}>{entry.name}</h2>
          {grant.selfScoring
            ?<span>{currentVisit?.setup?.bow??entry.bow} · #{currentVisit?.setup?.archerNumber??entry.archerNumber} · {recordLabel(grant)}</span>
            :<>
              {roster[archerPosition-1]?.label!==entry.name&&<span className="score-setup-context">{currentVisit?.setup?.bow??entry.bow}</span>}
              <span>{grant.keeperName} · {recordLabel(grant)}</span>
            </>}
          <button type="button" className="icon-btn" aria-label="Archer options" title="Archer options" disabled={navigationBlocked||round.status==='closed'} onClick={()=>setOptions(options==='archer'?null:'archer')}><MoreHorizontal size={20}/></button>
        </div>
        {switchFailed&&<div className="notice error" ref={switchAlert} role="alert" tabIndex={-1}>
          Couldn't switch. You're still on {entry.name}, end {end}. Try again or stay on this card.
          <button type="button" className="btn" onClick={e=>{focus.after(e,'archer');setSwitchFailed(false);}}>Stay on this card</button>
        </div>}
        <div className={'receipt-line '+(blocked||recovery.error||current.disputed||current.wrongTotal||current.status==='Review'?'attention':current.received?'confirmed':local?'on-device':'')}>
          <span role="status" aria-label="Current end save status">
           {changing?'Switching…':recovery.error?<><AlertTriangle size={15}/> Not saved on this device</>:recovery.saving?<><span className="spinner"/> Saving on device…</>:blocked?<><AlertTriangle size={15}/> Needs review</>:<>
             {current.complete?'Complete · ':current.count?current.count+' of '+preset.arrowsPerEnd+' arrows · ':''}
             {current.received?<><CloudCheck size={15}/> <span>Received by server</span> {receiptTime}</>:local?<><Check size={15}/> Saved on this device</>:<span>No arrows yet</span>}
           </>}
          </span>
          {current.wrongTotal?<span>Check total</span>:policy==='double'&&<span>{recovery.outstanding?'Awaiting comparison':
            current.matched?'Matched':current.disputed?'Disputed':current.status==='Review'?'Needs review':
            current.status==='Paper check pending'?current.status:'Awaiting comparison'}</span>}
        </div>
        <div className={'sequence-line'+(score.outOfOrder?' exception':'')}>
          <span>{score.outOfOrder?'Out of order for this end':score.orderKnown?'Shooting order':'Order unknown'}</span>
          <button type="button" disabled={editDisabled} aria-label={score.outOfOrder?'Out of order declared':'Out of order for this end'} aria-pressed={score.outOfOrder} onClick={e=>{focus.after(e);capture(s=>({...s,outOfOrder:!s.outOfOrder}),'order',score.outOfOrder?'Remove out-of-order declaration':'Declare this end out of order');}}>{score.outOfOrder?'Undo exception':'Out of order'}</button>
        </div>
        {orderSwitch}
        <div className="record-label"><span>Recorded arrows</span><span className="end-total">{validation?.complete?'End total ':validation?.knownCount?'Partial total ':'End total '}<strong>{validation?.knownCount?validation.total:'—'}</strong></span></div>
        <div className="marks" data-arrows={preset.arrowsPerEnd} aria-label="Current end marks">
          {shownMarks.map(m=><button className={`mark ${selectedMark===m.id?'selected':''}`} key={m.id}
            disabled={navigationBlocked||switchFailed}
            onClick={()=>{selectedMarkRef.current=selectedMark===m.id?null:m.id;setSelectedMark(selectedMarkRef.current);}}
            aria-label={`Edit mark ${m.symbol||'?'}, entered position ${score.marks.findIndex(mark=>mark.id===m.id)+1}`}
            aria-pressed={selectedMark===m.id}>{m.symbol||'?'}</button>)}
          {Array.from({length:Math.max(0,preset.arrowsPerEnd-score.marks.length)},(_,i)=>
            <span key={`empty${i}`} className="mark empty-mark">—</span>)}
        </div>
        {selectedPosition>=0&&<div className="selected-arrow-actions" role="group" aria-label="Selected arrow actions">
          <span>Arrow {selectedPosition+1}</span>
          <button type="button" className="btn" disabled={editDisabled} onClick={e=>{
            focus.after(e,shownMarks.findIndex(mark=>mark.id===selectedMark));removeSelected();
          }}>Remove arrow</button>
          {displayOrder==='entered'?<div className="arrow-movement">
            <button type="button" className="btn" aria-label="Move arrow earlier" disabled={editDisabled||selectedPosition===0}
              onClick={e=>{focus.after(e,'move');moveSelected(-1);}}><ArrowLeft size={17}/> Earlier</button>
            <button type="button" className="btn" aria-label="Move arrow later" disabled={editDisabled||selectedPosition===score.marks.length-1}
              onClick={e=>{focus.after(e,'move');moveSelected(1);}}>Later <ArrowRight size={17}/></button>
          </div>:<button type="button" className="btn" disabled={editDisabled}
            onClick={e=>{focus.after(e,'move');setDisplayOrder('entered');}}>Edit entered order</button>}
        </div>}
        {(recovery.error||recovery.outstanding&&recovery.recordKey!==key||selectedPosition>=0)&&<p className="edit-hint">{recovery.error?'Review the unsaved changes above.':recovery.outstanding?'Finish saving the original record first.':'Choose a new value for this arrow.'}</p>}
        <div className="keypad" role="group" aria-label="Arrow value keypad">
          {[...preset.marks].sort((a,b)=>a.points-b.points||a.tieOrder-b.tieOrder).map(m=>
            <button key={m.symbol} className="score-key" disabled={changing||switchFailed||settingsSaving||!!recovery.error||recovery.outstanding&&recovery.recordKey!==key||blocked||!device||round.status==='closed'} onClick={e=>{focus.after(e);mark(m.symbol);}}>{m.symbol}</button>
          )}
        </div>
        {current.wrongTotal&&<p role="status" className="keeper-total-error">Entered total {score.writtenTotal} · Arrows add up to {current.total}</p>}
        {current.differences&&!recovery.outstanding&&!blocked&&<ArrowDifferences records={current.differences}/>}
        {score.source==='paper'&&<p className="notice">This is a paper record. Continue transcription in Paper & photos; its original evidence remains attached.</p>}{error&&<div className="notice error" role="alert">{error}</div>}{currentVisit&&assignment?.status==='resolved'&&currentVisit.id!==assignment.visit.id&&<p className="notice">This record retains its original shooting visit. The current assignment for this end is different.</p>}{score.contextReview&&<p className="notice error">{score.contextReview.reason} Original marks and lane context are retained. An official must review the shooting context in Evidence and review.</p>}{blocked&&local&&<div className="notice error">{local.reason||'This device and server have different versions.'} Your saved marks are retained. Review this end with an administrator before continuing.</div>}
      </section>
      <section className="recent-table" aria-label="Previous ends">
        <div className="recent-title"><h3><span>{entry.name} · </span>Recent ends</h3><button type="button" className="score-link" disabled={navigationBlocked} onClick={()=>openSheet('card')}>View full scorecard <ChevronRight size={15}/></button></div>
        {recent.length>0&&<><div className="recent-line recent-labels"><span>End</span><span>Arrow values</span><span>Total</span></div>
          {recent.map(row=><div className="recent-line" key={row.end}>
            <span>{row.end}</span><span className="previous-end-marks">{row.values}</span><span>{row.total??'—'}{!row.complete&&row.total!==null?' so far':''}</span>
          </div>)}</>}
      </section>
      <div className="capture-finish">
        <div className="running-line"><strong>Round total {running??'—'}{running!==null&&history.some(row=>!row.complete)?' so far':''}</strong>
          <button className="score-link" aria-label="Undo" disabled={editDisabled||!local?.history.length} onClick={e=>{focus.after(e);selectedMarkRef.current=null;setSelectedMark(null);capture(s=>s,'undo','Undo latest local change');}}><Undo2 size={16}/> Undo arrow</button>
        </div>
        {groupEntries.length>1&&!groupDone?<button className="btn primary next-archer" disabled={navigationBlocked} onClick={e=>{focus.after(e,'archer');go({entryId:groupEntries[archerPosition%groupEntries.length].id});}}>Next Archer <ChevronRight size={19}/></button>
          :end<preset.ends?<button className="btn primary next-archer" disabled={navigationBlocked} onClick={e=>{focus.after(e,'archer');nextEnd();}}>Go to end {end+1} <ChevronRight size={19}/></button>
          :<button className="btn primary next-archer" disabled={navigationBlocked} onClick={()=>openSheet('card')}>Review scorecard</button>}
        {roster.length>1&&archerPosition===roster.length&&incomplete.length>0&&<button className="score-link" disabled={navigationBlocked} onClick={()=>openSheet('archers')}>{incomplete.length} unfinished · Review group</button>}
      </div>
      <details className="entry-summary">
        <summary>Entry and shooting details</summary>
        <p>#{currentVisit?.setup?.archerNumber??entry.archerNumber} · {shownSetup&&capturedDivision(entry,shownSetup.division)||'Unclassified'} · {shownSetup?.bow||'Historical bow unknown'}</p>
        <p>{currentVisit?[data.groups.find(g=>g.id===currentVisit.groupId)?.name,laneName(currentVisit.id),currentVisit.distance+currentVisit.unit,currentVisit.face].filter(Boolean).join(' · '):'Historical shooting setup unknown'}</p>
        <p>{preset.name} · {preset.ends} {preset.ends===1?'end':'ends'} × {preset.arrowsPerEnd} {preset.arrowsPerEnd===1?'arrow':'arrows'} · {policy==='double'?'Two independent records':'Single record'}</p>
        <p>Keeper {grant.keeperName} · {recordLabel(grant)}</p>
        {score.source==='digital'&&(score.writtenTotal!==undefined?
         <p>Entered total {score.writtenTotal}{validation?.complete&&' · Calculated total '+validation.total}</p>:
         validation?.complete&&<EnteredTotal key={key} end={end} disabled={editDisabled}
          onRecord={total=>capture(current=>current,'marks','Record end total '+total,total)}/>)}
        {policy==='double'&&<p>Both scorers see differences once both ends sync.</p>}
      </details>
    </div>}
  </div>;
}
