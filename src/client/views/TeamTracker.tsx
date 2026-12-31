import {useEffect,useMemo,useState} from 'react';
import './TeamTracker.css';
import {MetricEditor,MetricRanges} from './ComparisonSettings';
import type {Bootstrap,Cohort,User} from '../../domain/types';
import {defaultAnalysisMetrics} from '../../domain/analysis';
import {defaultPreset} from '../../domain/seed';
import {contextId,progressAccess,progressRestricted,seasonHistory,yearRange} from '../../domain/season';
import {roundIdOf} from '../../domain/types';
import {useTrackerClubs} from './useTrackerClubs';
import {TrackerResults,type Navigation} from './TrackerResults';
import {setupDescription} from './ComparisonWorksheet';
import {evaluateComparisonView,type ComparisonView,type ComparisonViewDefinition} from '../../domain/cohorts';
import {findRound,roundPreset,roundsForEvent} from '../../domain/rounds';
import {api,post} from '../api';
import {useCoachingDraft,type CoachingCommandDraft} from '../coaching-drafts';
import {Vault} from '../persistence';
import {Feedback,Field,id,useAction} from './shared';
import {archerNames} from '../labels';

type TrackerProps={data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;initialArcherId:string}&Navigation;
const draftKey=(data:Bootstrap,kind:string,scope:string)=>`coaching-${kind}:`+JSON.stringify([data.siteId,data.generation,data.user.id,scope]);
function DraftStatus({error,pending}:{error:string;pending:boolean}){if(error)return <p role="alert" className="error">Could not keep this change. Check available storage and try again.</p>;return pending?<p role="status" className="muted">Awaiting confirmation. Retry to check status.</p>:null;}
const localDate=()=>{const date=new Date();return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;};
function trackerPeriods(data:Bootstrap,from:string,to:string){
 const dates=[localDate(),from,to,...(data.activityDeclarations??[]).map(item=>item.occurredOn)].filter(Boolean);
 const years=[...new Set(dates.map(day=>day.slice(0,4)))].sort().reverse();
 const months=[...new Set(dates.map(day=>day.slice(0,7)))].sort().reverse();
 return [
  ...years.map(year=>{
   const {from,through}=yearRange(Number(year));
   return {value:year,label:year+' season',from,to:through};
  }),
  ...months.map(month=>{
   const first=month+'-01',date=new Date(first+'T12:00:00Z');
   const label=date.toLocaleDateString('en-GB',{month:'long',year:'numeric',timeZone:'UTC'});
   date.setUTCMonth(date.getUTCMonth()+1,0);
   return {value:month,label,from:first,to:date.toISOString().slice(0,10)};
  })
 ];
}
function recordedSetups(data:Bootstrap){
 const setups=new Map<string,ComparisonViewDefinition['setup']>();
 const entries=new Set(data.entries.map(e=>JSON.stringify([e.eventId,e.id])));
 const held=new Set(data.coachingRestrictions?.map(r=>JSON.stringify([r.eventId,r.roundId,r.entryId])));
 for(const visit of data.laneVisits){
  if(!visit.setup||!entries.has(JSON.stringify([visit.eventId,visit.entryId]))||held.has(JSON.stringify([visit.eventId,roundIdOf(visit),visit.entryId])))continue;
  const round=findRound(data,visit),preset=round&&roundPreset(data,round);
  if(!preset)continue;
  const setup={presetId:preset.id,presetVersion:preset.version,bow:visit.setup.bow,distance:visit.distance,unit:visit.unit,face:visit.face};
  setups.set(contextId(setup),setup);
 }
 return setups;
}
function initialDefinition(data:Bootstrap,archerId:string):ComparisonViewDefinition{
 const last=seasonHistory(data,archerId)?.rows.slice().reverse().find(row=>row.setup&&row.occurredOn);
 const year=last?.occurredOn?.slice(0,4)??String(new Date().getFullYear());
 const preset=data.presets.find(p=>p.id===last?.setup?.presetId&&p.version===last.setup.presetVersion)??data.presets[0]??defaultPreset;
 const setup=last?.setup??{presetId:preset.id,presetVersion:preset.version,bow:'Recurve',distance:preset.distance??18,unit:preset.unit??'m',face:preset.face??'40 cm'};
 return {population:{kind:'archers',archerIds:archerId?[archerId]:[]},from:year+'-01-01',to:year+'-12-31',setup,
  metrics:defaultAnalysisMetrics(preset),includeProvisional:false,doubleOnly:false,selection:{kind:'matching'},
  display:{tab:'archers',sort:'date-desc',columns:['total','arrowMean','status','coverage','notes']}};
}
interface ViewDraft extends CoachingCommandDraft{id:string;name:string;definition:ComparisonViewDefinition;expectedVersion:number;reason:string}
function ViewEditor({data,vault,refresh,initialArcherId,view,onOpenRound,onOpenArcher,freshness,onSelect}:TrackerProps&{view?:ComparisonView;/** An empty id stays on a new record, even if one saved earlier loads later. */onSelect:(id:string)=>void}){
 const action=useAction(refresh),fresh=():ViewDraft=>({id:view?.id??id(),commandId:id(),name:view?.name??'',definition:structuredClone(view?.definition??initialDefinition(data,initialArcherId)),expectedVersion:(view as ComparisonView&{_version?:number}|undefined)?._version??0,reason:''});
 const draft=useCoachingDraft(vault,draftKey(data,'comparison',view?.id??'new'),fresh),value=draft.value,d=value.definition,pending=!!value.submitted;
 // A restricted round supplies no setup. Refresh the placeholder when
 // scores become visible without replacing an edited or saved comparison.
 const restricted=progressRestricted(data,initialArcherId);
 useEffect(()=>{
  if(!view&&!restricted)draft.controller.resetUnedited(fresh);
 },[draft.controller,initialArcherId,restricted,view?.id]);
 const edit=(patch:Partial<ViewDraft>)=>{if(!view)onSelect('');void draft.controller.edit(patch).catch(error=>action.setError(String(error)));};
 const define=(patch:Partial<ComparisonViewDefinition>)=>edit({definition:{...d,...patch}});
 const clubId=d.population.kind==='club'?d.population.clubId:undefined;
 const {clubs,roster,message,directoryError,retry}=useTrackerClubs(data,clubId);
 const club=clubs.find(item=>item.id===clubId);
 const waiting=!!clubId&&!roster;
 const evaluation=useMemo(()=>evaluateComparisonView(d,data,{archerIds:data.people.map(p=>p.id),cohortIds:data.cohorts.map(c=>c.id),clubRoster:roster}),[d,data,roster]);
 const periods=useMemo(()=>trackerPeriods(data,d.from,d.to),[data.activityDeclarations,d.from,d.to]);
 const [custom,setCustom]=useState(false);
 const period=custom?undefined:periods.find(period=>period.from===d.from&&period.to===d.to);
 const [editing,setEditing]=useState(()=>pending||!!draft.error);
 const setups=useMemo(()=>recordedSetups(data),[data]);
 function changeSetup(setup:ComparisonViewDefinition['setup']){
  const preset=data.presets.find(p=>p.id===setup.presetId&&p.version===setup.presetVersion);
  const changed=setup.presetId!==d.setup.presetId||setup.presetVersion!==d.setup.presetVersion;
  define({setup,...(!view&&changed&&preset?{metrics:defaultAnalysisMetrics(preset)}:{})});
 }
 const allRounds=d.selection.kind!=='explicit'?[]:data.entries.flatMap(entry=>{const event=data.events.find(e=>e.id===entry.eventId);return event?roundsForEvent(data,event).map(round=>({eventId:event.id,entryId:entry.id,roundId:round.id,label:`${entry.name} · ${event.name} · ${round.name}`})):[];});
 const editable=!view||view.authorId===data.user.id, population=d.population;
 const submit=()=>action.run(async()=>{const response=await draft.controller.send(v=>({id:v.id,commandId:v.commandId,expectedVersion:v.expectedVersion,name:v.name,definition:v.definition,reason:v.expectedVersion===0?'Created comparison view.':'Updated comparison view.'}),body=>post<{view:ComparisonView&{_version:number}}>('/api/coaching/views',body).then(receipt=>{if(receipt.view?.id!==body.id||!receipt.view.history?.some(h=>h.id===body.commandId))throw new Error('Comparison receipt did not identify this saved view. Retry to check status.');return receipt;}),receipt=>!view?fresh():({...fresh(),id:receipt.view.id,name:receipt.view.name,definition:structuredClone(receipt.view.definition),expectedVersion:receipt.view._version}));if(!view&&draft.controller.unedited())onSelect(response.view.id);},'Saved.');
 return <div className="stack">
 <fieldset className="tracker-filters" disabled={pending||action.busy||!editable}>
 <Field label="Archer group">
  <select value={population.kind==='cohort'?'team:'+population.cohortId:clubId?'club:'+clubId:'archers'} onChange={e=>{
   const choice=e.target.value;
   if(choice.startsWith('club:'))define({population:{kind:'club',clubId:choice.slice(5)}});
   else if(choice.startsWith('team:'))define({population:{kind:'cohort',cohortId:choice.slice(5)}});
   else define({population:{kind:'archers',archerIds:initialArcherId?[initialArcherId]:[]}});
  }}>
   <option value="archers">{population.kind==='archers'&&population.archerIds.length===1?data.people.find(p=>p.id===population.archerIds[0])?.name??'Selected archer':population.kind==='archers'?population.archerIds.length+' selected archers':'Selected archers'}</option>
   {(clubs.length>0||clubId)&&<optgroup label="Clubs">
    {clubId&&!club&&<option value={'club:'+clubId} disabled>Selected club</option>}
    {clubs.map(c=><option key={c.id} value={'club:'+c.id}>{c.name}{c.active?'':' (inactive)'}</option>)}
   </optgroup>}
   {!!data.cohorts.length&&<optgroup label="Coaching teams">{data.cohorts.map(c=><option key={c.id} value={'team:'+c.id}>{c.name}</option>)}</optgroup>}
  </select>
 </Field>
 <Field label="Comparison period">
  <select value={period?.value??'custom'} onChange={e=>{
   const choice=periods.find(p=>p.value===e.target.value);
   setCustom(!choice);
   if(choice)define({from:choice.from,to:choice.to});
  }}>
   {periods.map(p=><option key={p.value} value={p.value}>{p.label}</option>)}
   <option value="custom">Custom dates</option>
  </select>
 </Field>
  <Field label="Team setup"><select value={contextId(d.setup)} onChange={e=>{const setup=setups.get(e.target.value);if(setup)changeSetup(setup);}}>
  {!setups.has(contextId(d.setup))&&<option value={contextId(d.setup)}>{setupDescription(data,d.setup)}</option>}
  {Array.from(setups,([key,setup])=><option value={key} key={key}>{setupDescription(data,setup)}</option>)}
 </select></Field>
 {!period&&<div className="tracker-dates">
 <Field label="Compare from"><input type="date" value={d.from} required onChange={e=>define({from:e.target.value})}/></Field><Field label="Compare through"><input type="date" value={d.to} required onChange={e=>define({to:e.target.value})}/></Field>
 </div>}
 </fieldset>
 {!clubId&&directoryError&&<button type="button" onClick={retry}>Reload club choices</button>}
 <details open={editing||pending||!!draft.error} onToggle={e=>setEditing(e.currentTarget.open)}><summary>Comparison settings</summary>
 <form className="stack" onSubmit={e=>{e.preventDefault();void submit();}} aria-label="Comparison view editor"><fieldset className="stack" disabled={pending||action.busy||!editable}><legend>{view?`Revise ${view.name}`:'Define a comparison view'}</legend><div className="grid"><Field label="Comparison name"><input value={value.name} required onChange={e=>edit({name:e.target.value})}/></Field></div>
 {d.population.kind==='archers'&&<fieldset><legend>Selected comparison archers</legend>
 {data.people.length<=500&&<button type="button" onClick={()=>define({population:{kind:'archers',archerIds:data.people.map(person=>person.id)}})}>All permitted archers</button>}{data.people.map(person=><label className="row" key={person.id}><input type="checkbox" checked={d.population.kind==='archers'&&d.population.archerIds.includes(person.id)} onChange={e=>{if(d.population.kind==='archers')define({population:{kind:'archers',archerIds:e.target.checked?[...d.population.archerIds,person.id]:d.population.archerIds.filter(value=>value!==person.id)}});}}/>{person.name}</label>)}</fieldset>}
 <div className="grid"><Field label="Comparison scoring format"><select value={`${d.setup.presetId}@${d.setup.presetVersion}`} onChange={e=>{const preset=data.presets.find(p=>`${p.id}@${p.version}`===e.target.value);if(preset)changeSetup({...d.setup,presetId:preset.id,presetVersion:preset.version});}}>{data.presets.map(p=><option key={`${p.id}@${p.version}`} value={`${p.id}@${p.version}`}>{p.name}</option>)}</select></Field><Field label="Comparison bow"><input value={d.setup.bow} required onChange={e=>define({setup:{...d.setup,bow:e.target.value}})}/></Field><Field label="Comparison distance"><input type="number" min="0" value={d.setup.distance} required onChange={e=>define({setup:{...d.setup,distance:Number(e.target.value)}})}/></Field><Field label="Comparison distance unit"><select value={d.setup.unit} onChange={e=>define({setup:{...d.setup,unit:e.target.value as 'm'|'yd'}})}><option value="m">m</option><option value="yd">yd</option></select></Field><Field label="Comparison target face"><input value={d.setup.face} required onChange={e=>define({setup:{...d.setup,face:e.target.value}})}/></Field></div>
 <MetricEditor metrics={d.metrics} preset={data.presets.find(p=>p.id===d.setup.presetId&&p.version===d.setup.presetVersion)} onChange={metrics=>define({metrics})}/>
 <div className="row"><label><input type="checkbox" checked={d.includeProvisional} onChange={e=>define({includeProvisional:e.target.checked})}/>Include complete provisional records, visibly labeled</label><label><input type="checkbox" checked={d.doubleOnly} onChange={e=>define({doubleOnly:e.target.checked})}/>Require verified double records</label></div>
 <Field label="Comparison record selection"><select value={d.selection.kind} onChange={e=>define({selection:e.target.value==='matching'?{kind:'matching'}:{kind:'explicit',rounds:[]}})}><option value="matching">All records matching these filters</option><option value="explicit">Only explicitly selected records</option></select></Field>
 {d.selection.kind==='explicit'&&<fieldset><legend>Explicit comparison records</legend>{allRounds.map(row=>{const key=JSON.stringify([row.eventId,row.roundId,row.entryId]),selected=d.selection.kind==='explicit'&&d.selection.rounds.some(item=>JSON.stringify([item.eventId,item.roundId,item.entryId])===key);return <label className="row" key={key}><input type="checkbox" checked={selected} onChange={e=>{if(d.selection.kind==='explicit')define({selection:{kind:'explicit',rounds:e.target.checked?[...d.selection.rounds,{eventId:row.eventId,roundId:row.roundId,entryId:row.entryId}]:d.selection.rounds.filter(item=>JSON.stringify([item.eventId,item.roundId,item.entryId])!==key)}});}}/>{row.label}</label>;})}</fieldset>}
 </fieldset><DraftStatus error={draft.error} pending={pending}/>{value.rejection&&<p role="alert">{value.rejection}</p>}<div className="row"><button disabled={action.busy||draft.saving||!editable||!!value.rejection||waiting&&!pending} type="submit">{pending?'Retry comparison save':view?'Save comparison':'Save comparison view'}</button>{pending&&value.rejection&&<button type="button" onClick={()=>void action.run(async()=>{await draft.controller.review();await draft.controller.edit({expectedVersion:(view as ComparisonView&{_version?:number}|undefined)?._version??0});},'Current comparison details loaded.')}>Review rejected comparison</button>}</div></form></details><Feedback action={action}/>
 {view&&<details><summary>Saved comparison history</summary>{view.history.map(revision=><details key={revision.id}><summary>Version {revision.version} · {revision.name} · {revision.at}</summary><p>{revision.actorName} · {revision.reason||'Initial definition'}</p><DefinitionHistory definition={revision.definition} data={data} clubs={clubs}/></details>)}</details>}
 {waiting&&<div className="row"><p className="tracker-muted" role="status">{message??'Checking club membership…'}</p>{message&&<button type="button" onClick={retry}>Retry roster</button>}</div>}
 <TrackerResults data={data} result={evaluation} definition={d} waiting={waiting} selectedArcherId={initialArcherId}
  population={population.kind==='cohort'?data.cohorts.find(c=>c.id===population.cohortId)?.name??'Team':clubId?club?.name??'Selected club':'Selected archers'}
  disabled={pending||action.busy||!editable} display={display=>define({display})}
  onOpenArcher={onOpenArcher} onOpenRound={onOpenRound} freshness={freshness}/>
 </div>;
}

interface CohortDraft extends CoachingCommandDraft{id:string;name:string;archerIds:string[];coachIds:string[];expectedVersion:number;reason:string}
function CohortEditor({data,vault,refresh,cohort,users,onSelect}:{data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;cohort?:Cohort;users:User[];/** An empty id stays on a new record, even if one saved earlier loads later. */onSelect:(id:string)=>void}){
 const action=useAction(refresh),fresh=():CohortDraft=>({id:cohort?.id??id(),commandId:id(),name:cohort?.name??'',archerIds:[...(cohort?.archerIds??[])],coachIds:[...(cohort?.coachIds??[])],expectedVersion:(cohort as Cohort&{_version?:number}|undefined)?._version??0,reason:''}),draft=useCoachingDraft(vault,draftKey(data,'cohort',cohort?.id??'new'),fresh),v=draft.value,pending=!!v.submitted;
 const edit=(patch:Partial<CohortDraft>)=>{if(!cohort)onSelect('');void draft.controller.edit(patch).catch(error=>action.setError(String(error)));};
 return <form className="stack" aria-label="Cohort authority editor" onSubmit={e=>{e.preventDefault();void action.run(async()=>{const result=await draft.controller.send(value=>({id:value.id,commandId:value.commandId,expectedVersion:value.expectedVersion,name:value.name,archerIds:value.archerIds,coachIds:value.coachIds,reason:value.expectedVersion===0?'Created coaching cohort.':'Updated coaching access.'}),body=>post<{cohort:Cohort&{_version:number}}>('/api/coaching/cohorts',body).then(receipt=>{if(receipt.cohort?.id!==body.id||!receipt.cohort.history?.some(h=>h.id===body.commandId))throw new Error('Cohort receipt did not confirm this command. The exact draft is retained.');return receipt;}),receipt=>!cohort?fresh():({...fresh(),id:receipt.cohort.id,name:receipt.cohort.name,archerIds:[...receipt.cohort.archerIds],coachIds:[...receipt.cohort.coachIds],expectedVersion:receipt.cohort._version}));if(!cohort&&draft.controller.unedited())onSelect(result.cohort.id);},'Saved.');}}><fieldset className="stack" disabled={pending||action.busy}><legend>{cohort?'Revise coaching authority':'Create coaching cohort'}</legend><Field label="Cohort name"><input value={v.name} required onChange={e=>edit({name:e.target.value})}/></Field><p className="muted">Selected archers and coaches can view private coaching records. Membership dates do not grant access.</p><fieldset><legend>Current authority archers</legend>{data.people.map(person=><label className="row" key={person.id}><input type="checkbox" checked={v.archerIds.includes(person.id)} onChange={e=>edit({archerIds:e.target.checked?[...v.archerIds,person.id]:v.archerIds.filter(value=>value!==person.id)})}/>{person.name}</label>)}</fieldset><fieldset><legend>Authorized coaches</legend>{users.filter(user=>user.roles.includes('coach')||v.coachIds.includes(user.id)).map(user=><label className="row" key={user.id}><input type="checkbox" checked={v.coachIds.includes(user.id)} onChange={e=>edit({coachIds:e.target.checked?[...v.coachIds,user.id]:v.coachIds.filter(value=>value!==user.id)})}/>{user.name}{!user.roles.includes('coach')&&' (no longer a coach)'}</label>)}{v.coachIds.filter(userId=>!users.some(user=>user.id===userId)).map(userId=><label className="row" key={userId}><input type="checkbox" checked onChange={()=>edit({coachIds:v.coachIds.filter(value=>value!==userId)})}/>Previously assigned coach ({userId})</label>)}</fieldset></fieldset><DraftStatus error={draft.error} pending={pending}/>{v.rejection&&<p role="alert">{v.rejection}</p>}<div className="row"><button disabled={action.busy||draft.saving||!!v.rejection}>{pending?'Retry cohort save':cohort?'Save team':'Create cohort'}</button>{v.rejection&&<button type="button" onClick={()=>void action.run(async()=>{await draft.controller.review();await draft.controller.edit({expectedVersion:(cohort as Cohort&{_version?:number}|undefined)?._version??0});},'Review the cohort definition before saving again.')}>Review rejected cohort</button>}</div><Feedback action={action}/>{cohort?.history&&<details><summary>Cohort scope history</summary>{cohort.history.map(revision=><details key={revision.id}><summary>Version {revision.version} · {revision.definition.name}</summary><p>{revision.reason}</p><p>{revision.legacy?'Original author and recorded date are unknown.':`Recorded ${revision.at} by ${users.find(user=>user.id===revision.actorId)?.name??revision.actorId}.`}</p><p>Authority archers: {revision.definition.archerIds.map(personId=>data.people.find(person=>person.id===personId)?.name??'Unavailable archer').join(', ')||'None'}.</p><p>Coaches: {revision.definition.coachIds.map(userId=>users.find(user=>user.id===userId)?.name??'Unavailable coach').join(', ')||'None'}.</p></details>)}</details>}</form>;
}
interface MembershipDraft extends CoachingCommandDraft{id:string;effectiveOn:string;member:boolean;reason:string;expectedPreviousId:string|null}
function MembershipEditor({data,vault,refresh,cohortId,archerId}:{data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;cohortId:string;archerId:string}){
 const history=(data.cohortMemberships??[]).filter(m=>m.cohortId===cohortId&&m.archerId===archerId).sort((a,b)=>a.sequence-b.sequence),latest=history.at(-1),action=useAction(refresh),fresh=():MembershipDraft=>({id:id(),commandId:id(),effectiveOn:localDate(),member:true,reason:'',expectedPreviousId:latest?.id??null}),draft=useCoachingDraft(vault,draftKey(data,'membership',JSON.stringify([cohortId,archerId])),fresh),v=draft.value,pending=!!v.submitted,stale=!pending&&v.expectedPreviousId!==(latest?.id??null);
 const edit=(patch:Partial<MembershipDraft>)=>void draft.controller.edit(patch).catch(error=>action.setError(String(error)));
 return <form className="stack" aria-label="Cohort membership editor" onSubmit={e=>{e.preventDefault();if(stale){action.setError('Membership changed since this draft began. Review the latest declaration first.');return;}void action.run(()=>draft.controller.send<{membership:{id:string;cohortId:string;archerId:string;effectiveOn:string;member:boolean}}>(value=>({id:value.id,cohortId,archerId,effectiveOn:value.effectiveOn,member:value.member,reason:value.member?`Joined cohort effective ${value.effectiveOn}.`:`Left cohort effective ${value.effectiveOn}.`,expectedPreviousId:value.expectedPreviousId,expectedRevision:data.revision}),body=>post<{membership:{id:string;cohortId:string;archerId:string;effectiveOn:string;member:boolean}}>('/api/coaching/membership',body).then(receipt=>{const m=receipt.membership;if(m?.id!==body.id||m.cohortId!==body.cohortId||m.archerId!==body.archerId||m.effectiveOn!==body.effectiveOn||m.member!==body.member)throw new Error('Membership receipt did not confirm this declaration. The exact draft is retained.');return receipt;}),receipt=>({...fresh(),expectedPreviousId:receipt.membership.id})),'Saved.');}}><fieldset className="stack" disabled={pending||action.busy}><legend>Cohort membership</legend><div className="grid"><Field label="Membership effective date"><input type="date" min={latest?.effectiveOn} value={v.effectiveOn} required onChange={e=>edit({effectiveOn:e.target.value})}/></Field><Field label="Membership change"><select value={v.member?'join':'leave'} onChange={e=>edit({member:e.target.value==='join'})}><option value="join">Join cohort</option><option value="leave">Leave cohort</option></select></Field></div></fieldset><DraftStatus error={draft.error} pending={pending}/>{v.rejection&&<p role="alert">{v.rejection}</p>}<div className="row"><button disabled={action.busy||draft.saving||!!v.rejection||stale}>{pending?'Retry membership save':'Record membership change'}</button>{(v.rejection||stale)&&<button type="button" onClick={()=>void action.run(async()=>{await draft.controller.review();await draft.controller.edit({id:id(),expectedPreviousId:latest?.id??null});},'Latest membership reviewed. Your draft content is retained.')}>Review latest membership</button>}</div><Feedback action={action}/>{stale&&<p className="notice">Membership changed since this draft began. Review the latest declaration before applying your retained change.</p>}<ol aria-label="Membership history">{history.map(m=><li key={m.id}>{m.effectiveOn}: {m.member?'Joined':'Left'}<p className="muted">Recorded {m.at}{m.actorId===data.user.id?` by ${data.user.name}`:''}.</p></li>)}</ol>{!history.length&&<p className="muted">No cohort membership history yet.</p>}</form>;
}
function CohortManagement({data,vault,refresh}:{data:Bootstrap;vault:Vault;refresh:()=>Promise<void>}){
 const [cohortId,setCohortId]=useState(''),[archerId,setArcherId]=useState(data.people[0]?.id??''),[users,setUsers]=useState<User[]>([]),[error,setError]=useState('');
 useEffect(()=>{void api<{users:User[]}>('/api/admin/users').then(result=>setUsers(result.users)).catch(error=>setError(String(error)));},[data.revision]);
 const cohort=data.cohorts.find(c=>c.id===cohortId);
 return <details><summary>Manage cohorts and effective membership</summary><div className="stack"><Field label="Cohort to create or revise"><select value={cohort?.id??''} onChange={e=>setCohortId(e.target.value)}><option value="">New cohort</option>{data.cohorts.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>{error&&<p role="alert">Coach directory unavailable: {error}</p>}<CohortEditor key={cohort?.id??'new'} data={data} vault={vault} refresh={refresh} cohort={cohort} users={users} onSelect={id=>setCohortId(current=>id&&data.cohorts.some(cohort=>cohort.id===current)?current:id)}/>{cohort&&<><Field label="Membership archer"><select value={archerId} onChange={e=>setArcherId(e.target.value)}>{[...archerNames(data.people,data.entries)].map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></Field>{archerId&&<MembershipEditor key={`${cohort.id}:${archerId}`} data={data} vault={vault} refresh={refresh} cohortId={cohort.id} archerId={archerId}/>}</>}</div></details>;
}
export function TeamTracker(props:TrackerProps){
 const data=useMemo(()=>{
  const people=props.data.people.filter(person=>progressAccess(props.data,person));
  const ids=new Set(people.map(person=>person.id));
  return {...props.data,people,entries:props.data.entries.filter(entry=>ids.has(entry.archerId))};
 },[props.data]);
 const [viewId,setViewId]=useState(''),view=props.data.comparisonViews?.find(item=>item.id===viewId);
 return <section className="panel stack team-tracker" aria-label="Saved comparisons and team tracker"><div className="tracker-heading"><div><h2>Team tracker</h2><p className="tracker-muted">Membership follows the date of each round.</p></div><Field label="Saved comparison view"><select value={view?.id??''} onChange={e=>setViewId(e.target.value)}><option value="">New comparison</option>{props.data.comparisonViews?.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></Field></div><ViewEditor key={view?.id??'new'} {...props} data={data} view={view} onSelect={id=>setViewId(current=>id&&props.data.comparisonViews?.some(item=>item.id===current)?current:id)}/>{props.data.user.roles.includes('admin')&&<CohortManagement data={props.data} vault={props.vault} refresh={props.refresh}/>}</section>;
}

function DefinitionHistory({definition:d,data,clubs}:{definition:ComparisonViewDefinition;data:Bootstrap;clubs:{id:string;name:string}[]}){
 const population=d.population;
 return <div className="stack"><p>Population: {population.kind==='cohort'?data.cohorts.find(cohort=>cohort.id===population.cohortId)?.name??'Unavailable team':population.kind==='club'?clubs.find(c=>c.id===population.clubId)?.name??'Selected club':population.archerIds.map(archerId=>data.people.find(person=>person.id===archerId)?.name??'Unavailable archer').join(', ')}. Dates: {d.from}–{d.to}, inclusive.</p><p>{data.presets.find(p=>p.id===d.setup.presetId&&p.version===d.setup.presetVersion)?.name??'Unavailable format'} v{d.setup.presetVersion} · {d.setup.bow} · {d.setup.distance} {d.setup.unit} · {d.setup.face}.</p><p>Metric algorithm {d.metrics.algorithmVersion}; positions {d.metrics.earlierPosition} and {d.metrics.laterPosition}; low arrows at or below {d.metrics.lowShotThreshold}; recovery trigger at or below {d.metrics.recoveryTrigger}, target at or above {d.metrics.recoveryTarget}; {d.metrics.recoveryAcrossEnds?'across consecutive comparable ends':'within each end'}; display precision {d.metrics.precision}.</p><MetricRanges metrics={d.metrics}/><p>{d.includeProvisional?'Complete provisional records included':'Completed valid records only'}; {d.doubleOnly?'verified double records required':'single or double policy'}.</p><p>{d.selection.kind==='matching'?'All records matching the pinned filters.':`Only ${d.selection.rounds.length} explicit event, round and entry relationships.`}</p>{d.selection.kind==='explicit'&&<ul>{d.selection.rounds.map(row=><li key={JSON.stringify(row)}>{data.entries.find(entry=>entry.id===row.entryId)?.name??'Unavailable archer'} · {data.events.find(event=>event.id===row.eventId)?.name??'Unavailable event'} · {data.rounds?.find(round=>round.id===row.roundId)?.name??'Round 1'}<span className="muted"> ({row.entryId}; {row.eventId}; {row.roundId})</span></li>)}</ul>}<p>Display: {d.display.tab}; {d.display.sort}; columns {d.display.columns.join(', ')}.</p></div>;
}
