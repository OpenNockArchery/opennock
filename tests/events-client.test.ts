import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it,vi} from 'vitest';
import {ApiFailure} from '../src/client/api';
import {CoachingDraft} from '../src/client/coaching-drafts';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap} from '../src/domain/types';
import {buildEventCommand,checkedEventDetail,checkedEventHistory,checkedEventList,checkedEventOptions,checkedEventReceipt,checkedEventRelationship,mergeEventPage,registrationDefinition,reviewEventDraft,type ConfigurationDraft,type EventCommand,type EventCommandKind,type EventDraft,type RegistrationDraft} from '../src/client/event-commands';
import {eventDraftKey} from '../src/client/views/EventCommandForm';
const scope={siteId:'events-site',generation:3},eventId='summer-event',actorId='organizer',at='2026-11-22T20:00:00.000Z';
const config={name:'Summer guest shoot',date:'2026-12-01',timezone:'America/Los_Angeles',presetId:'practice',presetVersion:1,recordPolicy:'single' as const};
const host={eventId,host:{kind:'independent' as const,name:'Community archers'},registrationOpen:true};
const registration={eventId,entryId:'entry-one',personId:'person-one',bow:'Recurve',state:'requested' as const,hostRef:{id:eventId,version:1},representation:{kind:'external-club' as const,declaredName:'Visiting archers'},representationSource:{kind:'declared' as const},setup:{name:'Young Archer',archerNumber:'17',division:'',distance:18,unit:'m' as const,face:'40 cm',shootingOrder:false},decisionReason:null};
const authority={eventId,userId:'other-adult',actions:['register' as const],revoked:false,expiresAt:null,issuedSiteId:scope.siteId,issuedGeneration:scope.generation};
function head(kind:'host'|'registration'|'authority',count=1):any {const definition=structuredClone(kind==='host'?host:kind==='registration'?registration:authority),history=Array.from({length:count},(_,index)=>({id:kind+'-revision-'+(index+1),version:index+1,...(index?{previousId:kind+'-revision-'+index}:{}),at,actorId,actorName:'Event organizer',reason:'Reviewed event change',commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),definition:structuredClone(definition)}));return {id:kind==='host'?eventId:kind+'-record',...definition,revision:count,history};}
function current(kind:'host'|'registration'|'authority',count=1){const {history,...record}=head(kind,count);return {...record,historyCount:count,...(kind==='registration'?{captureLocked:false}:{})};}
const preset={id:'practice',name:'Practice',version:1,recordPolicy:'single',distance:18,unit:'m',face:'40 cm'};
function options(){return {...scope,revision:20,canCreate:true,clubs:[{id:'north',name:'North club',revision:1}],presets:[preset]};}
function detail():any {return {...scope,revision:20,eventId,event:{...config,id:eventId,version:1,status:'draft'},host:current('host'),hostLocked:false,canChangeHost:true,actions:['configure','register','manage-access'],registrations:[current('registration')],authorities:[current('authority')],people:[{id:'person-one',name:'Young Archer',bowTypes:['Recurve','Compound']}],accounts:[{id:'other-adult',name:'Other adult'}],clubs:options().clubs,presets:[preset],canCreatePerson:true,canAddAccount:true,canRequest:false,allowedRegistrationStates:['requested','accepted','waitlisted','declined','withdrawn'],audienceIdentity:{participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'names',spectatorSharing:false,venueSharing:true},registrationsNext:null,accessNext:null,peopleNext:null,accountsNext:null};}
function draft(kind:EventCommandKind='configuration'):EventDraft {return {commandId:crypto.randomUUID(),id:kind==='configuration'?eventId:kind+'-record',expectedVersion:0,reason:'Reviewed event change',...(kind==='configuration'?{definition:config,host:host.host,registrationOpen:true}:kind==='registration'?{definition:registration}:{definition:{eventId,userId:'other-adult',actions:['register'],revoked:false,expiresAt:null}})} as EventDraft;}
function receipt(kind:EventCommandKind,command=buildEventCommand(kind,draft(kind),scope)):any {const key=kind==='configuration'?'host':kind,record=head(key,command.expectedVersion+1);record.history.at(-1)!.commandId=command.commandId;if(kind!=='configuration'){record.history.at(-1)!.definition={...command.definition,...(kind==='authority'?{issuedSiteId:scope.siteId,issuedGeneration:scope.generation}:{})};Object.assign(record,record.history.at(-1)!.definition);}return {...scope,revision:21,eventId,recordId:command.id,commandId:command.commandId,kind,submitted:command,record:kind==='configuration'?{event:{...config,id:eventId,version:command.expectedVersion+1,status:'draft'},host:record}:record,...('newPerson'in command?{person:command.newPerson}:{})};}
function relationship(record=current('registration')){return {...scope,revision:20,eventId,kind:'registration',targetId:'person-one',bow:'Recurve',record,person:detail().people[0]};}

describe('guest registration settings and private requests',()=>{
 const profile={id:'guest-id',name:'Robin Archer'};
 function guestDetail(){
  return {...detail(),actions:[],canCreatePerson:false,canAddAccount:false,canChangeHost:false,accounts:[],authorities:[],
   canRequest:true,allowedRegistrationStates:['requested','withdrawn'],guestProfile:profile,
   host:{...current('host',2),guestRequests:true},people:[{...profile,bowTypes:['Compound']}],registrations:[]};
 }
 function request():RegistrationDraft{
  return {...draft('registration') as RegistrationDraft,newPerson:{...profile,bowTypes:[registration.bow]},
   definition:{...registration,personId:profile.id,setup:{...registration.setup,name:profile.name}}};
 }
 it('keeps ordinary command payloads unchanged and omits guest access when unchecked or closed',()=>{
  const original=draft() as ConfigurationDraft;
  for(const registrationOpen of [true,false]){
   const command=buildEventCommand('configuration',{...original,registrationOpen,guestRequests:undefined},scope);
   expect(command).toStrictEqual({...original,registrationOpen,expectedGeneration:scope.generation});
   expect(command).not.toHaveProperty('guestRequests');
  }
  expect(()=>buildEventCommand('configuration',{...original,registrationOpen:false,guestRequests:true},scope)).toThrow();
  expect(buildEventCommand('configuration',{...original,guestRequests:true},scope)).toStrictEqual({...original,guestRequests:true,expectedGeneration:scope.generation});
 });
 it('saves the organizer’s division without stray spaces and still allows an entry with none',()=>{
  for(const [typed,saved] of [['  Open Recurve ','Open Recurve'],['   ',''],['','']]){
   const value={...draft('registration') as RegistrationDraft,definition:{...registration,state:'accepted' as const,setup:{...registration.setup,division:typed}}};
   const command=buildEventCommand('registration',value,scope);
   expect(command.definition).toStrictEqual({...value.definition,setup:{...value.definition.setup,division:saved}});
   expect(checkedEventReceipt(receipt('registration',command),scope,'registration',command,actorId).submitted).toEqual(command);
  }
 });
 it('requires the guest choice in the command, receipt, head and history to match',()=>{
  const command=buildEventCommand('configuration',{...draft() as ConfigurationDraft,guestRequests:true},scope);
  const response=receipt('configuration',command),host=response.record.host;
  expect(()=>checkedEventReceipt(response,scope,'configuration',command,actorId)).toThrow();
  host.guestRequests=true;
  expect(()=>checkedEventReceipt(response,scope,'configuration',command,actorId)).toThrow();
  host.history[0].definition.guestRequests=true;
  expect(checkedEventReceipt(response,scope,'configuration',command,actorId).record).toEqual(response.record);
  const {guestRequests,...without}=response.submitted;
  expect(()=>checkedEventReceipt({...response,submitted:without},scope,'configuration',without,actorId)).toThrow();
  const history={...scope,revision:21,eventId,kind:'host',recordId:eventId,recordVersion:1,history:host.history,nextBefore:null};
  expect(checkedEventHistory(history,scope,'host',eventId,eventId).history[0].definition).toMatchObject({guestRequests:true});
  host.history[0].definition.registrationOpen=false;
  expect(()=>checkedEventHistory(history,scope,'host',eventId,eventId)).toThrow();
 });
 it('retains the proposed opt-in during review and reports the current setting',async()=>{
  const proposed={...draft() as ConfigurationDraft,expectedVersion:1,guestRequests:true as const};
  const result=await reviewEventDraft('configuration',proposed,scope,async()=>detail());
  expect(result.value).toMatchObject({guestRequests:true});
  const current=detail();
  current.host.guestRequests=true;
  const closing=await reviewEventDraft('configuration',{...proposed,registrationOpen:false,guestRequests:undefined},scope,async()=>current);
  expect(closing.description).toContain('open to guests');
  expect(buildEventCommand('configuration',closing.value,scope)).not.toHaveProperty('guestRequests');
 });
 it('accepts the minimal guest profile only for an eligible participant, including after a successful request',()=>{
  const value=guestDetail();
  expect(checkedEventDetail({...value,people:[]},scope,eventId).guestProfile).toEqual(profile);
  const recorded={...current('registration'),...request().definition};
  expect(checkedEventDetail({...value,registrations:[recorded]},scope,eventId).guestProfile).toEqual(profile);
  for(const patch of [{actions:['monitor']},{actions:['register']},{canRequest:false},{event:{...value.event,status:'closed'}},
    {host:null},{host:current('host')},{host:{...value.host,registrationOpen:false}},
    {guestProfile:{...profile,email:'private@example.test'}},{guestProfile:{...profile,id:''}}])
   expect(()=>checkedEventDetail({...value,...patch},scope,eventId)).toThrow();
  expect(()=>checkedEventDetail({...value,guestProfile:undefined,host:{...value.host,registrationOpen:false}},scope,eventId)).toThrow();
 });
 it('reviews only a matching rejected guest request and recaptures the current host without replacing the original identifiers',async()=>{
  const value=request(),submitted=buildEventCommand('registration',value,scope);
  const rejected={...value,submitted,rejection:'Event changed'},existing={...current('registration'),id:'another',...value.definition,bow:'Compound',entryId:'other-entry'};
  const currentDetail={...guestDetail(),registrations:[existing]},read=vi.fn(async()=>currentDetail);
  await expect(reviewEventDraft('registration',{...value,submitted},scope,read)).rejects.toThrow('can’t tell if your last change was saved');
  expect(read).not.toHaveBeenCalled();
  const result=await reviewEventDraft('registration',rejected,scope,read);
  expect(result.value).toEqual({...rejected,definition:{...value.definition,hostRef:{id:eventId,version:2}}});
  expect(read).toHaveBeenCalledTimes(1);
  for(const change of [{guestProfile:{...profile,id:'another'}},{guestProfile:{...profile,name:'Another'}},
    {guestProfile:undefined,canRequest:false},{registrations:[{...existing,bow:value.definition.bow}]},{registrations:[{...existing,id:value.id}]}])
   await expect(reviewEventDraft('registration',rejected,scope,async()=>({...currentDetail,...change}))).rejects.toThrow();
  for(const change of [{state:'accepted' as const},{decisionReason:'grant access'},{personId:'another'},{setup:{...value.definition.setup,name:'Another'}}])
   await expect(reviewEventDraft('registration',{...rejected,definition:{...value.definition,...change}},scope,read)).rejects.toThrow();
 });
 it('replays the saved guest command after a lost response without creating a second request',async()=>{
  const f=await vaultFixture(),key=eventDraftKey(f.data,['registration',eventId,'guest',profile.id]);
  const first=new CoachingDraft(f.vault,key,request);
  await expect(first.send(value=>buildEventCommand('registration',value,f.data) as unknown as Record<string,unknown>,
   async()=>{throw Error('Reply lost');},request)).rejects.toThrow('Reply lost');
  const submitted=first.snapshot().value.submitted as unknown as EventCommand;
  await f.vault.lock();
  const reopened=await Vault.unlock(f.data.user.email,f.password),retry=new CoachingDraft(reopened,key,request);
  const response=receipt('registration',submitted);
  response.siteId=f.data.siteId;
  response.record.history[0].actorId=f.data.user.id;
  const rebuild=vi.fn(()=>({wrong:true}));
  await retry.send(rebuild,async body=>{
   expect(body).toStrictEqual(submitted);
   return checkedEventReceipt(response,f.data,'registration',body as unknown as EventCommand,f.data.user.id);
  },request);
  expect(rebuild).not.toHaveBeenCalled();
  expect(reopened.readDraft(key)).toBeUndefined();
  await reopened.lock();
 });
});

describe('minimal scoped event projections',()=>{
 it('validates list, admin options and current event without scoring or audience tokens',()=>{expect(checkedEventOptions(options(),scope).presets).toHaveLength(1);expect(checkedEventList({...scope,revision:20,canCreate:false,events:[{event:{id:eventId,name:config.name,date:config.date,status:'draft',version:1},actions:['register'],canRequest:false}]},scope).events[0].actions).toEqual(['register']);expect(checkedEventDetail(detail(),scope,eventId).registrations[0].captureLocked).toBe(false);});
 it.each(['siteId','generation','eventId'])('rejects a response bound to another %s',key=>{const value=detail();value[key]=key==='generation'?4:'foreign';expect(()=>checkedEventDetail(value,scope,eventId)).toThrow();});
 it.each(['publicToken','venueToken','scores','grants'])('rejects unexpected event field %s',key=>{const value=detail();value.event[key]='private';expect(()=>checkedEventDetail(value,scope,eventId)).toThrow();});
 it.each(['email','guardianIds','coachIds','fields'])('rejects unintended private person field %s',key=>{const value=detail();value.people[0][key]='private';expect(()=>checkedEventDetail(value,scope,eventId)).toThrow();});
 it('validates narrow guardian capabilities and rejects phantom organizer access',()=>{const value=detail();Object.assign(value,{actions:[],canCreatePerson:false,canAddAccount:false,canRequest:true,allowedRegistrationStates:['requested','withdrawn'],accounts:[],authorities:[]});expect(checkedEventDetail(value,scope,eventId).actions).toEqual([]);value.allowedRegistrationStates.push('accepted');expect(()=>checkedEventDetail(value,scope,eventId)).toThrow();});
 it('rejects invalid current definitions, duplicate targets, cross-event records and unbounded pages',()=>{for(const mutate of [(v:any)=>v.authorities[0].actions.push('register'),(v:any)=>v.registrations[0].eventId='other',(v:any)=>v.registrations.push({...v.registrations[0],id:'second'}),(v:any)=>v.people.push(v.people[0]),(v:any)=>v.registrations=Array.from({length:26},()=>current('registration'))]){const value=detail();mutate(value);expect(()=>checkedEventDetail(value,scope,eventId)).toThrow();}});
 it('requires known host/capture lock flags, not guesses from the current state',()=>{for(const key of ['hostLocked','captureLocked']){const value=detail();delete(key==='hostLocked'?value:value.registrations[0])[key];expect(()=>checkedEventDetail(value,scope,eventId)).toThrow();}const value=detail();value.registrations[0].captureLocked=true;value.registrations[0].state='withdrawn';expect(checkedEventDetail(value,scope,eventId).registrations[0].captureLocked).toBe(true);});
 it('keeps known audience identity settings separate from sharing and live delivery',()=>{const value=checkedEventDetail(detail(),scope,eventId);expect(value.audienceIdentity).toMatchObject({venueIdentity:'names',venueLive:false,venueSharing:true,spectatorIdentity:'numbers',spectatorSharing:false});});
 it('binds exact person and bow relationship lookup and permits explicit absence',()=>{expect(checkedEventRelationship(relationship(),scope,eventId,'registration','person-one','Recurve').record).toMatchObject({bow:'Recurve'});expect(checkedEventRelationship({...relationship(),record:null},scope,eventId,'registration','person-one','Recurve').record).toBeNull();for(const patch of [{eventId:'other'},{targetId:'other'},{bow:'Compound'},{kind:'authority'},{record:{...current('registration'),personId:'other'}}])expect(()=>checkedEventRelationship({...relationship(),...patch},scope,eventId,'registration','person-one','Recurve')).toThrow();});
 it('merges only same-snapshot pages and rejects contradictory duplicate names',()=>{const first=checkedEventDetail(detail(),scope,eventId),next=checkedEventDetail({...detail(),people:[...detail().people,{id:'second',name:'Other archer',bowTypes:['Recurve']}],peopleNext:'second'},scope,eventId);expect(mergeEventPage(first,next,'people').people).toHaveLength(2);expect(()=>mergeEventPage(first,{...next,revision:21},'people')).toThrow('This event changed');expect(()=>mergeEventPage(first,{...next,people:[{...first.people[0],name:'Conflicting name'}]},'people')).toThrow();});
});

describe('exact event commands and receipts',()=>{
 it.each(['configuration','registration','authority'] as const)('accepts an exact %s historical receipt',kind=>{const command=buildEventCommand(kind,draft(kind),scope),result=checkedEventReceipt(receipt(kind,command),scope,kind,command,actorId);expect(result.commandId).toBe(command.commandId);expect(result.submitted).toEqual(command);expect(checkedEventReceipt(structuredClone(receipt(kind,command)),scope,kind,command,actorId)).toEqual(result);});
 it.each(['submitted','commandId','recordId','siteId','generation','kind','actorId','reason','definition','version'])('rejects mismatched receipt %s before acknowledging',field=>{const command=buildEventCommand('authority',draft('authority'),scope),value=receipt('authority',command);if(field==='submitted')value.submitted={...command,reason:'Other'};else if(field==='actorId'||field==='reason')value.record.history[0][field]='Other';else if(field==='definition'){value.record.actions=['configure'];value.record.history[0].definition.actions=['configure'];}else if(field==='version')value.record=head('authority',2);else value[field]=field==='generation'?4:field==='kind'?'registration':'Other';expect(()=>checkedEventReceipt(value,scope,'authority',command,actorId)).toThrow();});
 it('requires matching actor and command on configuration host history, even with matching metadata',()=>{const command=buildEventCommand('configuration',draft(),scope),value=receipt('configuration',command);value.record.host.history[0].actorId='someone-else';expect(()=>checkedEventReceipt(value,scope,'configuration',command,actorId)).toThrow();});
 it('rejects ambiguous new hosts and omits server-issued activation context',()=>{expect(()=>buildEventCommand('configuration',{...draft() as ConfigurationDraft,host:{kind:'unknown'}},scope)).toThrow('Choose the event host');const body=buildEventCommand('authority',draft('authority'),scope);expect(body.definition).not.toHaveProperty('issuedSiteId');expect(body.definition).not.toHaveProperty('issuedGeneration');});
 it('binds atomic unclaimed profile to the chosen person with no implicit relationships',()=>{const value:RegistrationDraft={...draft('registration') as RegistrationDraft,definition:{...registration,state:'accepted'},newPerson:{id:registration.personId,name:registration.setup.name,bowTypes:['Recurve']}};const command=buildEventCommand('registration',value,scope);expect(checkedEventReceipt(receipt('registration',command),scope,'registration',command,actorId).person).toEqual(value.newPerson);expect(()=>buildEventCommand('registration',{...value,newPerson:{...value.newPerson!,bowTypes:[]}},scope)).toThrow();expect(()=>checkedEventReceipt({...receipt('registration',command),person:{...value.newPerson,guardianIds:[actorId]}},scope,'registration',command,actorId)).toThrow();});
 it('removes projection-only flags before resubmitting captured registration fields',()=>{const value=current('registration');expect(registrationDefinition(value)).toEqual(registration);expect(buildEventCommand('registration',{...draft('registration') as RegistrationDraft,definition:registrationDefinition(value)},scope).definition).not.toHaveProperty('captureLocked');});
 it('keeps separate bow entries and typed draft scopes collision-free',()=>{const data={...scope,user:{id:actorId}} as Bootstrap,keys=[['registration','a:b','person','c','Recurve'],['registration','a','person','b:c','Recurve'],['registration','a','new-person'],['registration','a','person','new-person','Recurve'],['registration','a','person','new-person','Compound']].map(parts=>eventDraftKey(data,parts));expect(new Set(keys).size).toBe(5);});
});

describe('event history and explicit conflict review',()=>{
 it('checks history scope, newest-first pages and continuation without exposing unrequested history',()=>{const value=head('registration',26),response={...scope,revision:30,eventId,kind:'registration',recordId:value.id,recordVersion:26,history:value.history.slice(-25).reverse(),nextBefore:2};expect(checkedEventHistory(response,scope,'registration',eventId,value.id).history).toHaveLength(25);expect(checkedEventHistory({...response,history:value.history.slice(0,1),nextBefore:null},scope,'registration',eventId,value.id,2).history[0].version).toBe(1);for(const patch of [{eventId:'other'},{recordId:'other'},{nextBefore:1},{history:[...response.history].reverse()}])expect(()=>checkedEventHistory({...response,...patch},scope,'registration',eventId,value.id)).toThrow();});
 it('does not read or rebase an uncertain command',async()=>{const value=draft(),submitted=buildEventCommand('configuration',value,scope),read=vi.fn();await expect(reviewEventDraft('configuration',{...value,submitted},scope,read)).rejects.toThrow('can’t tell if your last change was saved');expect(read).not.toHaveBeenCalled();});
 it('refreshes the actual current event before rebasing while retaining intended details',async()=>{const value={...draft() as ConfigurationDraft,expectedVersion:1},read=vi.fn(async()=>({...detail(),event:{...detail().event,name:'Other device title',version:3}}));const result=await reviewEventDraft('configuration',value,scope,read);expect(result.value.expectedVersion).toBe(3);expect(result.value.definition).toEqual(config);expect(result.description).toContain('Other device title');expect(read).toHaveBeenCalledWith('/event-management/'+eventId);});
 it.each(['configuration','registration'] as const)('reviews definitively rejected absent %s creation without querying a nonexistent entity',async kind=>{const base=kind==='configuration'?draft():{...draft('registration') as RegistrationDraft,id:'new-registration-record',definition:{...registration,personId:'new-person',state:'accepted' as const},newPerson:{id:'new-person',name:'New archer',bowTypes:['Recurve']}};const value={...base,submitted:buildEventCommand(kind,base,scope),rejection:'Concurrent workspace change'},read=vi.fn(async(path:string)=>path.endsWith('/options')?options():path==='/event-management'?{...scope,revision:21,canCreate:true,events:[]}:detail());const result=await reviewEventDraft(kind,value,scope,read);expect(result.value).toEqual(value);expect(result.value.expectedVersion).toBe(0);expect(read.mock.calls.some(([path])=>path.includes('/relationship'))).toBe(false);});
 it('takes the announced day of a postponed event instead of an older draft day',async()=>{
  const value={...draft() as ConfigurationDraft,expectedVersion:1},current={...detail(),event:{...detail().event,date:'2027-01-09',hold:{state:'postponed',newDate:'2027-01-09'},version:3}};
  const result=await reviewEventDraft('configuration',value,scope,async()=>current);
  expect(result.value).toMatchObject({expectedVersion:3,definition:{...value.definition,date:'2027-01-09'}});
 });
 it('requires fresh permission and refuses to treat an existing event as absent after create rejection',async()=>{const base=draft(),value={...base,submitted:buildEventCommand('configuration',base,scope),rejection:'Known rejection'};await expect(reviewEventDraft('configuration',value,scope,async path=>path.endsWith('/options')?options():{...scope,revision:21,canCreate:true,events:[{event:{...config,id:eventId,status:'draft',version:1},actions:['configure'],canRequest:false}]})).rejects.toThrow();});
 it('uses exact relationship beyond the current page when reviewing a registration conflict',async()=>{const value={...draft('registration'),expectedVersion:1},read=vi.fn(async(path:string)=>path.includes('/relationship')?{...relationship(current('registration',3)),revision:21}:detail());const result=await reviewEventDraft('registration',value,scope,read);expect(result.value.expectedVersion).toBe(3);expect(result.value.definition).toEqual(registration);expect(read.mock.calls[1][0]).toContain('targetId=person-one&bow=Recurve');});
 it('explicitly reviews current immutable capture after a concurrent acceptance',async()=>{
  const value:RegistrationDraft={...draft('registration') as RegistrationDraft,expectedVersion:1,definition:{...registration,state:'waitlisted',setup:{...registration.setup,distance:30},representation:{kind:'independent'}}},accepted={...current('registration',2),state:'accepted',captureLocked:true,setup:{...registration.setup,name:'Original accepted name'},decisionReason:'Accepted earlier'};
  const result=await reviewEventDraft('registration',value,scope,async path=>path.includes('/relationship')?relationship(accepted):detail()),reviewed=result.value as RegistrationDraft;
  expect(reviewed.definition.setup).toEqual(accepted.setup);expect(reviewed.definition.representation).toEqual(accepted.representation);expect(reviewed.definition.hostRef).toEqual(accepted.hostRef);expect(reviewed.definition.state).toBe('waitlisted');expect(reviewed.reason).toBe(value.reason);expect(result.current).toMatchObject({captureLocked:true});expect(result.description).toContain('saved name, setup, host and club replace yours');expect(result.description).toContain('Choose accepted or withdrawn');
 });
 it('reviews current profile name and host before first acceptance without treating a rename as a new archer',async()=>{
  const value=draft('registration'),freshDetail=detail();freshDetail.host.revision=2;freshDetail.host.historyCount=2;
  const result=await reviewEventDraft('registration',value,scope,async path=>path.includes('/relationship')?{...relationship(),person:{id:registration.personId,name:'Reviewed new name',bowTypes:['Recurve']}}:freshDetail),reviewed=result.value as RegistrationDraft;
  expect(reviewed.definition.personId).toBe(registration.personId);expect(reviewed.definition.setup.name).toBe('Reviewed new name');expect(reviewed.definition.hostRef).toEqual({id:eventId,version:2});expect(reviewed.definition.setup.archerNumber).toBe('17');expect(result.description).toContain('The form now has the current name (Reviewed new name) and event host');
 });
 it('reviews an existing race-winning entry identity instead of posting a hidden wrong entry ID',async()=>{
  const value=draft('registration'),existing={...current('registration'),id:'other-registration',entryId:'other-entry'};
  const result=await reviewEventDraft('registration',value,scope,async path=>path.includes('/relationship')?relationship(existing):detail());expect(result.value.id).toBe('other-registration');expect((result.value as RegistrationDraft).definition.entryId).toBe('other-entry');expect(result.description).toContain('A registration is already saved.');
 });
 it('retains the existing private organizer decision when a guardian reviews withdrawal',async()=>{
  const value={...draft('registration') as RegistrationDraft,definition:{...registration,state:'withdrawn' as const}},freshDetail=detail();Object.assign(freshDetail,{actions:[],canChangeHost:false,canCreatePerson:false,canAddAccount:false,accounts:[],authorities:[],allowedRegistrationStates:['requested','withdrawn']});
  const result=await reviewEventDraft('registration',value,scope,async path=>path.includes('/relationship')?relationship({...current('registration'),decisionReason:'Private reviewed decision'}):freshDetail);expect((result.value as RegistrationDraft).definition.decisionReason).toBe('Private reviewed decision');
 });
 it('discloses restoring the fixed host while retaining editable configuration intent',async()=>{
  const value={...draft() as ConfigurationDraft,expectedVersion:1,host:{kind:'independent' as const,name:'Draft replacement'}},freshDetail={...detail(),hostLocked:true,canChangeHost:false,event:{...detail().event,version:2}};
  const result=await reviewEventDraft('configuration',value,scope,async()=>freshDetail);expect((result.value as ConfigurationDraft).host).toEqual(host.host);expect(result.value.definition).toEqual(config);expect(result.description).toContain('The host can’t be changed, so the form shows the current one.');
 });
});

async function vaultFixture(){const userId=crypto.randomUUID(),data:Bootstrap={...createSampleData(userId),...scope,siteId:'private-event-'+userId,revision:20,user:{id:userId,name:'Event organizer',email:userId+'@example.test',roles:['admin']}},password='Synthetic-event-device-password';return {data,password,vault:await Vault.unlock(data.user.email,password,data)};}
describe('encrypted event command lifecycle',()=>{
 it('retains exact submitted command through reload and rejects mismatched receipt before clearing',async()=>{
  const f=await vaultFixture(),key=eventDraftKey(f.data,['configuration','new-event']),fresh=()=>draft() as ConfigurationDraft,controller=new CoachingDraft(f.vault,key,fresh);await controller.edit({reason:'Reviewed event change'});let original:EventCommand|undefined;
  await expect(controller.send(value=>buildEventCommand('configuration',value,f.data) as unknown as Record<string,unknown>,async body=>{original=structuredClone(body) as unknown as EventCommand;expect(f.vault.readDraft<ConfigurationDraft>(key)?.submitted).toEqual(body);throw new Error('Lost response');},fresh)).rejects.toThrow('Lost response');
  const db=await openDB('opennock-private-v1');expect(JSON.stringify(await db.getAll('drafts'))).not.toContain(config.name);db.close();await f.vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password),restored=new CoachingDraft(reopened,key,fresh);expect(restored.snapshot().value.submitted).toEqual(original);
  const result=receipt('configuration',original!);result.siteId=f.data.siteId;result.record.host.history[0].actorId=f.data.user.id;
  await expect(restored.send(()=>({wrong:true}),async body=>checkedEventReceipt({...result,commandId:crypto.randomUUID()},f.data,'configuration',body as unknown as EventCommand,f.data.user.id),fresh)).rejects.toThrow('Couldn’t confirm this');expect(reopened.readDraft<ConfigurationDraft>(key)?.submitted).toEqual(original);
  const rebuild=vi.fn(()=>({wrong:true}));await restored.send(rebuild,async body=>{expect(body).toEqual(original);return checkedEventReceipt(result,f.data,'configuration',body as unknown as EventCommand,f.data.user.id);},fresh);expect(rebuild).not.toHaveBeenCalled();expect(reopened.readDraft(key)).toBeUndefined();await reopened.lock();
 });
 it('does not send after local draft failure or replace exact command after durable-clear failure',async()=>{const f=await vaultFixture(),key=eventDraftKey(f.data,['configuration','new-event']),fresh=()=>draft() as ConfigurationDraft,controller=new CoachingDraft(f.vault,key,fresh),send=vi.fn();vi.spyOn(f.vault,'saveDraft').mockRejectedValueOnce(new Error('Quota failure'));await expect(controller.send(value=>buildEventCommand('configuration',value,f.data) as unknown as Record<string,unknown>,send,fresh)).rejects.toThrow('Quota');expect(send).not.toHaveBeenCalled();vi.restoreAllMocks();const save=f.vault.saveDraft.bind(f.vault);vi.spyOn(f.vault,'saveDraft').mockImplementation(async(key,value)=>{if(value===undefined)throw new Error('Clear failure');return save(key,value);});await expect(controller.send(value=>buildEventCommand('configuration',value,f.data) as unknown as Record<string,unknown>,async body=>({commandId:body.commandId}),fresh)).rejects.toThrow('Clear failure');expect(f.vault.readDraft<ConfigurationDraft>(key)?.submitted).toBeDefined();vi.restoreAllMocks();await f.vault.lock();});
 it.each(['configuration','registration'] as const)('retains rejected %s creation through explicit permission review and new command identity',async kind=>{const f=await vaultFixture(),key=eventDraftKey(f.data,[kind,'new']),fresh=()=>kind==='configuration'?draft():{...draft('registration') as RegistrationDraft,id:'new-registration-record',definition:{...registration,personId:'new-person',state:'accepted' as const},newPerson:{id:'new-person',name:'New archer',bowTypes:['Recurve']}},controller=new CoachingDraft(f.vault,key,fresh);await expect(controller.send(value=>buildEventCommand(kind,value,f.data) as unknown as Record<string,unknown>,async()=>{throw new ApiFailure('Concurrent change',409);},fresh)).rejects.toThrow('Concurrent');const before=controller.snapshot().value,result=await reviewEventDraft(kind,before,f.data,async path=>({...path.endsWith('/options')?options():path==='/event-management'?{...scope,revision:21,canCreate:true,events:[]}:detail(),siteId:f.data.siteId}));await controller.persist({...result.value,submitted:undefined,rejection:undefined,commandId:crypto.randomUUID()});expect(controller.snapshot().value.id).toBe(before.id);expect(controller.snapshot().value.definition).toEqual(before.definition);expect(controller.snapshot().value.commandId).not.toBe(before.commandId);expect(controller.snapshot().value.expectedVersion).toBe(0);await f.vault.lock();});
 it('resets a successful creation to a fresh identity only after durable acknowledgement',async()=>{const f=await vaultFixture(),key=eventDraftKey(f.data,['configuration','new-event']),fresh=():ConfigurationDraft=>({...draft() as ConfigurationDraft,id:crypto.randomUUID(),definition:{...config,name:''}}),controller=new CoachingDraft(f.vault,key,fresh),first=controller.snapshot().value.id;await controller.edit({definition:config});await controller.send(value=>buildEventCommand('configuration',value,f.data) as unknown as Record<string,unknown>,async()=>({confirmed:true}),fresh);expect(controller.snapshot().value).toMatchObject({expectedVersion:0,definition:{name:''}});expect(controller.snapshot().value.id).not.toBe(first);expect(f.vault.readDraft(key)).toBeUndefined();await f.vault.lock();});
});
