import {calendarDate} from '../labels';
import {bowChoices} from '../../domain/bows';
import {useEffect,useRef,useState} from 'react';
import {Check,ChevronRight} from 'lucide-react';
import type {Bootstrap,Person,User} from '../../domain/types';
import type {Vault} from '../persistence';
import {api,post} from '../api';
import {useCoachingDraft,type CoachingCommandDraft} from '../coaching-drafts';
import {clubRequest,checkedClubReceipt,checkedClubList,type ClubList,type ClubCommand} from '../club-commands';
import {buildShootSetupPlan,runShootSetupPlan,type ShootSetupPlan} from '../shoot-setup';
import {checkedPracticeScorers,type PracticeScorerRequest,type PracticeScorers} from '../practice-scorers';
import {Invitations} from './AdminView';
import {HostedInvitations} from '../HostedInvitations';
import {QuickArchers,quickArcherKey} from './QuickArchers';
import {RosterImport} from './RosterImport';
import {Field} from './shared';
import './SetupWizard.css';

// Standard full-face diameters, World Archery Book 2, 2026-01-27, target faces.
export const targetFaces=['40 cm','60 cm','80 cm','122 cm'];
// Keep stored step IDs. Drafts on the former invitation page resume at Archers.
const steps=[{id:0,name:'Host'},{id:2,name:'Archers'},{id:3,name:'Practice'}];
const today=()=>{const d=new Date();return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');};
type Choice={bow:string;scorerId:string;group?:number};
interface SetupDraft extends CoachingCommandDraft {
 step:number;clubId:string;clubName:string;independent?:boolean;organizerName?:string;clubCommand?:ClubCommand;name:string;date:string;timezone:string;
 ends:string;arrows:string;distance:string;unit:'m'|'yd';face:string;customFace:string;division?:string;policy:'single'|'double';
 scorerIds:string[];secondScorerId:string;archers:Record<string,Choice>;plan?:ShootSetupPlan;
}
type Props={
 data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;
 onOpenScoring:(eventId:string)=>Promise<void>;onManageEvents:()=>void;
};
const countText=(count:number)=>count+(count===1?' archer':' archers');
const canScore=(u:User)=>u.roles.some(r=>r==='admin'||r==='scorer');
const checkScorers=(request:PracticeScorerRequest)=>post('/admin/practice-scorers',request);
function usePracticeScorers(request:PracticeScorerRequest|null){
 const key=request&&JSON.stringify(request);
 const [result,setResult]=useState<{key:string;links?:PracticeScorers;error?:string}>();
 const [attempt,setAttempt]=useState(0);
 const retry=()=>{setResult(undefined);setAttempt(n=>n+1);};
 useEffect(()=>{
  if(!key){setResult(undefined);return;}
  let current=true;
  const scope=JSON.parse(key) as PracticeScorerRequest;
  void checkScorers(scope).then(raw=>{
   if(current)setResult({key,links:checkedPracticeScorers(raw,scope)});
  }).catch(cause=>{
   if(current)setResult({key,error:cause instanceof Error?cause.message:'Couldn’t check the scorers.'});
  });
  return ()=>{current=false;};
 },[key,attempt]);
 return {links:key===result?.key?result?.links:undefined,error:key===result?.key?result?.error:undefined,retry};
}

// Only the latest run of a setup records its progress.
const runs=new WeakMap<object,symbol>();
export function SetupWizard({data,vault,refresh,onOpenScoring,onManageEvents}:Props){
 const fresh=():SetupDraft=>({
  commandId:crypto.randomUUID(),step:0,clubId:'',clubName:'',name:'Club practice',date:today(),
  timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC',ends:'10',arrows:'3',distance:'',
  unit:'m',face:'',customFace:'',policy:'single',scorerIds:[data.user.id],secondScorerId:'',archers:{},
 });
 const draft=useCoachingDraft(vault,'club-setup:'+JSON.stringify([data.siteId,data.generation,data.user.id]),fresh);
 const {value,controller}=draft;
 const [clubList,setClubList]=useState<ClubList|null>(null),[clubError,setClubError]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[accounts,setAccounts]=useState<User[]>([]),[accountsError,setAccountsError]=useState('');
 const [inviteOpen,setInviteOpen]=useState(false);
 const [adding,setAdding]=useState(()=>!data.people.length||!!vault.readDraft(quickArcherKey(data))),[query,setQuery]=useState('');
 const running=useRef(false),mounted=useRef(false),heading=useRef<HTMLHeadingElement>(null);
 const warning=useRef<HTMLParagraphElement>(null),distance=useRef<HTMLInputElement>(null);
 const settings=useRef<HTMLDetailsElement>(null),helpers=useRef<HTMLDetailsElement>(null);
 const clubs=clubList?.clubs.map(row=>row.club).filter(c=>c.active)??[],club=clubs.find(c=>c.id===value.clubId);
 const chosen=Object.entries(value.archers),available=accounts.filter(canScore);
 const scorers=value.scorerIds.flatMap(id=>available.filter(u=>u.id===id)),unavailable=value.scorerIds.filter(id=>!available.some(u=>u.id===id));
 const second=value.policy==='double'?value.secondScorerId:'';
 const primary=value.scorerIds.find(id=>id!==second)??'';
 const own=chosen.some(([,choice])=>choice.scorerId===data.user.id)||second===data.user.id;
 const locked=busy||!!value.plan||!!value.clubCommand;
 const missingClub=!!clubList&&!club&&!value.independent;
 const hostName=value.independent?value.organizerName?.trim()||data.user.name:club?.name;
 const step=value.plan?3:value.clubCommand||missingClub?0:value.step===1||value.step===3&&!chosen.length?2:value.step;
 const showNames=adding||!data.people.length;
 const selection=chosen.map(([id,choice])=>({id,choice,person:data.people.find(p=>p.id===id)}));
 const roster=data.people.filter(p=>p.name.toLowerCase().includes(query.toLowerCase().trim()));
 const groups=[...new Set(selection.map(row=>row.choice.group??1))].sort((a,b)=>a-b);
 const nextGroup=Array.from({length:chosen.length},(_,i)=>i+1).find(n=>!groups.includes(n));
 const selectedNames=selection.slice(0,4).map(row=>row.person?.name??'Unavailable archer').join(', ')+(chosen.length>4?' + '+(chosen.length-4):'');
 const incomplete=selection.find(row=>!row.person||!row.choice.bow.trim());
 const plan=value.plan;
 const check=usePracticeScorers(step===3&&!plan?{
  siteId:data.siteId,generation:data.generation,actor:data.user.id,personIds:selection.map(row=>row.id),scorerIds:value.scorerIds
 }:null);
 const {links}=check;
 const selfCards=selection.flatMap(({id,person,choice})=>{
  const linked=links?.get(id)?.selfScorerId;
  if(!linked||linked!==choice.scorerId&&linked!==second)return [];
  return [{id,linked,name:person?.name,bow:choice.bow,slot:linked===second?'B':'A'}];
 });
 const [approval,setApproval]=useState('');
 const selfKey=selfCards.length?JSON.stringify([value.policy,selfCards]):'';
 useEffect(()=>setApproval(''),[selfKey]);
 const approved=!!selfKey&&approval===selfKey;
 const blocked=selection.find(({id,choice})=>{
  const account=links?.get(id)?.blockedScorerId;
  return account&&(account===choice.scorerId||account===second);
 });
 const assignedScorers=scorers.filter(s=>s.id===second||chosen.some(([,choice])=>choice.scorerId===s.id));
 const individual=selfCards.filter(c=>!assignedScorers.some(s=>s.id===c.linked));
 const summary=assignedScorers.length===1&&own?'You’re scoring':assignedScorers.map(s=>s.name).join(', ')||
   (selfCards.length===selection.length?'Each archer scores their own card':'Choose scorers');
 const scorerDetail=assignedScorers.length&&individual.length?
  assignedScorers.map(s=>s.id===data.user.id?'You':s.name).join(', ')+' and '+
   (individual.length===1?individual[0].name:individual.length+' archers'):summary;
 const currentMessage=error||draft.error;
 const title=plan?.complete?'Your practice is ready':plan?'Preparing your practice':step===0?'Set up a practice':step===2?'Who’s shooting?':'How far are you shooting?';

 async function loadClubs(){
  try{
   const list=checkedClubList(await api('/clubs'),data),current=controller.snapshot().value;
   const active=list.clubs.filter(row=>row.club.active);
   if(!mounted.current)return;
   if(!current.independent&&!current.clubId&&!current.clubName&&!current.plan&&!current.clubCommand&&active.length===1)await controller.edit({clubId:active[0].club.id});
   setClubList(list);setClubError('');
  }catch(cause){setClubError(cause instanceof Error?cause.message:String(cause));}
 }
 async function loadAccounts(){
  try{
   const result=await api<{users:User[]}>('/admin/users');
   if(!Array.isArray(result.users))throw Error('Unable to load scorers.');
   setAccounts(result.users);setAccountsError('');
  }catch(cause){setAccountsError(cause instanceof Error?cause.message:String(cause));}
 }
 useEffect(()=>{
  mounted.current=true;
  void loadAccounts();void loadClubs();
  return ()=>{mounted.current=false;};
 },[data.siteId,data.generation,data.user.id]);
 useEffect(()=>{
  if(!clubList&&!plan)return;
  heading.current?.focus({preventScroll:true});
  if(step>=2&&window.innerHeight<900)heading.current?.scrollIntoView({block:'start'});
  else window.scrollTo(0,0);
 },[step,!!clubList,!!plan,plan?.complete]);
 useEffect(()=>{
  if(!currentMessage||busy)return;
  // Moving focus while someone types drops the rest of what they enter.
  if(currentMessage===draft.error&&document.activeElement?.matches('input:not([type=checkbox]),select,textarea'))return;
  warning.current?.focus();
 },[currentMessage,busy]);
 async function edit(patch:Partial<SetupDraft>){
  setError('');
  try{await controller.edit(patch);}catch{/* The draft shows a failed save, unless a newer edit replaced it. */}
 }
 async function act(action:()=>Promise<void>){
  if(running.current)return;
  running.current=true;setBusy(true);setError('');
  try{await action();}catch(cause){setError(cause instanceof Error?cause.message:String(cause));}
  finally{running.current=false;setBusy(false);}
 }
 function go(next:number){setQuery('');void edit({step:next});}
 async function saveClub(){
  if(club&&!value.clubCommand){await edit({step:2,independent:false});return;}
  if(!value.clubName.trim()&&!value.clubCommand){setError('Enter your club name.');return;}
  await act(async()=>{
   const command=value.clubCommand??clubRequest('club',{commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedVersion:0,definition:{name:value.clubName.trim(),active:true},reason:'Create club.'},data);
   await controller.persist({...controller.snapshot().value,clubCommand:command});
   const receipt=checkedClubReceipt(await post('/clubs',command),data,'club',command,data.user.id);
   // A retry may already have finished this step.
   if(controller.snapshot().value.clubCommand?.commandId===command.commandId)await controller.persist({...controller.snapshot().value,clubId:receipt.clubId,clubName:'',independent:false,clubCommand:undefined,step:2});
   await loadClubs();await refresh();
  });
 }
 function addPeople(people:Person[]){
  const current=controller.snapshot().value;
  if(current.plan||current.clubCommand)throw Error('Finish the saved setup before changing archers.');
  const additions=people.filter(p=>!Object.hasOwn(current.archers,p.id));
  const archers={...current.archers,...Object.fromEntries(additions.map(person=>[person.id,{bow:person.bowTypes[0]??'',scorerId:primary}]))};
  if(Object.keys(archers).length>100)throw Error('Choose up to 100 archers for one practice.');
  return controller.edit({archers});
 }
 function removePerson(id:string){
  const archers={...value.archers};delete archers[id];void edit({archers});
 }
 function updatePerson(id:string,patch:Partial<Choice>){
  void edit({archers:{...value.archers,[id]:{...value.archers[id],...patch}}});
 }
 function setScorers(ids:string[],policy=value.policy,backup=value.secondScorerId){
  const secondScorerId=policy==='double'&&ids.includes(backup)?backup:'';
  const first=ids.find(id=>id!==secondScorerId)??'';
  const archers=Object.fromEntries(chosen.map(([id,a])=>{
   const personal=!value.scorerIds.includes(a.scorerId)&&a.scorerId===links?.get(id)?.selfScorerId;
   const keep=(ids.includes(a.scorerId)||personal)&&a.scorerId!==secondScorerId;
   return [id,{...a,scorerId:keep?a.scorerId:first}];
  }));
  void edit({scorerIds:ids,archers,policy,secondScorerId});
 }
 async function createShoot(){await act(async()=>{
  const run=Symbol(),{commandId}=controller.snapshot().value;runs.set(controller,run);
  let saved=controller.snapshot().value.plan;
  if(!saved){
   if(!value.independent&&!club)throw Error('Choose who is hosting first.');
   if(incomplete)throw Error('Return to Archers and choose a bow for each person.');
   if(!Number.isFinite(Number(value.distance))||Number(value.distance)<=0||Number(value.distance)>1000){
    distance.current?.focus();throw Error('Enter a distance greater than zero and no more than 1,000.');
   }
   if(!links)throw Error('Check the scorers and try again.');
   if(blocked||unavailable.length||chosen.some(([id,a])=>!scorers.some(u=>u.id===a.scorerId)&&links.get(id)?.selfScorerId!==a.scorerId)||value.policy==='double'&&(!second||chosen.some(([,a])=>a.scorerId===second))){
    if(helpers.current)helpers.current.open=true;
    throw Error(value.policy==='double'?'Choose two different scorers for each archer.':'Choose who will score this practice.');
   }
   try{
    saved=buildShootSetupPlan({
     club:value.independent?null:club!,organizerName:value.organizerName?.trim(),name:value.name.trim(),date:value.date,timezone:value.timezone,ends:Number(value.ends),arrowsPerEnd:Number(value.arrows),
     distance:Number(value.distance),unit:value.unit,division:value.division,face:value.face==='custom'?value.customFace:value.face,
     recordPolicy:value.policy,links,allowSelfScoring:approved,scorers:scorers.map(u=>({id:u.id,name:u.name})),
     participants:selection.map(({id,person,choice})=>({personId:id,name:person!.name,bow:choice.bow.trim(),scorerId:choice.scorerId,group:choice.group??1})),
     ...(value.policy==='double'?{secondScorerId:second}:{})
    },data);
   }catch(cause){if(settings.current)settings.current.open=true;throw cause;}
  }
  const complete=await runShootSetupPlan(saved,{read:api,post,checkScorers,
   save:async next=>{
    const current=controller.snapshot().value;
    // Every edit and every new practice has its own command id.
    if(runs.get(controller)!==run||current.commandId!==commandId)throw Error('This practice changed while it was being set up. Check it and try again.');
    await controller.persist({...current,plan:next});
   }
  }).catch(cause=>{
   if(!controller.snapshot().value.plan)check.retry();
   throw cause;
  });
  if(!complete.complete)throw Error('Retry setup to finish this practice.');
  if(!mounted.current)return;
  if(own)await onOpenScoring(complete.eventId);
  else await refresh();
 });}
 async function startAnother(){
  if(plan&&!plan.complete)await vault.saveDraft('unfinished-shoot:'+JSON.stringify([data.siteId,data.generation,data.user.id,plan.eventId]),value);
  await controller.persist({...fresh(),name:value.independent?'Practice':'Club practice',clubId:value.clubId,step:2,independent:value.independent,organizerName:value.organizerName});
 }
 return <section className="setup-wizard" aria-label="Club setup guide">
  <header className="practice-title"><h1 ref={heading} tabIndex={-1}>{title}</h1>
   {!plan&&<ol className="practice-steps" aria-label="Setup steps">{steps.map(({id,name},i)=>
    <li key={id} aria-current={step===id?'step':undefined} className={step>id?'done':''}>
     <span aria-hidden="true">{step>id?<Check size={14}/>:i+1}</span>{name}
    </li>
   )}</ol>}
  </header>
  {clubError&&!plan?<div className="notice stack" role="alert">{clubError}<button type="button" className="btn" onClick={()=>void loadClubs()}>Reload clubs</button></div>
  :!clubList&&!plan?<p role="status">Loading clubs…</p>
  :plan?<section className="panel stack">
   <p><strong>{value.name}</strong> · {calendarDate(value.date)}</p>
   <p>{countText(chosen.length)} · {value.distance} {value.unit} · {value.ends} ends of {value.arrows}</p>
   {plan.complete?<>
    {own?<button className="btn primary" disabled={busy} onClick={()=>void act(()=>onOpenScoring(plan.eventId))}>Open scoring</button>
    :<><p>Your scorers can now sign in and select this practice.</p><button className="btn primary" onClick={onManageEvents}>Open events</button></>}
    <button className="btn" disabled={busy} onClick={()=>void act(startAnother)}>Set up another practice</button>
   </>:<>
    <progress aria-label="Preparing practice" max={plan.steps.length} value={plan.steps.filter(s=>s.done).length}/>
    {busy?<p role="status">Preparing scorecards…</p>:<>
     <p>Some steps are already saved. Continue where you left off.</p>
     <button className="btn primary" onClick={()=>void createShoot()}>Retry setup</button>
     <details><summary>Other options</summary><p>Saved work stays in Events. Starting over keeps a copy of your unfinished setup on this device.</p>
      <div className="row"><button className="btn" onClick={onManageEvents}>Open events</button><button className="btn" onClick={()=>void act(startAnother)}>Start another practice</button></div>
     </details>
    </>}
   </>}
  </section>
  :step===0?<form className="panel stack" aria-label="Set up your club" onSubmit={event=>{event.preventDefault();void saveClub();}}>
   {!value.clubCommand&&<button className="btn without-club" type="button" disabled={busy||draft.saving} onClick={()=>void edit({
    independent:true,organizerName:value.organizerName||data.user.name,clubId:'',name:value.name==='Club practice'?'Practice':value.name,step:2,
   })}>Continue without a club <ChevronRight size={17} aria-hidden="true"/></button>}
   {!value.clubCommand&&<div className="host-separator">or use a club</div>}
   <fieldset className="stack" disabled={locked}>
    {!!clubs.length&&<Field label="Club"><select value={club?.id??''} onChange={e=>void edit({clubId:e.target.value})}>
     {clubs.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}<option value="">Create a club</option>
    </select></Field>}
    {!club&&<Field label="Club name"><input required maxLength={200} value={value.clubName} placeholder="Your club or team" onChange={e=>void edit({clubName:e.target.value})} autoComplete="organization"/></Field>}
   </fieldset>
   <p className="guide-hint">You can keep score for everyone. Only the person entering scores needs an account.</p>
   <button className="btn primary" disabled={busy||draft.saving}>{busy?'Saving…':value.clubCommand?'Retry creating club':club?'Continue to archers':'Create club'}<ChevronRight aria-hidden="true" size={17}/></button>
  </form>
  :step===2?<section className="panel stack">
   <div className="setup-context"><strong>{value.independent?'Organized by ':''}{hostName}</strong><button type="button" onClick={()=>go(0)}>Change host</button></div>
   {showNames?<QuickArchers data={data} vault={vault} refresh={refresh} remaining={Math.max(0,100-chosen.length)} onSelect={addPeople}
     onContinue={()=>{setAdding(false);go(3);}} onCancel={data.people.length?()=>setAdding(false):undefined}/>
    :<>
     <div className="setup-context"><h2>Choose from your roster</h2>
      <button type="button" disabled={chosen.length>=100} onClick={()=>setAdding(true)}>Add names</button></div>
     {data.people.length>5&&<Field label="Find an archer"><input type="search" autoComplete="off" value={query} onChange={e=>setQuery(e.target.value)}/></Field>}
     <div className="setup-context"><span>{chosen.length} selected</span>
      {chosen.length>0?<button type="button" onClick={()=>void edit({archers:{}})}>Clear selection</button>
       :roster.length<=100&&roster.length>0&&<button type="button" onClick={()=>void act(()=>addPeople(roster))}>{query?'Select matches':'Select all'}</button>}
     </div>
     <div className="setup-roster">
      {!roster.length&&<p>No matching archers. Try another name or add someone new.</p>}
      {roster.map(person=>{
       const selected=Object.hasOwn(value.archers,person.id),choice=selected?value.archers[person.id]:undefined;
       return <div className="setup-archer" key={person.id}>
        <label className="check-label"><input type="checkbox" checked={selected} disabled={busy||!selected&&chosen.length>=100} onChange={e=>{
         if(e.target.checked)void act(()=>addPeople([person]));else removePerson(person.id);
        }}/>{person.name}</label>
        {choice?<Field label={'Bow for '+person.name}><select value={choice.bow} onChange={e=>updatePerson(person.id,{bow:e.target.value})}>
         <option value="">Choose a bow</option>{[...new Set([...person.bowTypes,...bowChoices])].map(bow=><option key={bow}>{bow}</option>)}
        </select></Field>:<span className="guide-hint">{person.bowTypes.join(' · ')}</span>}
       </div>;
      })}
     </div>
     {chosen.length>=100&&<p className="guide-hint">You’ve selected the maximum of 100 archers.</p>}
     {incomplete&&<p className="notice">{incomplete.person?'Choose a bow for '+incomplete.person.name+'.':'A selected archer is no longer available. Clear the selection and choose again.'}</p>}
     <button type="button" className="btn primary" disabled={!chosen.length||!!incomplete||busy||draft.saving} onClick={()=>go(3)}>Continue with {countText(chosen.length)} <ChevronRight aria-hidden="true" size={17}/></button>
    </>}
   <details className="practice-option"><summary>Import a CSV or Excel roster</summary><RosterImport refresh={async()=>{await refresh();if(!vault.readDraft(quickArcherKey(data)))setAdding(false);}}/></details>
  </section>
  :<section className="panel stack" inert={busy}>
   <div className="practice-distance">
    <Field label="Distance"><input ref={distance} type="number" required min="0" max="1000" step="any" inputMode="decimal" value={value.distance} onChange={e=>void edit({distance:e.target.value})}/></Field>
    <Field label="Units"><select value={value.unit} onChange={e=>void edit({unit:e.target.value as 'm'|'yd'})}><option value="m">Metres</option><option value="yd">Yards</option></select></Field>
   </div>
   <div className="practice-review">
    <div className="setup-context"><div><h2>{countText(chosen.length)}</h2><p>{selectedNames}</p></div><button type="button" onClick={()=>go(2)}>Edit archers</button></div>
    {chosen.length>1&&<details className="practice-option">
     <summary><span>{groups.length===1?'1 scoring group':groups.length+' scoring groups'}</span><span className="option-action">Edit groups</span></summary>
     <div className="practice-groups">
      {selection.map(({id,person,choice})=><label key={id}>
       <span>{person?.name}<small>{choice.bow}</small></span>
       <select aria-label={'Group for '+person?.name} value={choice.group??1} onChange={e=>updatePerson(id,{group:Number(e.target.value)})}>
        {groups.map(number=><option key={number} value={number}>Group {number}</option>)}
        {nextGroup&&<option value={nextGroup}>+ Group {nextGroup}</option>}
       </select>
      </label>)}
     </div>
    </details>}
    <details ref={settings} className="practice-option">
     <summary><span>{value.name||'Practice'} · {value.date===today()?'Today':calendarDate(value.date)}
      <small>{value.ends} ends of {value.arrows} arrows · {value.division?.trim()||'Unranked'}{value.face&&' · '+(value.face==='custom'?value.customFace:value.face)}</small>
     </span><span className="option-action">Edit practice</span></summary>
     <div className="stack">
      {value.independent&&<Field label="Organizer name"><input required maxLength={200} value={value.organizerName??''} onChange={e=>void edit({organizerName:e.target.value})}/></Field>}
      <Field label="Practice name"><input maxLength={170} required value={value.name} onChange={e=>void edit({name:e.target.value})}/></Field>
      <div className="grid">
       <Field label="Date"><input type="date" required value={value.date} onChange={e=>void edit({date:e.target.value})}/></Field>
       <Field label="Time zone"><input value={value.timezone} onChange={e=>void edit({timezone:e.target.value})}/></Field>
      </div>
      <div className="grid">
       <Field label="Ends"><input type="number" min={1} max={1000} value={value.ends} onChange={e=>void edit({ends:e.target.value})}/></Field>
       <Field label="Arrows per end"><input type="number" min={1} max={100} value={value.arrows} onChange={e=>void edit({arrows:e.target.value})}/></Field>
      </div>
      <Field label="Target face (optional)"><select value={value.face} onChange={e=>void edit({face:e.target.value})}>
       <option value="">Not specified</option>{targetFaces.map(face=><option key={face}>{face}</option>)}<option value="custom">Other</option>
      </select></Field>
      {value.face==='custom'&&<Field label="Target face"><input maxLength={200} value={value.customFace} onChange={e=>void edit({customFace:e.target.value})}/></Field>}
      <Field label="Shared division (optional)"><input value={value.division??''} maxLength={200} aria-describedby="practice-division-help" onChange={e=>void edit({division:e.target.value})}/></Field>
      <p id="practice-division-help" className="guide-hint">A division is required to publish results.</p>
     </div>
    </details>
    <details ref={helpers} className="practice-option">
     <summary><span>{scorerDetail}
       <small>{value.policy==='double'?'Two independent scorecards':'One scorecard per archer'}</small></span>
       <span className="option-action">Edit scorers</span></summary>
     <div className="stack">
      <p>Choose up to three scorers.</p>
      {available.map(user=><label className="check-label" key={user.id}><input type="checkbox" checked={value.scorerIds.includes(user.id)}
       disabled={!value.scorerIds.includes(user.id)&&value.scorerIds.length>=3} onChange={e=>setScorers(e.target.checked?[...value.scorerIds,user.id]:value.scorerIds.filter(s=>s!==user.id))}/>
       {user.name}{user.id===data.user.id?' (you)':available.some(other=>other.id!==user.id&&other.name===user.name)?' · '+user.email:''}
      </label>)}
      <details onToggle={e=>{if(e.currentTarget.open)setInviteOpen(true);}}><summary>Invite a scorer</summary>{!inviteOpen?null:data.auth?.mode==='hosted'?<HostedInvitations workspaceId={data.auth.workspace.id} siteId={data.siteId} generation={data.generation}/>:<Invitations refresh={refresh}/>}</details>
      <button className="btn" type="button" onClick={()=>{void loadAccounts();check.retry();}}>Refresh scorers</button>
      <Field label="Scoring records"><select value={value.policy} onChange={e=>setScorers(value.scorerIds,e.target.value as 'single'|'double')}>
       <option value="single">One scorecard per archer</option><option value="double">Two independent scorecards</option>
      </select></Field>
      {value.policy==='double'&&<Field label="Second scorer for every archer"><select value={second} onChange={e=>setScorers(value.scorerIds,value.policy,e.target.value)}>
       <option value="">Choose second scorer</option>{scorers.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
      </select></Field>}
      {selection.map(({person,id,choice})=>{
       const link=links?.get(id),self=link?.selfScorerId;
       if(scorers.length===1&&!self&&choice.scorerId===scorers[0].id)return null;
       return <Field key={id} label={'Scorer for '+person?.name}>
        <select value={choice.scorerId} onChange={e=>updatePerson(id,{scorerId:e.target.value})}>
         <option value="">Choose scorer</option>
         {scorers.filter(s=>s.id!==second&&s.id!==self&&s.id!==link?.blockedScorerId).map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
         {self&&self!==second&&<option value={self}>{person?.name} (self)</option>}
        </select>
       </Field>;
      })}
     </div>
    </details>
   </div>
   {accountsError?<div className="notice" role="alert">{accountsError}<button type="button" onClick={()=>void loadAccounts()}>Retry loading scorers</button></div>:
    unavailable.length>0&&accounts.length>0&&<p className="notice">A selected scorer is unavailable. <button type="button" onClick={()=>setScorers(scorers.map(s=>s.id))}>Remove unavailable scorers</button></p>}
   {incomplete&&<p className="notice">Choose a bow for each archer in Edit archers.</p>}
   {check.error?<div role="alert" className="notice stack">{check.error}
     <button type="button" className="btn" onClick={()=>{void loadAccounts();check.retry();}}>Retry scorer check</button></div>:
    blocked?<p role="alert" className="notice">Choose another scorer for {blocked.person?.name} in Edit scorers.</p>:
    !!selfKey&&<div className="practice-self">
     <label className="check-label"><input type="checkbox" checked={approved} aria-describedby="self-cards"
      onChange={e=>setApproval(e.target.checked?selfKey:'')}/>Allow self-scoring</label>
     <p id="self-cards">{selfCards.map(card=>card.name+' · '+card.bow+(value.policy==='double'?' · Record '+card.slot:'')).join(', ')}</p>
    </div>}
   <button type="button" className="btn primary" disabled={busy||draft.saving||!!accountsError||!accounts.length||!!incomplete||!links||!!blocked||!!selfKey&&!approved} onClick={()=>void createShoot()}>
    {busy?'Preparing scorecards…':own?'Start scoring':'Create practice'} <ChevronRight aria-hidden="true" size={17}/>
   </button>
   <p className="practice-host">{hostName} · Private practice</p>
  </section>}
  {currentMessage&&<p className="notice error" role="alert" tabIndex={-1} ref={warning}>{currentMessage}</p>}
 </section>;
}
