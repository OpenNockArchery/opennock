import {HTTPException} from 'hono/http-exception';
import type {Club,ClubMembership} from '../domain/clubs';
import type {EventAuthority,EventHost,EventManagementHead,EventRegistration,EventRegistrationDefinition,EventRepresentation} from '../domain/event-management';
import {validateEventAppend,validateRegistrationMembershipProvenance} from '../domain/event-management';
import {clubMembershipSchema,clubSchema} from './clubs-schema';
import {eventAuthoritySchema,eventHostSchema,eventRegistrationSchema} from './event-management-schema';

interface HistoryRow {collection:string;entity_id:string;version:number;deleted:number;body:string}
interface CapturedEntry {id:string;eventId:string;archerId:string;bow:string;status:string;name:string;archerNumber:string;division:string;distance:number;unit?:string;face?:string;shootingOrder:boolean}
const fail=(message:string):never=>{throw new HTTPException(400,{message});};
const schemas={eventHosts:eventHostSchema,eventAuthorities:eventAuthoritySchema,eventRegistrations:eventRegistrationSchema};
const json=(value:unknown):string=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);

/** Validate references at their recorded journal position, not against only the
 * final archive heads. Private execution activations are never portable. Legacy
 * events/entries need no invented host or registration record. */
export function validateEventManagementHistory(journal:readonly HistoryRow[]):void {
 const heads=new Map<string,EventManagementHead>(),events=new Set<string>(),eventDates=new Map<string,string>(),people=new Set<string>(),accounts=new Set<string>(),clubs=new Map<string,Club>(),memberships=new Map<string,ClubMembership>(),entries=new Map<string,CapturedEntry>(),eventsWithEntries=new Set<string>();
 const eventHosts=new Map<string,EventHost>(),authorityScopes=new Map<string,string>(),registrationEntries=new Map<string,string>(),registrationScopes=new Map<string,string>(),registrations=new Map<string,EventRegistration>(),acceptedEntries=new Map<string,EventRegistrationDefinition>();
 const capturedClub=(capture:Extract<EventRepresentation,{kind:'club'}>)=>{
  const club=clubs.get(capture.clubId),definition=club?.history.find(revision=>revision.version===capture.clubVersion)?.definition;
  if(!definition||definition.name!==capture.name)fail('Event hosting or representation references a missing, future, or mismatched captured club revision.');
 };
 const linkedEntry=(registration:EventRegistrationDefinition):CapturedEntry=>{
  const entry=entries.get(registration.entryId);
  if(!entry||entry.eventId!==registration.eventId||entry.archerId!==registration.personId||entry.bow!==registration.bow)return fail('Accepted registration must retain its exact event, entry, person and bow linkage.');
  return entry;
 };
 for(const row of journal){
  let value:any;try{value=JSON.parse(row.body);}catch{fail('An event history record is invalid JSON.');}
  if(['events','people','identities','entries','clubs','clubMemberships'].includes(row.collection)){
   if(!value||typeof value.id!=='string'||value.id!==row.entity_id)fail('An event history reference has an invalid identity.');
   if(row.collection==='events'||row.collection==='people'||row.collection==='identities'){
    const set=row.collection==='events'?events:row.collection==='people'?people:accounts;if(row.deleted)set.delete(value.id);else set.add(value.id);
    if(row.collection==='events'){if(row.deleted)eventDates.delete(value.id);else eventDates.set(value.id,value.date);}
   }else if(row.collection==='entries'){
    const captured=acceptedEntries.get(value.id);
    if(captured&&(row.deleted||value.eventId!==captured.eventId||value.archerId!==captured.personId||value.bow!==captured.bow))fail('An accepted registration entry cannot be deleted or temporarily moved to another identity.');
    if(row.deleted)entries.delete(value.id);else{entries.set(value.id,value);eventsWithEntries.add(value.eventId);}
   }else if(row.collection==='clubs'){
    if(row.deleted)clubs.delete(value.id);else{const parsed=clubSchema.safeParse(value);if(!parsed.success)return fail('A referenced club history is invalid.');clubs.set(value.id,parsed.data);}
   }else{
    if(row.deleted)memberships.delete(value.id);else{const parsed=clubMembershipSchema.safeParse(value);if(!parsed.success)return fail('A referenced membership history is invalid.');memberships.set(value.id,parsed.data);}
   }
  }
  if(!Object.hasOwn(schemas,row.collection))continue;
  const parsed=schemas[row.collection as keyof typeof schemas].safeParse(value);
  if(row.deleted||!parsed.success)fail('Event management records retain complete valid history and cannot be deleted.');
  const head=parsed.data as EventManagementHead,key=JSON.stringify([row.collection,head.id]),previous=heads.get(key);
  if(head.id!==row.entity_id||head.revision!==row.version||row.version!==(previous?.revision??0)+1)fail('Event management identity or revision order is invalid.');
  if(previous&&validateEventAppend(previous,head).length)fail('Earlier event management history was changed or removed.');
  if(!previous&&head.history.length!==1)fail('The original event management definition is missing.');
  const revision=head.history.at(-1)!;
  if(!accounts.has(revision.actorId))fail('Event management history references a missing or future actor.');
  if(!events.has(head.eventId))fail('Event management history references a missing or future event.');
  if(row.collection==='eventHosts'){
   const host=head as EventHost,prior=eventHosts.get(host.eventId);
   if(prior&&prior.id!==host.id)fail('Two host identities claim the same event.');
   if(host.host.kind==='club')capturedClub(host.host);
   if(eventsWithEntries.has(host.eventId)&&(prior?json(prior.host)!==json(host.host):host.host.kind!=='unknown'))fail('Hosting already captured by event participation cannot be rewritten.');
   eventHosts.set(host.eventId,host);
  }else if(row.collection==='eventAuthorities'){
   const authority=head as EventAuthority;
   if(!accounts.has(authority.userId))fail('Event authority references a missing or future account.');
   const scope=JSON.stringify([authority.eventId,authority.userId]),other=authorityScopes.get(scope);if(other&&other!==authority.id)fail('Two authority identities claim the same event and account.');authorityScopes.set(scope,authority.id);
  }else{
   const registration=head as EventRegistration,definition=registration.history.at(-1)!.definition;
   if(!people.has(registration.personId))fail('Registration references a missing or future person.');
   const other=registrationEntries.get(registration.entryId);if(other&&other!==registration.id)fail('Two registrations reserve the same entry identity.');registrationEntries.set(registration.entryId,registration.id);
   const registrationScope=JSON.stringify([registration.eventId,registration.personId,registration.bow]),otherInScope=registrationScopes.get(registrationScope);
   if(otherInScope&&otherInScope!==registration.id)fail('Two registration identities claim the same event, person and bow.');registrationScopes.set(registrationScope,registration.id);
   if(registration.hostRef){const host=eventHosts.get(registration.eventId);if(!host||host.id!==registration.hostRef.id||!host.history.some(revision=>revision.version===registration.hostRef!.version))fail('Registration references a missing, future, or foreign host revision.');}
   if(registration.representation.kind==='club')capturedClub(registration.representation);
   const source=registration.representationSource,capturedMembership=source.kind==='membership'?memberships.get(source.membershipId):undefined;
   // A postponed event keeps the affiliation reviewed for its original date.
   if(source.kind==='membership'&&json(source)!==json(registrations.get(registration.id)?.representationSource)&&source.effectiveOn!==eventDates.get(registration.eventId))fail('Captured affiliation must describe the event date recorded at that time.');
   if(validateRegistrationMembershipProvenance(definition,capturedMembership?[capturedMembership]:[]).length)fail('Registration membership provenance does not match its exact historical affiliation.');
   const firstAccepted=registration.history.find(revision=>revision.definition.state==='accepted');
   if(firstAccepted){
    const entry=linkedEntry(registration);
    if(firstAccepted.version===registration.revision){
     if(!['accepted','dns','dnf','disqualified'].includes(entry.status)||Object.keys(registration.setup).some(key=>entry[key as keyof CapturedEntry]!==registration.setup[key as keyof typeof registration.setup]))fail('Initial acceptance must capture the matching nonwithdrawn entry setup and preserve its operational status already recorded in the journal.');
    }
    acceptedEntries.set(registration.entryId,firstAccepted.definition);
   }else if(entries.has(registration.entryId))fail('A registration that has never been accepted cannot claim an existing scoring entry.');
   registrations.set(registration.id,registration);
  }
  heads.set(key,head);
 }
 // Operational score status can later be DNS/DNF/disqualified, but registration
 // withdrawal must keep the entry and its identity rather than erase evidence.
 for(const registration of registrations.values()){
  if(!registration.history.some(revision=>revision.definition.state==='accepted'))continue;
  const entry=linkedEntry(registration);
  if(registration.state==='withdrawn'?entry.status!=='withdrawn':entry.status==='withdrawn')fail('The final registration and retained entry withdrawal states disagree.');
 }
}
