import {showFocusedSection} from '../section-row';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {RefreshCw} from 'lucide-react';
import {api,ApiFailure,post} from '../api';
import {useAuthCooldown} from '../auth-cooldown';
import {buildEventCommand,checkedEventDetail,checkedEventList,checkedEventOptions,checkedEventReceipt,configurationDefinition,registrationStatus,eventCommandPath,mergeEventPage,reviewEventDraft,type ConfigurationDraft,type EventCommand,type EventDetail,type EventList,type EventOptions,type EventPreset,type EventReceipt} from '../event-commands';
import type {Vault} from '../persistence';
import {EventCommandForm,eventDraftKey,useEventEditor} from './EventCommandForm';
import {PracticeFormatPicker} from './PracticeFormatPicker';
import {EventHistory,eventActionLabels} from './EventHistory';
import {EventOrganizers} from './EventOrganizers';
import {EntryRegistration} from './EntryRegistration';
import {LiveScoring} from './LiveScoring';
import {EventOperations} from './EventOperations';
import {EventReviewOperations} from './EventReviewOperations';
import {EventOverview} from './EventOverview';
import {EventHoldControls} from './EventHoldControls';
import {HoldNotice} from './HoldNotice';
import {eventStanding,eventWhen} from '../event-hold';
import type {OverviewTarget,PreparationChoice,ReviewChoice} from '../event-overview';
import {Field,type ViewProps} from './shared';

type Props=ViewProps&{vault:Vault;onCheckIn?:(eventId:string)=>void};
const errorText=(cause:unknown)=>cause instanceof Error?cause.message:'The event request could not be completed.';
function EventConfigurationForm({data,vault,options,detail,onReceived,onDenied}:Pick<Props,'data'|'vault'>&{options:EventOptions;detail?:EventDetail;onReceived:(receipt:EventReceipt)=>Promise<void>;onDenied:()=>void}){
 const [reviewedDetail,setReviewedDetail]=useState<EventDetail|null>(null),effectiveDetail=reviewedDetail&&reviewedDetail.revision>(detail?.revision??0)?reviewedDetail:detail;
 const [createdFormat,setCreatedFormat]=useState<EventPreset|null>(null);
 const formatScope=detail?.eventId??'new-event',formatDraftKey=eventDraftKey(data,['practice-format',formatScope]);
 const [formatIncomplete,setFormatIncomplete]=useState(()=>!!vault.readDraft(formatDraftKey));
 const formats=[...new Map([...options.presets,...data.presets.map(p=>({id:p.id,name:p.name,version:p.version,recordPolicy:p.recordPolicy,distance:p.distance,unit:p.unit,face:p.face})),...(createdFormat?[createdFormat]:[])].map(p=>[JSON.stringify([p.id,p.version]),p] as const)).values()];
 const fresh=(settings:Pick<ConfigurationDraft,'host'|'registrationOpen'|'guestRequests'>|null|undefined=detail?.host):ConfigurationDraft=>{const preset=formats[0],club=options.clubs.length===1?options.clubs[0]:undefined;return {commandId:crypto.randomUUID(),id:detail?.eventId??crypto.randomUUID(),expectedVersion:detail?.event.version??0,reason:'Set up this event.',definition:detail?configurationDefinition(detail.event):{name:'',date:new Date().toISOString().slice(0,10),timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC',presetId:preset?.id??'',presetVersion:preset?.version??1,recordPolicy:preset?.recordPolicy??'single'},host:settings?.host??(club?{kind:'club',clubId:club.id,clubVersion:club.revision,name:club.name}:{kind:'independent',name:data.user.name}),registrationOpen:settings?.registrationOpen??false,...(settings?.guestRequests?{guestRequests:true}:{})};};
 const editor=useEventEditor({data,vault,scope:['configuration',...(detail?['event',detail.eventId]:['new-event'])],currentVersion:detail?.event.version??0,fresh,build:draft=>buildEventCommand('configuration',draft,data) as unknown as Record<string,unknown>,send:async(body,signal)=>checkedEventReceipt(await post<unknown>(eventCommandPath('configuration'),body,{signal}),data,'configuration',body as unknown as EventCommand,data.user.id),after:receipt=>{if(!detail)return fresh();const record=receipt.record as Extract<EventReceipt['record'],{event:unknown}>;return {...fresh(record.host),id:receipt.eventId,expectedVersion:record.event.version,definition:configurationDefinition(record.event)};},review:async(draft,signal)=>{const result=await reviewEventDraft('configuration',draft,data,path=>api(path,{signal}));if(result.detail)setReviewedDetail(result.detail);return {...result,value:result.value as ConfigurationDraft};},onReceived,onDenied});
 const definition=editor.value.definition,host=editor.value.host,define=(patch:Partial<typeof definition>)=>void editor.edit({definition:{...editor.draft.controller.snapshot().value.definition,...patch}}),checkIn=definition.checkIn??{required:false,checklist:[]};
 const canChangeHost=!effectiveDetail||effectiveDetail.canChangeHost,postponed=effectiveDetail?.event.hold?.state==='postponed';
 return <EventCommandForm editor={editor} label={detail?'Event details':'Create event'} submitLabel={detail?'Save event details':'Create event'} reviewText="I reviewed the event details" canSubmit={!!definition.presetId&&!formatIncomplete&&(host.kind==='club'||host.kind==='independent'&&!!host.name.trim()||!!detail&&host.kind==='unknown')}>
  <div className="grid"><Field label="Event name"><input required maxLength={200} value={definition.name} onChange={event=>define({name:event.target.value})}/></Field><Field label="Event date"><input required type="date" value={definition.date} disabled={postponed} onChange={event=>define({date:event.target.value})}/></Field></div>
  {postponed&&<p className="hint">This event is postponed. Use Change above to set its date.</p>}
  <Field label="Event host"><select required value={host.kind==='club'?'club:'+host.clubId:host.kind} disabled={!canChangeHost} onChange={event=>{
   if(event.target.value==='independent'){void editor.edit({host:{kind:'independent',name:data.user.name}});return;}
   const club=options.clubs.find(row=>'club:'+row.id===event.target.value);
   if(club)void editor.edit({host:{kind:'club',clubId:club.id,clubVersion:club.revision,name:club.name}});
  }}>
   {host.kind==='unknown'&&<option value="unknown">Host not recorded</option>}
   <option value="independent">Independent organizer (no club)</option>
   {host.kind==='club'&&!options.clubs.some(club=>club.id===host.clubId)&&<option value={'club:'+host.clubId}>{host.name}</option>}
   {options.clubs.map(club=><option key={club.id} value={'club:'+club.id}>{club.name}</option>)}
  </select></Field>
  {host.kind==='independent'&&<Field label="Organizer name"><input required maxLength={200} value={host.name} disabled={!canChangeHost} onChange={event=>void editor.edit({host:{kind:'independent',name:event.target.value}})}/></Field>}
  <PracticeFormatPicker data={data} vault={vault} scope={formatScope} formats={formats} selectedId={definition.presetId} selectedVersion={definition.presetVersion} policy={definition.recordPolicy} onIncomplete={setFormatIncomplete} onSelect={preset=>{setCreatedFormat(preset);define({presetId:preset.id,presetVersion:preset.version,recordPolicy:preset.recordPolicy});}}/>
  <label className="check-label"><input type="checkbox" checked={definition.allowSelfScoring??false} onChange={event=>define({allowSelfScoring:event.target.checked})}/>Allow self-scoring</label>
  {definition.allowSelfScoring&&<p className="muted">Choose archers in Preparation → Assignments.</p>}
  <details><summary>Advanced event settings</summary><div className="stack"><Field label="Event time zone"><input required maxLength={100} value={definition.timezone} onChange={event=>define({timezone:event.target.value})}/></Field><Field label="Score recording policy"><select value={definition.recordPolicy} onChange={event=>define({recordPolicy:event.target.value as 'single'|'double'})}><option value="single">One record</option><option value="double">Two independent records</option></select></Field>
   <fieldset className="stack"><legend>Registration</legend>
    <label className="check-label"><input type="checkbox" checked={editor.value.registrationOpen} onChange={event=>void editor.edit({registrationOpen:event.target.checked,guestRequests:undefined})}/>Allow registration requests</label>
    {editor.value.registrationOpen&&<>
     <label className="check-label"><input type="checkbox" checked={!!editor.value.guestRequests} onChange={event=>void editor.edit({guestRequests:event.target.checked?true:undefined})}/>Allow guest requests</label>
     <p className="hint">Signed-in archers without a club can request a place.</p>
    </>}
   </fieldset>
   <fieldset className="stack"><legend>Check-in</legend><label className="check-label"><input type="checkbox" checked={checkIn.required} onChange={event=>define({checkIn:{...checkIn,required:event.target.checked}})}/>Archers need to check in</label><p className="hint">Archers who haven’t checked in can still be scored.</p>{checkIn.checklist.map((item,index)=><div className="stack" key={item.id}><Field label={`Equipment check ${index+1}`}><input placeholder="e.g. Bow inspected" required maxLength={200} value={item.label} onChange={event=>define({checkIn:{...checkIn,checklist:checkIn.checklist.map(row=>row.id===item.id?{...row,label:event.target.value}:row)}})}/></Field><label className="check-label"><input type="checkbox" checked={item.required} onChange={event=>define({checkIn:{...checkIn,checklist:checkIn.checklist.map(row=>row.id===item.id?{...row,required:event.target.checked}:row)}})}/>Required to mark ready</label><button type="button" className="score-link" onClick={()=>define({checkIn:{...checkIn,checklist:checkIn.checklist.filter(row=>row.id!==item.id)}})}>Remove</button></div>)}<button className="btn club-add" type="button" disabled={checkIn.checklist.length>=50} onClick={()=>define({checkIn:{...checkIn,checklist:[...checkIn.checklist,{id:crypto.randomUUID(),label:'',required:true}]}})}>Add equipment check</button></fieldset></div></details>
 </EventCommandForm>;
}
export function EventsView({data,vault,refresh,pendingRounds,onCheckIn,lateScores}:Props&{lateScores?:string}){
 const opening=useRef(lateScores),[toLateScores,setToLateScores]=useState(!!lateScores),[review,setReview]=useState<ReviewChoice>(),[preparing,setPreparing]=useState<PreparationChoice>(),[liveRound,setLiveRound]=useState<string>();
 const [list,setList]=useState<EventList|null>(null),[detail,setDetail]=useState<EventDetail|null>(null),[options,setOptions]=useState<EventOptions|null>(null),[selected,setSelected]=useState(''),[creating,setCreating]=useState(false),[section,setSection]=useState<'details'|'registrations'|'organizers'|'preparation'|'tasks'|'live'|'review'|'audience'>('details'),[loading,setLoading]=useState(false),[error,setError]=useState(''),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 const scopeKey=JSON.stringify([data.siteId,data.generation,data.user.id]);
 function clearDenied(){request.current?.abort();setLoading(false);setSection('details');setList(null);setDetail(null);setOptions(null);setCreating(false);setSelected('');setError('You can’t access this event. Your drafts are saved on this device. Refresh when you have access.');}
 async function load(eventId=selected,page?:'registrations'|'access'|'people'|'accounts',newEvent=creating){
  if(!cooldown.ready())return;request.current?.abort();const controller=new AbortController();request.current=controller;setLoading(true);setError('');
  try{
   if(newEvent){const next=checkedEventOptions(await api<unknown>('/event-management/options',{signal:controller.signal}),data);if(!controller.signal.aborted)setOptions(next);}
   else if(eventId){const cursor=page&&detail?.[(page+'Next') as 'registrationsNext'],next=checkedEventDetail(await api<unknown>('/event-management/'+encodeURIComponent(eventId)+(page&&cursor?'?'+page+'After='+encodeURIComponent(cursor):''),{signal:controller.signal}),data,eventId);if(controller.signal.aborted)return;setDetail(page&&detail?mergeEventPage(detail,next,page):next);}
   else {const next=checkedEventList(await api<unknown>('/event-management',{signal:controller.signal}),data);if(!controller.signal.aborted)setList(next);}
  }catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);if(cause instanceof ApiFailure&&[401,403].includes(cause.status))clearDenied();setError(errorText(cause));}}
  finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setLoading(false);}
 }
 useEffect(()=>{setDetail(null);setList(null);setOptions(null);setCreating(false);const target=opening.current??'';opening.current=undefined;setSelected(target);if(target)setSection('review');else void load('',undefined,false);return()=>request.current?.abort();},[scopeKey]);
 useEffect(()=>{if(selected&&!creating)void load(selected,undefined,false);},[selected,creating,data.revision]);
 async function received(receipt:EventReceipt){if(creating){setCreating(false);setOptions(null);setSelected(receipt.eventId);setSection('details');}else await load(receipt.eventId,undefined,false);await refresh();}
 const sections=useRef<HTMLElement>(null),shown=!!detail;
 useLayoutEffect(()=>{
  const row=sections.current,tab=row?.querySelector<HTMLElement>('[aria-pressed="true"]');
  if(row&&tab)row.scrollLeft=tab.offsetLeft-row.offsetLeft-(row.clientWidth-tab.offsetWidth)/2;
 },[section,shown]);
 function select(eventId:string){request.current?.abort();setDetail(null);setOptions(null);setCreating(false);setSection('details');setToLateScores(false);setSelected(eventId);}
 function backToList(){select('');void load('',undefined,false);}
 function openOverview(target:OverviewTarget){
  if(target.section==='check-in'){onCheckIn?.(selected);return;}
  setReview(target.section==='review'?target.review:undefined);setPreparing('open'in target?target.open:undefined);setLiveRound('roundId'in target?target.roundId:undefined);setSection(target.section);window.scrollTo(0,0);
 }
 const canViewRegistrations=!!detail&&(detail.actions.includes('register')||detail.canRequest||detail.registrations.length>0);
 const canMonitor=!!detail?.actions.includes('monitor');
 const live=section==='live'&&canMonitor;
 const waiting=pendingRounds?.some(ref=>ref.eventId===detail?.eventId);
 const waitForScores=<p className="notice" role="status">Sync your changes before reviewing this event.</p>;
 const canPrepare=!!detail&&detail.actions.some(action=>['prepare','assign-tasks','rule'].includes(action)),canReview=!!detail&&detail.actions.some(action=>['correct','publish'].includes(action)),canManageAudience=!!detail&&detail.actions.includes('audience');
 const props=detail?{data,vault,detail,onReceived:received,onDenied:clearDenied}:null;
 return <div className="stack" key={scopeKey}>
 {live&&detail?<div className="live-event-bar"><button type="button" className="btn" onClick={()=>setSection('details')}>Event details</button><h1>{detail.event.name}</h1></div>:
 selected&&!creating?<div className="live-event-bar"><button type="button" className="btn" onClick={backToList}>All events</button><div className="event-title"><h1>{detail?.event.name??list?.events.find(row=>row.event.id===selected)?.event.name??'Event'}</h1><button type="button" className="btn" aria-label="Refresh events" disabled={loading||cooldown.seconds>0} onClick={()=>void load()}><RefreshCw aria-hidden size={17}/></button></div></div>:
 <div className="section-header"><div><h1>Events</h1><p className="muted">Hosts, registration and organizer access.</p></div><button type="button" className="btn" disabled={loading||cooldown.seconds>0} onClick={()=>void load()}>Refresh events</button></div>}
 {error&&<p role="alert" className="notice error">{error}</p>}{!live&&loading&&!(creating?options:selected?detail:list)&&<p role="status">Loading event details…</p>}{creating&&<button type="button" className="btn" onClick={backToList}>All events</button>}{!selected&&!creating&&<section aria-label="Available events" className="stack">{list?.canCreate&&<button type="button" className="btn primary" onClick={()=>{setCreating(true);void load('',undefined,true);}}>Create event</button>}{list?.events.map(row=><article className="panel stack" key={row.event.id}><h2>{row.event.name}</h2><p>{eventWhen(row.event)} · {eventStanding(row.event)}</p>{row.event.hold?.note&&<p>{row.event.hold.note}</p>}<p className="hint">{row.actions.length?row.actions.map(action=>eventActionLabels[action]).join(', '):row.canRequest?'Registration requests available':'Your registrations'}</p><button type="button" className="btn" onClick={()=>select(row.event.id)}>Open event {row.event.name}</button></article>)}{list&&!list.events.length&&<p>No events are currently available for this account.</p>}</section>}{creating&&options&&options.canCreate&&<EventConfigurationForm data={data} vault={vault} options={options} onReceived={received} onDenied={clearDenied}/>} {detail&&props&&<>
 {live&&(waiting?<><HoldNotice hold={detail.event.hold}/>{waitForScores}</>:<LiveScoring key={JSON.stringify([detail.eventId,liveRound])} initialRound={liveRound} data={data} vault={vault} eventId={detail.eventId} actions={detail.actions} refresh={refresh} onDenied={clearDenied} openTasks={roundId=>{setPreparing({part:'tasks',roundId});setSection('tasks');}}/>)}
 {!live&&<><section className="panel event-heading" aria-label="Event"><HoldNotice hold={detail.event.hold}/><div><p>{eventWhen(detail.event)} · {detail.event.timezone} · {eventStanding(detail.event)}</p><p>{detail.host&&detail.host.host.kind!=='unknown'?'Hosted by '+detail.host.host.name+'.':'Host not recorded.'} {detail.event.hold?.state==='cancelled'?'New entries are closed.':registrationStatus(detail.host)}</p></div>
  {detail.actions.includes('configure')&&<EventHoldControls key={detail.eventId} data={data} vault={vault} detail={detail} onDenied={clearDenied} onChanged={async()=>{await load(detail.eventId,undefined,false);await refresh();}}/>}</section>
 <nav ref={sections} onFocus={showFocusedSection} className="club-nav event-sections" aria-label="Event management sections">
 {canMonitor&&<button type="button" onClick={()=>{setLiveRound(undefined);setSection('live');}}>Live scoring</button>}
 <button type="button" aria-pressed={section==='details'} onClick={()=>setSection('details')}>Event details</button>{canViewRegistrations&&<button type="button" aria-pressed={section==='registrations'} onClick={()=>setSection('registrations')}>Registrations</button>}{detail.actions.includes('manage-access')&&<button type="button" aria-pressed={section==='organizers'} onClick={()=>setSection('organizers')}>Organizers</button>}{canPrepare&&<button type="button" aria-pressed={section==='preparation'||section==='tasks'} onClick={()=>{setPreparing(undefined);setSection('preparation');}}>Preparation</button>}{canReview&&<button type="button" aria-pressed={section==='review'} onClick={()=>{setReview(undefined);setSection('review');}}>Review and publication</button>}{canManageAudience&&<button type="button" aria-pressed={section==='audience'} onClick={()=>setSection('audience')}>Audience controls</button>}</nav>
 {section==='details'&&<EventOverview key={detail.eventId} data={data} eventId={detail.eventId} status={detail.event.status} hold={detail.event.hold} actions={detail.actions} waiting={!!waiting} onOpen={openOverview}/>}</>}
 {section==='details'&&<div className="stack">{detail.actions.includes('configure')?<EventConfigurationForm key={detail.eventId} data={data} vault={vault} detail={detail} options={{siteId:detail.siteId,generation:detail.generation,revision:detail.revision,canCreate:false,clubs:detail.clubs,presets:detail.presets}} onReceived={received} onDenied={clearDenied}/>:detail.canRequest?<button type="button" className="btn primary" onClick={()=>setSection('registrations')}>Request a place</button>:<p className="notice">You have read-only access to this event.</p>}{detail.host&&detail.actions.length>0&&<EventHistory data={data} eventId={detail.eventId} kind="host" recordId={detail.host.id} version={detail.host.revision}/>}</div>}{section==='registrations'&&canViewRegistrations&&<EntryRegistration key={detail.eventId} {...props} refresh={refresh} loading={loading} loadMore={kind=>void load(selected,kind,false)}/>} {section==='organizers'&&detail.actions.includes('manage-access')&&<EventOrganizers key={detail.eventId} {...props} loading={loading} loadMore={kind=>void load(selected,kind,false)}/>}{(section==='preparation'||section==='tasks')&&canPrepare&&<EventOperations key={JSON.stringify([section,preparing])} open={preparing} data={data} vault={vault} eventId={detail.eventId} refresh={refresh} onDenied={clearDenied}/>} {section==='review'&&canReview&&(waiting?waitForScores:<EventReviewOperations key={JSON.stringify(review??null)} initial={review} event={detail.event} data={data} vault={vault} eventId={detail.eventId} actions={detail.actions} refresh={refresh} onDenied={clearDenied} mode="review" initialKind={toLateScores?'submissions':undefined}/>)}{section==='audience'&&canManageAudience&&<EventReviewOperations event={detail.event} data={data} vault={vault} eventId={detail.eventId} actions={detail.actions} refresh={refresh} onDenied={clearDenied} mode="audience"/>}</>}</div>;
}
