import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Bootstrap,Entry,Event,Round,User} from '../domain/types';
import {grantAllows,roundIdOf} from '../domain/types';
import type {CapturedFieldValue,ClassificationAssignment,ClassificationRanking,ClassificationScheme,FieldDefinition,ProfileFieldValue} from '../domain/classification';
import {evaluateClassification,latestClassification,validateClassificationScheme,validateFieldDefinition,validateFieldValue} from '../domain/classification';
import {assignmentAt,capturedEntryProjection} from '../domain/assignments';
import {findRound,roundPolicy,roundPreset} from '../domain/rounds';
import {standings} from '../domain/scoring';
import {scoringParticipant} from '../domain/scoring-assignments';
import {rawBootstrap} from './access';
import {hasRole} from './auth';
import {activeClub,clubValueGuard,currentClubMembership} from './clubs';
import {commit,earlierSave,get,hash,list,now,site,type Change,type Env} from './db';
import {fieldDefinitionSchema,classificationSchemeSchema,classificationAssignmentSchema} from './classification-schema';
import {readJson} from './request';
import {loadRound,roundGuards} from './rounds';
import {settledSave} from './settled-read';

const key=z.string().min(1).max(200),ref=z.object({id:key,version:z.number().int().positive()}).strict();
const primitive=z.union([z.string().max(2000),z.number().finite(),z.boolean(),z.null()]);
const previewInput=z.object({eventId:key,roundId:key,entryId:key,values:z.record(key,primitive).default({})}).strict();
const assignmentInput=previewInput.extend({id:key,expectedRevision:z.number().int().nonnegative(),expectedPreviousId:key.nullable(),previewHash:key,reason:z.string().trim().min(1).max(2000)}).strict();
function fail(message:string,status:400|403|404|409=400):never{throw new HTTPException(status,{message});}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const result=schema.safeParse(input);if(!result.success)fail('Some classification fields have an invalid format.');return result.data;}
function admin(user:User){if(!hasRole(user,'admin'))fail('Administrator access is required.',403);}
async function snapshot(env:Env,user:User){const state=await site(env.DB),data=await rawBootstrap(env.DB,state,user);return {state:{...state,revision:data.revision},data};}
function assertPrivateReview(data:Bootstrap,user:User,round:Round){
  if(data.grants.some(g=>g.eventId===round.eventId&&roundIdOf(g)===round.id&&scoringParticipant(g,user)&&findRound(data,g)?.policyDeclarations.some(d=>d.policy==='double')))
    fail('Classification impact includes private rankings. Finish or revoke your independent keeper assignment before reviewing this round.',403);
}
const canonical=<T>(value:T):T=>JSON.parse(JSON.stringify(value));

export async function saveFieldDefinition(env:Env,user:User,input:unknown){
  admin(user);const {field}=parse(z.object({field:fieldDefinitionSchema}).strict(),input),errors=validateFieldDefinition(field);
  if(errors.length)fail(errors.join(' '));
  const state=await site(env.DB),all=await list<FieldDefinition>(env.DB,state.generation,'fieldDefinitions'),before=await get<FieldDefinition>(env.DB,state.generation,'fieldDefinitions',`${field.id}@${field.version}`);
  if(before){if(JSON.stringify(before.body)===JSON.stringify(field))return {field:{...before.body,_version:before.version}};fail('Field versions are immutable. Save a new version.',409);}
  if(field.version!==Math.max(0,...all.filter(f=>f.id===field.id).map(f=>f.version))+1)fail('Save the next sequential field version.',409);
  const club=field.scope==='club'?await activeClub(env.DB,state,field.clubId!):null;
  if(field.scope==='club'&&!club)fail('Choose an existing, active club on this site.');
  if(!await commit(env.DB,state,user,[{collection:'fieldDefinitions',id:`${field.id}@${field.version}`,before:null,body:field}],{kind:'field-definition-created',after:field},club?[{collection:'clubs',id:club.id,version:club.version}]:[],undefined,state.revision))fail('Definitions changed. Refresh before saving.',409);
  return {field:{...field,_version:1}};
}
export async function saveClassificationScheme(env:Env,user:User,input:unknown){
  admin(user);const {scheme}=parse(z.object({scheme:classificationSchemeSchema}).strict(),input),{state,data}=await snapshot(env,user),errors=validateClassificationScheme(scheme,data.fieldDefinitions??[]);
  if(errors.length)fail(errors.join(' '));
  if(new TextEncoder().encode(JSON.stringify(scheme)).byteLength>900_000)fail('This division scheme exceeds the local history size limit. No changes were made.');
  if(scheme.eventId&&!data.events.some(e=>e.id===scheme.eventId))fail('Choose an existing event.');
  if(scheme.sourceTemplate){const template=(data.classificationSchemes??[]).find(s=>s.id===scheme.sourceTemplate!.id&&s.version===scheme.sourceTemplate!.version&&!s.eventId);if(!template)fail('Choose an existing template version.');}
  const before=await get<ClassificationScheme>(env.DB,state.generation,'classificationSchemes',`${scheme.id}@${scheme.version}`);
  if(before){if(JSON.stringify(before.body)===JSON.stringify(scheme))return {scheme:{...before.body,_version:before.version}};fail('Division scheme versions are immutable. Save a new version.',409);}
  const versions=(data.classificationSchemes??[]).filter(s=>s.id===scheme.id);
  if(versions.some(s=>s.eventId!==scheme.eventId))fail('A scheme identity cannot move between events and templates.');
  if(scheme.version!==Math.max(0,...versions.map(s=>s.version))+1)fail('Save the next sequential scheme version.',409);
  if(!await commit(env.DB,state,user,[{collection:'classificationSchemes',id:`${scheme.id}@${scheme.version}`,before:null,body:scheme}],{kind:'classification-scheme-created',after:scheme},[],undefined,state.revision))fail('Definitions changed. Refresh before saving.',409);
  return {scheme:{...scheme,_version:1}};
}
export async function saveProfileField(env:Env,user:User,input:unknown){
  const value=parse(z.object({personId:key,fieldId:key,fieldVersion:z.number().int().positive(),value:primitive,expectedVersion:z.number().int().nonnegative()}).strict(),input),{state,data}=await snapshot(env,user);
  const person=data.people.find(p=>p.id===value.personId),field=(data.fieldDefinitions??[]).find(f=>f.id===value.fieldId&&f.version===value.fieldVersion);
  if(!person||!field)fail('Person or field version not found.',404);
  const asAdmin=field.editors.includes('admin')&&hasRole(user,'admin');
  const asCoach=field.editors.includes('coach')&&hasRole(user,'coach')&&(person.coachIds.includes(user.id)||data.cohorts.some(c=>c.coachIds.includes(user.id)&&c.archerIds.includes(person.id)));
  const asGuardian=field.editors.includes('guardian')&&person.guardianIds.includes(user.id);
  if(!asAdmin&&!asCoach&&!asGuardian)fail('This field does not permit you to edit this profile.',403);
  if(field.placement==='entry')fail('This field belongs to event entries, not profiles.');
  // Administrators hold every club action and a guardian acts for the archer.
  // A coach relationship alone says nothing about this club.
  const clubScope=field.scope==='club'?await clubValueGuard(env.DB,state,field.clubId!,person.id,asAdmin||asGuardian?undefined:user):undefined;
  const errors=validateFieldValue(field,value.value,now().slice(0,10));if(errors.length)fail(errors.join(' '));
  const identity='field-value:'+await hash(JSON.stringify([person.id,field.id,field.version])),before=await get<ProfileFieldValue>(env.DB,state.generation,'profileFieldValues',identity);
  const replay=()=>earlierSave<ProfileFieldValue>(env.DB,state,user,'profile-field-saved',{collection:'profileFieldValues',id:identity,expectedVersion:value.expectedVersion},saved=>saved.value===value.value);
  if((before?.version??0)!==value.expectedVersion)return {value:await replay()??fail('This profile field changed. Review the latest value.',409)};
  const body:ProfileFieldValue={id:identity,personId:person.id,fieldId:field.id,fieldVersion:field.version,value:value.value,actorId:user.id,at:now()};
  if(!await commit(env.DB,state,user,[{collection:'profileFieldValues',id:identity,before,body}],{kind:'profile-field-saved',before:before?.body,after:body},[],undefined,state.revision,[],clubScope))return {value:await replay()??fail('The profile or permissions changed. Refresh before saving.',409)};
  return {value:{...body,_version:(before?.version??0)+1}};
}
export async function setClassificationPolicy(env:Env,user:User,input:unknown){
  admin(user);const value=parse(z.object({eventId:key,roundId:key,scheme:ref,expectedRevision:z.number().int().nonnegative()}).strict(),input),{state,data}=await snapshot(env,user);
  if(value.expectedRevision!==state.revision)fail('The site changed. Refresh before applying the scheme.',409);
  const context=await loadRound(env.DB,state,value);if(!context)fail('Round not found.',404);
  if(['closed','published'].includes(context.event.body.status))fail('This event is locked. Use an authorized classification review for an existing pinned scheme.',409);
  const scheme=(data.classificationSchemes??[]).find(s=>s.id===value.scheme.id&&s.version===value.scheme.version&&s.eventId===value.eventId);
  if(!scheme)fail('Choose a scheme version belonging to this event.');
  if(context.round.sealedAt||context.round.publication||data.scores.some(s=>roundIdOf(s)===value.roundId)||data.grants.some(g=>roundIdOf(g)===value.roundId&&(grantAllows(g,'score')||grantAllows(g,'correct')))||(data.classificationAssignments??[]).some(a=>a.roundId===value.roundId))fail('Prepared classification rules are pinned. Use a new round for another scheme; review captured values to correct a division.',409);
  const round:Round={...context.round,classificationPolicy:value.scheme};
  if(!await commit(env.DB,state,user,[{collection:'rounds',id:round.id,before:context.stored,body:round}],{kind:'round-classification-pinned',before:context.round,after:round},roundGuards(context),undefined,state.revision))fail('The round changed. Refresh before applying.',409);
  return {round};
}

/** Active clubs named by this scheme's fields, and whether the archer is a
 * current member. A club missing here is unknown or inactive on this site. */
type ArcherClubs=ReadonlyMap<string,{name:string;member:boolean}>;
async function archerClubs(env:Env,state:Awaited<ReturnType<typeof site>>,data:Bootstrap,scheme:ClassificationScheme,archerId:string):Promise<ArcherClubs>{
  const refs=scheme.bindings.flatMap(binding=>[{id:binding.fieldId,version:binding.fieldVersion},...(binding.source?[{id:binding.source.fieldId,version:binding.source.fieldVersion}]:[])]);
  const ids=new Set(refs.flatMap(ref=>{const field=(data.fieldDefinitions??[]).find(f=>f.id===ref.id&&f.version===ref.version);return field?.scope==='club'?[field.clubId!]:[];}));
  const clubs=new Map<string,{name:string;member:boolean}>();
  for(const id of ids){
    const club=await activeClub(env.DB,state,id);
    if(club)clubs.set(id,{name:club.body.name,member:!!await currentClubMembership(env.DB,state,id,archerId)});
  }
  return clubs;
}
function captureValues(data:Bootstrap,entry:Entry,scheme:ClassificationScheme,overrides:Record<string,z.infer<typeof primitive>>,at:string,clubs:ArcherClubs,previous?:ClassificationAssignment):CapturedFieldValue[]{
  if(Object.keys(overrides).some(id=>!scheme.bindings.some(b=>b.id===id)))fail('A supplied value is not a field binding in this scheme.');
  return scheme.bindings.map(binding=>{
    const field=(data.fieldDefinitions??[]).find(f=>f.id===binding.fieldId&&f.version===binding.fieldVersion);if(!field)fail('A pinned field definition is unavailable.',409);
    const manual=Object.hasOwn(overrides,binding.id);
    if(manual&&field.placement==='profile')fail(`Update ${field.name} on the profile, then review the captured classification again.`);
    if(manual&&!field.editors.includes('admin'))fail(`The editing rules for ${field.name} do not permit an administrator entry override.`,403);
    if(manual&&field.scope==='club'&&overrides[binding.id]!==null&&!clubs.get(field.clubId!)?.member){
      const club=clubs.get(field.clubId!);
      if(!club)fail(`${field.name} belongs to a club that is not active on this site. It cannot take new values.`,409);
      fail(`Only current members of ${club.name} can have a value for ${field.name}.`,403);
    }
    if(manual){const errors=validateFieldValue(field,overrides[binding.id],scheme.referenceDate);if(errors.length)fail(errors.join(' '));return {bindingId:binding.id,fieldId:field.id,fieldVersion:field.version,value:overrides[binding.id],source:'entry',capturedAt:at};}
    const source=binding.source,sourceField=source&&(data.fieldDefinitions??[]).find(f=>f.id===source.fieldId&&f.version===source.fieldVersion);
    const outside=[field,sourceField].some(f=>f?.scope==='club'&&!clubs.get(f.clubId!)?.member);
    // Leaving a club never erases what an earlier review of this entry captured.
    const retained=outside?previous?.values.find(v=>v.bindingId===binding.id&&v.fieldId===field.id&&v.fieldVersion===field.version):undefined;
    if(retained)return retained;
    const profile=source&&!outside?(data.profileFieldValues??[]).find(p=>p.personId===entry.archerId&&p.fieldId===source.fieldId&&p.fieldVersion===source.fieldVersion):undefined;
    let value=profile?.value??null;
    if(value!==null&&binding.valueMap)value=Object.hasOwn(binding.valueMap,String(value))?binding.valueMap[String(value)]:null;
    // Missing or unmapped source values stay unknown. They never inherit legacy label strings.
    return {bindingId:binding.id,fieldId:field.id,fieldVersion:field.version,value,source:source?'profile':'entry',...(source?{sourceFieldId:source.fieldId,sourceFieldVersion:source.fieldVersion}:{}),...(profile?{sourceValueId:profile.id,sourceValueVersion:(profile as ProfileFieldValue&{_version:number})._version}:{}),capturedAt:at};
  });
}
async function preparePreview(env:Env,user:User,value:z.infer<typeof previewInput>){
  admin(user);const {state,data}=await snapshot(env,user),context=await loadRound(env.DB,state,value);if(!context)fail('Round not found.',404);
  assertPrivateReview(data,user,context.round);
  const policy=context.round.classificationPolicy,scheme=policy&&(data.classificationSchemes??[]).find(s=>s.id===policy.id&&s.version===policy.version&&s.eventId===value.eventId);
  if(!scheme)fail('Choose this round’s event division scheme before classifying entries.',409);
  const entry=data.entries.find(e=>e.id===value.entryId&&e.eventId===value.eventId),preset=roundPreset(data,context.round);if(!entry||!preset)fail('Entry or round rules not found.',404);
  const current=latestClassification(data.classificationAssignments??[],value);if(current.status==='ambiguous')fail('Classification history is ambiguous. Preserve it for official recovery.',409);
  const previous=current.status==='resolved'?current.assignment:undefined,clubs=await archerClubs(env,state,data,scheme,entry.archerId),at=now(),values=captureValues(data,entry,scheme,value.values,at,clubs,previous);
  const physical=capturedEntryProjection(entry,data.scores,data.laneVisits,value.roundId,{classificationOverlay:true});
  const hasScores=data.scores.some(s=>s.entryId===entry.id&&roundIdOf(s)===value.roundId);
  if(hasScores&&physical.contextStatus!=='known')fail('Review the original shooting setup before changing classification for these scores.',409);
  const prepared=assignmentAt(data,{...value,end:1});
  if(!hasScores&&prepared.status==='ambiguous')fail('Starting shooting setup needs review before classification.',409);
  const actual=hasScores?physical.entry:prepared.status==='resolved'&&prepared.setup?{...entry,...prepared.setup}:entry;
  const setup={bow:actual.bow,distance:actual.distance,unit:actual.unit??preset.unit,face:actual.face??preset.face};
  const candidate=evaluateClassification(scheme,data.fieldDefinitions??[],values,setup);
  let previewId=crypto.randomUUID();while((data.classificationAssignments??[]).some(a=>a.id===previewId))previewId=crypto.randomUUID();
  const assignment:ClassificationAssignment={id:previewId,eventId:value.eventId,roundId:value.roundId,entryId:value.entryId,scheme:{id:scheme.id,version:scheme.version},sequence:(previous?.sequence??0)+1,...(previous?{previousId:previous.id}:{}),...candidate,values,setup,actorId:user.id,at,reason:'Preview',requestHash:''};
  const entries=data.entries.filter(e=>e.eventId===entry.eventId),assignments=data.classificationAssignments??[],options={round:context.round,schemes:data.classificationSchemes??[]};
  const ranks=(records:ClassificationAssignment[]):ClassificationRanking[]=>standings(entries,data.scores,preset,roundPolicy(context.round),context.round.id,data.laneVisits,{...options,assignments:records}).map(r=>({entryId:r.entryId,division:r.entry.division,divisionKey:r.divisionKey,rank:r.rank,total:r.total,status:r.status}));
  const beforeRanks=ranks(assignments),afterRanks=ranks([...assignments,assignment]);
  const divisionKeys=new Set([...beforeRanks,...afterRanks].filter(r=>r.entryId===entry.id).map(r=>r.divisionKey).filter(Boolean));
  const affected=new Set([...beforeRanks,...afterRanks].filter(r=>r.entryId===entry.id||divisionKeys.has(r.divisionKey)).map(r=>r.entryId));
  const impact={before:beforeRanks.filter(r=>affected.has(r.entryId)),after:afterRanks.filter(r=>affected.has(r.entryId)),...(context.round.publication?{publishedSnapshotId:context.round.publication.snapshotId}:{})};
  // Membership dates can change what is captured without changing a revision.
  const previewHash=await hash(JSON.stringify({actorId:user.id,revision:state.revision,value,previousId:previous?.id??null,captured:values.map(v=>[v.bindingId,v.value,v.sourceValueId??null,v.sourceValueVersion??null])}));
  return {state,data,context,revision:state.revision,previousId:previous?.id??null,assignment,candidate,impact,previewHash};
}
export async function previewClassification(env:Env,user:User,input:unknown){const prepared=await preparePreview(env,user,parse(previewInput,input));return {revision:prepared.revision,previousId:prepared.previousId,assignment:prepared.assignment,candidate:prepared.candidate,impact:prepared.impact,previewHash:prepared.previewHash};}
export async function assignClassification(env:Env,user:User,input:unknown){
  admin(user);const value=parse(assignmentInput,input),state=await site(env.DB),fingerprint=await hash(JSON.stringify(value));
  const replay=async()=>{const prior=await get<ClassificationAssignment>(env.DB,state.generation,'classificationAssignments',value.id);if(!prior)return null;if(prior.body.actorId!==user.id)fail('This classification command belongs to another actor.',403);if(prior.body.requestHash!==fingerprint)fail('This command ID identifies different classification content.',409);const current=await snapshot(env,user);if(current.state.generation!==state.generation)fail('The site generation changed. Refresh before retrying.',409);const round=findRound(current.data,prior.body);if(!round)fail('The classification round is unavailable.',409);assertPrivateReview(current.data,user,round);return {assignment:prior.body};};
  const prior=await replay();if(prior)return prior;
  const prepared=await preparePreview(env,user,parse(previewInput,{eventId:value.eventId,roundId:value.roundId,entryId:value.entryId,values:value.values}));
  if(prepared.revision!==value.expectedRevision||prepared.previousId!==value.expectedPreviousId||prepared.previewHash!==value.previewHash)fail('The reviewed classification or rankings changed. Preview the impact again.',409);
  const {context}=prepared,assignment:ClassificationAssignment=canonical({...prepared.assignment,id:value.id,reason:value.reason,requestHash:fingerprint,impact:prepared.impact});
  if(new TextEncoder().encode(JSON.stringify(assignment)).byteLength>900_000)fail('This classification history exceeds the local review size limit. No changes were made.');
  parse(classificationAssignmentSchema,assignment);
  const round:Round={...context.round,sealedAt:context.round.sealedAt??assignment.at,status:context.round.status==='closed'?'open':context.round.status};delete round.publication;
  const changes:Change[]=[{collection:'classificationAssignments',id:assignment.id,before:null,body:assignment},{collection:'rounds',id:round.id,before:context.stored,body:round}];
  if(context.event.body.publication||['published','closed'].includes(context.event.body.status)){const event:Event={...context.event.body,status:'review'};delete event.publication;changes.push({collection:'events',id:event.id,before:context.event,body:event});}
  const beforeEntry=await get<Entry>(env.DB,prepared.state.generation,'entries',value.entryId);
  if(prepared.previousId&&beforeEntry?.body.checkIn)changes.push({collection:'entries',id:beforeEntry.id,before:beforeEntry,body:{...beforeEntry.body,checkIn:{...beforeEntry.body.checkIn,ready:false,needsReview:true}}});
  let saved:boolean;try{saved=await commit(env.DB,prepared.state,user,changes,{kind:prepared.previousId?'classification-corrected':'classification-captured',entryId:value.entryId,after:assignment,reason:value.reason},roundGuards(context),undefined,prepared.revision);}catch(error){const raced=await replay();if(raced)return raced;throw error;}
  if(!saved){const raced=await replay();if(raced)return raced;fail('A concurrent change occurred. Review classification and rankings again.',409);}
  return {assignment};
}
export function classificationRoutes(app:Hono<AppEnv>){
  app.post('/api/classification/fields',settledSave(async c=>c.json(await saveFieldDefinition(c.env,c.get('user'),await readJson(c.req.raw)))));
  app.post('/api/classification/schemes',settledSave(async c=>c.json(await saveClassificationScheme(c.env,c.get('user'),await readJson(c.req.raw)))));
  app.post('/api/classification/profile',settledSave(async c=>c.json(await saveProfileField(c.env,c.get('user'),await readJson(c.req.raw)))));
  app.post('/api/classification/round-policy',settledSave(async c=>c.json(await setClassificationPolicy(c.env,c.get('user'),await readJson(c.req.raw)))));
  app.post('/api/classification/preview',async c=>c.json(await previewClassification(c.env,c.get('user'),await readJson(c.req.raw))));
  app.post('/api/classification/assign',settledSave(async c=>c.json(await assignClassification(c.env,c.get('user'),await readJson(c.req.raw)))));
}
