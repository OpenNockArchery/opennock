import {useEffect,useRef,useState} from 'react';
import {bowChoices} from '../../domain/bows';
import type {EventRegistrationDefinition,EventRepresentation,EventRegistration} from '../../domain/event-management';
import {api,ApiFailure,post} from '../api';
import {useAuthCooldown} from '../auth-cooldown';
import {buildEventCommand,checkedEventReceipt,checkedEventRelationship,eventCommandPath,registrationDefinition,representationLabel,reviewEventDraft,type EventCommand,type EventDetail,type EventPerson,type EventReceipt,type RegistrationCurrent,type RegistrationDraft} from '../event-commands';
import {EventCommandForm,useEventEditor} from './EventCommandForm';
import {EventHistory} from './EventHistory';
import type {EventEditorProps} from './EventOrganizers';
import {MissingDivisions} from './MissingDivisions';
import {Field} from './shared';
export const registrationStateLabels={requested:'Requested',accepted:'Accepted',waitlisted:'Waitlisted',declined:'Declined',withdrawn:'Withdrawn'};
function AudienceNotice({detail}:{detail:EventDetail}){
 const audience=detail.audienceIdentity;
 const shown=(shared:boolean,identity:string)=>!shared?'Off':identity==='names'?'Names':'Archer numbers';
 return <aside className="notice" aria-label="Registration audience identity">
  <strong>Results visibility</strong>
  <dl className="registration-audience">
   <dt>Participants</dt><dd>Names</dd>
   <dt>Spectators</dt><dd>{shown(audience.spectatorSharing,audience.spectatorIdentity)}</dd>
   <dt>Venue display</dt><dd>{shown(audience.venueSharing,audience.venueIdentity)}</dd>
  </dl>
 </aside>;
}
type GuestProfile=NonNullable<EventDetail['guestProfile']>;
function GuestRequest({data,vault,detail,profile,onReceived,onDenied,onCancel}:EventEditorProps&{profile:GuestProfile;onCancel:()=>void}){
 const other=detail.registrations.filter(row=>row.personId===profile.id);
 const preset=detail.presets.find(row=>row.id===detail.event.presetId&&row.version===detail.event.presetVersion);
 function fresh():RegistrationDraft{
  // The organizer can replace this event-only number before accepting the entry.
  const archerNumber=other[0]?.setup.archerNumber??'G-'+crypto.randomUUID().slice(0,8).toUpperCase();
  return {commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedVersion:0,reason:'',
   newPerson:{...profile,bowTypes:[]},definition:{
    eventId:detail.eventId,entryId:crypto.randomUUID(),personId:profile.id,bow:'',state:'requested',
    hostRef:detail.host?{id:detail.host.id,version:detail.host.revision}:null,decisionReason:null,
    representation:{kind:'independent'},representationSource:{kind:'declared'},
    setup:{name:profile.name,archerNumber,division:'',distance:preset?.distance??0,unit:preset?.unit??'m',face:preset?.face??'',shootingOrder:false}
   }};
 }
 const editor=useEventEditor({data,vault,scope:['registration',detail.eventId,'guest',profile.id],currentVersion:0,fresh,
  build:draft=>buildEventCommand('registration',draft,data) as unknown as Record<string,unknown>,
  send:async(body,signal)=>checkedEventReceipt(await post<unknown>(eventCommandPath('registration'),body,{signal}),data,'registration',body as unknown as EventCommand,data.user.id),
  after:fresh,
  review:async(draft,signal)=>{
   const result=await reviewEventDraft('registration',draft,data,path=>api(path,{signal}));
   return {...result,value:result.value as RegistrationDraft};
  },onReceived,onDenied});
 const {definition}=editor.value,{representation,setup,bow}=definition;
 function represent(value:EventRepresentation){void editor.edit({definition:{...definition,representation:value}});}
 const valid=!!setup.face.trim()&&bowChoices.some(value=>value===bow)&&!other.some(row=>row.bow===bow)
  &&(representation.kind==='independent'||representation.kind==='external-club'&&!!representation.declaredName.trim());
 return <EventCommandForm editor={editor} label="Guest entry" submitLabel="Request entry" reviewText="" canSubmit={valid} onCancel={onCancel} compact>
  <p><strong>{profile.name}</strong> · {setup.distance} {setup.unit}{setup.face?' · '+setup.face:''}</p>
  <div className="grid">
   <Field label="Bow type"><select required value={bow} onChange={event=>{
    const next=event.target.value;
    void editor.edit({newPerson:{...profile,bowTypes:next?[next]:[]},definition:{...definition,bow:next}});
   }}>
    <option value="">Choose a bow</option>
    {bowChoices.map(value=><option key={value} disabled={other.some(row=>row.bow===value)}>{value}</option>)}
   </select></Field>
   <Field label="Representing"><select value={representation.kind} onChange={event=>represent(event.target.value==='external-club'?{kind:'external-club',declaredName:''}:{kind:'independent'})}>
    <option value="independent">Independent</option><option value="external-club">Another club</option>
   </select></Field>
   {representation.kind==='external-club'&&<Field label="Other club name"><input required maxLength={200} value={representation.declaredName} onChange={event=>represent({kind:'external-club',declaredName:event.target.value})}/></Field>}
   {!preset?.face&&<Field label="Target face"><input required maxLength={200} value={setup.face} onChange={event=>void editor.edit({definition:{...definition,setup:{...setup,face:event.target.value}}})}/></Field>}
  </div>
  <AudienceNotice detail={detail}/>
 </EventCommandForm>;
}
type Refreshed={refresh:()=>Promise<void>};
function RegistrationForm({data,vault,detail,onReceived,onDenied,refresh,personId,bow,current,newPerson=false,selectedPerson}:EventEditorProps&Refreshed&{personId?:string;bow?:string;current:RegistrationCurrent|null;newPerson?:boolean;selectedPerson?:EventPerson}){
 const [reviewedRecord,setReviewedRecord]=useState<RegistrationCurrent|null>(),[reviewedDetail,setReviewedDetail]=useState<EventDetail|null>(null);
 const effectiveCurrent=reviewedRecord&&(reviewedRecord.revision>(current?.revision??0))?reviewedRecord:current,effectiveDetail=reviewedDetail&&reviewedDetail.revision>detail.revision?reviewedDetail:detail;
 const fresh=():RegistrationDraft=>{
  const person=selectedPerson??detail.people.find(value=>value.id===personId),profileId=personId??crypto.randomUUID(),preset=detail.presets.find(value=>value.id===detail.event.presetId&&value.version===detail.event.presetVersion),other=detail.registrations.find(row=>row.personId===profileId&&row.captureLocked)??detail.registrations.find(row=>row.personId===profileId);
  return {commandId:crypto.randomUUID(),id:current?.id??crypto.randomUUID(),expectedVersion:current?.revision??0,reason:'',definition:current?{...registrationDefinition(current),...(!current.captureLocked&&other?.captureLocked?{setup:{...current.setup,archerNumber:other.setup.archerNumber}}:{})}:{eventId:detail.eventId,entryId:crypto.randomUUID(),personId:profileId,bow:bow??'',state:newPerson?'accepted':detail.allowedRegistrationStates.includes('requested')?'requested':detail.allowedRegistrationStates[0]??'requested',hostRef:detail.host?{id:detail.host.id,version:detail.host.revision}:null,representation:{kind:'unknown'},representationSource:{kind:'declared'},setup:{name:person?.name??'',archerNumber:other?.setup.archerNumber??'',division:'',distance:preset?.distance??0,unit:preset?.unit??'m',face:preset?.face??'',shootingOrder:false},decisionReason:null},...(newPerson?{newPerson:{id:profileId,name:'',bowTypes:[]}}:{})};
 };
 const participantEntry=!detail.actions.includes('register')&&effectiveCurrent;
 const canEditRequest=!!participantEntry&&participantEntry.state==='requested'&&detail.canRequest&&participantEntry.personId!==detail.guestProfile?.id;
 const [editing,setEditing]=useState(false);
 const [withdrawing,setWithdrawing]=useState(false);
 const editor=useEventEditor({data,vault,scope:['registration',detail.eventId,...(newPerson?['new-person']:['person',personId!,bow!])],currentVersion:current?.revision??0,fresh,build:draft=>buildEventCommand('registration',
  participantEntry&&withdrawing?{...draft,definition:{...registrationDefinition(participantEntry),state:'withdrawn'}}:draft,data) as unknown as Record<string,unknown>,send:async(body,signal)=>checkedEventReceipt(await post<unknown>(eventCommandPath('registration'),body,{signal}),data,'registration',body as unknown as EventCommand,data.user.id),after:receipt=>newPerson?fresh():({...fresh(),id:receipt.recordId,expectedVersion:(receipt.record as EventRegistration).revision,definition:registrationDefinition(receipt.record as EventRegistration),newPerson:undefined}),review:async(draft,signal)=>{const result=await reviewEventDraft('registration',draft,data,path=>api(path,{signal}));if(result.current!==undefined)setReviewedRecord(result.current as RegistrationCurrent|null);if(result.detail)setReviewedDetail(result.detail);return {...result,value:result.value as RegistrationDraft};},onReceived,onDenied});
 const definition=editor.value.definition,locked=!!effectiveCurrent?.captureLocked,define=(patch:Partial<EventRegistrationDefinition>)=>void editor.edit({definition:{...definition,...patch}}),setup=(patch:Partial<EventRegistrationDefinition['setup']>)=>define({setup:{...definition.setup,...patch}});
 const represent=(value:EventRepresentation)=>define({representation:value,representationSource:{kind:'declared'}}),stateOptions=newPerson?['accepted'] as const:!detail.actions.includes('register')?['requested'] as const:[...new Set([...effectiveDetail.allowedRegistrationStates.filter(state=>!locked||state==='accepted'||state==='withdrawn'),definition.state])];
 const canSubmit=effectiveDetail.allowedRegistrationStates.includes(definition.state)&&(!locked||['accepted','withdrawn'].includes(definition.state))&&(newPerson?bowChoices.some(bow=>bow===definition.bow):!!definition.bow.trim())&&!!definition.setup.archerNumber.trim();
 if(participantEntry&&(!canEditRequest||!editing)){
  const active=['requested','accepted','waitlisted'].includes(participantEntry.state);
  if(!active&&!editor.pending)return <p>{registrationStateLabels[participantEntry.state]}</p>;
  if(withdrawing||editor.pending)return <EventCommandForm editor={editor} label="Withdraw entry" submitLabel="Confirm withdrawal" reviewText="" canSubmit={active} compact onCancel={()=>setWithdrawing(false)}>
   <p>Withdraw {participantEntry.setup.name} from {detail.event.name} ({participantEntry.bow})?</p>
  </EventCommandForm>;
  return <>
   <AudienceNotice detail={effectiveDetail}/>
   <div className="row">{canEditRequest&&<button type="button" className="btn" onClick={()=>setEditing(true)}>Edit request</button>}<button type="button" className="btn" onClick={()=>setWithdrawing(true)}>Withdraw entry</button></div>
  </>;
 }
 const form=<EventCommandForm editor={editor} label={newPerson?'Register new archer':'Registration editor'} submitLabel={newPerson?'Create archer registration':'Save registration'} reviewText={definition.state==='accepted'?'I reviewed the archer, captured details, audience identity and acceptance':'I reviewed the archer, registration state and captured details'} canSubmit={canSubmit}>
  {editor.value.newPerson?<><Field label="New archer name"><input required maxLength={200} value={editor.value.newPerson.name} onChange={event=>void editor.edit({newPerson:{...editor.value.newPerson!,name:event.target.value},definition:{...definition,setup:{...definition.setup,name:event.target.value}}})}/></Field><Field label="Bow type"><select required value={definition.bow} onChange={event=>void editor.edit({newPerson:{...editor.value.newPerson!,bowTypes:event.target.value?[event.target.value]:[]},definition:{...definition,bow:event.target.value}})}>
   <option value="">Choose a bow</option>{bowChoices.map(bow=><option key={bow}>{bow}</option>)}
  </select></Field><p className="notice">This adds the archer to this event only.</p></>:<h3>{definition.setup.name} · {definition.bow}</h3>}
  {detail.actions.includes('register')&&<Field label="Registration state"><select value={definition.state} onChange={event=>define({state:event.target.value as typeof definition.state,...(event.target.value==='accepted'&&!locked?{hostRef:effectiveDetail.host?{id:effectiveDetail.host.id,version:effectiveDetail.host.revision}:null}:{})})}>{stateOptions.map(state=><option key={state} value={state} disabled={!effectiveDetail.allowedRegistrationStates.includes(state)}>{registrationStateLabels[state]}</option>)}</select></Field>}
  {locked&&<p className="notice">Entry details are locked after acceptance.</p>}
  <fieldset className="stack" disabled={locked}><legend>Entry details</legend><div className="grid"><Field label="Entry name"><input required maxLength={200} value={definition.setup.name} readOnly/></Field><Field label="Archer number"><input required maxLength={200} value={definition.setup.archerNumber} onChange={event=>setup({archerNumber:event.target.value})}/></Field></div><p className="hint">Use the same number for every bow this archer shoots.</p>
  <Field label="Representing"><select value={definition.representation.kind} onChange={event=>represent(event.target.value==='club'?{kind:'club',clubId:detail.clubs[0]?.id??'',clubVersion:detail.clubs[0]?.revision??1,name:detail.clubs[0]?.name??''}:event.target.value==='external-club'?{kind:'external-club',declaredName:''}:event.target.value==='independent'?{kind:'independent'}:{kind:'unknown'})}><option value="unknown">Not recorded</option><option value="club" disabled={!detail.clubs.length}>Workspace club</option><option value="external-club">Another club</option><option value="independent">Independent</option></select></Field>
  {definition.representation.kind==='club'&&<Field label="Represented club"><select required value={definition.representation.clubId} onChange={event=>{const club=detail.clubs.find(value=>value.id===event.target.value);if(club)represent({kind:'club',clubId:club.id,clubVersion:club.revision,name:club.name});}}>{!detail.clubs.some(club=>club.id===(definition.representation as {clubId:string}).clubId)&&<option value={definition.representation.clubId}>{definition.representation.name} (captured)</option>}{detail.clubs.map(club=><option key={club.id} value={club.id}>{club.name}</option>)}</select></Field>}
  {definition.representation.kind==='external-club'&&<Field label="Other club name"><input required maxLength={200} value={definition.representation.declaredName} onChange={event=>represent({kind:'external-club',declaredName:event.target.value})}/></Field>}
  <p className="hint">This won’t change club membership.</p><div className="grid"><Field label="Entry distance"><input type="number" min={0} max={1000} required value={definition.setup.distance} onChange={event=>setup({distance:event.target.valueAsNumber})}/></Field><Field label="Entry distance unit"><select value={definition.setup.unit} onChange={event=>setup({unit:event.target.value as 'm'|'yd'})}><option value="m">Metres</option><option value="yd">Yards</option></select></Field><Field label="Entry target face"><input required maxLength={200} value={definition.setup.face} onChange={event=>setup({face:event.target.value})}/></Field>
   {detail.actions.includes('register')&&!(locked&&!definition.setup.division)&&<Field label="Division (optional)"><input maxLength={200} value={definition.setup.division} onChange={event=>setup({division:event.target.value})}/></Field>}
  </div>
  {detail.actions.includes('register')&&!locked&&<p className="hint">A division is required to publish results.</p>}
  <label className="check-label"><input type="checkbox" checked={definition.setup.shootingOrder} onChange={event=>setup({shootingOrder:event.target.checked})}/>Record arrows in shooting order</label></fieldset>
  {detail.actions.includes('register')&&<Field label="Private registration decision"><textarea maxLength={2000} value={definition.decisionReason??''} onChange={event=>define({decisionReason:event.target.value||null})}/></Field>}
  {definition.state==='accepted'&&<AudienceNotice detail={effectiveDetail}/>}
 </EventCommandForm>;
 // Acceptance locks these details. A division left blank has its own control, before and after scoring.
 return <>{form}{locked&&effectiveCurrent?.state==='accepted'&&!effectiveCurrent.setup.division.trim()&&detail.actions.includes('register')&&
  <MissingDivisions data={data} vault={vault} eventId={detail.eventId} entryId={effectiveCurrent.entryId} onSaved={()=>refresh()}/>}</>;
}
function SelectedRegistration(props:EventEditorProps&Refreshed&{personId:string;bow:string}){
 const {data,detail,personId,bow,onDenied}=props,[current,setCurrent]=useState<RegistrationCurrent|null>(),[selectedPerson,setSelectedPerson]=useState<EventPerson>(),[error,setError]=useState(''),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 async function load(){if(!cooldown.ready())return;request.current?.abort();const controller=new AbortController();request.current=controller;setError('');try{const response=checkedEventRelationship(await api<unknown>(`/event-management/${encodeURIComponent(detail.eventId)}/relationship?kind=registration&targetId=${encodeURIComponent(personId)}&bow=${encodeURIComponent(bow)}`,{signal:controller.signal}),data,detail.eventId,'registration',personId,bow);if(!controller.signal.aborted){setCurrent(response.record as RegistrationCurrent|null);setSelectedPerson(response.person);}}catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(cause instanceof Error?cause.message:'Registration is unavailable.');if(cause instanceof ApiFailure&&[401,403].includes(cause.status)){setCurrent(undefined);onDenied();}}}finally{if(request.current===controller)request.current=null;}}
 useEffect(()=>{void load();return()=>request.current?.abort();},[detail.eventId,personId,bow,detail.revision]);
 return <>{error&&<p role="alert" className="error">{error}</p>}{error&&<button type="button" disabled={cooldown.seconds>0} onClick={()=>void load()}>Reload selected registration</button>}{current===undefined&&!error&&<p role="status">Checking the selected archer and bow…</p>}{current!==undefined&&<RegistrationForm {...props} current={current} selectedPerson={selectedPerson}/>}</>;
}
export function EntryRegistration(props:EventEditorProps&Refreshed&{loadMore:(kind:'registrations'|'people')=>void;loading:boolean}){
 const {data,detail,loading,loadMore}=props,[personId,setPersonId]=useState(''),[bow,setBow]=useState('');
 const [adding,setAdding]=useState<'guest'|'walk-in'|null>(null);
 function select(id='',choice=''){setPersonId(id);setBow(choice);setAdding(null);}
 async function received(receipt:EventReceipt){select();await props.onReceived(receipt);}
 const organizer=detail.actions.includes('register'),guest=detail.guestProfile;
 const people=detail.people.filter(row=>row.id!==guest?.id);
 const person=people.find(row=>row.id===personId),bows=[...new Set([...(person?.bowTypes??[]),...detail.registrations.filter(row=>row.personId===personId).map(row=>row.bow)])];
 const chosen=detail.registrations.some(row=>row.personId===personId&&row.bow===bow);
 const editor=personId&&bow?<SelectedRegistration key={JSON.stringify([personId,bow])} {...props} onReceived={received} personId={personId} bow={bow}/>:null;
 return <section className="stack" aria-label="Event registrations">
  <h2>{organizer?'Registrations':'My entries'}</h2>
  {detail.event.hold?.state==='cancelled'&&<p className="notice">New entries are closed because this event is cancelled.</p>}
  {!adding&&(guest||detail.canCreatePerson)&&<div className="row">
   {guest&&<button type="button" className="btn primary" onClick={()=>{select();setAdding('guest');}}>{detail.registrations.some(row=>row.personId===guest.id)?'Enter another bow':'Enter as a guest'}</button>}
   {detail.canCreatePerson&&<button type="button" className="btn" onClick={()=>{select();setAdding('walk-in');}}>Register new archer</button>}
  </div>}
  {adding==='guest'&&guest&&<GuestRequest key={guest.id} {...props} profile={guest} onReceived={received} onCancel={()=>select()}/>}
  {adding==='walk-in'&&detail.canCreatePerson&&<RegistrationForm key="new-person" {...props} onReceived={received} newPerson current={null}/>}
  {detail.registrations.map(row=><article className="panel stack" key={row.id}>
   <h3>{row.setup.name} · {row.bow}</h3>
   <p><strong>{registrationStateLabels[row.state]}</strong> · {representationLabel(row.representation)}</p>
   <p className="hint">{row.captureLocked?'Archer '+row.setup.archerNumber+' · ':''}{row.setup.distance} {row.setup.unit} · {row.setup.face}</p>
   {!organizer&&(row.state==='withdrawn'||row.state==='declined')?null:personId===row.personId&&bow===row.bow?<><div className="row"><button type="button" className="btn" onClick={()=>select()}>Close</button></div>{editor}</>:
    <div className="row"><button type="button" className="btn" aria-label={(organizer?'Review registration ':'View entry ')+row.setup.name+' · '+row.bow} onClick={()=>select(row.personId,row.bow)}>{organizer?'Review registration':'View entry'}</button></div>}
   <EventHistory data={data} eventId={detail.eventId} kind="registration" recordId={row.id} version={row.revision}/>
  </article>)}
  {organizer&&!detail.registrations.length&&<p>No registrations yet.</p>}
  {detail.registrationsNext&&<button type="button" disabled={loading} onClick={()=>loadMore('registrations')}>Load more registrations</button>}
  {!adding&&!chosen&&(organizer&&detail.event.hold?.state!=='cancelled'||detail.canRequest)&&(people.length>0||detail.peopleNext)&&<>
   <Field label="Existing archer"><select value={person?.id??''} onChange={event=>{
    const selected=people.find(row=>row.id===event.target.value);
    select(event.target.value,selected?.bowTypes.length===1?selected.bowTypes[0]:'');
   }}>
    <option value="">Choose an archer</option>{people.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
   </select></Field>
   {detail.peopleNext&&<button type="button" disabled={loading} onClick={()=>loadMore('people')}>Load more archers</button>}
   {person&&<Field label="Registration bow"><select value={bow} onChange={event=>setBow(event.target.value)}><option value="">Choose bow</option>{bows.map(value=><option key={value} value={value}>{value}</option>)}</select></Field>}
  </>}
  {!chosen&&editor}
 </section>;
}
