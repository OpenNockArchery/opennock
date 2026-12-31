import {MAX_ARROWS_PER_END, type Bootstrap, type Person, type Preset} from '../domain/types';
import {defaultPreset} from '../domain/seed';
import {isClubDate,isClubKey} from '../domain/clubs';
import {validatePreset} from '../domain/scoring';
import type {ActivityDeclaration} from '../domain/coaching';
import {latestActivity} from '../domain/coaching';
import {ApiFailure} from './api';
import {checkPlannedScorers,type CheckScorers,type PracticeScorers} from './practice-scorers';
import {buildEventCommand,checkedEventOptions,checkedEventReceipt,canonicalEventValue,eventCommandPath,type ConfigurationDraft,type EventCommand,type EventCommandKind,type RegistrationDraft} from './event-commands';
import {buildPreparationCommand,checkedPreparationReceipt,preparationPath,type PreparationCommand,type PreparationDraft} from './event-operations';

export interface ShootSetupInput {
 club:{id:string;name:string;revision:number}|null;organizerName?:string;name:string;date:string;timezone:string;
 ends:number;arrowsPerEnd:number;distance:number;unit:'m'|'yd';face?:string;division?:string;recordPolicy:'single'|'double';
 participants:{personId:string;name:string;bow:string;scorerId:string;group?:number}[];
 scorers:{id:string;name:string}[];secondScorerId?:string;
 links?:PracticeScorers;allowSelfScoring?:boolean;
}
export interface PracticeActivityCommand {id:string;eventId:string;roundId:string;environment:'practice';occurredOn:string;reason:string;expectedPreviousId:null;expectedRevision:number}
interface PracticeActivityStep {kind:'activity';path:'/coaching/activity';body:Omit<PracticeActivityCommand,'expectedRevision'>&{expectedRevision:number|null};done:boolean;attempted:boolean}
export type ShootSetupStep=
 |{kind:'person';path:'/admin/people';body:{item:Person&{_version:number}};before:Person&{_version:number};done:boolean;attempted:boolean}
 |{kind:'preset';path:'/admin/presets';body:{item:Preset};done:boolean;attempted:boolean}
 |{kind:EventCommandKind;path:string;body:EventCommand;done:boolean;attempted:boolean}
 |{kind:'preparation';path:string;body:PreparationCommand;done:boolean;attempted:boolean}
 |PracticeActivityStep;
export interface ShootSetupPlan {siteId:string;generation:number;actorId:string;eventId:string;grantExpiresAt:string;club:ShootSetupInput['club'];scorers:ShootSetupInput['scorers'];steps:ShootSetupStep[];complete:boolean}
export interface ShootSetupTransport {checkScorers:CheckScorers;read:(path:string)=>Promise<unknown>;post:(path:string,body:unknown)=>Promise<unknown>;save:(plan:ShootSetupPlan)=>Promise<void>}
const reason='Set up a club practice shoot.';
function assert(ok:unknown,message:string):asserts ok {if(!ok)throw new Error(message);}
const text=(value:string)=>typeof value==='string'&&value.length>0&&value.length<=200&&value.trim()===value;
const uuid=()=>crypto.randomUUID();
function step(kind:EventCommandKind,draft:ConfigurationDraft|RegistrationDraft,data:Bootstrap):ShootSetupStep{return {kind,path:eventCommandPath(kind),body:buildEventCommand(kind,draft,data),done:false,attempted:false};}
function preparation(draft:PreparationDraft,data:Bootstrap,eventId:string):ShootSetupStep{return {kind:'preparation',path:preparationPath(eventId),body:buildPreparationCommand(draft,data,eventId),done:false,attempted:false};}
const preparationDraft=(kind:PreparationDraft['kind'],id:string,expectedVersion:number,input:Record<string,unknown>):PreparationDraft=>({kind,id,commandId:uuid(),expectedVersion,reason,input:{...input,...(kind==='round-open'||kind==='round-close'||kind==='round-policy'?{roundId:id}:kind==='entry-starting-assignment'?{entryId:id}:{id})}});

/** Create all identities and exact commands once, before the first request. */
export function buildShootSetupPlan(input:ShootSetupInput,data:Bootstrap):ShootSetupPlan {
 assert(data.user.roles.includes('admin'),'Club practice setup requires a workspace administrator.');
 const {club,organizerName}=input;
 let host:ConfigurationDraft['host'];
 if(club===null){
  assert(organizerName&&text(organizerName),'Enter an organizer name to practice without a club.');
  host={kind:'independent',name:organizerName};
 }else{
  assert(club&&isClubKey(club.id)&&text(club.name)&&Number.isSafeInteger(club.revision)&&club.revision>0,'Choose a current club.');
  if(data.clubs)assert(data.clubs.some(row=>row.id===club.id&&row.name===club.name&&row.revision===club.revision&&row.active),'The selected club changed. Refresh before setting up the shoot.');
  host={kind:'club',clubId:club.id,clubVersion:club.revision,name:club.name};
 }
 assert(text(input.name)&&isClubDate(input.date)&&text(input.timezone),'Enter a name, real date and time zone.');
 try{new Intl.DateTimeFormat('en',{timeZone:input.timezone});}catch{throw new Error('Choose a valid time zone.');}
 assert(Number.isSafeInteger(input.ends)&&input.ends>=1&&input.ends<=1000&&Number.isSafeInteger(input.arrowsPerEnd)&&input.arrowsPerEnd>=1&&input.arrowsPerEnd<=MAX_ARROWS_PER_END,'Choose a supported number of ends and arrows per end.');
 assert(Number.isFinite(input.distance)&&input.distance>0&&input.distance<=1000&&['m','yd'].includes(input.unit),'Choose a positive shooting distance.');
 const division=input.division?.trim()??'';
 assert(!division||text(division),'Division must be at most 200 characters.');
 const face=input.face?.trim()||'Not specified';assert(text(face),'Target face must be at most 200 characters.');
 assert(['single','double'].includes(input.recordPolicy),'Choose a recording policy.');
 assert(input.participants.length>=1&&input.participants.length<=100,'Choose 1 to 100 archers.');
 assert(input.scorers.length<=3,'Choose up to three scorers.');
 assert(new Set(input.scorers.map(s=>s.id)).size===input.scorers.length&&input.scorers.every(s=>isClubKey(s.id)&&text(s.name)),'Choose distinct named scoring accounts.');
 assert(new Set(input.participants.map(p=>p.personId+'\u0000'+p.bow)).size===input.participants.length,'Choose each archer and bow only once.');
 if(input.recordPolicy==='double')assert(input.secondScorerId&&input.scorers.some(s=>s.id===input.secondScorerId)&&input.participants.every(p=>p.scorerId!==input.secondScorerId),'Double recording requires a distinct second scoring account for every archer.');
 else assert(!input.secondScorerId,'A second scoring account requires double recording.');
 let selfScoring=false;
 for(const participant of input.participants){
  const person=data.people.find(p=>p.id===participant.personId);
  assert(person&&person.name===participant.name&&text(participant.bow),'Refresh and choose an existing archer with a named bow.');
  const link=input.links?.get(participant.personId);
  assert(!input.links||link?.personId===participant.personId,'Refresh and check who is scoring.');
  for(const account of [participant.scorerId,...(input.secondScorerId?[input.secondScorerId]:[])]){
   assert(isClubKey(account)&&account!==link?.blockedScorerId,'Choose another scorer for '+person.name+'.');
   if(account===link?.selfScorerId)selfScoring=true;
   else assert(input.scorers.some(s=>s.id===account),'Assign every archer to a chosen scoring account.');
  }
 }
 assert(!selfScoring||input.allowSelfScoring,'Allow self-scoring or choose another scorer.');
 const expiry=new Date(Date.parse(input.date+'T23:59:59.000Z')+2*86_400_000).toISOString();
 assert(Date.parse(expiry)>Date.now(),'Choose a shoot date that allows future scoring access.');
 const eventId=uuid(),proposed:Preset={...defaultPreset,id:uuid(),name:input.distance+' '+input.unit+' · '+input.ends+' × '+input.arrowsPerEnd+' · '+input.recordPolicy+' · practice rules',version:1,ends:input.ends,arrowsPerEnd:input.arrowsPerEnd,distance:input.distance,unit:input.unit,face,recordPolicy:input.recordPolicy,marks:defaultPreset.marks.map(mark=>({...mark})),openingEnds:Math.min(2,input.ends),closingEnds:Math.min(2,input.ends)};
 // Reuse a pinned guided format across practices. An event name is not a
 // scoring rule. Never edit an earlier format or match on its label alone.
 const rules=({id,name,_version,...body}:Preset&{_version?:number})=>canonicalEventValue(body);
 const key=rules(proposed);
 const match=data.presets.filter(p=>p.name.endsWith(' · practice rules')&&rules(p)===key&&data.presets.filter(v=>v.id===p.id).length===1)
  .sort((a,b)=>a.id.localeCompare(b.id))[0];
 const preset=match?{...proposed,id:match.id,name:match.name}:proposed;
 assert(text(preset.name)&&validatePreset(preset).length===0,'The practice rules could not be prepared.');
 const steps:ShootSetupStep[]=[];
 for(const personId of new Set(input.participants.map(p=>p.personId))){
  const before=data.people.find(p=>p.id===personId)! as Person&{_version?:number};
  const missing=[...new Set(input.participants.filter(p=>p.personId===personId).map(p=>p.bow))].filter(bow=>!before.bowTypes.includes(bow));
  if(!missing.length)continue;
  assert(Number.isSafeInteger(before._version)&&before._version!>0,'Refresh this archer profile before adding the selected bow.');
  const exact=structuredClone(before) as Person&{_version:number};
  steps.push({kind:'person',path:'/admin/people',before:exact,body:{item:{...exact,bowTypes:[...exact.bowTypes,...missing]}},done:false,attempted:false});
 }
 steps.push({kind:'preset',path:'/admin/presets',body:{item:preset},done:false,attempted:false});
 const config:ConfigurationDraft={id:eventId,commandId:uuid(),expectedVersion:0,reason,definition:{name:input.name,date:input.date,timezone:input.timezone,presetId:preset.id,presetVersion:1,recordPolicy:input.recordPolicy,...(selfScoring?{allowSelfScoring:true}:{})},host,registrationOpen:false};
 steps.push(step('configuration',config,data));
 const entryIds:string[]=[];
 for(const [index,participant] of input.participants.entries()){
  const entryId=uuid();entryIds.push(entryId);
  const registration:RegistrationDraft={id:uuid(),commandId:uuid(),expectedVersion:0,reason,definition:{eventId,entryId,personId:participant.personId,bow:participant.bow,state:'accepted',hostRef:{id:eventId,version:1},representation:{kind:'independent'},representationSource:{kind:'declared'},setup:{name:participant.name,archerNumber:String(index+1),division,distance:input.distance,unit:input.unit,face,shootingOrder:false},decisionReason:reason}};
  steps.push(step('registration',registration,data));
 }
 const groups=new Map<number,string[]>();
 for(const [index,participant] of input.participants.entries()){
  const number=participant.group??1;
  assert(Number.isSafeInteger(number)&&number>0&&number<=100,'Choose a group for each archer.');
  const members=groups.get(number)??[];
  members.push(entryIds[index]);
  groups.set(number,members);
 }
 for(const [number,members] of [...groups].sort(([a],[b])=>a-b)){
  steps.push(preparation(preparationDraft('group-save',uuid(),0,{name:'Group '+number,laneId:null,entryIds:members}),data,eventId));
 }
 steps.push(preparation(preparationDraft('round-save',eventId,1,{name:'Round 1',presetId:preset.id,presetVersion:1,recordPolicy:input.recordPolicy}),data,eventId));
 steps.push({kind:'activity',path:'/coaching/activity',body:{id:uuid(),eventId,roundId:eventId,environment:'practice',occurredOn:input.date,reason,expectedPreviousId:null,expectedRevision:null},done:false,attempted:false});
 steps.push(preparation(preparationDraft('round-open',eventId,2,{}),data,eventId));
 // Self-scoring is always one card. The same keeper can score the rest of
 // their group under a separate, ordinary assignment.
 const grants=new Map<string,{userId:string;slot:'A'|'B';entryIds:string[];selfScoring?:true}>();
 for(const [index,participant] of input.participants.entries()){
  const add=(userId:string,slot:'A'|'B')=>{
   const own=input.links?.get(participant.personId)?.selfScorerId===userId;
   const key=JSON.stringify([userId,slot,own?entryIds[index]:null]);
   const grant=grants.get(key)??{userId,slot,entryIds:[] as string[],...(own?{selfScoring:true as const}:{})};
   grant.entryIds.push(entryIds[index]);grants.set(key,grant);
  };
  add(participant.scorerId,'A');
  if(input.secondScorerId)add(input.secondScorerId,'B');
 }
 for(const grant of grants.values())steps.push(preparation(preparationDraft('task-save',uuid(),0,{roundId:eventId,...grant,keeperId:grant.userId,mode:'digital',actions:['score'],expiresAt:expiry,revoked:false}),data,eventId));
 return {siteId:data.siteId,generation:data.generation,actorId:data.user.id,eventId,grantExpiresAt:expiry,club:club?{id:club.id,name:club.name,revision:club.revision}:null,scorers:input.scorers.map(s=>({...s})),steps,complete:false};
}

function bootstrapPreset(input:unknown,plan:ShootSetupPlan,preset:Preset):'absent'|'exact' {
 const data=input as Partial<Bootstrap>;
 assert(data?.siteId===plan.siteId&&data.generation===plan.generation&&Array.isArray(data.presets),'The current rules could not be verified. Keep the setup draft.');
 const candidates=data.presets.filter(row=>row.id===preset.id);
 assert(candidates.every(row=>{const {_version,...body}=row as Preset&{_version?:number};return body.version===preset.version&&canonicalEventValue(body)===canonicalEventValue(preset);}), 'The preset identity now contains different rules. Review the retained setup draft.');
 return candidates.length?'exact':'absent';
}
function bootstrapPerson(input:unknown,plan:ShootSetupPlan,step:Extract<ShootSetupStep,{kind:'person'}>):'missing'|'exact' {
 const data=input as Partial<Bootstrap>;
 assert(data?.siteId===plan.siteId&&data.generation===plan.generation&&Array.isArray(data.people),'The current archer profile could not be verified. Keep the setup draft.');
 const current=data.people.find(row=>row.id===step.before.id) as (Person&{_version?:number})|undefined;
 assert(current&&current.name===step.before.name,'The selected archer identity changed. Review the retained setup draft.');
 const desired=step.body.item.bowTypes;
 if(desired.every(bow=>current.bowTypes.includes(bow)))return 'exact';
 assert(current._version===step.before._version&&canonicalEventValue(current)===canonicalEventValue(step.before),'The archer profile changed before its selected bow could be added. Review the retained setup draft.');
 return 'missing';
}
function currentActivityState(input:unknown,plan:ShootSetupPlan,step:PracticeActivityStep):{revision:number;committed:boolean} {
 const data=input as Partial<Bootstrap>;
 assert(data?.siteId===plan.siteId&&data.generation===plan.generation&&data.user?.id===plan.actorId&&data.user.roles.includes('admin')&&Number.isSafeInteger(data.revision)&&data.revision!>=0&&Array.isArray(data.rounds)&&Array.isArray(data.activityDeclarations),'The current practice activity scope could not be verified. Keep the setup draft.');
 const savedRound=plan.steps.find(item=>item.kind==='preparation'&&item.body.kind==='round-save');
 assert(savedRound?.kind==='preparation'&&savedRound.body.kind==='round-save','The planned practice round is unavailable. Keep the setup draft.');
 const round=data.rounds.find(item=>item.id===step.body.roundId&&item.eventId===plan.eventId) as (NonNullable<Bootstrap['rounds']>[number]&{_version?:number})|undefined;
 assert(round&&round.status==='draft'&&round._version===savedRound.body.input.expectedVersion+1&&round.presetId===('presetId'in savedRound.body.input?savedRound.body.input.presetId:undefined)&&round.presetVersion===('presetVersion'in savedRound.body.input?savedRound.body.input.presetVersion:undefined),'The practice round changed before its activity could be declared. Keep the setup draft.');
 assert(!data.coachingRestrictions?.some(item=>item.eventId===plan.eventId&&item.roundId===step.body.roundId),'Independent scoring limits activity changes for this round. Keep the setup draft.');
 const current=latestActivity(data.activityDeclarations,{eventId:plan.eventId,roundId:step.body.roundId});
 assert(current.status==='missing'||current.status==='resolved'&&current.declaration.id===step.body.id,'The practice round has another activity declaration. Review the retained setup draft.');
 if(current.status==='resolved')assert(current.declaration.actorId===plan.actorId&&current.declaration.environment==='practice'&&current.declaration.occurredOn===step.body.occurredOn&&current.declaration.reason===step.body.reason&&current.declaration.sequence===1&&current.declaration.previousId===undefined,'The retained activity ID contains different content. Review the setup draft.');
 return {revision:data.revision!,committed:current.status==='resolved'};
}
function checkedActivityReceipt(input:unknown,plan:ShootSetupPlan,command:PracticeActivityCommand):void {
 const value=input as {declaration?:Partial<ActivityDeclaration>}|undefined,declaration=value?.declaration;
 assert(!!declaration&&declaration.id===command.id&&declaration.eventId===plan.eventId&&declaration.roundId===command.roundId&&declaration.environment===command.environment&&declaration.occurredOn===command.occurredOn&&declaration.reason===command.reason&&declaration.actorId===plan.actorId&&declaration.sequence===1&&declaration.previousId===undefined&&typeof declaration.at==='string'&&Number.isFinite(Date.parse(declaration.at))&&typeof declaration.requestHash==='string'&&/^[a-f0-9]{64}$/.test(declaration.requestHash),'The activity declaration response could not be verified. Keep the exact setup command.');
}
function update(plan:ShootSetupPlan,index:number,patch:Partial<ShootSetupStep>):ShootSetupPlan {return {...plan,steps:plan.steps.map((step,i)=>i===index?{...step,...patch} as ShootSetupStep:step),complete:false};}
/** Save before every mutation; a missing response leaves the exact command retryable. */
export async function runShootSetupPlan(original:ShootSetupPlan,io:ShootSetupTransport):Promise<ShootSetupPlan> {
 let plan=original;assert(!plan.complete||plan.steps.every(step=>step.done),'The setup draft has inconsistent progress.');
 if(plan.complete)return plan;
 // Keep an unsubmitted form editable when checking profiles fails.
 await checkPlannedScorers(plan,io.checkScorers);
 await io.save(plan);
 const firstPending=plan.steps.findIndex(step=>!step.done);
 if(firstPending<0){plan={...plan,complete:true};await io.save(plan);return plan;}
 {
  const options=checkedEventOptions(await io.read('/event-management/options'),plan);
  const configuration=plan.steps.find(step=>step.kind==='configuration');
  const host=configuration&&'host' in configuration.body?configuration.body.host:undefined;
  const validHost=plan.club===null?host?.kind==='independent'&&text(host.name):
   host?.kind==='club'&&host.clubId===plan.club.id&&host.clubVersion===plan.club.revision&&host.name===plan.club.name&&options.clubs.some(club=>canonicalEventValue(club)===canonicalEventValue(plan.club));
  assert(options.canCreate&&validHost,'The selected club or event permission changed. Keep the setup draft.');
  const users=await io.read('/admin/users') as {users?:{id:string;name:string;roles:string[]}[]};
  assert(Array.isArray(users?.users)&&plan.scorers.every(s=>users.users!.some(u=>u.id===s.id&&u.name===s.name&&Array.isArray(u.roles)&&u.roles.some(role=>role==='scorer'||role==='admin'))),'A chosen scoring account is no longer eligible. Keep the setup draft.');
 }
 for(let index=firstPending;index<plan.steps.length;index++){
  const current=plan.steps[index];if(current.done)continue;
  if(current.kind==='person'){
   if(bootstrapPerson(await io.read('/bootstrap'),plan,current)==='exact'){plan=update(plan,index,{done:true});await io.save(plan);continue;}
   plan=update(plan,index,{attempted:true});await io.save(plan);
   try{await io.post(current.path,current.body);}catch(error){
    try{if(bootstrapPerson(await io.read('/bootstrap'),plan,current)==='exact'){plan=update(plan,index,{done:true});await io.save(plan);continue;}}catch{/* Keep the original send failure. */}
    throw error;
   }
   assert(bootstrapPerson(await io.read('/bootstrap'),plan,current)==='exact','The selected bow has no verified current profile. Keep the setup draft.');
  }else if(current.kind==='preset'){
   const preset=current.body.item;
   if(bootstrapPreset(await io.read('/bootstrap'),plan,preset)==='exact'){plan=update(plan,index,{done:true});await io.save(plan);continue;}
   plan=update(plan,index,{attempted:true});await io.save(plan);
   try{await io.post(current.path,current.body);}catch(error){
    try{if(bootstrapPreset(await io.read('/bootstrap'),plan,preset)==='exact'){plan=update(plan,index,{done:true});await io.save(plan);continue;}}catch{/* Retain the original send failure and exact draft. */}
    throw error;
   }
   assert(bootstrapPreset(await io.read('/bootstrap'),plan,preset)==='exact','The preset write has no verified current rules. Keep the setup draft.');
  }else if(current.kind==='activity'){
   let activity=current;
   if(!activity.attempted){
    const state=currentActivityState(await io.read('/bootstrap'),plan,activity);
    if(activity.body.expectedRevision===null){activity={...activity,body:{...activity.body,expectedRevision:state.revision}};plan=update(plan,index,activity);await io.save(plan);}
   }else assert(Number.isSafeInteger(activity.body.expectedRevision)&&activity.body.expectedRevision!>=0,'The retained activity command has no verified revision. Keep the setup draft.');
   const command=activity.body as PracticeActivityCommand;
   plan=update(plan,index,{attempted:true});await io.save(plan);
   let response:unknown;
   try{response=await io.post(activity.path,command);}catch(error){
    if(error instanceof ApiFailure&&error.status===409){
     const state=currentActivityState(await io.read('/bootstrap'),plan,activity);
     if(!state.committed&&state.revision>command.expectedRevision){
      const next:PracticeActivityStep={...activity,body:{...command,id:uuid(),expectedRevision:state.revision},attempted:false};
      plan=update(plan,index,next);await io.save(plan);
      throw new Error('Another change advanced the site. A fresh practice declaration was saved; retry setup to finish.');
     }
    }
    throw error;
   }
   checkedActivityReceipt(response,plan,command);
  }else{
   plan=update(plan,index,{attempted:true});await io.save(plan);
   const response=await io.post(current.path,current.body);
   if(current.kind==='preparation')checkedPreparationReceipt(response,plan,current.body);
   else checkedEventReceipt(response,plan,current.kind,current.body,plan.actorId);
  }
  plan=update(plan,index,{done:true});await io.save(plan);
 }
 plan={...plan,complete:true};await io.save(plan);return plan;
}
