import {roundState} from '../labels';
import {useEffect,useRef,useState} from 'react';
import type {Event,Preset,RecordPolicy,Round} from '../../domain/types';
import {roundsForEvent,roundPolicy} from '../../domain/rounds';
import {post} from '../api';
import {useCheckInDraft} from '../check-in-drafts';
import {formDraftKey,unsavedMark,useNewDraft} from '../form-drafts';
import type {Vault} from '../persistence';
import {DraftState,refreshAfterConflict} from './DraftState';
import {HoldNotice} from './HoldNotice';
import {Field,Feedback,useAction,dateTime} from './shared';
import type {ViewProps} from './shared';

type Props=ViewProps&{vault:Vault};
type Received={round:Round&{_version:number}};
const roundVersion=(round:Round|undefined)=>(round as (Round&{_version?:number})|undefined)?._version??0;
const presetRef=(value:{presetId:string;presetVersion:number})=>`${value.presetId}@${value.presetVersion}`;
const policyName=(policy:RecordPolicy)=>policy==='double'?'Double scoring':'Single record';
const presetByRef=(data:Props['data'],ref:string)=>data.presets.find(p=>`${p.id}@${p.version}`===ref);
const presetName=(data:Props['data'],ref:string)=>presetByRef(data,ref)?.name??'Preset unavailable';
const rulesFixed=(round:Round)=>!!round.sealedAt||round.status!=='draft';
const fixedRow=(now:boolean,yours:boolean)=>({label:'Rules',now:now?'Fixed':'Not fixed',yours:yours?'Fixed':'Not fixed'});
function PresetField({presets,value,disabled,change}:{presets:Preset[];value:string;disabled:boolean;change:(value:string)=>void}){
 return <Field label="Round scoring preset"><select required value={value} disabled={disabled} onChange={e=>change(e.target.value)}>{presets.map(p=><option key={`${p.id}@${p.version}`} value={`${p.id}@${p.version}`}>{p.name} · {p.ends} × {p.arrowsPerEnd} arrows</option>)}</select></Field>;
}
const pinned=<p className="muted">Rules lock when the round opens or you assign the first scorer. Offline scores keep their original rules.</p>;

function NewRound({data,vault,event,refresh,onCreated}:Props&{event:Event;onCreated:(round:Round)=>void}) {
 const draft=useNewDraft(vault,formDraftKey(data,'round-new',event.id),{name:'',presetKey:presetRef(event),policy:event.recordPolicy},id=>data.rounds?.some(r=>r.id===id)??false);
 const {value,edit,pending,stale}=draft,action=useAction(refresh),locked=event.status==='closed',published=event.status==='published',disabled=action.busy||stale;
 const shown=useRef(true);useEffect(()=>{shown.current=true;return ()=>{shown.current=false;};},[]);
 const created=data.rounds?.find(r=>r.id===value.id);
 return <div className="stack"><form className="stack" aria-label="New round" onSubmit={e=>{e.preventDefault();void action.run(async()=>{
  const {round}=await refreshAfterConflict(draft.send(value=>{const preset=presetByRef(data,value.presetKey);if(!preset)throw Error('Select an available scoring preset.');return {id:value.id,eventId:event.id,name:value.name,presetId:preset.id,presetVersion:preset.version,recordPolicy:value.policy};},body=>post<Received>('/api/rounds',body)),refresh);
  // Someone who has moved on, or typed another round meanwhile, stays where they are.
  if(shown.current&&draft.settled())onCreated(round);
 },'Round created.');}}><div className="grid"><Field label="Round name"><input required maxLength={200} value={value.name} disabled={disabled} onChange={e=>edit({name:e.target.value})}/></Field><PresetField presets={data.presets} value={value.presetKey} disabled={disabled} change={presetKey=>edit({presetKey})}/><Field label="Round recording policy"><select value={value.policy} disabled={disabled} onChange={e=>edit({policy:e.target.value as RecordPolicy})}><option value="single">Single record</option><option value="double">Double scoring</option></select></Field></div><button className="btn primary" disabled={disabled||!pending&&(locked||published||!presetByRef(data,value.presetKey))}>Create round</button></form>
 {locked&&<p className="notice">Reopen this event in Events to edit rounds.</p>}{published&&<p className="notice">Reopen an existing round and give a reason before adding another.</p>}{pinned}
 {created&&stale&&<div className="notice stack" role="group" aria-label="Round already created"><p>{created.name} was already created. Your later changes are not saved.</p><div className="row"><button type="button" className="btn" onClick={()=>{draft.discard();onCreated(created);}}>Open {created.name}</button><button type="button" className="btn" onClick={draft.again}>Keep mine as another round</button></div></div>}
 <DraftState draft={{...draft,stale:false,dirty:draft.dirty&&!stale}} action={action} what="This round" noun="round" rows={[]} mark/></div>;
}

function RoundForm({data,vault,event,round:serverRound,refresh}:Props&{event:Event;round:Round}) {
 // A receipt can arrive before the refreshed site does.
 const [received,setReceived]=useState<Round>(),round=received&&roundVersion(received)>roundVersion(serverRound)?received:serverRound;
 const version=roundVersion(round),sealed=rulesFixed(round),currentPolicy=roundPolicy(round),locked=event.status==='closed',path=`/api/rounds/${encodeURIComponent(round.id)}`;
 const detailsOf=(round:Round)=>({name:round.name,presetKey:presetRef(round),sealed:rulesFixed(round)}),rulingOf=(round:Round)=>({policy:roundPolicy(round),reason:'',sealed:rulesFixed(round)});
 const details=useCheckInDraft(vault,formDraftKey(data,'round-details',round.id),detailsOf(round),[version]);
 const ruling=useCheckInDraft(vault,formDraftKey(data,'round-policy',round.id),rulingOf(round),[version]);
 const reopening=useCheckInDraft(vault,formDraftKey(data,'round-reopen',round.id),{reason:'',status:round.status},[version]);
 const action=useAction(refresh),detailsAction=useAction(refresh),rulingAction=useAction(refresh),reopenAction=useAction(refresh),busy=[action,detailsAction,rulingAction,reopenAction].some(item=>item.busy);
 // Keep the wording someone started with until they compare it with fixed rules.
 const asRuling=ruling.value.sealed;
 const [showPolicy,setShowPolicy]=useState(ruling.dirty);
 async function change(body:Record<string,unknown>,to:string){const result=await post<Received>(to,body);setReceived(result.round);return result;}
 const lifecycle=(to:'open'|'close')=>refreshAfterConflict(change({expectedVersion:version},`${path}/${to}`),refresh);
 const reopenRows=[{label:'Round',now:roundState(round.status),yours:roundState(reopening.value.status)},{label:'Reason',now:'',yours:reopening.value.reason}];
 return <div className="stack"><form className="stack" aria-label="Round details" onSubmit={e=>{e.preventDefault();void detailsAction.run(()=>refreshAfterConflict(details.send((value,expectedVersion)=>{
  const preset=presetByRef(data,value.presetKey);if(!preset)throw Error('Select an available scoring preset.');
  return {id:round.id,eventId:event.id,name:value.name,presetId:preset.id,presetVersion:preset.version,recordPolicy:currentPolicy,expectedVersion};
 },body=>change(body,'/api/rounds'),({round})=>({value:detailsOf(round),version:round._version})),refresh),'Draft round saved.');}}><div className="grid"><Field label="Round name"><input required maxLength={200} value={details.value.name} disabled={sealed||busy||details.stale} onChange={e=>details.edit({name:e.target.value})}/></Field><PresetField presets={data.presets} value={details.value.presetKey} disabled={sealed||busy||details.stale} change={presetKey=>details.edit({presetKey})}/><Field label="Round recording policy"><select value={currentPolicy} disabled><option value="single">Single record</option><option value="double">Double scoring</option></select></Field></div>{(!sealed||details.pending)&&<button className="btn primary" disabled={busy||details.stale||!details.pending&&(locked||event.status==='published'||!presetByRef(data,details.value.presetKey))}>Save draft round</button>}</form>
 <DraftState draft={details} action={detailsAction} what="This round" noun="round" load="Load latest round" mark keep={sealed?undefined:()=>details.keep({...details.value,sealed})} rows={[{label:'Name',now:round.name,yours:details.value.name},{label:'Preset',now:presetName(data,presetRef(round)),yours:presetName(data,details.value.presetKey)},fixedRow(sealed,details.value.sealed)]}/>
 {locked&&<p className="notice">Reopen this event in Events to edit rounds.</p>}{pinned}
 <div className="row"><span className="badge">{roundState(round.status)}</span>{round.sealedAt&&<span>Rules fixed {dateTime(round.sealedAt)}</span>}{round.status==='draft'&&<button className="btn" disabled={busy||locked||details.dirty} onClick={()=>void action.run(()=>lifecycle('open'),'Round opened.')}>Open round</button>}{round.status==='open'&&<button className="btn" disabled={busy||locked} onClick={()=>void action.run(()=>lifecycle('close'),'Round closed.')}>Close round</button>}</div>
 {round.status==='draft'&&details.dirty&&<p className="muted">Save or discard your round changes before opening it.</p>}
 {(round.status==='closed'||reopening.dirty)&&<section className="stack"><h3>Reopen this round</h3><p>Reopening sends published results back for review. The rules and earlier results stay on file.</p><form className="stack" onSubmit={e=>{e.preventDefault();void reopenAction.run(()=>refreshAfterConflict(reopening.send(({reason},expectedVersion)=>({expectedVersion,reason}),body=>change(body,`${path}/open`),({round})=>({value:{reason:'',status:round.status},version:round._version})),refresh),'Round reopened for review.');}}><Field label="Round reopening reason"><textarea required maxLength={2000} disabled={busy||reopening.stale} value={reopening.value.reason} onChange={e=>reopening.edit({reason:e.target.value})}/></Field><button className="btn primary" disabled={busy||reopening.stale||!reopening.pending&&(locked||!reopening.value.reason.trim())}>Reopen round for review</button></form>
 <DraftState draft={reopening} action={reopenAction} what="This round" noun="reason" load="Load latest round" mark keep={round.status==='closed'?()=>reopening.keep({...reopening.value,status:round.status}):undefined} rows={reopenRows}/></section>}
 {round.status!=='closed'&&!reopening.dirty&&<Feedback action={reopenAction}/>}
 <details className="stack" open={showPolicy} onToggle={e=>setShowPolicy(e.currentTarget.open)}><summary>Change scoring policy</summary><h3>{asRuling?'Official policy ruling':'Declare a pre-start policy override'}</h3><p>{asRuling?'A ruling changes how existing and future records in this whole round are assessed. Published results reopen for review. Double scoring requires two independent records. Review any disagreements.':'This change applies only to this round and must be made before assigning scorers.'}</p><form className="stack" onSubmit={e=>{e.preventDefault();void rulingAction.run(()=>refreshAfterConflict(ruling.send(({policy,reason},expectedVersion)=>({expectedVersion,policy,reason}),body=>change(body,`${path}/policy`),({round})=>({value:rulingOf(round),version:round._version})),refresh),asRuling?'Whole-round policy ruling recorded.':'Pre-start policy override recorded.');}}><Field label="Declared recording policy"><select value={ruling.value.policy} disabled={busy||ruling.stale} onChange={e=>ruling.edit({policy:e.target.value as RecordPolicy})}><option value="single">Single record</option><option value="double">Double scoring</option></select></Field><Field label={asRuling?'Policy ruling reason':'Policy override reason'}><textarea required maxLength={2000} value={ruling.value.reason} disabled={busy||ruling.stale} onChange={e=>ruling.edit({reason:e.target.value})}/></Field><button className="btn primary" disabled={busy||ruling.stale||!ruling.pending&&(locked||ruling.value.policy===currentPolicy||!ruling.value.reason.trim())}>{asRuling?'Record whole-round ruling':'Record pre-start override'}</button></form>
 <DraftState draft={ruling} action={rulingAction} what="This round" noun="policy" load="Load latest round" mark keep={()=>ruling.keep({...ruling.value,sealed})} rows={[{label:'Policy',now:policyName(currentPolicy),yours:policyName(ruling.value.policy)},{label:'Reason',now:'',yours:ruling.value.reason},fixedRow(sealed,ruling.value.sealed)]}/></details>
 <details><summary>Policy history</summary><ol>{round.policyDeclarations.map(declaration=><li key={declaration.id}><strong>{policyName(declaration.policy)}</strong> · {declaration.kind} · whole round · {dateTime(declaration.effectiveAt)}{declaration.reason&&<p>{declaration.reason}</p>}<small className="muted" style={{display:"block"}}>Recorded by {data.user.id===declaration.actorId?data.user.name:declaration.actorId==='legacy'?'Earlier event setup':declaration.actorId}</small></li>)}</ol></details>
 <Feedback action={action}/></div>;
}

export function RoundEditor({data,vault,refresh}:Props) {
 const [eventId,setEventId]=useState(data.events[0]?.id??''),[selected,setSelected]=useState(''),[createdRound,setCreatedRound]=useState<Round>();
 const event=data.events.find(e=>e.id===eventId)??data.events[0],rounds=event?roundsForEvent(data,event):[],round=rounds.find(r=>r.id===selected)??(createdRound?.id===selected&&createdRound.eventId===event?.id?createdRound:undefined);
 const newKey=(event:Event)=>formDraftKey(data,'round-new',event.id),roundKeys=(id:string)=>['round-details','round-policy','round-reopen'].map(form=>formDraftKey(data,form,id));
 const eventMark=(event:Event)=>unsavedMark(vault,newKey(event),...roundsForEvent(data,event).flatMap(r=>roundKeys(r.id)));
 return <section className="panel stack"><h2>Rounds and policy history</h2><div className="grid"><Field label="Rounds event"><select value={event?.id??''} onChange={e=>{setEventId(e.target.value);setSelected('');}}>{data.events.map(e=><option key={e.id} value={e.id}>{e.name}{eventMark(e)}</option>)}</select></Field><Field label="Choose round to manage"><select value={round?.id??''} onChange={e=>setSelected(e.target.value)}><option value="">Create new round{event&&unsavedMark(vault,newKey(event))}</option>{rounds.map(r=><option key={r.id} value={r.id}>{r.ordinal}. {r.name} · {roundState(r.status)}{unsavedMark(vault,...roundKeys(r.id))}</option>)}</select></Field></div><HoldNotice hold={event?.hold}/>{!event?<p className="muted">Create an event before adding its rounds.</p>:round?<RoundForm key={round.id} data={data} vault={vault} event={event} round={round} refresh={refresh}/>:<NewRound key={event.id} data={data} vault={vault} event={event} refresh={refresh} onCreated={value=>{setCreatedRound(value);setSelected(value.id);}}/>}</section>;
}
