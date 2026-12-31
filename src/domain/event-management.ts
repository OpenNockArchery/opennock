import {isClubDate,isClubKey,isClubTimestamp,validateClubMembership,type ClubMembership,type ClubRevision} from './clubs';

/** Each organizer action is checked separately. None grants scoring, coaching,
 * private partner records, workspace administration or another event action. */
export const EVENT_ACTIONS=['configure','register','manage-access','prepare','assign-tasks','correct','rule','audience','publish','monitor'] as const;
export type EventAction=typeof EVENT_ACTIONS[number];
export const EVENT_REGISTRATION_STATES=['requested','accepted','waitlisted','declined','withdrawn'] as const;
export type EventRegistrationState=typeof EVENT_REGISTRATION_STATES[number];
export const EVENT_MAX_REVISIONS=200;
export const EVENT_MAX_HEAD_BYTES=512*1024;
export type EventRevision<T>=ClubRevision<T>;
export type EventHostIdentity={kind:'unknown'}|{kind:'club';clubId:string;clubVersion:number;name:string}|{kind:'independent';name:string};
export interface EventHostDefinition {eventId:string;host:EventHostIdentity;registrationOpen:boolean;guestRequests?:true}
export interface EventAuthorityDefinition {eventId:string;userId:string;actions:EventAction[];revoked:boolean;expiresAt:string|null;issuedSiteId:string;issuedGeneration:number}
/** Local execution control; portable authority history never activates itself. */
export interface EventAuthorityActivation {generation:number;authorityId:string;authorityVersion:number}
export type EventRepresentation={kind:'unknown'}|{kind:'club';clubId:string;clubVersion:number;name:string}|{kind:'external-club';declaredName:string}|{kind:'independent'};
export type EventRepresentationSource={kind:'declared'}|{kind:'membership';membershipId:string;membershipVersion:number;periodId:string;effectiveOn:string};
export interface EventRegistrationSetup {name:string;archerNumber:string;division:string;distance:number;unit:'m'|'yd';face:string;shootingOrder:boolean}
/** Registration state is distinct from shooting status. The entry identity is
 * reserved before acceptance; only acceptance creates an actual scoring entry.
 * decisionReason and this complete record are private registration data;
 * audience projections must never expose them. */
export interface EventRegistrationDefinition {eventId:string;entryId:string;personId:string;bow:string;state:EventRegistrationState;hostRef:{id:string;version:number}|null;representation:EventRepresentation;representationSource:EventRepresentationSource;setup:EventRegistrationSetup;decisionReason:string|null}
export type EventHostRevision=EventRevision<EventHostDefinition>;
export type EventAuthorityRevision=EventRevision<EventAuthorityDefinition>;
export type EventRegistrationRevision=EventRevision<EventRegistrationDefinition>;
export interface EventHost extends EventHostDefinition {id:string;revision:number;history:EventHostRevision[]}
export interface EventAuthority extends EventAuthorityDefinition {id:string;revision:number;history:EventAuthorityRevision[]}
export interface EventRegistration extends EventRegistrationDefinition {id:string;revision:number;history:EventRegistrationRevision[]}
export type EventManagementHead=EventHost|EventAuthority|EventRegistration;

const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)&&(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);
const keys=(value:Record<string,unknown>,allowed:readonly string[])=>Object.keys(value).every(key=>allowed.includes(key));
const text=(value:unknown,max=200,empty=false):value is string=>typeof value==='string'&&(empty||value.length>0)&&value.length<=max&&value.trim()===value&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const version=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>=1&&Number(value)<=EVENT_MAX_REVISIONS;
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const hash=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const canonical=(value:unknown):string=>JSON.stringify(value,(_key,item)=>object(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
function boundedHead(value:unknown){try{return new TextEncoder().encode(JSON.stringify(value)).byteLength<=EVENT_MAX_HEAD_BYTES;}catch{return false;}}
function capturedClub(value:Record<string,unknown>){return keys(value,['kind','clubId','clubVersion','name'])&&isClubKey(value.clubId)&&version(value.clubVersion)&&text(value.name);}

const hostKeys=['eventId','host','registrationOpen','guestRequests'] as const;
export function validateEventHostDefinition(value:unknown):string[] {
 if(!object(value))return ['An event host definition is required.'];
 const issues:string[]=[];
 if(!keys(value,hostKeys))issues.push('Event host definitions contain unsupported fields.');
 if(!isClubKey(value.eventId))issues.push('An event identity is required.');
 if(typeof value.registrationOpen!=='boolean')issues.push('Whether registration requests are open must be explicit.');
 if(value.guestRequests!==undefined&&(value.guestRequests!==true||value.registrationOpen!==true))issues.push('Open registration before allowing guest requests.');
 const host=value.host;
 if(!object(host)||!(host.kind==='unknown'&&keys(host,['kind'])||host.kind==='club'&&capturedClub(host)||host.kind==='independent'&&keys(host,['kind','name'])&&text(host.name)))issues.push('The host must be explicitly unknown, a captured club, or a named independent host.');
 return issues;
}
export function validateEventAuthorityDefinition(value:unknown):string[] {
 if(!object(value))return ['An event authority definition is required.'];
 const issues:string[]=[];
 if(!keys(value,['eventId','userId','actions','revoked','expiresAt','issuedSiteId','issuedGeneration']))issues.push('Event authority definitions contain unsupported fields.');
 if(!isClubKey(value.eventId)||!isClubKey(value.userId))issues.push('Event and account identities are required.');
 if(!Array.isArray(value.actions)||value.actions.length<1||value.actions.length>EVENT_ACTIONS.length||value.actions.some(action=>!EVENT_ACTIONS.includes(action))||new Set(value.actions).size!==value.actions.length)issues.push('Choose distinct supported event actions.');
 if(typeof value.revoked!=='boolean')issues.push('Authority revocation must be explicit.');
 if(value.expiresAt!==null&&!isClubTimestamp(value.expiresAt))issues.push('Authority expiry must be an explicit UTC timestamp or null.');
 if(!isClubKey(value.issuedSiteId)||!Number.isSafeInteger(value.issuedGeneration)||Number(value.issuedGeneration)<1)issues.push('The issuing site and generation must be explicit.');
 return issues;
}
export function validateEventRepresentation(value:unknown):string[] {
 if(!object(value)||!(value.kind==='unknown'&&keys(value,['kind'])||value.kind==='independent'&&keys(value,['kind'])||value.kind==='club'&&capturedClub(value)||value.kind==='external-club'&&keys(value,['kind','declaredName'])&&text(value.declaredName)))return ['Representation must be explicitly unknown, independent, a captured club, or a declared external club.'];
 return [];
}
export function validateEventRegistrationSetup(value:unknown):string[] {
 if(!object(value)||!keys(value,['name','archerNumber','division','distance','unit','face','shootingOrder'])||!text(value.name)||!text(value.archerNumber)||!text(value.division,200,true)||typeof value.distance!=='number'||!Number.isFinite(value.distance)||value.distance<0||value.distance>1000||value.unit!=='m'&&value.unit!=='yd'||!text(value.face)||typeof value.shootingOrder!=='boolean')return ['Registration setup requires a name, archer number, explicit division, distance from 0 to 1000, unit, face, and shooting-order declaration.'];
 return [];
}
export function validateEventRegistrationDefinition(value:unknown):string[] {
 if(!object(value))return ['An event registration definition is required.'];
 const issues:string[]=[];
 if(!keys(value,['eventId','entryId','personId','bow','state','hostRef','representation','representationSource','setup','decisionReason']))issues.push('Registration definitions contain unsupported fields.');
 if(!isClubKey(value.eventId)||!isClubKey(value.entryId)||!isClubKey(value.personId)||!text(value.bow))issues.push('Stable event, entry, person and declared bow identities are required.');
 if(!EVENT_REGISTRATION_STATES.includes(value.state as EventRegistrationState))issues.push('A supported explicit registration state is required.');
 const ref=value.hostRef;if(ref!==null&&(!object(ref)||!keys(ref,['id','version'])||!isClubKey(ref.id)||!version(ref.version)))issues.push('Captured hosting requires an exact host record and version, or explicit unknown null.');
 issues.push(...validateEventRepresentation(value.representation),...validateEventRegistrationSetup(value.setup));
 const source=value.representationSource;
 if(!object(source)||!(source.kind==='declared'&&keys(source,['kind'])||source.kind==='membership'&&keys(source,['kind','membershipId','membershipVersion','periodId','effectiveOn'])&&isClubKey(source.membershipId)&&version(source.membershipVersion)&&isClubKey(source.periodId)&&isClubDate(source.effectiveOn)))issues.push('Representation must explicitly declare its source or capture an exact dated membership revision.');
 if(object(source)&&source.kind==='membership'&&(!object(value.representation)||value.representation.kind!=='club'))issues.push('Membership provenance applies only to representation of that recorded club.');
 if(value.decisionReason!==null&&!text(value.decisionReason,2000))issues.push('A private decision reason must be canonical text of at most 2000 characters, or null.');
 return issues;
}

const authorityKeys=['eventId','userId','actions','revoked','expiresAt','issuedSiteId','issuedGeneration'] as const;
const registrationKeys=['eventId','entryId','personId','bow','state','hostRef','representation','representationSource','setup','decisionReason'] as const;
function validateHead(value:unknown,definitionKeys:readonly string[],scopeKeys:readonly string[],validateDefinition:(value:unknown)=>string[]):string[] {
 if(!object(value))return ['A versioned event record is required.'];
 if(!boundedHead(value))return ['The encoded event record exceeds 512 KiB or cannot be represented as JSON.'];
 const issues:string[]=[];
 if(!keys(value,['id','revision','history',...definitionKeys]))issues.push('The event record contains unsupported fields.');
 if(!isClubKey(value.id))issues.push('A stable record identity is required.');
 const current=Object.fromEntries(definitionKeys.map(key=>[key,value[key]]));issues.push(...validateDefinition(current));
 if(!version(value.revision))issues.push('Event revisions must be positive integers no greater than 200.');
 if(!Array.isArray(value.history)||!value.history.length||value.history.length>EVENT_MAX_REVISIONS)return [...issues,'A complete history of 1 to 200 revisions is required.'];
 if(value.revision!==value.history.length)issues.push('The current revision must match the complete retained history.');
 const ids=new Set<string>(),commands=new Set<string>();let previous:Record<string,unknown>|undefined,accepted:Record<string,unknown>|undefined;
 for(let index=0;index<value.history.length;index++){
  const revision=value.history[index];if(!object(revision)){issues.push('Every history revision must be an object.');continue;}
  if(!keys(revision,['id','version','previousId','at','actorId','actorName','reason','commandId','requestHash','definition']))issues.push('A revision contains unsupported fields.');
  if(!isClubKey(revision.id)||ids.has(String(revision.id)))issues.push('Revision identities must be stable and unique.');else ids.add(revision.id);
  if(revision.version!==index+1)issues.push('History versions must be consecutive from one.');
  if(index===0?revision.previousId!==undefined:revision.previousId!==previous?.id)issues.push('Each amendment must identify its exact preceding revision.');
  if(!isClubTimestamp(revision.at)||!isClubKey(revision.actorId)||!text(revision.actorName)||!text(revision.reason,2000)||!uuid(revision.commandId)||!hash(revision.requestHash))issues.push('Every revision needs a recorded UTC time, actor, reason, UUID command, and SHA256 request hash.');
  if(commands.has(String(revision.commandId)))issues.push('A command may appear only once in a record history.');else commands.add(String(revision.commandId));
  issues.push(...validateDefinition(revision.definition));
  const definition=revision.definition;
  if(object(definition)){
   if(scopeKeys.some(key=>definition[key]!==current[key]))issues.push('Event, entry, person, bow and account scope cannot change across revisions.');
   if(definitionKeys===registrationKeys){
    if(accepted&&definition.state!=='accepted'&&definition.state!=='withdrawn')issues.push('An accepted entry may only remain accepted or be explicitly withdrawn.');
    if(accepted&&['setup','hostRef','representation','representationSource'].some(key=>canonical(definition[key])!==canonical(accepted![key])))issues.push('Accepted setup, hosting and representation are captured permanently and cannot be rewritten.');
    if(!accepted&&definition.state==='accepted')accepted=definition;
   }
  }
  previous=revision;
 }
 if(canonical(previous?.definition)!==canonical(current))issues.push('The current definition must equal the latest retained revision.');
 return [...new Set(issues)];
}
export const validateEventHost=(value:unknown):string[]=>[...validateHead(value,hostKeys,['eventId'],validateEventHostDefinition),...(object(value)&&value.id!==value.eventId?['The host record identity must equal its event identity.']:[])];
export const validateEventAuthority=(value:unknown):string[]=>validateHead(value,authorityKeys,['eventId','userId'],validateEventAuthorityDefinition);
export const validateEventRegistration=(value:unknown):string[]=>validateHead(value,registrationKeys,['eventId','entryId','personId','bow'],validateEventRegistrationDefinition);
const kind=(value:EventManagementHead)=>'personId'in value?'registration':'userId'in value?'authority':'host';
export function validateEventAppend(previous:EventManagementHead,next:EventManagementHead):string[] {
 if(!object(previous)||!object(next))return ['Both previous and next event records are required.'];
 const validator=kind(previous)==='registration'?validateEventRegistration:kind(previous)==='authority'?validateEventAuthority:validateEventHost;
 const issues=[...validator(previous),...validator(next)];if(issues.length)return [...new Set(issues)];
 if(previous.id!==next.id||kind(previous)!==kind(next))issues.push('A revision cannot replace a record identity or kind.');
 if(previous.eventId!==next.eventId||'personId'in previous&&(!('personId'in next)||previous.personId!==next.personId||previous.entryId!==next.entryId||previous.bow!==next.bow)||'userId'in previous&&(!('userId'in next)||previous.userId!==next.userId))issues.push('A revision cannot move a record to another scope.');
 if(next.revision!==previous.revision+1||next.history.length!==previous.history.length+1)issues.push('Exactly one revision must be appended.');
 if(previous.history.some((revision,index)=>canonical(revision)!==canonical(next.history[index])))issues.push('Previously recorded history cannot be edited or erased.');
 return issues;
}
/** Does not grant task permissions, profile ownership, or access by hosting club.
 * Callers separately require current active membership, session, and event. */
export function activeEventAuthority(authority:EventAuthority,scope:{siteId:string;generation:number;eventId:string;userId:string;action:EventAction;at:string},activation:EventAuthorityActivation|undefined):boolean {
 return !!scope&&isClubKey(scope.siteId)&&Number.isSafeInteger(scope.generation)&&scope.generation>0&&isClubKey(scope.eventId)&&isClubKey(scope.userId)&&EVENT_ACTIONS.includes(scope.action)&&isClubTimestamp(scope.at)&&!validateEventAuthority(authority).length&&authority.issuedSiteId===scope.siteId&&authority.issuedGeneration===scope.generation&&!!activation&&activation.generation===scope.generation&&activation.authorityId===authority.id&&activation.authorityVersion===authority.revision&&authority.eventId===scope.eventId&&authority.userId===scope.userId&&!authority.revoked&&authority.actions.includes(scope.action)&&(authority.expiresAt===null||scope.at<authority.expiresAt);
}
/** Historical provenance uses the captured membership revision, not today's
 * corrected affiliation. Declared representation never requires membership. */
export function validateRegistrationMembershipProvenance(registration:EventRegistrationDefinition,memberships:readonly ClubMembership[]):string[] {
 const issues=validateEventRegistrationDefinition(registration);if(issues.length)return issues;
 if(registration.representationSource.kind==='declared')return [];
 if(!Array.isArray(memberships)||memberships.length>10000)return ['Membership evidence exceeds its supported bound.'];
 const source=registration.representationSource,matches:ClubMembership[]=memberships.filter(value=>value?.id===source.membershipId);
 if(matches.length!==1)return ['The captured membership identity is missing or ambiguous.'];
 const membership=matches[0];if(validateClubMembership(membership).length)return ['The captured membership history is invalid.'];
 const definition=membership.history.find(revision=>revision.version===source.membershipVersion)?.definition;
 if(!definition||registration.representation.kind!=='club'||definition.clubId!==registration.representation.clubId||definition.personId!==registration.personId)return ['Captured membership must identify this exact person, represented club, and existing revision.'];
 const period=definition.periods.find(value=>value.id===source.periodId);
 if(!period||source.effectiveOn<period.joinedOn||period.leftOn!==null&&source.effectiveOn>=period.leftOn)return ['The captured membership period does not cover the declared effective date.'];
 return [];
}
