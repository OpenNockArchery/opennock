import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {describe,expect,it} from 'vitest';
import type {ClubMembership,ClubMembershipDefinition} from '../src/domain/clubs';
import {activeEventAuthority,validateEventAppend,validateEventAuthority,validateEventHost,validateEventRegistration,validateEventRegistrationSetup,validateRegistrationMembershipProvenance,type EventAuthority,type EventAuthorityDefinition,type EventHost,type EventHostDefinition,type EventRegistration,type EventRegistrationDefinition,type EventRevision} from '../src/domain/event-management';
import {eventAuthorityDefinitionSchema,eventAuthoritySchema,eventHostDefinitionSchema,eventHostSchema,eventRegistrationDefinitionSchema,eventRegistrationSchema,eventRegistrationSetupSchema} from '../src/server/event-management-schema';
import {validateEventManagementHistory} from '../src/server/event-management-portability';

const at='2026-11-22T12:00:00.000Z';
const command=(v:number)=>`00000000-0000-4000-8000-${String(v).padStart(12,'0')}`;
function revision<T>(definition:T,version=1):EventRevision<T>{return {id:'revision-'+version,version,...(version>1?{previousId:'revision-'+(version-1)}:{}),at,actorId:'admin',actorName:'Organizer',reason:'Record reviewed information',commandId:command(version),requestHash:'a'.repeat(64),definition:structuredClone(definition)};}
function host(definition:EventHostDefinition={eventId:'event',host:{kind:'unknown'},registrationOpen:false}):EventHost{return {id:definition.eventId,...structuredClone(definition),revision:1,history:[revision(definition)]};}
function authority(change:Partial<EventAuthorityDefinition>={}):EventAuthority{const definition:EventAuthorityDefinition={eventId:'event',userId:'organizer',actions:['register'],revoked:false,expiresAt:null,issuedSiteId:'site',issuedGeneration:1,...change};return {id:'authority',...definition,revision:1,history:[revision(definition)]};}
function registration(change:Partial<EventRegistrationDefinition>={}):EventRegistration{const definition:EventRegistrationDefinition={eventId:'event',entryId:'entry',personId:'person',bow:'Recurve',state:'requested',hostRef:null,representation:{kind:'unknown'},representationSource:{kind:'declared'},setup:{name:'Guest archer',archerNumber:'18',division:'',distance:18,unit:'m',face:'40 cm',shootingOrder:false},decisionReason:null,...change};return {id:'registration',...structuredClone(definition),revision:1,history:[revision(definition)]};}
function amend(previous:EventRegistration,change:Partial<EventRegistrationDefinition>):EventRegistration{const definition={...structuredClone(previous.history.at(-1)!.definition),...change};return {...previous,...structuredClone(definition),revision:previous.revision+1,history:[...structuredClone(previous.history),revision(definition,previous.revision+1)]};}
function membership():ClubMembership{const definition:ClubMembershipDefinition={clubId:'club',personId:'person',periods:[{id:'period',joinedOn:'2026-01-01',leftOn:'2026-07-01'}]};return {id:'membership',...definition,revision:1,history:[revision(definition)]};}
const permission={siteId:'site',generation:1,eventId:'event',userId:'organizer',action:'register' as const,at};
const activation={generation:1,authorityId:'authority',authorityVersion:1};

describe('explicit versioned event definitions',()=>{
 it('only allows explicit guest opt-in with registration open, including on retained revisions',()=>{
  const open:EventHostDefinition={eventId:'event',host:{kind:'independent',name:'Range'},registrationOpen:true};
  expect(eventHostDefinitionSchema.parse(open)).toStrictEqual(open);
  const guests=host({...open,guestRequests:true});
  expect(eventHostSchema.parse(guests)).toStrictEqual(guests);
  for(const extra of [{guestRequests:false},{guestRequests:null},{guestRequests:'true'},{guestRequests:1},{guestRequests:true,registrationOpen:false}])
   expect(eventHostDefinitionSchema.safeParse({...open,...extra}).success).toBe(false);
  expect(validateEventHost({...host(open),guestRequests:true})).toContain('The current definition must equal the latest retained revision.');
  const {guestRequests,...without}=guests;
  expect(eventHostSchema.safeParse(without).success).toBe(false);
 });
 it('keeps unknown hosting and representation explicit without inventing membership or permissions',()=>{
  expect(eventHostSchema.parse(host())).toEqual(host());expect(eventAuthoritySchema.parse(authority())).toEqual(authority());expect(eventRegistrationSchema.parse(registration())).toEqual(registration());
  expect(eventHostDefinitionSchema.safeParse({eventId:'event',host:{kind:'unknown'}}).success).toBe(false);
  expect(eventRegistrationDefinitionSchema.safeParse({...registration().history[0].definition,representationSource:undefined}).success).toBe(false);
 });
 it('allows declared visitors from recorded clubs, external clubs, or independent participation',()=>{
  for(const representation of [{kind:'club',clubId:'club',clubVersion:1,name:'North club'},{kind:'external-club',declaredName:'Visiting club'},{kind:'independent'}] as const){const r=registration({representation});expect(eventRegistrationSchema.safeParse(r).success).toBe(true);expect(validateRegistrationMembershipProvenance(r.history[0].definition,[])).toEqual([]);}
  for(const value of [{kind:'club',clubId:'club',name:'No version'},{kind:'external-club',declaredName:'  '},{kind:'independent',clubId:'club'}])expect(eventRegistrationDefinitionSchema.safeParse({...registration().history[0].definition,representation:value}).success).toBe(false);
 });
 it.each(['requested','accepted','waitlisted','declined','withdrawn'] as const)('supports explicit %s registration without replacing shooting status vocabulary',state=>{
  expect(eventRegistrationSchema.safeParse(registration({state,decisionReason:state==='declined'?'Organizer-only explanation':null})).success).toBe(true);
  expect(eventRegistrationDefinitionSchema.safeParse({...registration().history[0].definition,state:'dns'}).success).toBe(false);
 });
 it('rejects unknown fields, unsupported operational actions and implicit conversions at every boundary',()=>{
  expect(eventHostDefinitionSchema.safeParse({...host().history[0].definition,clubAdmin:true}).success).toBe(false);
  expect(eventHostSchema.safeParse({...host(),id:'different-host-id'}).success).toBe(false);
  for(const actions of [['score'],['export'],['configure','configure'],[],['metadata']])expect(eventAuthorityDefinitionSchema.safeParse({...authority().history[0].definition,actions}).success).toBe(false);
  expect(eventAuthoritySchema.safeParse({...authority(),issuedGeneration:'1'}).success).toBe(false);
  expect(eventRegistrationSetupSchema.safeParse({...registration().setup,distance:'18'}).success).toBe(false);
  expect(validateEventRegistrationSetup({...registration().setup,unit:{toString:()=> 'm'}}).length).toBeGreaterThan(0);
  expect(eventRegistrationSchema.safeParse({...registration(),guardianIds:['adult']}).success).toBe(false);
  expect(eventRegistrationDefinitionSchema.safeParse({...registration().history[0].definition,decisionReason:' '}).success).toBe(false);
 });
 it('bounds setup while preserving genuine unknown division and existing zero-distance semantics',()=>{
  expect(eventRegistrationSetupSchema.safeParse({...registration().setup,distance:0,division:''}).success).toBe(true);
  for(const distance of [-1,1001,Infinity,NaN])expect(eventRegistrationSetupSchema.safeParse({...registration().setup,distance}).success).toBe(false);
  for(const change of [{unit:'feet'},{shootingOrder:'false'},{name:''},{archerNumber:''},{face:''},{division:'x'.repeat(201)}])expect(eventRegistrationSetupSchema.safeParse({...registration().setup,...change}).success).toBe(false);
 });
 it('requires exact current definitions, ordered predecessors and attributable distinct commands',()=>{
  expect(validateEventHost({...host(),registrationOpen:true}).length).toBeGreaterThan(0);expect(validateEventAuthority({...authority(),revoked:true}).length).toBeGreaterThan(0);
  const next=amend(registration(),{state:'waitlisted'});expect(validateEventAppend(registration(),next)).toEqual([]);
  for(const mutate of [(r:EventRegistration)=>{r.history[1].previousId='wrong';},(r:EventRegistration)=>{r.history[1].version=3;},(r:EventRegistration)=>{r.history[1].commandId=r.history[0].commandId;},(r:EventRegistration)=>{r.history[1].reason='';},(r:EventRegistration)=>{r.history[1].requestHash='wrong';},(r:EventRegistration)=>{r.history[1].id=r.history[0].id;}]){const changed=structuredClone(next);mutate(changed);expect(eventRegistrationSchema.safeParse(changed).success).toBe(false);}
  const tampered=structuredClone(next);tampered.history[0].reason='Rewritten previous reason';expect(validateEventRegistration(tampered)).toEqual([]);expect(validateEventAppend(registration(),tampered)).toContain('Previously recorded history cannot be edited or erased.');
 });
 it('cannot move stable event, person, entry, bow or authority scope',()=>{
  const r=registration();for(const change of [{eventId:'other'},{personId:'other'},{entryId:'other'},{bow:'Barebow'}])expect(validateEventRegistration(amend(r,change)).length).toBeGreaterThan(0);
  const a=authority(),definition={...a.history[0].definition,userId:'other'};expect(validateEventAuthority({...a,...definition,revision:2,history:[...a.history,revision(definition,2)]}).length).toBeGreaterThan(0);
 });
 it('freezes accepted capture through withdrawal and reacceptance, preserving separate private decision amendments',()=>{
  const accepted=amend(registration(),{state:'accepted',representation:{kind:'external-club',declaredName:'Visitors'}}),withdrawn=amend(accepted,{state:'withdrawn',decisionReason:'Participant requested withdrawal'}),returned=amend(withdrawn,{state:'accepted',decisionReason:'Organizer reviewed return'});
  expect(validateEventAppend(accepted,withdrawn)).toEqual([]);expect(validateEventAppend(withdrawn,returned)).toEqual([]);expect(returned.history[1].definition.representation).toEqual(accepted.representation);
  for(const state of ['requested','waitlisted','declined'] as const)expect(validateEventRegistration(amend(withdrawn,{state})).length).toBeGreaterThan(0);
  for(const change of [{hostRef:{id:'event',version:2}},{setup:{...accepted.setup,distance:20}},{representation:{kind:'independent' as const}},{representationSource:{kind:'membership' as const,membershipId:'m',membershipVersion:1,periodId:'p',effectiveOn:'2026-01-01'},representation:{kind:'club' as const,clubId:'club',clubVersion:1,name:'Club'}}])expect(validateEventRegistration(amend(withdrawn,change))).toContain('Accepted setup, hosting and representation are captured permanently and cannot be rewritten.');
 });
 it('permits explicit proposed capture corrections before acceptance and clock skew without changing history order',()=>{
  const next=amend(registration(),{setup:{...registration().setup,distance:20},representation:{kind:'independent'}});next.history[1].at='2020-01-01T00:00:00.000Z';expect(validateEventAppend(registration(),next)).toEqual([]);
 });
 it('bounds full encoded heads as UTF-8 and retains the revision cap',()=>{
  const r=registration(),definition=r.history[0].definition,big={...r,revision:200,history:Array.from({length:200},(_,i)=>({...revision(definition,i+1),reason:'😀'.repeat(1000)}))};expect(validateEventRegistration(big)).toContain('The encoded event record exceeds 512 KiB or cannot be represented as JSON.');
  expect(eventRegistrationSchema.safeParse({...r,revision:201}).success).toBe(false);expect(eventRegistrationSchema.safeParse({...r,id:'x'.repeat(201)}).success).toBe(false);
 });
});

describe('exact captured affiliation provenance',()=>{
 const captured=()=>registration({representation:{kind:'club',clubId:'club',clubVersion:1,name:'North'},representationSource:{kind:'membership',membershipId:'membership',membershipVersion:1,periodId:'period',effectiveOn:'2026-01-01'}}).history[0].definition;
 it('uses inclusive joining and exclusive leaving dates with real calendar validation',()=>{
  const r=captured();expect(validateRegistrationMembershipProvenance(r,[membership()])).toEqual([]);
  for(const date of ['2025-12-31','2026-07-01','2026-02-30'])expect(validateRegistrationMembershipProvenance({...r,representationSource:{...r.representationSource as Extract<typeof r.representationSource,{kind:'membership'}>,effectiveOn:date}},[membership()]).length).toBeGreaterThan(0);
 });
 it('uses the captured historical revision even after a corrected current timeline removes affiliation',()=>{
  const original=membership(),definition={...original.history[0].definition,periods:[]},corrected:ClubMembership={...original,...definition,revision:2,history:[...original.history,revision(definition,2)]};expect(validateRegistrationMembershipProvenance(captured(),[corrected])).toEqual([]);
  const r=captured();expect(validateRegistrationMembershipProvenance({...r,representationSource:{kind:'membership',membershipId:'membership',membershipVersion:2,periodId:'period',effectiveOn:'2026-01-01'}},[corrected]).length).toBeGreaterThan(0);
 });
 it('rejects wrong person, club, period, missing/future revision and ambiguous evidence',()=>{
  for(const change of [{personId:'other'},{representation:{kind:'club' as const,clubId:'other',clubVersion:1,name:'Other'}},{representationSource:{kind:'membership' as const,membershipId:'membership',membershipVersion:2,periodId:'period',effectiveOn:'2026-01-01'}},{representationSource:{kind:'membership' as const,membershipId:'membership',membershipVersion:1,periodId:'other',effectiveOn:'2026-01-01'}}])expect(validateRegistrationMembershipProvenance({...captured(),...change},[membership()]).length).toBeGreaterThan(0);
  expect(validateRegistrationMembershipProvenance(captured(),[]).length).toBeGreaterThan(0);expect(validateRegistrationMembershipProvenance(captured(),[membership(),membership()]).length).toBeGreaterThan(0);
 });
});

describe('current event authority and indexed scopes',()=>{
 it('requires exact active scope and nonportable activation, without operational or club inheritance',()=>{
  const a=authority();expect(activeEventAuthority(a,permission,activation)).toBe(true);expect(activeEventAuthority(a,permission,undefined)).toBe(false);
  for(const change of [{siteId:'other'},{generation:2},{eventId:'other'},{userId:'other'},{action:'configure' as const},{at:'invalid'}])expect(activeEventAuthority(a,{...permission,...change},activation)).toBe(false);
  for(const change of [{generation:2},{authorityId:'other'},{authorityVersion:2}])expect(activeEventAuthority(a,permission,{...activation,...change})).toBe(false);
  expect(activeEventAuthority(authority({revoked:true}),permission,activation)).toBe(false);expect(activeEventAuthority(authority({expiresAt:at}),permission,activation)).toBe(false);expect(activeEventAuthority(authority({expiresAt:at}),{...permission,at:'2026-11-22T11:59:59.999Z'},activation)).toBe(true);
 });
 it('preserves source context on restore and only explicit current reissue plus activation executes',()=>{
  const a=authority(),definition={...a.history[0].definition,issuedSiteId:'target',issuedGeneration:2},next:EventAuthority={...a,...definition,revision:2,history:[...a.history,revision(definition,2)]};expect(validateEventAppend(a,next)).toEqual([]);expect(next.history[0]).toEqual(a.history[0]);
  const scope={...permission,siteId:'target',generation:2};expect(activeEventAuthority(a,scope,undefined)).toBe(false);expect(activeEventAuthority(next,scope,undefined)).toBe(false);expect(activeEventAuthority(next,scope,{generation:2,authorityId:a.id,authorityVersion:2})).toBe(true);
 });
 it('enforces unique current hosts, per-account authority and reserved entry identities using scoped indexes',()=>{
  const db=new DatabaseSync(':memory:');try{
   db.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));db.exec(readFileSync(new URL('../migrations/0011_event_management.sql',import.meta.url),'utf8'));
   const insert=db.prepare('INSERT INTO aggregates(generation,collection,id,version,body,deleted) VALUES(?,?,?,?,?,0)');
   for(const [collection,value] of [['eventHosts',host()],['eventAuthorities',authority()],['eventRegistrations',registration()]] as const){insert.run(1,collection,value.id,1,JSON.stringify(value));expect(()=>insert.run(1,collection,value.id+'-duplicate',1,JSON.stringify(value))).toThrow(/UNIQUE/);insert.run(2,collection,value.id,1,JSON.stringify(value));}
   expect(()=>insert.run(1,'eventRegistrations','second-registration',1,JSON.stringify(registration({entryId:'different-entry'})))).toThrow(/UNIQUE/);
   // Another declared bow for the same person is a legitimate separate entry.
   insert.run(1,'eventRegistrations','second-bow',1,JSON.stringify(registration({entryId:'entry-2',bow:'Barebow'})));
   db.exec("UPDATE aggregates SET event_id=json_extract(body,'$.eventId')");
   expect(db.prepare("SELECT count(*) n FROM aggregates WHERE generation=1 AND collection='eventRegistrations' AND event_id='event'").get()!.n).toBe(2);
   const queries=[['aggregate_event_registration_page',"SELECT id FROM aggregates WHERE generation=1 AND collection='eventRegistrations' AND deleted=0 AND event_id='event' ORDER BY id LIMIT 26"],['aggregate_event_authority_page',"SELECT id FROM aggregates WHERE generation=1 AND collection='eventAuthorities' AND deleted=0 AND event_id='event' ORDER BY id LIMIT 26"],['aggregate_person_event_registration',"SELECT id FROM aggregates WHERE generation=1 AND collection='eventRegistrations' AND deleted=0 AND json_extract(body,'$.personId')='person'"],['aggregate_user_event_authority',"SELECT id FROM aggregates WHERE generation=1 AND collection='eventAuthorities' AND deleted=0 AND json_extract(body,'$.userId')='organizer'"]];
   for(const [index,query] of queries)expect(db.prepare('EXPLAIN QUERY PLAN '+query).all().map(row=>row.detail).join(' ')).toContain(index);
   expect(db.prepare('SELECT count(*) n FROM event_authority_activations').get()!.n).toBe(0);expect(()=>db.exec("INSERT INTO event_authority_activations VALUES(1,'authority',0)")).toThrow(/CHECK/);db.exec("INSERT INTO event_authority_activations VALUES(1,'authority',1)");expect(()=>db.exec("INSERT INTO event_authority_activations VALUES(1,'authority',2)")).toThrow(/UNIQUE/);
  }finally{db.close();}
 });
});

describe('temporal portable event history',()=>{
 const row=<T extends {id:string;revision?:number}>(collection:string,value:T,deleted=0)=>({collection,entity_id:value.id,version:value.revision??1,deleted,body:JSON.stringify(value)});
 function fixture(){
  const clubDefinition={name:'North club',active:true},club={id:'club',...clubDefinition,revision:1,history:[revision(clubDefinition)]};
  const h=host({eventId:'event',host:{kind:'club',clubId:'club',clubVersion:1,name:'North club'},registrationOpen:true});
  const r=registration({state:'accepted',hostRef:{id:h.id,version:1},representation:{kind:'club',clubId:'club',clubVersion:1,name:'North club'},representationSource:{kind:'membership',membershipId:'membership',membershipVersion:1,periodId:'period',effectiveOn:'2026-02-01'}});
  const entry={id:'entry',eventId:'event',archerId:'person',bow:r.bow,status:'accepted',...r.setup};
  return {h,r,entry,journal:[row('identities',{id:'admin'}),row('identities',{id:'organizer'}),row('events',{id:'event',date:'2026-02-01'}),row('people',{id:'person'}),row('clubs',club),row('clubMemberships',membership()),row('eventHosts',h),row('eventAuthorities',authority()),row('entries',entry),row('eventRegistrations',r)]};
 }
 it('preserves original host history through guest opt-in and closure without rewriting an earlier revision',()=>{
  const {h,journal}=fixture(),original=h.history[0].definition;
  const enabled:EventHostDefinition={...original,guestRequests:true};
  const open:EventHost={...h,...enabled,revision:2,history:[...h.history,revision(enabled,2)]};
  const closedDefinition={...original,registrationOpen:false};
  const closed:EventHost={...h,...closedDefinition,revision:3,history:[...open.history,revision(closedDefinition,3)]};
  expect(()=>validateEventManagementHistory([...journal,row('eventHosts',open),row('eventHosts',closed)])).not.toThrow();
  const changed=structuredClone(closed);
  delete changed.history[1].definition.guestRequests;
  expect(()=>validateEventManagementHistory([...journal,row('eventHosts',open),row('eventHosts',changed)])).toThrow('Earlier event management history');
  expect(()=>validateEventManagementHistory([...journal,row('eventHosts',open),row('eventHosts',{...closed,guestRequests:true})])).toThrow();
 });
 it('retains explicit captured versions through later membership correction and request closure',()=>{
  const {h,r,journal}=fixture(),m=membership(),definition={...m.history[0].definition,periods:[]},corrected={...m,...definition,revision:2,history:[...m.history,revision(definition,2)]},hostDefinition={...h.history[0].definition,registrationOpen:false},closed={...h,...hostDefinition,revision:2,history:[...h.history,revision(hostDefinition,2)]};
  journal.push(row('clubMemberships',corrected),row('eventHosts',closed));expect(()=>validateEventManagementHistory(journal)).not.toThrow();expect(r.hostRef).toEqual({id:'event',version:1});
 });
 it('checks source existence in actual journal order rather than resolving future final heads',()=>{
  for(const collection of ['identities','events','people','clubs','clubMemberships','eventHosts','entries']){
   const {journal}=fixture(),index=journal.findIndex(value=>value.collection===collection),[source]=journal.splice(index,1);journal.push(source);expect(()=>validateEventManagementHistory(journal),collection).toThrow();
  }
 });
 it('rejects forged captured club names, missing host versions and incompatible initial accepted setup',()=>{
  for(const change of [{hostRef:{id:'event',version:2}},{hostRef:{id:'foreign',version:1}},{representation:{kind:'club' as const,clubId:'club',clubVersion:1,name:'Forged club'}},{setup:{...registration().setup,distance:20}},{representationSource:{kind:'membership' as const,membershipId:'membership',membershipVersion:1,periodId:'period',effectiveOn:'2026-03-01'}}]){
   const {journal,r}=fixture(),forged=registration({...r.history[0].definition,...change});journal[journal.length-1]=row('eventRegistrations',forged);expect(()=>validateEventManagementHistory(journal)).toThrow();
  }
 });
 it('rejects a claimed never-accepted entry, deletion, or mismatched final withdrawal',()=>{
  const {journal,r,entry}=fixture();expect(()=>validateEventManagementHistory([...journal,row('entries',entry,1)])).toThrow();
  expect(()=>validateEventManagementHistory([...journal,row('entries',entry,1),row('entries',entry)])).toThrow();
  expect(()=>validateEventManagementHistory([...journal,row('entries',{...entry,archerId:'other'}),row('entries',entry)])).toThrow();
  expect(()=>validateEventManagementHistory([...journal,row('eventRegistrations',amend(r,{state:'withdrawn'}))])).toThrow();
  expect(()=>validateEventManagementHistory([...journal.slice(0,-1),row('eventRegistrations',registration({...r.history[0].definition,state:'requested'}))])).toThrow();
  const withdrawn=amend(r,{state:'withdrawn',decisionReason:'Private withdrawal note'});expect(()=>validateEventManagementHistory([...journal,row('entries',{...entry,status:'withdrawn'}),row('eventRegistrations',withdrawn)])).not.toThrow();
  expect(()=>validateEventManagementHistory([...journal,row('entries',{...entry,status:'dnf'})])).not.toThrow();
 });
 it.each(['dns','dnf','disqualified'])('permits exact legacy %s capture without rewriting the prior operational result',status=>{
  const {journal,entry}=fixture();journal[journal.length-2]=row('entries',{...entry,status});const before=structuredClone(journal);
  expect(()=>validateEventManagementHistory(journal)).not.toThrow();expect(journal).toEqual(before);expect(JSON.parse(journal[journal.length-2].body).status).toBe(status);
  const mismatched=structuredClone(journal),r=JSON.parse(mismatched.at(-1)!.body) as EventRegistration;r.setup.distance=20;r.history[0].definition.setup.distance=20;mismatched[mismatched.length-1]=row('eventRegistrations',r);expect(()=>validateEventManagementHistory(mismatched)).toThrow();
 });
 it('rejects legacy withdrawn entry adoption as accepted registration',()=>{
  const {journal,entry}=fixture();journal[journal.length-2]=row('entries',{...entry,status:'withdrawn'});expect(()=>validateEventManagementHistory(journal)).toThrow();
 });
 it('rejects altered prior history and independent identity aliases for existing logical scopes',()=>{
  const {journal,r,h}=fixture(),changed=amend(r,{decisionReason:'Later organizer explanation'});changed.history[0].reason='Rewritten reason';expect(()=>validateEventManagementHistory([...journal,row('eventRegistrations',changed)])).toThrow();
  for(const [collection,head] of [['eventHosts',h],['eventAuthorities',authority()],['eventRegistrations',r]] as const)expect(()=>validateEventManagementHistory([...journal,row(collection,{...head,id:'another-id'})])).toThrow();
 });
 it.each(['requested','accepted'] as const)('rejects a second %s registration for the same person and bow despite a distinct entry identity',state=>{
  const {journal,r,entry}=fixture(),second={...registration({...r.history[0].definition,entryId:'different-entry',state}),id:'different-registration'};
  expect(()=>validateEventManagementHistory([...journal,...(state==='accepted'?[row('entries',{...entry,id:'different-entry'})]:[]),row('eventRegistrations',second)])).toThrow('Two registration identities claim the same event, person and bow.');
  const otherBow={...registration({...r.history[0].definition,entryId:'barebow-entry',bow:'Barebow',state}),id:'barebow-registration'};
  expect(()=>validateEventManagementHistory([...journal,...(state==='accepted'?[row('entries',{...entry,id:'barebow-entry',bow:'Barebow'})]:[]),row('eventRegistrations',otherBow)])).not.toThrow();
 });
 it('allows later operational division correction while retaining the original registration capture',()=>{
  const {journal,r,entry}=fixture(),amended=amend(r,{decisionReason:'Reviewed the existing registration after division correction'}),corrected={...entry,division:'Corrected division'},history=[...journal,row('entries',corrected),row('eventRegistrations',amended)],before=structuredClone(history);
  expect(()=>validateEventManagementHistory(history)).not.toThrow();expect(history).toEqual(before);expect(amended.setup.division).toBe(entry.division);expect(amended.history[0].definition.setup.division).toBe(entry.division);expect(corrected.division).toBe('Corrected division');
 });
 it('rejects host recapture after participation while leaving legacy unknown events valid',()=>{
  const {journal,h,entry}=fixture(),definition={...h.history[0].definition,host:{kind:'independent' as const,name:'Replacement host'}},changed={...h,...definition,revision:2,history:[...h.history,revision(definition,2)]};expect(()=>validateEventManagementHistory([...journal,row('eventHosts',changed)])).toThrow();
  const legacy=[row('identities',{id:'admin'}),row('events',{id:'event'}),row('people',{id:'person'}),row('entries',entry)];expect(()=>validateEventManagementHistory(legacy)).not.toThrow();expect(()=>validateEventManagementHistory([...legacy,row('eventHosts',host())])).not.toThrow();expect(()=>validateEventManagementHistory([...legacy,row('eventHosts',host({eventId:'event',host:{kind:'independent',name:'Invented past'},registrationOpen:false}))])).toThrow();
 });
});
