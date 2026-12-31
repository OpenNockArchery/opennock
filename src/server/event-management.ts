import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {Event,Entry,Person,Preset,Round,User} from '../domain/types';
import {bowChoices} from '../domain/bows';
import {ensureArcherProfile} from './archer-profiles';
import {roundsForEvent} from '../domain/rounds';
import {publicHold,type HoldNotice} from '../domain/event-hold';
import {isClubKey,isClubTimestamp,type Club,type ClubMembership} from '../domain/clubs';
import {EVENT_ACTIONS,validateEventAppend,validateRegistrationMembershipProvenance,type EventAction,type EventHost,type EventAuthority,type EventRegistration} from '../domain/event-management';
import {eventHostSchema,eventHostDefinitionSchema,eventAuthoritySchema,eventAuthorityDefinitionSchema,eventRegistrationSchema,eventRegistrationDefinitionSchema} from './event-management-schema';
import {schemas} from './validation';
import {assertCanDisableSelfScoring} from './self-scoring';
import {get,hash,now,site,type Aggregate,type Change,type Env,type Site} from './db';
import {accountUser,ownPerson,type AccountRow} from './auth';
import {hostedConfig} from './hosted-auth';
import {readJson} from './request';
import type {AppEnv} from './index';
import {settledRead,settledSave} from './settled-read';

/** Existing entries, scores and results are kept; only new places stop. */
export const CANCELLED_ENTRY='This event is cancelled, so no new entries can be added.';
const PAGE=25,EVENT_LIMIT=200,RECORD_LIMIT=2000;
const key=z.string().refine(isClubKey),integer=z.number().int().nonnegative().safe();
const envelope={commandId:z.uuid(),id:key,expectedGeneration:integer.refine(value=>value>0),expectedVersion:integer,reason:z.string().trim().min(1).max(2000)};
const personSchema=z.object({id:key,name:z.string().trim().min(1).max(200),bowTypes:z.array(z.string().trim().min(1).max(100)).min(1).max(20).refine(values=>new Set(values).size===values.length)}).strict();
const configurationDefinition=schemas.events.pick({allowSelfScoring:true,name:true,date:true,timezone:true,presetId:true,presetVersion:true,recordPolicy:true,checkIn:true}).strict();
export const eventConfigurationCommandSchema=z.object({...envelope,definition:configurationDefinition,host:eventHostDefinitionSchema.shape.host,registrationOpen:z.boolean().default(false),guestRequests:z.literal(true).optional()}).strict().refine(value=>!value.guestRequests||value.registrationOpen);
export const eventRegistrationCommandSchema=z.object({...envelope,definition:eventRegistrationDefinitionSchema,newPerson:personSchema.optional()}).strict();
export const eventAuthorityCommandSchema=z.object({...envelope,definition:z.object({eventId:key,userId:key,actions:z.array(z.enum(EVENT_ACTIONS)).min(1).max(EVENT_ACTIONS.length).refine(values=>new Set(values).size===values.length),revoked:z.boolean(),expiresAt:z.string().refine(isClubTimestamp).nullable()}).strict()}).strict();
type ConfigurationCommand=z.infer<typeof eventConfigurationCommandSchema>;
type RegistrationCommand=z.infer<typeof eventRegistrationCommandSchema>;
type AuthorityCommand=z.infer<typeof eventAuthorityCommandSchema>;
type Command=ConfigurationCommand|RegistrationCommand|AuthorityCommand;
export type EventManagementKind='configuration'|'registration'|'authority';
type Head=EventHost|EventAuthority|EventRegistration;
type HeadKind='host'|'registration'|'authority';
const collections={host:'eventHosts',registration:'eventRegistrations',authority:'eventAuthorities'} as const;
type Stored={id:string;version:number;body:string};
type SummaryStored=Stored&{historyCount:number;captureLocked:number};
type Summary<T extends Head>=Omit<T,'history'>&{historyCount:number};
type Context={state:Site;user:User;event:Aggregate<Event>|null;host:Aggregate<EventHost>|null;authority:Aggregate<EventAuthority>|null;actions:EventAction[];admin:boolean;guardian:boolean};
export interface EventManagementReceipt {siteId:string;generation:number;revision:number;eventId:string;recordId:string;commandId:string;kind:EventManagementKind;submitted:Command;record:Head|{event:ReturnType<typeof eventProjection>;host:EventHost};person?:Pick<Person,'id'|'name'|'bowTypes'>}
const sessionExpiry=`CASE WHEN typeof(s.expiresAt) IN ('integer','real') THEN s.expiresAt>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) WHEN typeof(s.expiresAt)='text' THEN julianday(s.expiresAt)>julianday('now') ELSE 0 END`;
function fail(message:string,status:400|401|403|409|413|503=400):never{throw new HTTPException(status,{message});}
function denied():never{return fail('Current permission is required for this event resource.',403);}
function conflict():never{return fail('The event, registration, or permissions changed. Reload and review before saving.',409);}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const result=schema.safeParse(input);if(!result.success)fail('Some event fields have an invalid format.');return result.data;}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const sid=(user:User)=>(user as User&{sessionId?:string}).sessionId;
const scope=(state:Site)=>({siteId:state.site_id,generation:state.generation,revision:state.revision});
const summary=<T extends Head>(head:T):Summary<T>&{captureLocked?:boolean}=>{const {history,...rest}=head;return {...rest,historyCount:history.length,...('state'in head?{captureLocked:(head as EventRegistration).history.some(row=>row.definition.state==='accepted')}: {})} as Summary<T>;};
function schemaFor(kind:HeadKind):z.ZodType<Head>{return kind==='host'?eventHostSchema:kind==='registration'?eventRegistrationSchema:eventAuthoritySchema;}
function decode<T extends Head>(row:Stored,kind:HeadKind):T{const head=parse(schemaFor(kind),JSON.parse(row.body));if(head.id!==row.id||head.revision!==row.version)fail('The event history cannot be read safely.',503);return head as T;}
function summarySelect(alias=''){const a=alias?alias+'.':'';return `${a}id,${a}version,json_remove(${a}body,'$.history') AS body,json_array_length(${a}body,'$.history') AS historyCount,EXISTS(SELECT 1 FROM json_each(${a}body,'$.history') WHERE json_extract(value,'$.definition.state')='accepted') AS captureLocked`;}
function decodeSummary<T extends Head>(row:SummaryStored,kind:HeadKind):Summary<T>&{captureLocked?:boolean}{
 const current=JSON.parse(row.body) as Record<string,unknown>,{id,revision,...definition}=current;
 if(id!==row.id||revision!==row.version||row.historyCount!==revision||!Number.isSafeInteger(revision)||row.version<1||row.version>200)fail('The event record cannot be read safely.',503);
 parse<unknown>(kind==='host'?eventHostDefinitionSchema:kind==='registration'?eventRegistrationDefinitionSchema:eventAuthorityDefinitionSchema,definition);
 return {...current,historyCount:row.historyCount,...(kind==='registration'?{captureLocked:!!row.captureLocked}:{})} as Summary<T>;
}
function eventProjection(event:Event,version:number){const {id,name,date,timezone,status,presetId,presetVersion,recordPolicy,checkIn,allowSelfScoring}=event;return {id,name,date,timezone,status,presetId,presetVersion,recordPolicy,...(allowSelfScoring!==undefined?{allowSelfScoring}:{}),...(checkIn?{checkIn}:{}),...publicHold(event),version};}
const cancelled=(event?:Event)=>event?.hold?.state==='cancelled';
function verifiedAccountClause(env:Env){return hostedConfig(env)?' AND u.emailVerified=1':'';}
function needs(ctx:Context,action:EventAction){if(!ctx.actions.includes(action))denied();}
async function principal(db:D1Database,user:User,required=false){
 const session=sid(user);if(required&&!session)fail('A current signed-in session is required.',401);
 const row=await db.prepare(`SELECT u.id,u.name,u.email,m.roles,${ownPerson} FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=? AND m.active=1${session?` AND EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=u.id AND ${sessionExpiry})`:''}`).bind(user.id,...(session?[session]:[])).first<AccountRow>();
 if(!row||row.roles!==JSON.stringify(user.roles))denied();return accountUser(row,session);
}
// Registering yourself does not give you the guardian directory for other events.
const ordinaryProfile=`(COALESCE(json_extract(p.body,'$.source'),'')<>'event-guest' OR EXISTS(
 SELECT 1 FROM aggregates membership WHERE membership.generation=p.generation AND membership.collection='clubMemberships'
 AND membership.deleted=0 AND json_extract(membership.body,'$.personId')=p.id))`;
const guardianClause=`EXISTS(SELECT 1 FROM json_each(p.body,'$.guardianIds') g WHERE g.value=?
 AND (COALESCE(json_extract(p.body,'$.source'),'')<>'event-guest' OR EXISTS(
 SELECT 1 FROM archer_profiles binding WHERE binding.generation=p.generation AND binding.person_id=p.id AND binding.user_id=g.value)))`;
async function linkedForRegistration(db:D1Database,state:Site,user:User,personId:string){
 return !!await db.prepare(`SELECT 1 FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.id=? AND p.deleted=0 AND ${ordinaryProfile} AND ${guardianClause}`)
  .bind(state.generation,personId,user.id).first();
}
const guestOpening=`EXISTS(SELECT 1 FROM aggregates h WHERE h.generation=e.generation AND h.collection='eventHosts'
 AND h.id=e.id AND h.deleted=0 AND json_extract(h.body,'$.registrationOpen')=1
 AND json_extract(h.body,'$.guestRequests')=1 AND json_extract(e.body,'$.status') IN ('draft','active'))`;
function allowsGuest(user:User,host?:EventHost,event?:Event){
 return user.roles.includes('participant')&&!!host?.registrationOpen&&!!host.guestRequests&&(event?.status==='draft'||event?.status==='active');
}
async function guestIdentity(env:Env,ctx:Context,create=false){
 if(create)await ensureArcherProfile(env.DB,ctx.state,ctx.user);
 // Only the account owner may claim its reserved ID. Never infer a link from a name or email.
 return env.DB.prepare(`SELECT a.person_id AS id, u.name FROM archer_profiles a
  JOIN "user" u ON a.user_id=u.id JOIN members m ON m.user_id=u.id AND m.active=1
  LEFT JOIN aggregates p ON a.generation=p.generation AND p.collection='people' AND p.id=a.person_id
  WHERE a.generation=? AND a.user_id=?${verifiedAccountClause(env)}
  AND (p.id IS NULL OR (p.deleted=0 AND json_extract(p.body,'$.source')='event-guest' AND ${guardianClause}))`)
  .bind(ctx.state.generation,ctx.user.id,ctx.user.id).first<{id:string;name:string}>();
}
async function guardianPerson(db:D1Database,state:Site,user:User,personId:string){return !!await db.prepare(`SELECT 1 AS ok FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0 AND p.id=? AND ${guardianClause}`).bind(state.generation,personId,user.id).first();}
async function context(db:D1Database,state:Site,user:User,eventId?:string,required=false):Promise<Context>{
 const current=await principal(db,user,required),admin=current.roles.includes('admin');
 if(!eventId)return {state,user:current,event:null,host:null,authority:null,actions:admin?[...EVENT_ACTIONS]:[],admin,guardian:false};
 const event=await get<Event>(db,state.generation,'events',eventId);if(!event)denied();
 const host=await get<EventHost>(db,state.generation,'eventHosts',eventId);if(host){parse(eventHostSchema,host.body);if(host.body.revision!==host.version||host.body.eventId!==eventId)fail('The event host cannot be read safely.',503);}
 if(admin)return {state,user:current,event,host,authority:null,actions:[...EVENT_ACTIONS],admin,guardian:false};
 const rows=await db.prepare(`SELECT a.id,a.version,a.body FROM aggregates a JOIN event_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version WHERE a.generation=? AND a.collection='eventAuthorities' AND a.deleted=0 AND a.event_id=? AND json_extract(a.body,'$.userId')=? LIMIT 2`).bind(state.generation,eventId,current.id).all<Stored>();
 let authority:Aggregate<EventAuthority>|null=null;
 if(rows.results.length>1)fail('The event authority cannot be read safely.',503);
 if(rows.results.length){const row=rows.results[0],body=decode<EventAuthority>(row,'authority');if(!body.revoked&&body.issuedSiteId===state.site_id&&body.issuedGeneration===state.generation&&(body.expiresAt===null||body.expiresAt>now()))authority={...row,body,generation:state.generation,collection:'eventAuthorities',deleted:0};}
 const guardian=!!await db.prepare(`SELECT 1 AS ok FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0 AND ${guardianClause} AND ((?=1 AND ${ordinaryProfile}) OR EXISTS(SELECT 1 FROM aggregates r WHERE r.generation=p.generation AND r.collection='eventRegistrations' AND r.deleted=0 AND r.event_id=? AND json_extract(r.body,'$.personId')=p.id)) LIMIT 1`).bind(state.generation,current.id,host?.body.registrationOpen?1:0,eventId).first();
 if(!authority&&!guardian&&!allowsGuest(current,host?.body,event.body))denied();return {state,user:current,event,host,authority,actions:authority?[...authority.body.actions]:[],admin,guardian};
}
async function stable(db:D1Database,ctx:Context){
 const unchanged=(value:Site)=>value.site_id===ctx.state.site_id&&value.generation===ctx.state.generation&&value.revision===ctx.state.revision;
 if(!unchanged(await site(db)))conflict();const fresh=await context(db,ctx.state,ctx.user,ctx.event?.id);
 if(fresh.event?.version!==ctx.event?.version||fresh.host?.version!==ctx.host?.version||fresh.authority?.version!==ctx.authority?.version||!same(fresh.actions,ctx.actions)||fresh.guardian!==ctx.guardian)conflict();
 if(!unchanged(await site(db)))conflict();if(fresh.authority?.body.expiresAt&&fresh.authority.body.expiresAt<=now())denied();
}
/** Navigation is a hint. Every read and command independently rechecks authority. */
export async function eventNavigation(db:D1Database,state:Site,user:User){
 const current=await principal(db,user),admin=current.roles.includes('admin');
 const rows=await db.prepare(`SELECT (?=1 AND ${guestOpening}) AS guests,e.id,e.version,json_extract(e.body,'$.name') AS name,json_extract(e.body,'$.date') AS date,json_extract(e.body,'$.status') AS status,json_extract(e.body,'$.hold') AS hold,
  (SELECT json_extract(a.body,'$.actions') FROM aggregates a JOIN event_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version WHERE a.generation=e.generation AND a.collection='eventAuthorities' AND a.deleted=0 AND a.event_id=e.id AND json_extract(a.body,'$.userId')=? AND json_extract(a.body,'$.revoked')=0 AND json_extract(a.body,'$.issuedSiteId')=? AND json_extract(a.body,'$.issuedGeneration')=? AND (json_extract(a.body,'$.expiresAt') IS NULL OR json_extract(a.body,'$.expiresAt')>?)) AS actions,
  EXISTS(SELECT 1 FROM aggregates h WHERE h.generation=e.generation AND h.collection='eventHosts' AND h.id=e.id AND h.deleted=0 AND json_extract(h.body,'$.registrationOpen')=1) AS open,
  EXISTS(SELECT 1 FROM aggregates p WHERE p.generation=e.generation AND p.collection='people' AND p.deleted=0 AND ${guardianClause} AND EXISTS(SELECT 1 FROM aggregates r WHERE r.generation=e.generation AND r.collection='eventRegistrations' AND r.deleted=0 AND r.event_id=e.id AND json_extract(r.body,'$.personId')=p.id)) AS own
  FROM aggregates e WHERE e.generation=? AND e.collection='events' AND e.deleted=0 AND (?=1 OR actions IS NOT NULL OR own=1 OR guests=1 OR (open=1 AND EXISTS(SELECT 1 FROM aggregates p WHERE p.generation=e.generation AND p.collection='people' AND p.deleted=0 AND ${guardianClause} AND ${ordinaryProfile}))) ORDER BY e.id LIMIT ?`).bind(current.roles.includes('participant')?1:0,current.id,state.site_id,state.generation,now(),current.id,state.generation,admin?1:0,current.id,EVENT_LIMIT+1).all<{id:string;version:number;name:string;date:string;status:Event['status'];hold:string|null;actions:string|null;open:number;own:number;guests:number}>();
 if(rows.results.length>EVENT_LIMIT)fail('This account exceeds the supported event navigation limit.',413);
 const children=!!await db.prepare(`SELECT 1 AS ok FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0 AND ${guardianClause} AND ${ordinaryProfile} LIMIT 1`).bind(state.generation,current.id).first();
 return rows.results.map(row=>({row,hold:row.hold?JSON.parse(row.hold) as HoldNotice:undefined})).map(({row,hold})=>({event:{id:row.id,name:row.name,date:row.date,status:row.status,...publicHold({hold}),version:row.version},actions:admin?[...EVENT_ACTIONS]:row.actions?parse(z.array(z.enum(EVENT_ACTIONS)).min(1).max(EVENT_ACTIONS.length),JSON.parse(row.actions)):[],canRequest:hold?.state!=='cancelled'&&(!!row.open&&children||!!row.guests&&!row.actions)}));
}
export async function hasEventAccess(db:D1Database,state:Site,user:User){
 const current=await principal(db,user);if(current.roles.includes('admin'))return true;
 if(current.roles.includes('participant')&&await db.prepare(`SELECT 1 FROM aggregates e WHERE e.generation=? AND e.collection='events' AND e.deleted=0 AND ${guestOpening} LIMIT 1`).bind(state.generation).first())return true;
 if(await db.prepare(`SELECT 1 AS ok FROM aggregates a JOIN event_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version JOIN aggregates e ON e.generation=a.generation AND e.collection='events' AND e.id=a.event_id AND e.deleted=0 WHERE a.generation=? AND a.collection='eventAuthorities' AND a.deleted=0 AND json_extract(a.body,'$.userId')=? AND json_extract(a.body,'$.revoked')=0 AND json_extract(a.body,'$.issuedSiteId')=? AND json_extract(a.body,'$.issuedGeneration')=? AND (json_extract(a.body,'$.expiresAt') IS NULL OR json_extract(a.body,'$.expiresAt')>?) LIMIT 1`).bind(state.generation,current.id,state.site_id,state.generation,now()).first())return true;
 return !!await db.prepare(`SELECT 1 AS ok FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0 AND ${guardianClause} AND ((${ordinaryProfile} AND EXISTS(SELECT 1 FROM aggregates h WHERE h.generation=p.generation AND h.collection='eventHosts' AND h.deleted=0 AND json_extract(h.body,'$.registrationOpen')=1)) OR EXISTS(SELECT 1 FROM aggregates r WHERE r.generation=p.generation AND r.collection='eventRegistrations' AND r.deleted=0 AND json_extract(r.body,'$.personId')=p.id)) LIMIT 1`).bind(state.generation,current.id).first();
}
export async function listManagedEvents(env:Env,user:User){const state=await site(env.DB),ctx=await context(env.DB,state,user),events=await eventNavigation(env.DB,state,user);await stable(env.DB,ctx);return {...scope(state),canCreate:ctx.admin,events};}
async function options(env:Env,state:Site,clubsAllowed:boolean,preset?:{presetId:string;presetVersion:number}){
 const clubs=clubsAllowed?(await env.DB.prepare(`SELECT id,json_extract(body,'$.name') AS name,version AS revision FROM aggregates WHERE generation=? AND collection='clubs' AND deleted=0 AND json_extract(body,'$.active')=1 ORDER BY id LIMIT 201`).bind(state.generation).all<{id:string;name:string;revision:number}>()).results:[];
 const presets=(await env.DB.prepare(`SELECT json_extract(body,'$.id') AS id,json_extract(body,'$.name') AS name,json_extract(body,'$.version') AS version,json_extract(body,'$.recordPolicy') AS recordPolicy,json_extract(body,'$.distance') AS distance,json_extract(body,'$.unit') AS unit,json_extract(body,'$.face') AS face FROM aggregates WHERE generation=? AND collection='presets' AND deleted=0${preset?' AND id=?':''} ORDER BY id LIMIT 201`).bind(state.generation,...(preset?[`${preset.presetId}@${preset.presetVersion}`]:[])).all<Pick<Preset,'id'|'name'|'version'|'recordPolicy'|'distance'|'unit'|'face'>>()).results;
 if(clubs.length>200||presets.length>200)fail('Event choices exceed their supported limit.',413);return {clubs,presets};
}
export async function eventManagementOptions(env:Env,user:User){const state=await site(env.DB),ctx=await context(env.DB,state,user);if(!ctx.admin)denied();const result=await options(env,state,true);await stable(env.DB,ctx);return {...scope(state),canCreate:true,...result};}
const page=<T extends {id:string}>(rows:T[])=>({rows:rows.slice(0,PAGE),next:rows.length>PAGE?rows[PAGE-1].id:null});
async function registrationAllowed(env:Env,ctx:Context,record:Pick<EventRegistration,'personId'>){if(ctx.actions.includes('register'))return;if(!await guardianPerson(env.DB,ctx.state,ctx.user,record.personId))denied();}

export async function readManagedEvent(env:Env,user:User,eventId:string,input:unknown={}){
 const query=parse(z.object({registrationsAfter:key.optional(),accessAfter:key.optional(),peopleAfter:key.optional(),accountsAfter:key.optional()}).strict(),input),state=await site(env.DB),ctx=await context(env.DB,state,user,eventId),roster=ctx.actions.includes('register'),access=ctx.actions.includes('manage-access');
 const registrations=page((await env.DB.prepare(`SELECT ${summarySelect('r')} FROM aggregates r WHERE r.generation=? AND r.collection='eventRegistrations' AND r.deleted=0 AND r.event_id=? AND r.id>?${roster?'':` AND EXISTS(SELECT 1 FROM aggregates p WHERE p.generation=r.generation AND p.collection='people' AND p.deleted=0 AND p.id=json_extract(r.body,'$.personId') AND ${guardianClause})`} ORDER BY r.id LIMIT ?`).bind(state.generation,eventId,query.registrationsAfter??'',...(roster?[]:[user.id]),PAGE+1).all<SummaryStored>()).results.map(row=>decodeSummary<EventRegistration>(row,'registration')));
 const authorities=access?page((await env.DB.prepare(`SELECT ${summarySelect()} FROM aggregates WHERE generation=? AND collection='eventAuthorities' AND deleted=0 AND event_id=? AND id>? ORDER BY id LIMIT ?`).bind(state.generation,eventId,query.accessAfter??'',PAGE+1).all<SummaryStored>()).results.map(row=>decodeSummary<EventAuthority>(row,'authority'))):{rows:[],next:null};
 const people=page((await env.DB.prepare(`SELECT p.id,json_extract(p.body,'$.name') AS name,json_extract(p.body,'$.bowTypes') AS bowTypes FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0 AND p.id>? AND (${ctx.admin?'1':roster?`EXISTS(SELECT 1 FROM aggregates e WHERE e.generation=p.generation AND e.deleted=0 AND e.event_id=? AND ((e.collection='entries' AND json_extract(e.body,'$.archerId')=p.id) OR (e.collection='eventRegistrations' AND json_extract(e.body,'$.personId')=p.id))) OR ${guardianClause}`:guardianClause}) ORDER BY p.id LIMIT ?`).bind(state.generation,query.peopleAfter??'',...(ctx.admin?[]:roster?[eventId,user.id]:[user.id]),PAGE+1).all<{id:string;name:string;bowTypes:string}>()).results.map(row=>({...row,bowTypes:JSON.parse(row.bowTypes) as string[]})));
 const missingPeople=registrations.rows.map(row=>row.personId).filter(id=>!people.rows.some(person=>person.id===id));
 const names=missingPeople.length?(await env.DB.prepare(`SELECT id,json_extract(body,'$.name') AS name,json_extract(body,'$.bowTypes') AS bowTypes FROM aggregates WHERE generation=? AND collection='people' AND deleted=0 AND id IN (SELECT value FROM json_each(?)) ORDER BY id`).bind(state.generation,JSON.stringify(missingPeople)).all<{id:string;name:string;bowTypes:string}>()).results.map(row=>({...row,bowTypes:JSON.parse(row.bowTypes) as string[]})):[];
 const accountQuery=ctx.admin?`SELECT u.id,u.name FROM "user" u JOIN members m ON m.user_id=u.id WHERE m.active=1${verifiedAccountClause(env)} AND u.id>? ORDER BY u.id LIMIT ?`:`SELECT u.id,u.name FROM aggregates a JOIN "user" u ON u.id=json_extract(a.body,'$.userId') WHERE a.generation=? AND a.collection='eventAuthorities' AND a.deleted=0 AND a.event_id=? AND u.id>? ORDER BY u.id LIMIT ?`;
 const accounts=access?page((await env.DB.prepare(accountQuery).bind(...(ctx.admin?[]:[state.generation,eventId]),query.accountsAfter??'',PAGE+1).all<{id:string;name:string}>()).results):{rows:[],next:null};
 const missingAccounts=authorities.rows.map(row=>row.userId).filter(id=>!accounts.rows.some(account=>account.id===id)),holders=missingAccounts.length?(await env.DB.prepare(`SELECT id,name FROM "user" WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`).bind(JSON.stringify(missingAccounts)).all<{id:string;name:string}>()).results:[];
 const choices=await options(env,state,ctx.admin,ctx.actions.includes('configure')?undefined:ctx.event!.body),event=ctx.event!.body;
 const closed=cancelled(event),guestProfile=!closed&&!ctx.actions.length&&allowsGuest(ctx.user,ctx.host?.body,event)?await guestIdentity(env,ctx,true):null;
 const canRequest=!!guestProfile||!closed&&!!ctx.host?.body.registrationOpen&&!!await env.DB.prepare(`SELECT 1 AS ok FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0 AND ${guardianClause} AND ${ordinaryProfile} LIMIT 1`).bind(state.generation,user.id).first();
 const hostLocked=await hostIsLocked(env,state,eventId);await stable(env.DB,ctx);return {...scope(state),eventId,event:eventProjection(event,ctx.event!.version),host:ctx.host?summary(ctx.host.body):null,hostLocked,canChangeHost:ctx.admin&&!hostLocked,actions:ctx.actions,registrations:registrations.rows,authorities:authorities.rows,people:[...people.rows,...names],accounts:[...accounts.rows,...holders],...choices,canCreatePerson:roster&&!closed,canAddAccount:ctx.admin,canRequest,...(guestProfile?{guestProfile}:{}),allowedRegistrationStates:(roster?['requested','accepted','waitlisted','declined','withdrawn']:['requested','withdrawn']).filter(state=>!closed||!['requested','accepted'].includes(state)),audienceIdentity:{participantLive:event.participantLive,spectatorLive:event.spectatorLive,venueLive:event.venueLive,spectatorIdentity:event.spectatorIdentity,venueIdentity:event.venueIdentity,spectatorSharing:event.audience?.spectatorSharing??true,venueSharing:event.audience?.venueSharing??true},registrationsNext:registrations.next,accessNext:authorities.next,peopleNext:people.next,accountsNext:accounts.next};
}
export async function readEventRelationship(env:Env,user:User,eventId:string,input:unknown){
 const query=parse(z.object({kind:z.enum(['registration','authority']),targetId:key,bow:z.string().trim().min(1).max(200).optional()}).strict(),input),state=await site(env.DB),ctx=await context(env.DB,state,user,eventId);
 if(query.kind==='authority')needs(ctx,'manage-access');else if(!query.bow)fail('Choose the entry bow.');
 const row=await env.DB.prepare(`SELECT ${summarySelect()} FROM aggregates WHERE generation=? AND collection=? AND deleted=0 AND event_id=? AND json_extract(body,'$.${query.kind==='authority'?'userId':'personId'}')=?${query.kind==='registration'?` AND json_extract(body,'$.bow')=?`:''} LIMIT 1`).bind(state.generation,collections[query.kind],eventId,query.targetId,...(query.kind==='registration'?[query.bow!]:[])).first<SummaryStored>();
 if(query.kind==='registration'){
  if(row)await registrationAllowed(env,ctx,decodeSummary<EventRegistration>(row,'registration'));
  else if(!ctx.admin&&!await guardianPerson(env.DB,state,user,query.targetId)&&(!ctx.actions.includes('register')||!await permittedEventPerson(env,ctx,query.targetId)))denied();
  if(!await get(env.DB,state.generation,'people',query.targetId))denied();
 }else if(!row){if(!ctx.admin||!await env.DB.prepare(`SELECT 1 AS ok FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=? AND m.active=1${verifiedAccountClause(env)}`).bind(query.targetId).first())denied();}
 const person=query.kind==='registration'?await env.DB.prepare(`SELECT id,json_extract(body,'$.name') AS name,json_extract(body,'$.bowTypes') AS bowTypes FROM aggregates WHERE generation=? AND collection='people' AND deleted=0 AND id=?`).bind(state.generation,query.targetId).first<{id:string;name:string;bowTypes:string}>():null;
 if(query.kind==='registration'&&!person)denied();await stable(env.DB,ctx);return {...scope(state),eventId,kind:query.kind,targetId:query.targetId,...(query.kind==='registration'?{bow:query.bow,person:{...person!,bowTypes:JSON.parse(person!.bowTypes) as string[]}}:{}),record:row?decodeSummary(row,query.kind):null};
}
export async function readEventManagementHistory(env:Env,user:User,eventId:string,input:unknown){
 const query=parse(z.object({kind:z.enum(['host','registration','authority']),id:key,before:z.coerce.number().int().positive().max(201).optional()}).strict(),input),state=await site(env.DB),ctx=await context(env.DB,state,user,eventId);
 if(query.kind==='authority')needs(ctx,'manage-access');if(query.kind==='host'&&!ctx.actions.length)denied();
 const row=await get<Head>(env.DB,state.generation,collections[query.kind],query.id);if(!row||row.body.eventId!==eventId)denied();const record=parse(schemaFor(query.kind),row.body);
 if(query.kind==='registration')await registrationAllowed(env,ctx,record as EventRegistration);
 const history=[...record.history].reverse().filter(revision=>!query.before||revision.version<query.before),result=history.slice(0,PAGE);await stable(env.DB,ctx);
 return {...scope(state),eventId,kind:query.kind,recordId:query.id,recordVersion:record.revision,history:result,nextBefore:history.length>PAGE?result.at(-1)!.version:null};
}
async function permittedEventPerson(env:Env,ctx:Context,personId:string){
 if(ctx.admin)return !!await get(env.DB,ctx.state.generation,'people',personId);
 return !!await env.DB.prepare(`SELECT 1 AS ok FROM aggregates WHERE generation=? AND deleted=0 AND event_id=? AND ((collection='entries' AND json_extract(body,'$.archerId')=?) OR (collection='eventRegistrations' AND json_extract(body,'$.personId')=?)) LIMIT 1`).bind(ctx.state.generation,ctx.event!.id,personId,personId).first()||await guardianPerson(env.DB,ctx.state,ctx.user,personId);
}

function append<T extends Head>(kind:HeadKind,id:string,definition:unknown,before:Aggregate<T>|null,ctx:Context,value:Command,fingerprint:string):T{
 const version=(before?.version??0)+1,history=before?.body.history??[],record=parse(schemaFor(kind),{id,...definition as object,revision:version,history:[...history,{id:value.commandId,version,...(history.length?{previousId:history.at(-1)!.id}:{}),at:now(),actorId:ctx.user.id,actorName:ctx.user.name,reason:value.reason,commandId:value.commandId,requestHash:fingerprint,definition}]});
 if(before&&validateEventAppend(before.body,record).length)fail('Retained history or immutable event scope cannot be changed.');return record as T;
}
async function authorizeCommand(env:Env,ctx:Context,kind:EventManagementKind,value:Command){
 if(kind==='configuration'){needs(ctx,'configure');if(!ctx.event&&!ctx.admin)denied();}
 else if(kind==='authority')needs(ctx,'manage-access');
 else {
  const {newPerson,definition}=value as RegistrationCommand;
  // The initial request precedes the guardian relationship. A replay after
  // requests close can only use the retained, still-authorized relationship.
  if(newPerson&&!ctx.actions.length&&allowsGuest(ctx.user,ctx.host?.body,ctx.event?.body)){
   const own=await guestIdentity(env,ctx);
   if(!own||own.id!==definition.personId||newPerson.id!==own.id)denied();
   return;
  }
  await registrationAllowed(env,ctx,definition);
 }
}
async function replay(env:Env,ctx:Context,kind:EventManagementKind,value:Command,fingerprint:string,checkCurrent=true):Promise<EventManagementReceipt|null>{
 if(checkCurrent)await authorizeCommand(env,ctx,kind,value);
 const row=await env.DB.prepare(`SELECT seq,body,mutation_id FROM journal WHERE generation=? AND collection='_commits' AND entity_id=? ORDER BY seq DESC LIMIT 1`).bind(ctx.state.generation,value.commandId).first<{seq:number;body:string;mutation_id:string}>();if(!row)return null;
 const stored=JSON.parse(row.body) as {actorId:string;eventCommand?:{kind:EventManagementKind;eventId:string;id:string;requestHash:string;submitted:Command}},eventId=ctx.event?.id??value.id,marker=stored.eventCommand;
 if(stored.actorId!==ctx.user.id||!marker||marker.kind!==kind||marker.eventId!==eventId||marker.id!==value.id||marker.requestHash!==fingerprint||!same(marker.submitted,value))fail('This command already identifies different content.',409);
 const original=await env.DB.prepare(`SELECT collection,body,version FROM journal WHERE generation=? AND mutation_id=? AND collection IN ('events','eventHosts','eventRegistrations','eventAuthorities','people')`).bind(ctx.state.generation,row.mutation_id).all<{collection:string;body:string;version:number}>();
 let record:EventManagementReceipt['record'];
 if(kind==='configuration'){const e=original.results.find(item=>item.collection==='events'),h=original.results.find(item=>item.collection==='eventHosts');if(!e||!h)fail('The original event receipt is unavailable.',503);record={event:eventProjection(parse(schemas.events,JSON.parse(e.body)) as Event,e.version),host:parse(eventHostSchema,JSON.parse(h.body))};}
 else{const target=original.results.find(item=>item.collection===collections[kind]);if(!target)fail('The original event receipt is unavailable.',503);record=parse(schemaFor(kind),JSON.parse(target.body));}
 if(checkCurrent)await stable(env.DB,ctx);
 return {...scope(ctx.state),revision:row.seq,eventId,recordId:value.id,commandId:value.commandId,kind,submitted:marker.submitted,record,...('newPerson'in value&&value.newPerson?{person:value.newPerson}:{})};
}
/** Expiry and activation are transaction predicates, independent of the site watermark. */
async function commitEvent(env:Env,ctx:Context,kind:EventManagementKind,value:Command,fingerprint:string,changes:Change[],target?:{id:string;active:boolean}){
 const {state,user}=ctx,eventId=ctx.event?.id??value.id,at=now(),marker=crypto.randomUUID();
 const conditions=[`EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND revision=?)`,`EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=?)`,`EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`,`NOT EXISTS(SELECT 1 FROM journal WHERE generation=? AND collection='_commits' AND entity_id=?)`,`NOT EXISTS(SELECT 1 FROM json_each(?) e WHERE COALESCE((SELECT version FROM aggregates WHERE generation=? AND collection=json_extract(e.value,'$.collection') AND id=json_extract(e.value,'$.id')),0)<>json_extract(e.value,'$.version'))`];
 const bindings:(string|number)[]=[state.site_id,state.generation,state.revision,user.id,JSON.stringify(user.roles),sid(user)!,user.id,state.generation,value.commandId,JSON.stringify(changes.map(change=>({collection:change.collection,id:change.id,version:change.before?.version??0}))),state.generation];
 if(ctx.event){conditions.push(`EXISTS(SELECT 1 FROM aggregates WHERE generation=? AND collection='events' AND id=? AND version=? AND deleted=0)`);bindings.push(state.generation,eventId,ctx.event.version);}
 if(ctx.authority){conditions.push(`EXISTS(SELECT 1 FROM aggregates a JOIN event_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version WHERE a.generation=? AND a.collection='eventAuthorities' AND a.id=? AND a.version=? AND a.deleted=0 AND json_extract(a.body,'$.revoked')=0 AND json_extract(a.body,'$.issuedSiteId')=? AND json_extract(a.body,'$.issuedGeneration')=? AND (json_extract(a.body,'$.expiresAt') IS NULL OR json_extract(a.body,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);bindings.push(state.generation,ctx.authority.id,ctx.authority.version,state.site_id,state.generation);}
 if(kind==='registration'){
  const {definition,newPerson}=value as RegistrationCommand;
  if(!ctx.actions.includes('register')){
   if(newPerson){
    // Profile reservations live outside the journal. Recheck the binding at the write.
    conditions.push(`EXISTS(SELECT 1 FROM archer_profiles a JOIN "user" u ON u.id=a.user_id
     WHERE a.generation=? AND a.user_id=? AND a.person_id=? AND u.name=?${verifiedAccountClause(env)})`);
    bindings.push(state.generation,user.id,newPerson.id,newPerson.name);
   }else{
    conditions.push(`EXISTS(SELECT 1 FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0 AND p.id=? AND ${guardianClause})`);
    bindings.push(state.generation,definition.personId,user.id);
   }
  }else if(newPerson){
   conditions.push('NOT EXISTS(SELECT 1 FROM archer_profiles WHERE generation=? AND person_id=?)');
   bindings.push(state.generation,newPerson.id);
  }
 }
 if(target){conditions.push(`EXISTS(SELECT 1 FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=?${target.active?' AND m.active=1'+verifiedAccountClause(env):''})`);bindings.push(target.id);}
 const statements=[env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE ${conditions.join(' AND ')}`).bind(marker,state.generation,user.id,at,...bindings)];
 for(const change of changes){const body=JSON.stringify(change.body),object=change.body as {eventId?:string;entryId?:string;keeperId?:string},version=(change.before?.version??0)+1;
  statements.push(env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted) SELECT ?,?,?,?,?,?,?,?,0 WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?) ON CONFLICT(generation,collection,id) DO UPDATE SET version=excluded.version,event_id=excluded.event_id,entry_id=excluded.entry_id,keeper_id=excluded.keeper_id,body=excluded.body,deleted=0`).bind(state.generation,change.collection,change.id,version,object.eventId??null,object.entryId??null,object.keeperId??null,body,marker));
  statements.push(env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,?,?,?,?,0,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,state.generation,change.collection,change.id,version,body,at,marker));
 }
 if(kind==='authority'){const authority=changes.find(change=>change.collection==='eventAuthorities')!;statements.push(env.DB.prepare(`INSERT INTO event_authority_activations(generation,authority_id,authority_version) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?) ON CONFLICT(generation,authority_id) DO UPDATE SET authority_version=excluded.authority_version`).bind(state.generation,value.id,(authority.before?.version??0)+1,marker));}
 const changed=changes.find(change=>change.collection===(kind==='configuration'?'eventHosts':collections[kind]))!;
 statements.push(env.DB.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,before_json,after_json,reason) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(crypto.randomUUID(),marker,state.generation,`event-${kind}-saved`,user.id,at,changed.before?JSON.stringify(changed.before.body):null,JSON.stringify(changed.body),value.reason,marker));
 statements.push(env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'_commits',?,1,?,0,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,state.generation,value.commandId,JSON.stringify({actorId:user.id,kind:`event-${kind}-saved`,eventCommand:{kind,eventId,id:value.id,requestHash:fingerprint,submitted:value}}),at,marker));
 statements.push(env.DB.prepare('UPDATE site SET revision=(SELECT MAX(seq) FROM journal) WHERE id=1 AND EXISTS(SELECT 1 FROM mutations WHERE id=?)').bind(marker));
 const results=await env.DB.batch(statements);if(results.length!==statements.length||results.some(result=>(result as {success?:boolean}).success===false))fail('The event change could not be confirmed. Retry the same command.',503);return (results[0].meta.changes??0)>0;
}

async function hostIsLocked(env:Env,state:Site,eventId:string){return !!await env.DB.prepare(`SELECT 1 AS ok FROM aggregates a WHERE a.generation=? AND a.deleted=0 AND a.event_id=? AND (
 a.collection IN ('entries','scores','laneVisits')
 OR (a.collection='grants' AND (json_extract(a.body,'$.actions') IS NULL OR EXISTS(SELECT 1 FROM json_each(a.body,'$.actions') WHERE value IN ('score','correct'))))
 OR (a.collection='rounds' AND (json_extract(a.body,'$.sealedAt') IS NOT NULL OR json_extract(a.body,'$.status')<>'draft'))
 OR (a.collection='eventRegistrations' AND EXISTS(SELECT 1 FROM json_each(a.body,'$.history') WHERE json_extract(value,'$.definition.state')='accepted'))
 ) LIMIT 1`).bind(state.generation,eventId).first();}
/** However an event is edited, its day is settled once entries or scoring depend on it. Postpone is the reviewed way to move it. */
export async function checkEventDate(env:Env,state:Site,before:Event,next:{date:string;timezone:string}){
 if(before.hold?.state==='postponed'&&next.date!==before.date)fail('This event is postponed. Set its new date with Postpone.',409);
 if((next.date!==before.date||next.timezone!==before.timezone)&&await hostIsLocked(env,state,before.id))fail('Entries are already accepted, so the date and time zone are fixed here. To move the event, postpone it and choose the new date.',409);
}
async function validateClubCapture(env:Env,state:Site,value:{kind:string;clubId?:string;clubVersion?:number;name?:string}){
 if(value.kind!=='club')return;const club=await get<Club>(env.DB,state.generation,'clubs',value.clubId!);if(!club||!club.body.active||club.version!==value.clubVersion||club.body.name!==value.name)conflict();
}
async function configurationChanges(env:Env,ctx:Context,value:ConfigurationCommand,fingerprint:string){
 const {state}=ctx,before=ctx.event,host=ctx.host;
 if(before)await checkEventDate(env,state,before.body,value.definition);
 if(!before&&value.host.kind==='unknown')fail('Choose the event host explicitly.');
 if(!ctx.admin&&!same(value.host,host?.body.host))denied();
 if(await hostIsLocked(env,state,value.id)&&!same(value.host,host?.body.host??{kind:'unknown'}))fail('The accepted or prepared event retains its captured host.',409);
 if(!host||!same(value.host,host.body.host))await validateClubCapture(env,state,value.host);try{new Intl.DateTimeFormat('en',{timeZone:value.definition.timezone});}catch{fail('Choose a valid event timezone.');}
 const preset=await get<Preset>(env.DB,state.generation,'presets',`${value.definition.presetId}@${value.definition.presetVersion}`);if(!preset)fail('Choose an existing pinned rule version.');
 // The configuration receipt must describe exactly the policy the organizer reviewed.
 if(before?.body.allowSelfScoring!==undefined&&value.definition.allowSelfScoring===undefined)fail('Reopen Event details to review self-scoring.',409);
 if(before?.body.allowSelfScoring&&!value.definition.allowSelfScoring)await assertCanDisableSelfScoring(env.DB,state,value.id);
 if(before&&['published','closed'].includes(before.body.status)&&!same({...value.definition,allowSelfScoring:value.definition.allowSelfScoring??false,checkIn:value.definition.checkIn??null},{allowSelfScoring:before.body.allowSelfScoring??false,name:before.body.name,date:before.body.date,timezone:before.body.timezone,presetId:before.body.presetId,presetVersion:before.body.presetVersion,recordPolicy:before.body.recordPolicy,checkIn:before.body.checkIn??null}))fail('This event is locked. Keep its received context and use the authorized review workflow.',409);
 const rulesChanged=!!before&&(value.definition.presetId!==before.body.presetId||value.definition.presetVersion!==before.body.presetVersion||value.definition.recordPolicy!==before.body.recordPolicy);
 if(rulesChanged&&await hostIsLocked(env,state,value.id))fail('Accepted or prepared rules are pinned. Use a new round or a reasoned ruling.',409);
 if(!before){const count=await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='events' AND deleted=0 LIMIT ?`).bind(state.generation,EVENT_LIMIT).all();if(count.results.length>=EVENT_LIMIT)fail('This workspace has reached its supported event limit.',413);}
 const event:Event=before?{...before.body,...value.definition}:{id:value.id,...value.definition,status:'draft',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',publicToken:crypto.randomUUID(),venueToken:crypto.randomUUID(),audience:{spectatorSharing:false,venueSharing:false,participantPublished:false,spectatorPublished:false,venuePublished:false,pageSize:10,dwellSeconds:15,reducedMotion:false}};
 if(value.definition.checkIn===undefined)delete event.checkIn;
 const definition={eventId:value.id,host:value.host,registrationOpen:value.registrationOpen,...(value.guestRequests?{guestRequests:true as const}:{})},record=append<EventHost>('host',value.id,definition,host,ctx,value,fingerprint);
 const changes:Change[]=[{collection:'events',id:event.id,before,body:event},{collection:'eventHosts',id:value.id,before:host,body:record}];
 const stored=await get<Round>(env.DB,state.generation,'rounds',event.id);
 if(!before){if(stored)conflict();const round=roundsForEvent({},event)[0];round.status='draft';round.policyDeclarations[0]={...round.policyDeclarations[0],actorId:ctx.user.id,effectiveAt:now()};changes.push({collection:'rounds',id:round.id,before:null,body:round});}
 else if(rulesChanged){if(stored&&stored.body.status!=='draft')conflict();const round=stored?.body??roundsForEvent({},before.body)[0];if(round.sealedAt)conflict();changes.push({collection:'rounds',id:round.id,before:stored,body:{...round,presetId:event.presetId,presetVersion:event.presetVersion,policyDeclarations:[...round.policyDeclarations,{id:value.commandId,policy:event.recordPolicy,kind:'override',effectiveAt:now(),actorId:ctx.user.id,scope:'whole-round',reason:value.reason}]}});}
 return {changes};
}
async function authorityChanges(env:Env,ctx:Context,value:AuthorityCommand,fingerprint:string,before:Aggregate<EventAuthority>|null){
 const {state}=ctx,definition=value.definition,existing=await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='eventAuthorities' AND deleted=0 AND event_id=? AND json_extract(body,'$.userId')=? LIMIT 1`).bind(state.generation,definition.eventId,definition.userId).first<{id:string}>();
 if(existing&&existing.id!==value.id)fail('This event and account already have an organizer record.',409);
 if(!before){const count=await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='eventAuthorities' AND deleted=0 AND event_id=? LIMIT ?`).bind(state.generation,definition.eventId,RECORD_LIMIT).all();if(count.results.length>=RECORD_LIMIT)fail('This event has reached its supported organizer record limit.',413);}
 if(before&&(before.body.eventId!==definition.eventId||before.body.userId!==definition.userId))denied();
 if(!ctx.admin){
  if(!before||before.body.revoked&&!definition.revoked||definition.actions.some(action=>!before.body.actions.includes(action))||!definition.revoked&&definition.actions.some(action=>!ctx.actions.includes(action)))denied();
  if([before.body.expiresAt,ctx.authority!.body.expiresAt].some(expiry=>expiry!==null&&(definition.expiresAt===null||definition.expiresAt>expiry)))denied();
  if(!definition.revoked&&(before.body.issuedSiteId!==state.site_id||before.body.issuedGeneration!==state.generation||before.body.expiresAt!==null&&before.body.expiresAt<=now()||!await env.DB.prepare('SELECT 1 AS ok FROM event_authority_activations WHERE generation=? AND authority_id=? AND authority_version=?').bind(state.generation,before.id,before.version).first()))denied();
 }
 const target={id:definition.userId,active:!definition.revoked},account=await env.DB.prepare(`SELECT u.id,u.name,u.email,m.roles FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=?${target.active?' AND m.active=1'+verifiedAccountClause(env):''}`).bind(target.id).first<{id:string;name:string;email:string;roles:string}>();if(!account)denied();
 const changes:Change[]=[];if(!await get(env.DB,state.generation,'identities',account.id))changes.push({collection:'identities',id:account.id,before:null,body:{id:account.id,name:account.name,email:account.email,roles:JSON.parse(account.roles)}});
 const record=append<EventAuthority>('authority',value.id,{...definition,issuedSiteId:state.site_id,issuedGeneration:state.generation},before,ctx,value,fingerprint);changes.push({collection:'eventAuthorities',id:value.id,before,body:record});return {changes,target};
}
async function registrationChanges(env:Env,ctx:Context,value:RegistrationCommand,fingerprint:string,before:Aggregate<EventRegistration>|null){
 const {state}=ctx,definition=value.definition,roster=ctx.actions.includes('register'),accepted=before?.body.history.some(row=>row.definition.state==='accepted')??false;
 const withdrawing=!roster&&definition.state==='withdrawn';
 if(before&&(before.body.eventId!==definition.eventId||before.body.personId!==definition.personId||before.body.entryId!==definition.entryId||before.body.bow!==definition.bow))denied();
 if(accepted&&(['setup','hostRef','representation','representationSource'] as const).some(field=>!same(before!.body[field],definition[field])))fail('Accepted entries retain the reviewed setup, host and representation.',409);
 if(!roster){
  // Only the organizer decides which ranking an entry joins.
  if(definition.setup.division!==(before?.body.setup.division??''))fail('Only an organizer can set a division.',403);
  if(!['requested','withdrawn'].includes(definition.state)||definition.decisionReason!==(before?.body.decisionReason??null))denied();
  if(definition.state==='requested'&&(!ctx.host?.body.registrationOpen||before&&before.body.state!=='requested'))denied();
  if(withdrawing&&(!before||!['requested','waitlisted','accepted'].includes(before.body.state)
   ||(['setup','hostRef','representation','representationSource'] as const).some(field=>!same(before.body[field],definition[field]))))denied();
 }
 if(cancelled(ctx.event!.body)&&(!before||definition.state==='requested'||definition.state==='accepted'&&before.body.state!=='accepted'))fail(CANCELLED_ENTRY,409);
 if(value.newPerson&&(before||value.newPerson.id!==definition.personId||definition.state!==(roster?'accepted':'requested')))denied();
 if(!value.newPerson&&!await permittedEventPerson(env,ctx,definition.personId))denied();
 const existing=await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='eventRegistrations' AND deleted=0 AND event_id=? AND (json_extract(body,'$.entryId')=? OR (json_extract(body,'$.personId')=? AND json_extract(body,'$.bow')=?)) LIMIT 2`).bind(state.generation,definition.eventId,definition.entryId,definition.personId,definition.bow).all<{id:string}>();if(existing.results.some(row=>row.id!==value.id))fail('This person and bow already have an event registration.',409);
 if(!before){const count=await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='eventRegistrations' AND deleted=0 AND event_id=? LIMIT ?`).bind(state.generation,definition.eventId,RECORD_LIMIT).all();if(count.results.length>=RECORD_LIMIT)fail('This event has reached its supported registration limit.',413);}
 const changes:Change[]=[],personBefore=await get<Person>(env.DB,state.generation,'people',definition.personId),entryBefore=await get<Entry>(env.DB,state.generation,'entries',definition.entryId);
 if(entryBefore&&(entryBefore.body.eventId!==definition.eventId||entryBefore.body.archerId!==definition.personId||entryBefore.body.bow!==definition.bow))denied();
 if(!roster&&definition.state==='requested'&&(value.newPerson||personBefore?.body.source==='event-guest'&&!await linkedForRegistration(env.DB,state,ctx.user,definition.personId))){
  const own=await guestIdentity(env,ctx);
  if(ctx.actions.length||!allowsGuest(ctx.user,ctx.host?.body,ctx.event?.body)||!own||own.id!==definition.personId
   ||own.name!==definition.setup.name||!bowChoices.some(bow=>bow===definition.bow)
   ||!['independent','external-club'].includes(definition.representation.kind)||definition.representationSource.kind!=='declared'
   ||value.newPerson&&(value.newPerson.name!==own.name||!same(value.newPerson.bowTypes,[definition.bow])))denied();
 }
 if(value.newPerson){
  if(personBefore){
   // A second bow belongs to the same guest, never a second person.
   if(roster||personBefore.body.source!=='event-guest'||personBefore.body.name!==value.newPerson.name)denied();
   if(!personBefore.body.bowTypes.includes(definition.bow)){
    const body={...personBefore.body,bowTypes:[...personBefore.body.bowTypes,definition.bow]};
    parse(schemas.people,body);
    changes.push({collection:'people',id:body.id,before:personBefore,body});
   }
  }else{
   if(roster&&await env.DB.prepare('SELECT 1 FROM archer_profiles WHERE generation=? AND person_id=?').bind(state.generation,value.newPerson.id).first())denied();
   changes.push({collection:'people',id:value.newPerson.id,before:null,body:{
    ...value.newPerson,fields:{},coachIds:[],guardianIds:roster?[]:[ctx.user.id],...(roster?{}:{source:'event-guest'})
   } satisfies Person});
  }
 }
 const person=value.newPerson??personBefore?.body;if(!person||!withdrawing&&!accepted&&!entryBefore&&(person.name!==definition.setup.name||!person.bowTypes.includes(definition.bow)))fail('Review the permitted archer name and bow before submitting.');
 if(!accepted&&!withdrawing){
  if(!same(definition.hostRef,ctx.host?{id:ctx.host.id,version:ctx.host.version}:null))conflict();
  await validateClubCapture(env,state,definition.representation);
  if(definition.representationSource.kind==='membership'){
   const membership=await get<ClubMembership>(env.DB,state.generation,'clubMemberships',definition.representationSource.membershipId);if(!membership||validateRegistrationMembershipProvenance(definition,[membership.body]).length)fail('Review the captured membership evidence for this representation.');
   // An affiliation already reviewed for this entry survives a postponement.
   if(!same(before?.body.representationSource,definition.representationSource)&&definition.representationSource.effectiveOn!==ctx.event!.body.date)fail('Capture affiliation for this event date.');
  }
 }
 if(!accepted&&entryBefore&&definition.state!=='accepted')fail('An existing shooting entry must be explicitly accepted when its registration is recorded.',409);
 if(!accepted&&entryBefore?.body.status==='withdrawn')fail('This historical withdrawal needs an authorized review before creating an accepted registration.',409);
 if(definition.state==='accepted'){
  if(['published','closed'].includes(ctx.event!.body.status))fail('This event is locked for registration.',409);
  const collision=await env.DB.prepare(`SELECT 1 AS ok FROM aggregates WHERE generation=? AND collection='entries' AND deleted=0 AND event_id=? AND id<>? AND ((json_extract(body,'$.archerId')<>? AND json_extract(body,'$.archerNumber')=?) OR (json_extract(body,'$.archerId')=? AND (json_extract(body,'$.archerNumber')<>? OR json_extract(body,'$.bow')=?))) LIMIT 1`).bind(state.generation,definition.eventId,definition.entryId,definition.personId,definition.setup.archerNumber,definition.personId,definition.setup.archerNumber,definition.bow).first();
  if(collision)fail('Use one event number for this person and a distinct number for another archer.',409);
  if(entryBefore&&!accepted&&(['name','archerNumber','division','distance','unit','face','shootingOrder'] as const).some(field=>!same(entryBefore.body[field],definition.setup[field])))fail('The existing shooting entry must retain its original setup.',409);
  if(accepted&&entryBefore?.body.status==='withdrawn'&&await env.DB.prepare(`SELECT 1 AS ok FROM aggregates WHERE generation=? AND deleted=0 AND event_id=? AND ((collection IN ('scores','laneVisits') AND entry_id=?) OR (collection='grants' AND EXISTS(SELECT 1 FROM json_each(body,'$.entryIds') WHERE value=?))) LIMIT 1`).bind(state.generation,definition.eventId,definition.entryId,definition.entryId).first())fail('A prepared or scored withdrawn entry needs an authorized review before returning.',409);
  const entry:Entry=entryBefore?{...entryBefore.body,status:entryBefore.body.status==='withdrawn'?'accepted':entryBefore.body.status}:{id:definition.entryId,eventId:definition.eventId,archerId:definition.personId,bow:definition.bow,...definition.setup,groupId:null,laneId:null,status:'accepted'};
  if(!entryBefore||!same(entryBefore.body,entry))changes.push({collection:'entries',id:entry.id,before:entryBefore,body:entry});
 }else if(accepted){if(!entryBefore)fail('The accepted shooting entry is unavailable.',409);if(!['accepted','withdrawn'].includes(entryBefore.body.status))fail('The existing operational result needs an authorized ruling before withdrawal.',409);if(definition.state==='withdrawn'&&entryBefore.body.status!=='withdrawn')changes.push({collection:'entries',id:entryBefore.id,before:entryBefore,body:{...entryBefore.body,status:'withdrawn'}});}
 const record=append<EventRegistration>('registration',value.id,definition,before,ctx,value,fingerprint);changes.push({collection:'eventRegistrations',id:value.id,before,body:record});return {changes};
}
async function save(env:Env,user:User,kind:EventManagementKind,input:unknown):Promise<EventManagementReceipt>{
 const value=parse<Command>(kind==='configuration'?eventConfigurationCommandSchema:kind==='registration'?eventRegistrationCommandSchema:eventAuthorityCommandSchema,input),eventId=kind==='configuration'?value.id:(value as RegistrationCommand|AuthorityCommand).definition.eventId,state=await site(env.DB);
 if(value.expectedGeneration!==state.generation)conflict();const event=await get<Event>(env.DB,state.generation,'events',eventId),ctx=await context(env.DB,state,user,kind==='configuration'&&!event?undefined:eventId,true);
 await authorizeCommand(env,ctx,kind,value);const fingerprint=await hash(JSON.stringify({kind,eventId,...value})),prior=await replay(env,ctx,kind,value,fingerprint);if(prior)return prior;
 const before=kind==='configuration'?event:await get<Head>(env.DB,state.generation,collections[kind],value.id);if((before?.version??0)!==value.expectedVersion)conflict();
 if(before&&kind!=='configuration'){parse(schemaFor(kind),before.body);if((before.body as Head).eventId!==eventId)denied();}
 const prepared=kind==='configuration'?await configurationChanges(env,ctx,value as ConfigurationCommand,fingerprint):kind==='registration'?await registrationChanges(env,ctx,value as RegistrationCommand,fingerprint,before as Aggregate<EventRegistration>|null):await authorityChanges(env,ctx,value as AuthorityCommand,fingerprint,before as Aggregate<EventAuthority>|null);
 const recover=async()=>{const latest=await site(env.DB);if(latest.generation!==state.generation)conflict();const found=await get(env.DB,latest.generation,'events',eventId),fresh=await context(env.DB,latest,user,kind==='configuration'&&!found?undefined:eventId,true);return replay(env,fresh,kind,value,fingerprint);};
 let saved=false;try{saved=await commitEvent(env,ctx,kind,value,fingerprint,prepared.changes,'target'in prepared?prepared.target as {id:string;active:boolean}:undefined);}catch(error){if(error instanceof HTTPException)throw error;const raced=await recover();if(raced)return raced;fail('The event change could not be confirmed. Retry the same command.',503);}
 if(!saved){const raced=await recover();if(raced)return raced;conflict();}
 const receipt=await replay(env,ctx,kind,value,fingerprint,false);if(!receipt)fail('The event change could not be confirmed. Retry the same command.',503);return receipt;
}
export const saveEventConfiguration=(env:Env,user:User,input:unknown)=>save(env,user,'configuration',input);
export const saveEventRegistration=(env:Env,user:User,input:unknown)=>save(env,user,'registration',input);
export const saveEventAuthority=(env:Env,user:User,input:unknown)=>save(env,user,'authority',input);
export function eventManagementRoutes(app:Hono<AppEnv>){
 app.get('/api/event-management',async c=>c.json(await settledRead(c,user=>listManagedEvents(c.env,user))));
 app.get('/api/event-management/options',async c=>c.json(await settledRead(c,user=>eventManagementOptions(c.env,user))));
 app.get('/api/event-management/:eventId',async c=>c.json(await settledRead(c,user=>readManagedEvent(c.env,user,c.req.param('eventId'),c.req.query()))));
 app.get('/api/event-management/:eventId/relationship',async c=>c.json(await settledRead(c,user=>readEventRelationship(c.env,user,c.req.param('eventId'),c.req.query()))));
 app.get('/api/event-management/:eventId/history',async c=>c.json(await settledRead(c,user=>readEventManagementHistory(c.env,user,c.req.param('eventId'),c.req.query()))));
 app.post('/api/event-management/configuration',settledSave(async c=>c.json(await saveEventConfiguration(c.env,c.get('user'),await readJson(c.req.raw,700_000)))));
 app.post('/api/event-management/registration',settledSave(async c=>c.json(await saveEventRegistration(c.env,c.get('user'),await readJson(c.req.raw,700_000)))));
 app.post('/api/event-management/authority',settledSave(async c=>c.json(await saveEventAuthority(c.env,c.get('user'),await readJson(c.req.raw,700_000)))));
}
