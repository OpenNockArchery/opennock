import {z} from 'zod';
import {bowChoices} from '../domain/bows';
import {isClubDate,isClubKey} from '../domain/clubs';
import {EVENT_ACTIONS} from '../domain/event-management';
import {holdNoticeSchema,type HoldNotice} from '../domain/event-hold';
import type {EventHost,EventHostDefinition,EventAuthority,EventAuthorityDefinition,EventRegistration,EventRegistrationDefinition} from '../domain/event-management';
import {eventHostSchema,eventAuthoritySchema,eventRegistrationSchema,eventHostDefinitionSchema,eventAuthorityDefinitionSchema,eventRegistrationDefinitionSchema,eventHostRevisionSchema,eventAuthorityRevisionSchema,eventRegistrationRevisionSchema} from '../server/event-management-schema';
import type {EventDraftBase} from './views/EventCommandForm';

export {EVENT_ACTIONS};
export const REGISTRATION_STATES=['requested','accepted','waitlisted','declined','withdrawn'] as const;
export type EventAction=typeof EVENT_ACTIONS[number];
export type EventCommandKind='configuration'|'registration'|'authority';
export type EventHistoryKind='host'|'registration'|'authority';
export interface EventScope {siteId:string;generation:number}
export interface EventConfiguration {allowSelfScoring?:boolean;name:string;date:string;timezone:string;presetId:string;presetVersion:number;recordPolicy:'single'|'double';checkIn?:{required:boolean;checklist:{id:string;label:string;required:boolean}[]}}
export interface EventProjection extends EventConfiguration {id:string;version:number;status:'draft'|'active'|'review'|'published'|'closed';hold?:HoldNotice}
export type HostCurrent=Omit<EventHost,'history'>&{historyCount:number};
export type RegistrationCurrent=Omit<EventRegistration,'history'>&{historyCount:number;captureLocked:boolean};
export type EventAuthorityCurrent=Omit<EventAuthority,'history'>&{historyCount:number};
export interface EventPerson {id:string;name:string;bowTypes:string[]}
export interface EventPreset {id:string;name:string;version:number;recordPolicy:'single'|'double';distance:number;unit:'m'|'yd';face:string}
export interface EventClub {id:string;name:string;revision:number}
export interface EventOptions extends EventScope {revision:number;canCreate:boolean;clubs:EventClub[];presets:EventPreset[]}
export interface EventList extends EventScope {revision:number;canCreate:boolean;events:{event:Pick<EventProjection,'id'|'name'|'date'|'status'|'version'|'hold'>;actions:EventAction[];canRequest:boolean}[]}
export interface EventAudienceIdentity {participantLive:boolean;spectatorLive:boolean;venueLive:boolean;spectatorIdentity:'names'|'numbers';venueIdentity:'names'|'numbers';spectatorSharing:boolean;venueSharing:boolean}
export interface EventDetail extends EventScope {
 revision:number;eventId:string;event:EventProjection;host:HostCurrent|null;hostLocked:boolean;canChangeHost:boolean;actions:EventAction[];
 registrations:RegistrationCurrent[];authorities:EventAuthorityCurrent[];people:EventPerson[];accounts:{id:string;name:string}[];clubs:EventClub[];presets:EventPreset[];
 canCreatePerson:boolean;canAddAccount:boolean;canRequest:boolean;guestProfile?:{id:string;name:string};allowedRegistrationStates:typeof REGISTRATION_STATES[number][];audienceIdentity:EventAudienceIdentity;
 registrationsNext:string|null;accessNext:string|null;peopleNext:string|null;accountsNext:string|null;
}
export interface ConfigurationDraft extends EventDraftBase {definition:EventConfiguration;host:EventHostDefinition['host'];registrationOpen:boolean;guestRequests?:true}
export interface RegistrationDraft extends EventDraftBase {definition:EventRegistrationDefinition;newPerson?:EventPerson}
export interface EventAuthorityDraft extends EventDraftBase {definition:Omit<EventAuthorityDefinition,'issuedSiteId'|'issuedGeneration'>}
export type EventDraft=ConfigurationDraft|RegistrationDraft|EventAuthorityDraft;
export type EventCommand=(Omit<ConfigurationDraft,'submitted'|'rejection'>|Omit<RegistrationDraft,'submitted'|'rejection'>|Omit<EventAuthorityDraft,'submitted'|'rejection'>)&{expectedGeneration:number};
export interface EventReceipt extends EventScope {revision:number;eventId:string;recordId:string;commandId:string;kind:EventCommandKind;submitted:EventCommand;record:{event:EventProjection;host:EventHost}|EventRegistration|EventAuthority;person?:EventPerson}
export interface EventHistory extends EventScope {revision:number;eventId:string;kind:EventHistoryKind;recordId:string;recordVersion:number;history:(EventHost['history'][number]|EventRegistration['history'][number]|EventAuthority['history'][number])[];nextBefore:number|null}

const key=z.string().refine(isClubKey),integer=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),version=integer.min(1),headVersion=version.max(200),name=z.string().min(1).max(200).refine(value=>value.trim()===value),date=z.string().refine(isClubDate);
const scopeFields={siteId:key,generation:version,revision:integer},actions=z.array(z.enum(EVENT_ACTIONS)).max(EVENT_ACTIONS.length).refine(value=>new Set(value).size===value.length);
const personSchema=z.object({id:key,name,bowTypes:z.array(name).max(20)}).strict(),accountSchema=z.object({id:key,name}).strict(),clubSchema=z.object({id:key,name,revision:headVersion}).strict();
const presetSchema=z.object({id:key,name,version,recordPolicy:z.enum(['single','double']),distance:z.number().finite().nonnegative(),unit:z.enum(['m','yd']),face:z.string().max(200)}).strict();
export const eventConfigurationSchema=z.object({allowSelfScoring:z.boolean().optional(),name,date,timezone:z.string().min(1).max(100),presetId:key,presetVersion:version,recordPolicy:z.enum(['single','double']),checkIn:z.object({required:z.boolean(),checklist:z.array(z.object({id:key,label:name,required:z.boolean()}).strict()).max(50)}).strict().optional()}).strict();
const eventStatus=z.enum(['draft','active','review','published','closed']),eventProjectionSchema=eventConfigurationSchema.extend({id:key,version,status:eventStatus,hold:holdNoticeSchema.optional()});
const currentFields={id:key,revision:headVersion,historyCount:headVersion};
const hostCurrentSchema=z.object({...currentFields,...eventHostDefinitionSchema.shape}).strict().refine(value=>{
 const {id,revision,historyCount,...definition}=value;
 return id===definition.eventId&&revision===historyCount&&eventHostDefinitionSchema.safeParse(definition).success;
});
const registrationCurrentSchema=z.object({...currentFields,...eventRegistrationDefinitionSchema.shape,captureLocked:z.boolean()}).strict().refine(value=>{const {id,revision,historyCount,captureLocked,...definition}=value;return revision===historyCount&&eventRegistrationDefinitionSchema.safeParse(definition).success;});
const authorityCurrentSchema=z.object({...currentFields,...eventAuthorityDefinitionSchema.shape}).strict().refine(value=>{const {id,revision,historyCount,...definition}=value;return revision===historyCount&&eventAuthorityDefinitionSchema.safeParse(definition).success;});
const audienceSchema=z.object({participantLive:z.boolean(),spectatorLive:z.boolean(),venueLive:z.boolean(),spectatorIdentity:z.enum(['names','numbers']),venueIdentity:z.enum(['names','numbers']),spectatorSharing:z.boolean(),venueSharing:z.boolean()}).strict();
const fail=()=>new Error('The event response could not be verified. The original draft and command are retained.');
function parse<T>(schema:z.ZodType<T>,value:unknown):T {const result=schema.safeParse(value);if(!result.success)throw fail();return result.data;}
function bound<T extends EventScope>(value:T,scope:EventScope){if(value.siteId!==scope.siteId||value.generation!==scope.generation)throw fail();return value;}
const unique=(values:{id:string}[])=>new Set(values.map(value=>value.id)).size===values.length;
export const canonicalEventValue=(value:unknown):string=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
export function checkedEventOptions(input:unknown,scope:EventScope):EventOptions {
 const value=bound(parse(z.object({...scopeFields,canCreate:z.boolean(),clubs:z.array(clubSchema).max(200),presets:z.array(presetSchema).max(200)}).strict(),input),scope);
 if(!unique(value.clubs)||new Set(value.presets.map(p=>JSON.stringify([p.id,p.version]))).size!==value.presets.length)throw fail();return value;
}
export function checkedEventList(input:unknown,scope:EventScope):EventList {
 const value=bound(parse(z.object({...scopeFields,canCreate:z.boolean(),events:z.array(z.object({event:z.object({id:key,name,date,status:eventStatus,version,hold:holdNoticeSchema.optional()}).strict(),actions,canRequest:z.boolean()}).strict()).max(200)}).strict(),input),scope);
 if(new Set(value.events.map(row=>row.event.id)).size!==value.events.length)throw fail();return value;
}
export function checkedEventDetail(input:unknown,scope:EventScope,eventId:string):EventDetail {
 const value=bound(parse(z.object({...scopeFields,eventId:key,event:eventProjectionSchema,host:hostCurrentSchema.nullable(),hostLocked:z.boolean(),canChangeHost:z.boolean(),actions,registrations:z.array(registrationCurrentSchema).max(25),authorities:z.array(authorityCurrentSchema).max(25),people:z.array(personSchema).max(50),accounts:z.array(accountSchema).max(50),clubs:z.array(clubSchema).max(200),presets:z.array(presetSchema).max(200),canCreatePerson:z.boolean(),canAddAccount:z.boolean(),canRequest:z.boolean(),guestProfile:accountSchema.optional(),allowedRegistrationStates:z.array(z.enum(REGISTRATION_STATES)).max(5),audienceIdentity:audienceSchema,registrationsNext:key.nullable(),accessNext:key.nullable(),peopleNext:key.nullable(),accountsNext:key.nullable()}).strict(),input),scope);
 if(value.eventId!==eventId||value.event.id!==eventId||value.host&&value.host.eventId!==eventId||[...value.registrations,...value.authorities].some(row=>row.eventId!==eventId)||![value.registrations,value.authorities,value.people,value.accounts,value.clubs].every(unique)||new Set(value.registrations.map(row=>JSON.stringify([row.personId,row.bow]))).size!==value.registrations.length||new Set(value.authorities.map(row=>row.userId)).size!==value.authorities.length)throw fail();
 if(value.guestProfile&&(value.actions.length||!value.canRequest||!value.host?.registrationOpen||!value.host.guestRequests||
   !['draft','active'].includes(value.event.status)||!value.allowedRegistrationStates.includes('requested')))throw fail();
 if(!value.actions.includes('manage-access')&&(value.accounts.length||value.authorities.length||value.canAddAccount)||!value.actions.includes('register')&&(value.canCreatePerson||value.allowedRegistrationStates.some(state=>!['requested','withdrawn'].includes(state))))throw fail();return value;
}
export function buildEventCommand(kind:EventCommandKind,draft:EventDraft,scope:EventScope):EventCommand {
 const base={commandId:draft.commandId,id:draft.id,expectedGeneration:scope.generation,expectedVersion:draft.expectedVersion,reason:draft.reason.trim()};
 parse(z.object({commandId:z.uuid(),id:key,expectedGeneration:version,expectedVersion:integer,reason:z.string().min(1).max(2000)}).strict(),base);
 if(kind==='configuration'){
  const value=draft as ConfigurationDraft,definition=parse(eventConfigurationSchema,{...value.definition,name:value.definition.name.trim()}),{eventId,...settings}=parse(eventHostDefinitionSchema,{
   eventId:value.id,host:value.host,registrationOpen:value.registrationOpen,
   ...(value.guestRequests===undefined?{}:{guestRequests:value.guestRequests})
  });
  if(value.expectedVersion===0&&settings.host.kind==='unknown')throw new Error('Choose the event host before creating this event.');
  return {...base,definition,...settings};
 }
 if(kind==='registration'){
  const value=draft as RegistrationDraft,{setup}=value.definition,
   definition=parse(eventRegistrationDefinitionSchema,{...value.definition,setup:{...setup,division:setup.division.trim()}}),newPerson=value.newPerson?parse(personSchema,{...value.newPerson,name:value.newPerson.name.trim(),bowTypes:value.newPerson.bowTypes.map(v=>v.trim()).filter(Boolean)}):undefined;
  if(newPerson&&(!newPerson.bowTypes.length||newPerson.id!==definition.personId||value.expectedVersion!==0))throw new Error('Review the new archer name, bow and original registration.');return {...base,definition,...(newPerson?{newPerson}:{})};
 }
 const value=draft as EventAuthorityDraft,parsed=parse(eventAuthorityDefinitionSchema,{...value.definition,issuedSiteId:scope.siteId,issuedGeneration:scope.generation}),{issuedSiteId,issuedGeneration,...definition}=parsed;return {...base,definition};
}
export function checkedEventReceipt(input:unknown,scope:EventScope,kind:EventCommandKind,command:EventCommand,actorId:string):EventReceipt {
 const value=bound(parse(z.object({...scopeFields,eventId:key,recordId:key,commandId:z.uuid(),kind:z.enum(['configuration','registration','authority']),submitted:z.unknown(),record:z.unknown(),person:personSchema.optional()}).strict(),input),scope);
 const eventId=kind==='configuration'?command.id:(command.definition as EventRegistrationDefinition).eventId;
 if(command.expectedGeneration!==scope.generation||value.eventId!==eventId||value.recordId!==command.id||value.commandId!==command.commandId||value.kind!==kind||canonicalEventValue(value.submitted)!==canonicalEventValue(command))throw fail();
 let record:EventReceipt['record'];
 if(kind==='configuration'){
  record=parse(z.object({event:eventProjectionSchema,host:eventHostSchema}).strict(),value.record);
  const expected=command as EventCommand&ConfigurationDraft,{id,version,status,hold,...definition}=record.event;
  const latest=record.host.history.at(-1)!;
  if(id!==eventId||version!==command.expectedVersion+1||record.host.id!==eventId||record.host.eventId!==eventId||latest.commandId!==command.commandId||latest.actorId!==actorId||latest.reason!==command.reason||canonicalEventValue(definition)!==canonicalEventValue(expected.definition)||canonicalEventValue(record.host.host)!==canonicalEventValue(expected.host)||record.host.registrationOpen!==expected.registrationOpen||record.host.guestRequests!==expected.guestRequests)throw fail();
 }else{
  record=kind==='registration'?parse(eventRegistrationSchema,value.record):parse(eventAuthoritySchema,value.record);
  const latest=record.history.at(-1)!,definition=kind==='authority'?Object.fromEntries(Object.entries(latest.definition).filter(([key])=>!['issuedSiteId','issuedGeneration'].includes(key))):latest.definition;
  if(record.id!==command.id||record.eventId!==eventId||record.revision!==command.expectedVersion+1||latest.actorId!==actorId||latest.commandId!==command.commandId||latest.reason!==command.reason||canonicalEventValue(definition)!==canonicalEventValue(command.definition))throw fail();
  if('issuedSiteId'in record&&(record.issuedSiteId!==scope.siteId||record.issuedGeneration!==scope.generation))throw fail();
 }
 const newPerson='newPerson'in command?command.newPerson:undefined;if(canonicalEventValue(value.person)!==canonicalEventValue(newPerson))throw fail();return {...value,record,submitted:command};
}
export function checkedEventRelationship(input:unknown,scope:EventScope,eventId:string,kind:'registration'|'authority',targetId:string,bow?:string):{revision:number;record:RegistrationCurrent|EventAuthorityCurrent|null;person?:EventPerson}{
 const value=bound(parse(z.object({...scopeFields,eventId:key,kind:z.enum(['registration','authority']),targetId:key,bow:z.string().optional(),record:z.unknown().nullable(),person:personSchema.optional()}).strict(),input),scope);
 const record=value.record===null?null:kind==='registration'?parse(registrationCurrentSchema,value.record):parse(authorityCurrentSchema,value.record);
 if(value.eventId!==eventId||value.kind!==kind||value.targetId!==targetId||kind==='registration'&&(value.bow!==bow||value.person?.id!==targetId)||kind==='authority'&&value.person!==undefined||record&&(record.eventId!==eventId||('personId'in record?record.personId:record.userId)!==targetId||'bow'in record&&record.bow!==bow))throw fail();return {revision:value.revision,record,...(value.person?{person:value.person}:{})};
}
export function checkedEventHistory(input:unknown,scope:EventScope,kind:EventHistoryKind,eventId:string,recordId:string,before?:number):EventHistory {
 const value=bound(parse(z.object({...scopeFields,eventId:key,kind:z.enum(['host','registration','authority']),recordId:key,recordVersion:headVersion,history:z.array(z.unknown()).max(25),nextBefore:headVersion.nullable()}).strict(),input),scope),history=value.history.map(row=>kind==='host'?parse(eventHostRevisionSchema,row):kind==='registration'?parse(eventRegistrationRevisionSchema,row):parse(eventAuthorityRevisionSchema,row));
 if(value.kind!==kind||value.eventId!==eventId||value.recordId!==recordId||!history.length||history[0].version!==Math.min(value.recordVersion,(before??value.recordVersion+1)-1)||history.some((row,index)=>row.version!==history[0].version-index||row.definition.eventId!==eventId)||value.nextBefore!==(history.at(-1)!.version>1?history.at(-1)!.version:null)||!unique(history))throw fail();return {...value,history};
}
export function mergeEventPage(previous:EventDetail,next:EventDetail,kind:'registrations'|'access'|'people'|'accounts'):EventDetail {
 if(canonicalEventValue(previous.guestProfile)!==canonicalEventValue(next.guestProfile))throw fail();
 if(previous.siteId!==next.siteId||previous.generation!==next.generation||previous.eventId!==next.eventId||previous.revision!==next.revision)throw new Error('Event data changed while loading. Refresh the event before loading more; your draft is retained.');
 const field=kind==='access'?'authorities':kind;
 const combine=<T extends {id:string}>(a:T[],b:T[])=>{const rows=new Map(a.map(row=>[row.id,row]));for(const row of b){if(rows.has(row.id)&&canonicalEventValue(rows.get(row.id))!==canonicalEventValue(row))throw fail();rows.set(row.id,row);}return [...rows.values()];};
 return {...previous,people:combine(previous.people,next.people),accounts:combine(previous.accounts,next.accounts),[field]:combine(previous[field] as {id:string}[],next[field] as {id:string}[]),[kind+'Next']:next[(kind+'Next') as 'registrationsNext']};
}
export function eventCommandPath(kind:EventCommandKind){return '/event-management/'+kind;}
export function registrationStatus(host:Pick<EventHostDefinition,'registrationOpen'|'guestRequests'>|null){
 return !host?.registrationOpen?'Registration requests are closed.':host.guestRequests?'Registration is open to guests.':'Registration requests are open.';
}
export function configurationDefinition(event:EventProjection):EventConfiguration {const {id,version,status,hold,...definition}=event;return structuredClone(definition);}
export function registrationDefinition(row:RegistrationCurrent|EventRegistration):EventRegistrationDefinition {const {id,revision,...rest}=row;const {history,historyCount,captureLocked,...definition}=rest as typeof rest&{history?:unknown;historyCount?:number;captureLocked?:boolean};return structuredClone(definition);}
export function authorityDefinition(row:EventAuthorityCurrent|EventAuthority):EventAuthorityDraft['definition'] {const {id,revision,issuedSiteId,issuedGeneration,...rest}=row;const {history,historyCount,...definition}=rest as typeof rest&{history?:unknown;historyCount?:number};return structuredClone(definition);}
export function representationLabel(value:EventRegistrationDefinition['representation']){return value.kind==='club'?value.name:value.kind==='external-club'?value.declaredName:value.kind==='independent'?'Independent':'Not recorded';}

/** Conflict review never converts an uncertain command into a new write. */
export async function reviewEventDraft(kind:EventCommandKind,draft:EventDraft,scope:EventScope,read:(path:string)=>Promise<unknown>):Promise<{value:EventDraft;description:string;detail?:EventDetail;current?:RegistrationCurrent|EventAuthorityCurrent|null}>{
 if(draft.submitted&&!draft.rejection)throw new Error('The original outcome is uncertain. Retry the exact saved command to confirm its receipt.');
 const rejectedCreate=draft.expectedVersion===0&&!!draft.submitted&&!!draft.rejection;
 if(kind==='configuration'){
  if(rejectedCreate){const options=checkedEventOptions(await read('/event-management/options'),scope),list=checkedEventList(await read('/event-management'),scope);if(!options.canCreate||!list.canCreate)throw new Error('Current permission does not allow event creation. Your draft is retained.');if(list.events.some(row=>row.event.id===draft.id))throw new Error('This event already exists. Confirm the original command receipt before starting another change.');return {value:draft,description:'Event creation permission checked. Original event identity and intended details are retained.'};}
  const current=checkedEventDetail(await read('/event-management/'+encodeURIComponent(draft.id)),scope,draft.id);if(!current.actions.includes('configure'))throw new Error('Current permission does not allow editing this event.');if(current.event.version<draft.expectedVersion)throw fail();
  // A postponed event is moved only by postponing it, so an older draft must not carry the previous day.
  const value=current.event.hold?.state==='postponed'?{...draft,definition:{...draft.definition as EventConfiguration,date:current.event.date}} as ConfigurationDraft:draft as ConfigurationDraft;
  return {value:{...value,expectedVersion:current.event.version,...(!current.canChangeHost?{host:current.host?.host??{kind:'unknown'}}:{})},detail:current,description:`Current event: ${current.event.name}, ${current.event.date}, revision ${current.event.version}. ${registrationStatus(current.host)} ${!current.canChangeHost?'The current fixed host has replaced any conflicting draft host. ':''}Your intended editable details remain in the form.`};
 }
 const definition=draft.definition as EventRegistrationDefinition|EventAuthorityDefinition,eventId=definition.eventId,current=checkedEventDetail(await read('/event-management/'+encodeURIComponent(eventId)),scope,eventId);
 if(kind==='registration'&&rejectedCreate&&'newPerson'in draft&&draft.newPerson){
  if(current.guestProfile){
   const {guestProfile,host}=current,{newPerson,definition:request}=draft;
   if(!current.canRequest||!host?.guestRequests||!host.registrationOpen||request.state!=='requested'||request.decisionReason!==null||
    newPerson.id!==guestProfile.id||newPerson.name!==guestProfile.name||request.personId!==guestProfile.id||request.setup.name!==guestProfile.name||
    newPerson.bowTypes.length!==1||newPerson.bowTypes[0]!==request.bow||!bowChoices.some(bow=>bow===request.bow)||
    request.representationSource.kind!=='declared'||!['independent','external-club'].includes(request.representation.kind))
    throw new Error('Check your archer profile before requesting a place.');
   if(current.registrations.some(row=>row.id===draft.id||row.personId===guestProfile.id&&row.bow===request.bow))
    throw new Error('This registration already exists. Check your entries before trying again.');
   return {value:{...draft,definition:{...request,hostRef:{id:host.id,version:host.revision}}},detail:current,current:null,description:'Guest requests are open. Review your entry before sending it again.'};
  }
  if(!current.actions.includes('register')||!current.canCreatePerson)throw new Error('Current permission does not allow adding a new archer.');
  if(current.people.some(person=>person.id===draft.newPerson!.id)||current.registrations.some(row=>row.id===draft.id||row.personId===draft.newPerson!.id))throw new Error('This archer or registration already exists. Confirm the original command receipt before editing it.');
  return {value:{...draft,definition:{...draft.definition,hostRef:current.host?{id:current.host.id,version:current.host.revision}:null}},detail:current,current:null,description:'New archer registration permission checked. The current event host has been recaptured for review. Original archer and entry identities are retained; the server will reject any conflicting record.'};
 }
 const targetId='personId'in definition?definition.personId:definition.userId,bow='bow'in definition?definition.bow:undefined;
 const result=checkedEventRelationship(await read(`/event-management/${encodeURIComponent(eventId)}/relationship?kind=${kind}&targetId=${encodeURIComponent(targetId)}${bow?'&bow='+encodeURIComponent(bow):''}`),scope,eventId,kind,targetId,bow),record=result.record;
 if((record?.revision??0)<draft.expectedVersion)throw fail();
 if(kind==='registration'){
  const intended=(draft as RegistrationDraft).definition,registration=record as RegistrationCurrent|null,locked=registration?.captureLocked;
  const definition={...intended,entryId:registration?.entryId??intended.entryId,...(locked?{setup:registration.setup,hostRef:registration.hostRef,representation:registration.representation,representationSource:registration.representationSource}: {setup:{...intended.setup,name:result.person!.name},hostRef:current.host?{id:current.host.id,version:current.host.revision}:null}),...(!current.actions.includes('register')?{decisionReason:registration?.decisionReason??null}:{})};
  return {value:{...draft,id:registration?.id??draft.id,expectedVersion:registration?.revision??0,definition},detail:current,current:registration,description:locked?'This entry was accepted. Its original entry identity, name, setup, host and representation replace any conflicting draft capture. Review the retained decision and choose accepted or withdrawn.':`${registration?'Current registration revision '+registration.revision+'. Its original entry identity is retained.':'No existing registration is recorded.'} The current permitted archer name (${result.person!.name}) and event host have been recaptured. Review the retained setup, representation and decision before applying.`};
 }
 return {value:{...draft,id:record?.id??draft.id,expectedVersion:record?.revision??0},detail:current,current:record,description:record?'Current revision '+record.revision+': '+((record as EventAuthorityCurrent).revoked?'revoked':(record as EventAuthorityCurrent).actions.join(', '))+'. Your intended changes remain in the form.':'No existing organizer record was selected. Review the proposed access before applying it.'};
}
