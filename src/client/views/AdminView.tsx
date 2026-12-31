import {bowChoices} from '../../domain/bows';
import {ArcherFields} from './ArcherFields';
import type {Person} from '../../domain/types';
import {useEffect,useState} from 'react';
import type {FormEvent,ReactNode} from 'react';
import {RosterImport} from './RosterImport';
import {RoundEditor} from './RoundEditor';
import {MovementView} from './MovementView';
import {ClassificationView} from './ClassificationView';
import {HostedInvitations} from '../HostedInvitations';
import {MemberList,roleNames} from './MemberList';
import {HostedMembers} from '../HostedMembers';
import {AdminAssignments,SelfScoringField} from './AdminAssignments';
import type {Bootstrap,Entry,Event,Preset,User} from '../../domain/types';
import {api,post} from '../api';
import {canonicalEventValue} from '../event-commands';
import type {Vault} from '../persistence';
import {HoldNotice} from './HoldNotice';
import {Field,Feedback,useAction,id} from './shared';
import type {ViewProps} from './shared';
import {archerNames} from '../labels';
type Kind='people'|'presets'|'events'|'entries'|'groups'|'lanes'|'grants'|'cohorts';
type EditorKind=Exclude<Kind,'groups'|'grants'>;
type Option={value:string;label:string;extra?:Record<string,unknown>;disabled?:boolean};
type Spec={key:string;label:string;type?:'number'|'checkbox'|'date'|'json'|'list'|'select'|'multi'|'marks'|'checkin';options?:Option[];required?:boolean};
const labels:Record<Kind,string>={people:'People',presets:'Scoring presets',events:'Events',entries:'Entries',groups:'Groups',lanes:'Lanes',grants:'Scoring access',cohorts:'Coaching teams'};

function presetReferenceKeys(data:ViewProps['data']):Set<string>{
 const references=new Set<string>(),seen=new Set<object>();
 const visit=(value:unknown)=>{if(!value||typeof value!=='object'||seen.has(value))return;seen.add(value);if(Array.isArray(value)){value.forEach(visit);return;}const item=value as Record<string,unknown>;if(typeof item.presetId==='string'&&Number.isInteger(item.presetVersion))references.add(`${item.presetId}@${item.presetVersion}`);Object.values(item).forEach(visit);};
 visit(data);return references;
}
function presetOptions(data:ViewProps['data']){
 const latest=new Map<string,number>();for(const preset of data.presets)latest.set(preset.id,Math.max(preset.version,latest.get(preset.id)??0));
 const references=presetReferenceKeys(data);
 return data.presets.filter(preset=>preset.version===latest.get(preset.id)||references.has(`${preset.id}@${preset.version}`)).sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id)||b.version-a.version).map(preset=>({value:`${preset.id}@${preset.version}`,label:preset.version===latest.get(preset.id)?preset.name:`${preset.name} (previous format)`,extra:{presetId:preset.id,presetVersion:preset.version}}));
}
function latestPresets(data:ViewProps['data']){const latest=new Map<string,(typeof data.presets)[number]>();for(const preset of data.presets)if(!latest.has(preset.id)||preset.version>latest.get(preset.id)!.version)latest.set(preset.id,preset);return [...latest.values()];}
type PendingPresetSave={siteId:string;generation:number;userId:string;selection:string;id:string;version:number;item:Preset;attempted:boolean};
const pendingPresetKey=(data:Bootstrap)=>'admin-preset-pending:'+JSON.stringify([data.siteId,data.generation,data.user.id]);
function checkedPendingPreset(value:unknown,data:Bootstrap):PendingPresetSave|undefined {
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const pending=value as Partial<PendingPresetSave>;
 if(pending.siteId!==data.siteId||pending.generation!==data.generation||pending.userId!==data.user.id||typeof pending.selection!=='string'||typeof pending.id!=='string'||!Number.isSafeInteger(pending.version)||typeof pending.attempted!=='boolean'||!pending.item||typeof pending.item!=='object')return;
 const item=pending.item as Preset;
 if(item.id!==pending.id||item.version!==pending.version)return;
 return pending as PendingPresetSave;
}
function exactPendingPreset(input:unknown,pending:PendingPresetSave):boolean {
 const data=input as Partial<Bootstrap>;
 if(data?.siteId!==pending.siteId||data.generation!==pending.generation||!Array.isArray(data.presets))throw new Error('Current formats could not be checked. The saved format draft is retained.');
 const rows=data.presets.filter(row=>row.id===pending.id&&row.version===pending.version);
 if(rows.length>1)throw new Error('This format version is ambiguous. The saved draft is retained.');
 if(!rows.length)return false;
 const {_version,...body}=rows[0] as Preset&{_version?:number};
 if(canonicalEventValue(body)!==canonicalEventValue(pending.item))throw new Error('This format version now contains different rules. The saved draft is retained.');
 return true;
}
function readPendingPreset(vault:Vault|undefined,data:Bootstrap){return vault?checkedPendingPreset(vault.readDraft<unknown>(pendingPresetKey(data)),data):undefined;}

function MarksEditor({value,change}:{value:unknown;change:(value:unknown)=>void}) {
 const rows=Array.isArray(value)?value as {symbol:string;points:number;tieOrder:number}[]:[];
 const reorder=(next:{symbol:string;points:number;tieOrder:number}[])=>change(next.map((row,index)=>({...row,tieOrder:next.length-index})));
 return <div className="stack">{rows.map((row,index)=><fieldset className="stack mark-editor-row" key={index}><legend>Mark {index+1}</legend><div className="grid"><Field label="Symbol"><input aria-label={`Mark ${index+1} symbol`} value={row.symbol} onChange={e=>reorder(rows.map((r,i)=>i===index?{...r,symbol:e.target.value}:r))}/></Field><Field label="Points"><input aria-label={`Mark ${index+1} points`} type="number" min={0} step="any" value={row.points} onChange={e=>reorder(rows.map((r,i)=>i===index?{...r,points:Number(e.target.value)}:r))}/></Field></div><button className="btn" type="button" aria-label={`Remove mark ${index+1}`} onClick={()=>reorder(rows.filter((_,i)=>i!==index))}>Remove</button></fieldset>)}<button className="btn" type="button" onClick={()=>reorder([...rows,{symbol:'',points:0,tieOrder:rows.length}])}>Add mark</button><small className="muted">List X and 10 separately. Row order breaks ties.</small></div>;
}

function CheckInSettings({value,change}:{value:unknown;change:(value:unknown)=>void}) {
 const config=(value??{required:false,checklist:[]}) as NonNullable<Event['checkIn']>;
 return <div className="stack"><label><input type="checkbox" checked={config.required} onChange={e=>change({...config,required:e.target.checked})}/>Check-in required for this event</label><p className="muted">Check each archer in once. Check equipment and readiness for each bow.</p>{config.checklist.map((item,index)=><div className="row" key={item.id}><input aria-label={`Check-in item ${index+1}`} value={item.label} onChange={e=>change({...config,checklist:config.checklist.map(row=>row.id===item.id?{...row,label:e.target.value}:row)})}/><label><input type="checkbox" checked={item.required} onChange={e=>change({...config,checklist:config.checklist.map(row=>row.id===item.id?{...row,required:e.target.checked}:row)})}/>Required for ready</label><button className="btn" type="button" aria-label={`Remove check-in item ${index+1}`} onClick={()=>change({...config,checklist:config.checklist.filter(row=>row.id!==item.id)})}>Remove</button></div>)}<button className="btn" type="button" disabled={config.checklist.length>=50} onClick={()=>change({...config,checklist:[...config.checklist,{id:id(),label:'',required:true}]})}>Add equipment check</button></div>;
}

function RecordEditor({chooseArcher,users,directory,kind,item,specs,onSaved,entries,data,vault,nextPresetVersion,isNewPreset,onPresetSaved,onPresetPending}:{chooseArcher:(id:string)=>void;users:User[];directory:'loading'|'ready'|'failed';kind:EditorKind;item:Record<string,unknown>;specs:Spec[];onSaved:()=>Promise<void>;entries:Entry[];data:Bootstrap;vault?:Vault;nextPresetVersion?:number;isNewPreset?:boolean;onPresetSaved?:(preset:Record<string,unknown>)=>void;onPresetPending?:(pending:PendingPresetSave)=>void}) {
 function normalize(value:Record<string,unknown>):Record<string,unknown>{
  if(kind==='entries'){const sibling=entries.find(entry=>entry.id!==value.id&&entry.eventId===value.eventId&&entry.archerId===value.archerId);return sibling?{...value,archerNumber:sibling.archerNumber}:value;}
  return value;
 }
 const storedPreset=kind==='presets'?readPendingPreset(vault,data):undefined,selectedPresetIdentity=String(item.id??'');
 const restoreStoredPreset=!!storedPreset&&(!selectedPresetIdentity||storedPreset.id===selectedPresetIdentity||isNewPreset===true);
 const [draft,setDraft]=useState(()=>normalize(restoreStoredPreset?storedPreset!.item as unknown as Record<string,unknown>:item)),[presetTargetVersion,setPresetTargetVersion]=useState(()=>restoreStoredPreset?storedPreset!.version:nextPresetVersion??1),[presetPending,setPresetPending]=useState<PendingPresetSave|undefined>(()=>restoreStoredPreset?storedPreset:undefined);const action=useAction(kind==='presets'||kind==='people'?undefined:onSaved);
 const change=(key:string,value:unknown,extra:Record<string,unknown>={})=>setDraft(previous=>{
  const next={...previous,[key]:value,...extra};
  // A group belongs to one event. Keep stored assignments unchanged when
  // editing unrelated fields, including lanes inherited by older entries.
  if(kind==='entries'&&previous[key]!==value){
   if(key==='eventId')next.groupId=null;
   if(key==='eventId'||key==='groupId')next.laneId=null;
  }
  return normalize(next);
 });
 const existingEvent=kind==='events'&&Number(draft._version??0)>0;
 const audienceKeys=['participantLive','spectatorLive','venueLive','spectatorIdentity','venueIdentity'];
 const currentAudience=item.id===draft.id&&Number(item._version??0)>0?item:draft;
 const entryGroups=kind==='entries'?data.groups.filter(group=>group.eventId===draft.eventId)
  .sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})):[];
 const unavailable=kind==='entries'&&!!draft.groupId&&!entryGroups.some(group=>group.id===draft.groupId);
 const visibleSpecs=specs.filter(f=>!existingEvent||!audienceKeys.includes(f.key)).flatMap(f=>{
  if(kind!=='entries')return [f];
  if(f.key==='laneId'&&(draft.groupId||!data.lanes.length&&!draft.laneId))return [];
  if(f.key!=='groupId')return [f];
  return [{...f,options:[
   {value:'',label:'No group'},
   ...(unavailable?[{value:String(draft.groupId),label:'Group unavailable',disabled:true}]:[]),
   ...entryGroups.map(group=>({value:group.id,label:group.name})),
  ]}];
 });
 const renderField=(f:Spec)=>f.key==='allowSelfScoring'?
  <SelfScoringField key={JSON.stringify([data.siteId,data.generation,data.user.id,draft.id,draft._version])}
   siteId={data.siteId} generation={data.generation} eventId={existingEvent?String(draft.id):undefined}
   allowed={draft.allowSelfScoring===true} change={value=>change(f.key,value)}/>:
  <Field key={f.key} label={f.label}>{f.type==='checkbox'?<input type="checkbox" checked={Boolean(draft[f.key])} onChange={e=>change(f.key,e.target.checked)}/>:f.type==='select'?<select disabled={kind==='entries'&&f.key==='eventId'&&Number(draft._version)>0} value={kind==='events'&&f.key==='presetId'?`${draft.presetId??''}@${draft.presetVersion??''}`:String(draft[f.key]??'')} required={f.required} onChange={e=>{const option=f.options?.find(o=>o.value===e.target.value);if(kind==='events'&&f.key==='presetId')change('presetId',option?.extra?.presetId??null,{presetVersion:option?.extra?.presetVersion});else change(f.key,e.target.value||null,option?.extra);}}>{f.options?.map(o=><option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}</select>:f.type==='multi'?<select multiple value={Array.isArray(draft[f.key])?draft[f.key] as string[]:[]} onChange={e=>change(f.key,Array.from(e.target.selectedOptions,o=>o.value))}>{f.options?.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>:f.type==='checkin'?<CheckInSettings value={draft[f.key]} change={value=>change(f.key,value)}/>:f.type==='marks'?<MarksEditor value={draft[f.key]} change={value=>change(f.key,value)}/>:f.type==='json'?<textarea rows={5} value={typeof draft[f.key]==='string'?draft[f.key] as string:JSON.stringify(draft[f.key],null,2)} onChange={e=>change(f.key,e.target.value)} spellCheck={false}/>:<input type={f.type==='number'?'number':f.type==='date'?'date':'text'} step={f.type==='number'?'any':undefined} required={f.required} readOnly={kind==='entries'&&f.key==='archerNumber'&&entries.some(entry=>entry.id!==draft.id&&entry.eventId===draft.eventId&&entry.archerId===draft.archerId)} value={Array.isArray(draft[f.key])?(draft[f.key] as string[]).join(', '):String(draft[f.key]??'')} onChange={e=>change(f.key,f.type==='number'?Number(e.target.value):e.target.value)}/>}</Field>;
 const presetAdvanced=new Set(['marks','openingEnds','closingEnds','lowShotThreshold','recoveryTrigger','recoveryTarget','recoveryAcrossEnds']);
 async function submitPreset(e:FormEvent<HTMLFormElement>){
  e.preventDefault();
  if(!vault){await submit(e);return;}
  await action.run(async()=>{
   if(storedPreset&&!restoreStoredPreset)throw new Error('Resolve the saved format first before starting another preset.');
   const parsed=normalize({...draft});
   for(const f of specs){if(f.type==='json'&&typeof parsed[f.key]==='string')parsed[f.key]=JSON.parse(parsed[f.key] as string);if(f.type==='list'&&typeof parsed[f.key]==='string')parsed[f.key]=(parsed[f.key] as string).split(',').map(s=>s.trim()).filter(Boolean);}
   parsed.version=presetTargetVersion;delete parsed._version;
   if(Array.isArray(parsed.marks))parsed.marks=(parsed.marks as {symbol:string;points:number;tieOrder:number}[]).map((mark,index)=>({...mark,tieOrder:(parsed.marks as unknown[]).length-index}));
   const body=structuredClone(parsed) as unknown as Preset,key=pendingPresetKey(data);
   const pending:PendingPresetSave={siteId:data.siteId,generation:data.generation,userId:data.user.id,selection:isNewPreset?'new':selectedPresetIdentity,id:body.id,version:body.version,item:body,attempted:false};
   await vault.saveDraft(key,pending);setPresetPending(pending);onPresetPending?.(pending);
   if(!exactPendingPreset(await api<Bootstrap>('/bootstrap'),pending)){
    const attempted={...pending,attempted:true};await vault.saveDraft(key,attempted);setPresetPending(attempted);onPresetPending?.(attempted);
    try{await post('/api/admin/presets',{item:attempted.item});}
    catch(error){
     try{if(exactPendingPreset(await api<Bootstrap>('/bootstrap'),attempted)){await onSaved();await vault.replaceDraft<PendingPresetSave>(key,stored=>stored.id===pending.id&&stored.version===pending.version);setPresetPending(undefined);setDraft(normalize(attempted.item as unknown as Record<string,unknown>));setPresetTargetVersion(attempted.version+1);onPresetSaved?.(attempted.item as unknown as Record<string,unknown>);return;}}catch{/* Preserve the exact pending format and original request error. */}
     throw error;
    }
   }
   if(!exactPendingPreset(await api<Bootstrap>('/bootstrap'),pending))throw new Error('The new format has no verified current rules. The saved draft is retained.');
   await onSaved();await vault.replaceDraft<PendingPresetSave>(key,stored=>stored.id===pending.id&&stored.version===pending.version);setPresetPending(undefined);setDraft(normalize(pending.item as unknown as Record<string,unknown>));setPresetTargetVersion(pending.version+1);onPresetSaved?.(pending.item as unknown as Record<string,unknown>);
  },isNewPreset?'Preset saved.':'New format saved.');
 }
 async function submit(e:FormEvent<HTMLFormElement>){e.preventDefault();if(unavailable)return;await action.run(async()=>{const parsed=normalize({...draft});for(const f of specs){if(f.type==='json'&&typeof parsed[f.key]==='string')parsed[f.key]=JSON.parse(parsed[f.key] as string);if(f.type==='list'&&typeof parsed[f.key]==='string')parsed[f.key]=(parsed[f.key] as string).split(',').map(s=>s.trim()).filter(Boolean);}if(kind==='presets'){parsed.version=presetTargetVersion;delete parsed._version;if(Array.isArray(parsed.marks))parsed.marks=(parsed.marks as {symbol:string;points:number;tieOrder:number}[]).map((mark,index)=>({...mark,tieOrder:(parsed.marks as unknown[]).length-index}));}const result=await post<{item:Record<string,unknown>}>('/api/admin/'+kind,{item:parsed,reason:parsed._reason});setDraft(normalize(result.item));if(kind==='people'){await onSaved();if(!draft._version)chooseArcher(String(result.item.id));}if(kind==='presets'){await onSaved();setPresetTargetVersion(Number(result.item.version)+1);onPresetSaved?.(result.item);}},kind==='presets'?(isNewPreset?'Preset saved.':'New format saved.'):kind==='people'?'Archer saved.':'Saved.');}
 return <form className="stack" onSubmit={e=>void (kind==='presets'?submitPreset(e):submit(e))}>{kind==='presets'&&presetPending&&<p className="notice">Retry to confirm the format was saved.</p>}{(kind==='events'||kind==='entries')&&<HoldNotice hold={data.events.find(event=>event.id===(kind==='events'?draft.id:draft.eventId))?.hold}/>}<fieldset className="stack" disabled={kind==='presets'&&!!presetPending?.attempted}>{kind==='people'?<ArcherFields archer={draft as unknown as Person} accounts={users} directory={directory} changeName={name=>change('name',name)} change={change}/>:<div className="grid">{visibleSpecs.filter(f=>kind!=='presets'||!presetAdvanced.has(f.key)).map(renderField)}</div>}{kind==='presets'&&<details><summary>Advanced format settings</summary><div className="grid">{visibleSpecs.filter(f=>presetAdvanced.has(f.key)).map(renderField)}</div></details>}</fieldset>{existingEvent&&<section className="notice" aria-label="Current audience settings"><h3>Current audience settings</h3><p>Participant live: {currentAudience.participantLive?'on':'off'} · Spectator live: {currentAudience.spectatorLive?'on':'off'} · Venue live: {currentAudience.venueLive?'on':'off'}.</p><p>Spectator identity: {String(currentAudience.spectatorIdentity)} · Venue identity: {String(currentAudience.venueIdentity)}.</p><p>To change who can see results or share a link, open this event in Results and choose Audience settings.</p></section>}{unavailable&&<p className="error" role="alert">Choose a group in this event or select No group.</p>}<Feedback action={action}/><button className="btn primary" disabled={unavailable||action.busy||kind==='people'&&!(draft.bowTypes as string[]).length}>{action.busy?'Saving…':kind==='people'?'Save archer':kind==='events'?'Save event':kind==='presets'?(presetPending?'Retry format confirmation':isNewPreset?'Save preset':'Save new format'):'Save '+labels[kind].toLowerCase()}</button></form>;
}
type InvitationSummary={id:string;name:string;email:string;expiresAt:string;enrolling:0|1};
export function Invitations({refresh,cancelled=0}:{refresh:()=>Promise<void>;/** Goes up when removing an admin cancels the invitations they made. */cancelled?:number}) {const [name,setName]=useState(''),[email,setEmail]=useState(''),[roles,setRoles]=useState<string[]>(['scorer']),[url,setUrl]=useState(''),[invited,setInvited]=useState(''),[invitations,setInvitations]=useState<InvitationSummary[]>([]),[loading,setLoading]=useState(true),[listError,setListError]=useState('');const action=useAction(refresh);
 const loadInvitations=async()=>{setLoading(true);setListError('');try{const r=await api<{invitations:InvitationSummary[]}>('/api/admin/invites');setInvitations(r.invitations);}catch(e){setListError(e instanceof Error?e.message:String(e));}finally{setLoading(false);}};
 useEffect(()=>{void loadInvitations();},[cancelled]);
 return <section className="panel stack"><h2>Invite a member</h2><p className="muted">Only adults can sign in during the trial. Add archers without logins under People.</p><form className="stack" onSubmit={e=>{e.preventDefault();void action.run(async()=>{const r=await post<{url:string}>('/api/admin/invites',{name,email,roles});setUrl(r.url);setInvited(name);await loadInvitations();},'Invitation created. Share the link only with this member.');}}><div className="grid"><Field label="Member name"><input required value={name} onChange={e=>setName(e.target.value)}/></Field><Field label="Email address"><input type="email" required value={email} onChange={e=>setEmail(e.target.value)}/></Field></div><fieldset><legend>Roles</legend><div className="row">{roleNames.map(([role,label])=><label key={role}><input type="checkbox" checked={roles.includes(role)} onChange={e=>setRoles(p=>e.target.checked?[...p,role]:p.filter(v=>v!==role))}/>{label}</label>)}</div></fieldset><button className="btn primary" disabled={action.busy||!roles.length}>Create invitation link</button></form>{url&&<Field label={'Single-use invitation link for '+invited}><input readOnly value={new URL(url,location.origin).href} onFocus={e=>e.target.select()}/></Field>}<p className="muted">Share the one-time link directly. No email is sent. Assign scorers after they join.</p><Feedback action={action}/><section className="stack" aria-labelledby="pending-invitations"><h3 id="pending-invitations">Pending invitations</h3><p className="muted">Share each link only with the named recipient.</p>{loading?<p className="muted">Loading invitations…</p>:listError?<p role="alert" className="error">{listError}</p>:invitations.length===0?<p className="muted">No pending invitations.</p>:<div className="stack">{invitations.map(invite=><article className="notice row" key={invite.id}><div className="stack"><strong>{invite.name}</strong><span>{invite.email}</span><small className="muted">Expires {new Date(invite.expiresAt).toLocaleString()}</small>{invite.enrolling===1&&<small className="muted">Acceptance is in progress.</small>}</div><button className="btn" type="button" disabled={action.busy||invite.enrolling===1} onClick={()=>void action.run(async()=>{await post('/api/admin/invites/'+encodeURIComponent(invite.id)+'/revoke',{});await loadInvitations();},'Invitation revoked.')}>Revoke</button></article>)}</div>}</section></section>;}
type AdminTab='setup'|'people'|'import'|'invites'|'advanced';
type AdminProps=ViewProps&{
 initialGroupId?:string;
 initialSection?:AdminTab;
 hideNavigation?:boolean;
 onSection?:(section:AdminTab)=>void;
 onHealth?:()=>void;
 setup?:ReactNode;
 vault?:Vault;
 onHostedAccount?:(commandId?:string)=>Promise<void>;
};
export function AdminView({data,refresh,initialGroupId,initialSection,hideNavigation=false,onSection,onHealth,onHostedAccount,setup,vault}:AdminProps) {
 const savedPreset=readPendingPreset(vault,data);
 const [pendingPreset,setPendingPreset]=useState<PendingPresetSave|undefined>(()=>savedPreset);
 const [section,setSection]=useState<Kind|'advanced'|'setup'|'import'|'invites'|'members'|'rounds'|'movements'|'classification'>(initialGroupId?'movements':initialSection??(setup!==undefined?'setup':'people')),[selected,setSelected]=useState(initialGroupId??(savedPreset?`${savedPreset.id}@${savedPreset.version}`:'')),[users,setUsers]=useState<User[]>([]);
 const [directory,setDirectory]=useState<'loading'|'ready'|'failed'>('loading'),[cancelled,setCancelled]=useState(0);
 useEffect(()=>{
  let current=true;
  if(section==='setup'||!data.user.roles.includes('admin'))return;
  setDirectory('loading');
  void api<{users:User[]}>('/api/admin/users').then(r=>{
   if(current){setUsers(r.users);setDirectory('ready');}
  }).catch(()=>{if(current){setUsers([]);setDirectory('failed');}});
  return ()=>{current=false;};
 },[data.revision,data.user.roles,section,data.siteId,data.generation]);
 if(!data.user.roles.includes('admin'))return vault?<MovementView vault={vault} data={data} refresh={refresh} initialGroupId={initialGroupId}/>:null;
 if((hideNavigation||initialSection==='setup')&&section==='setup'&&setup)return <>{setup}</>;
 function openTab(tab:AdminTab){
  setSection(tab);setSelected('');onSection?.(tab);
 }
 const options=(items:{id:string;name:string}[]):Option[]=>items.map(x=>({value:x.id,label:x.name}));const none={value:'',label:'None / unassigned'};const eventOptions=options(data.events),names=archerNames(data.people,data.entries);const newestPreset=latestPresets(data)[0];
 const choices:Record<EditorKind,{defaults:Record<string,unknown>;fields:Spec[]}>= {
 people:{defaults:{id:id(),name:'',bowTypes:[],fields:{},coachIds:[],guardianIds:[]},fields:[]},
 presets:{defaults:{id:id(),name:'',version:1,ends:10,arrowsPerEnd:3,marks:[{symbol:'X',points:10,tieOrder:12},...Array.from({length:10},(_,i)=>({symbol:String(10-i),points:10-i,tieOrder:10-i})),{symbol:'0',points:0,tieOrder:1},{symbol:'M',points:0,tieOrder:0}],distance:18,unit:'m',face:'40 cm',recordPolicy:'single',openingEnds:3,closingEnds:3,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:false},fields:[{key:'name',label:'Format name',required:true},{key:'ends',label:'Ends',type:'number'},{key:'arrowsPerEnd',label:'Arrows per end',type:'number'},{key:'distance',label:'Distance',type:'number'},{key:'unit',label:'Distance unit',type:'select',options:[{value:'m',label:'Metres'},{value:'yd',label:'Yards'}]},{key:'face',label:'Target face'},{key:'recordPolicy',label:'Default recording policy',type:'select',options:[{value:'single',label:'Single record'},{value:'double',label:'Double scoring'}]},{key:'marks',label:'Allowed marks',type:'marks'},{key:'openingEnds',label:'Opening analysis ends',type:'number'},{key:'closingEnds',label:'Closing analysis ends',type:'number'},{key:'lowShotThreshold',label:'Low mark threshold',type:'number'},{key:'recoveryTrigger',label:'Recovery trigger',type:'number'},{key:'recoveryTarget',label:'Recovery target',type:'number'},{key:'recoveryAcrossEnds',label:'Allow recovery across ends',type:'checkbox'}]},
 events:{defaults:{id:id(),name:'',date:new Date().toISOString().slice(0,10),timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,presetId:newestPreset?.id??'',presetVersion:newestPreset?.version??1,status:'draft',recordPolicy:'single',allowSelfScoring:false,participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'},fields:[{key:'name',label:'Event name',required:true},{key:'date',label:'Date',type:'date'},{key:'timezone',label:'Event time zone'},{key:'presetId',label:'Scoring format for new rounds',type:'select',options:presetOptions(data)},{key:'status',label:'Operating state',type:'select',options:['draft','active','review','closed'].map(v=>({value:v,label:v}))},{key:'recordPolicy',label:'Recording policy for new rounds',type:'select',options:[{value:'single',label:'Single record'},{value:'double',label:'Double scoring'}]},{key:'allowSelfScoring',label:'Allow self-scoring',type:'checkbox'},{key:'checkIn',label:'Event check-in',type:'checkin'},{key:'participantLive',label:'Participant live results',type:'checkbox'},{key:'spectatorLive',label:'Spectator live link',type:'checkbox'},{key:'venueLive',label:'Venue display',type:'checkbox'},{key:'spectatorIdentity',label:'Spectator identity display',type:'select',options:[{value:'numbers',label:'Archer numbers'},{value:'names',label:'Names'}]},{key:'venueIdentity',label:'Venue identity display',type:'select',options:[{value:'numbers',label:'Archer numbers'},{value:'names',label:'Names'}]}]},
 entries:{defaults:{id:id(),eventId:data.events[0]?.id??'',archerId:data.people[0]?.id??'',name:data.people[0]?.name??'',archerNumber:String(data.entries.length+1),bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,unit:'m',face:'40 cm',status:'accepted',shootingOrder:false},fields:[{key:'eventId',label:'Event',type:'select',options:eventOptions},{key:'archerId',label:'Archer profile',type:'select',options:data.people.map(p=>({value:p.id,label:names.get(p.id)!,extra:{name:p.name}}))},{key:'name',label:'Entry display name',required:true},{key:'archerNumber',label:'Archer number',required:true},{key:'bow',label:'Bow type',required:true,type:'select',options:[...new Set([...bowChoices,...data.entries.map(e=>e.bow)])].map(value=>({value,label:value}))},{key:'division',label:'Division',required:true},{key:'groupId',label:'Group',type:'select'},{key:'laneId',label:'Ungrouped starting lane',type:'select',options:[none,...options(data.lanes)]},{key:'distance',label:'Individual shooting distance',type:'number'},{key:'unit',label:'Individual distance unit',type:'select',options:[{value:'m',label:'Metres'},{value:'yd',label:'Yards'}]},{key:'face',label:'Individual target face'},{key:'status',label:'Entry status',type:'select',options:['accepted','withdrawn','dns','dnf','disqualified'].map(v=>({value:v,label:v}))},{key:'shootingOrder',label:'Declared actual shooting order',type:'checkbox'},{key:'_reason',label:'Reason for changing checked equipment (required after a check-in)'}]},
 lanes:{defaults:{id:id(),name:'',distance:18,unit:'m',face:'40 cm'},fields:[{key:'name',label:'Lane name',required:true},{key:'distance',label:'Distance',type:'number'},{key:'unit',label:'Unit',type:'select',options:[{value:'m',label:'Metres'},{value:'yd',label:'Yards'}]},{key:'face',label:'Target face'}]},
 cohorts:{defaults:{id:id(),name:'',archerIds:[],coachIds:[]},fields:[{key:'name',label:'Team / coaching cohort name',required:true},{key:'archerIds',label:'Archers',type:'multi',options:data.people.map(p=>({value:p.id,label:names.get(p.id)!}))},{key:'coachIds',label:'Coaches',type:'multi',options:options(users.filter(u=>u.roles.includes('coach')))}]}
 };
 const active=section==='groups'||section==='grants'||section==='advanced'||section==='setup'||section==='import'||section==='invites'||section==='members'||section==='rounds'||section==='movements'||section==='classification'?null:section;const items=active?data[active]:[];const itemValue=(i:typeof items[number])=>i.id+('version'in i?'@'+i.version:'');const chosen=items.find(i=>itemValue(i)===selected);const selectableItems=active==='presets'?presetOptions(data).map(p=>({value:p.value,label:p.value===`${pendingPreset?.id}@${pendingPreset?.version}`?`${p.label} (pending confirmation)`:p.label})).concat(pendingPreset&&!data.presets.some(p=>p.id===pendingPreset.id&&p.version===pendingPreset.version)?[{value:`${pendingPreset.id}@${pendingPreset.version}`,label:`${pendingPreset.item.name} (pending confirmation)`}]:[]):items.map(i=>({value:itemValue(i),label:active==='people'?names.get(i.id)!:i.name}));const advancedSections:Kind[]=['presets','events','entries','groups','lanes','grants','cohorts'];const advancedOpen=section==='advanced'||advancedSections.includes(section as Kind)||section==='classification'||section==='movements'||section==='rounds';
 const showAdvanced=advancedOpen||hideNavigation&&section==='members';
 const members=data.auth?.mode==='hosted'&&<button type="button" className={'btn '+(section==='members'?'primary':'')} onClick={()=>setSection('members')}>Members</button>;
 return <div className="stack">
 {!hideNavigation&&<>
  {section==='setup'?setup:<header><h1>Club setup</h1></header>}
  <div className={section==='setup'?'setup-management':'stack'}>
   {section==='setup'&&<h2>Other club tools</h2>}
   <nav className="row" aria-label="Administration sections">
    {setup!==undefined&&section!=='setup'&&<button type="button" className="btn" onClick={()=>openTab('setup')}>Set up a practice</button>}
    <button type="button" className={'btn '+(section==='people'?'primary':'')} onClick={()=>openTab('people')}>People</button>
    <button type="button" className={'btn '+(section==='import'?'primary':'')} onClick={()=>openTab('import')}>Import roster</button>
    <button type="button" className={'btn '+(section==='invites'?'primary':'')} onClick={()=>openTab('invites')}>Invitations</button>
    {members}
    <button type="button" className={'btn '+(advancedOpen?'primary':'')} aria-pressed={advancedOpen} onClick={()=>openTab('advanced')}>Advanced settings</button>
   </nav>
  </div>
 </>}
 {showAdvanced&&<section className="panel stack" aria-label="Advanced settings">
  {section==='advanced'&&<h2>Competition and scoring tools</h2>}
  <nav className="row" aria-label="Advanced administration sections">
   {advancedSections.map(k=><button type="button" className={'btn '+(section===k?'primary':'')} key={k} onClick={()=>{setSection(k);setSelected(k==='presets'&&pendingPreset?`${pendingPreset.id}@${pendingPreset.version}`:'');}}>{labels[k]}</button>)}
   <button type="button" className={'btn '+(section==='classification'?'primary':'')} onClick={()=>setSection('classification')}>Fields &amp; divisions</button>
   <button type="button" className={'btn '+(section==='movements'?'primary':'')} onClick={()=>setSection('movements')}>Groups &amp; lanes</button>
   <button type="button" className={'btn '+(section==='rounds'?'primary':'')} onClick={()=>setSection('rounds')}>Rounds</button>
   {hideNavigation&&members}
   {onHealth&&<button type="button" className="btn" onClick={onHealth}>System health</button>}
  </nav>
 </section>}
 {section==='setup'?null:section==='classification'?vault&&<ClassificationView data={data} vault={vault} refresh={refresh}/>:section==='movements'?vault&&<MovementView vault={vault} data={data} refresh={refresh} initialGroupId={initialGroupId}/>:section==='rounds'?vault&&<RoundEditor data={data} vault={vault} refresh={refresh}/>:section==='import'?<RosterImport refresh={refresh}/>:section==='invites'?(data.auth?.mode==='hosted'?<HostedInvitations key={data.siteId+':'+data.generation+':'+data.user.id} workspaceId={data.auth.workspace.id} siteId={data.siteId} generation={data.generation}/>:<><Invitations refresh={refresh} cancelled={cancelled}/><MemberList refresh={refresh} onCancelled={()=>setCancelled(count=>count+1)}/></>):section==='members'&&data.auth?.mode==='hosted'?<HostedMembers key={data.siteId+':'+data.generation+':'+data.user.id} data={data} refresh={refresh} onHostedAccount={onHostedAccount}/>:section==='groups'||section==='grants'?
  vault&&<AdminAssignments key={section} kind={section} vault={vault} data={data} refresh={refresh} users={users} directory={directory}/>:
  active&&<section className="panel stack"><h2>{active==='presets'?'Scoring formats':labels[active]}</h2><Field label={active==='presets'?'Choose a format':active==='people'?'Archer':active==='events'?'Choose an event':'Choose '+labels[active].toLowerCase()}><select value={selected} onChange={e=>setSelected(e.target.value)}><option value="">{active==='people'?'Add an archer':'Create new'}</option>{selectableItems.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}</select></Field>{active==='events'&&<p className="muted">Defaults apply to new rounds. Edit existing ones in Rounds.</p>}{active==='entries'&&<p className="muted">Use one number per archer, even across bows. Update prepared entries in Groups &amp; lanes.</p>}{active==='cohorts'?<p>Manage teams and coaching access in Coaching.</p>:<RecordEditor users={users} directory={directory} data={data} vault={vault} entries={data.entries} key={active+selected} chooseArcher={setSelected} kind={active} item={chosen?{...chosen}:pendingPreset&&active==='presets'&&selected===`${pendingPreset.id}@${pendingPreset.version}`?pendingPreset.item as unknown as Record<string,unknown>:choices[active].defaults} specs={choices[active].fields} onSaved={refresh} isNewPreset={active==='presets'&&!chosen} nextPresetVersion={active==='presets'?pendingPreset&&selected===`${pendingPreset.id}@${pendingPreset.version}`?pendingPreset.version:Math.max(0,...data.presets.filter(p=>p.id===(chosen?.id??choices.presets.defaults.id)).map(p=>p.version))+1:undefined} onPresetPending={active==='presets'?pending=>setPendingPreset(pending):undefined} onPresetSaved={active==='presets'?preset=>{setPendingPreset(undefined);setSelected(`${preset.id}@${preset.version}`);}:undefined}/>}</section>}</div>;
}
