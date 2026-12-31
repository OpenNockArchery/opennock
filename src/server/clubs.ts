import {archerDigest,limitSearch,unavailable} from './archer-profiles';
import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {CLUB_ACTIONS,clubMembershipAt,isClubKey,isClubTimestamp,validateClubAppend,type Club,type ClubAction,type ClubAuthority,type ClubHead,type ClubMembership} from '../domain/clubs';
import type {Person,User} from '../domain/types';
import {coachingRosterLimit,currentCoachingRoster,type CoachingRoster} from '../domain/cohorts';
import {canCoach} from './access';
import {clubDefinitionSchema,clubMembershipDefinitionSchema,clubAuthorityDefinitionSchema,clubSchema,clubMembershipSchema,clubAuthoritySchema} from './clubs-schema';
import {get,hash,now,site,type Aggregate,type AuthorizationGuard,type Change,type Env,type Site} from './db';
import {readJson} from './request';
import type {AppEnv} from './index';
import {accountUser,ownPerson,type AccountRow} from './auth';
import {hostedConfig} from './hosted-auth';
import {settledRead,settledSave} from './settled-read';

const PAGE=25,CLUB_LIMIT=200;
const key=z.string().refine(isClubKey),positive=z.number().int().positive().safe();
const envelope={commandId:z.uuid(),id:key,expectedGeneration:positive,expectedVersion:z.number().int().nonnegative().safe(),reason:z.string().trim().min(1).max(2000)};
const personSchema=z.object({id:key,name:z.string().trim().min(1).max(200),bowTypes:z.array(z.string().trim().min(1).max(100)).min(1).max(20).refine(values=>new Set(values).size===values.length)}).strict();
export const clubCommandSchema=z.object({...envelope,definition:clubDefinitionSchema}).strict();
export const clubMembershipCommandSchema=z.object({...envelope,definition:clubMembershipDefinitionSchema,newPerson:personSchema.optional()}).strict();
// Issued context is always server-derived, never a caller assertion.
export const clubAuthorityCommandSchema=z.object({...envelope,definition:z.object({clubId:key,userId:key,actions:z.array(z.enum(CLUB_ACTIONS)).min(1).max(3).refine(values=>new Set(values).size===values.length),revoked:z.boolean(),expiresAt:z.string().refine(isClubTimestamp).nullable()}).strict()}).strict();
export type ClubKind='club'|'membership'|'authority';
const collections={club:'clubs',membership:'clubMemberships',authority:'clubAuthorities'} as const;
export interface ClubReceipt {siteId:string;generation:number;revision:number;clubId:string;recordId:string;commandId:string;kind:ClubKind;record:ClubHead;person?:Pick<Person,'id'|'name'|'bowTypes'>}
type Context={state:Site;user:User;club:Aggregate<Club>|null;authority:Aggregate<ClubAuthority>|null;actions:ClubAction[];admin:boolean};
type Stored={id:string;version:number;body:string};
type HeadSummary<T extends ClubHead>=Omit<T,'history'>&{historyCount:number};
type SummaryRow=Stored&{historyCount:number};
const summarySelect="id,version,json_remove(body,'$.history') AS body,json_array_length(body,'$.history') AS historyCount";
const sessionExpiry=`CASE WHEN typeof(s.expiresAt) IN ('integer','real') THEN s.expiresAt>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) WHEN typeof(s.expiresAt)='text' THEN julianday(s.expiresAt)>julianday('now') ELSE 0 END`;
function fail(message:string,status:400|401|403|409|413|503=400):never{throw new HTTPException(status,{message});}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const result=schema.safeParse(input);if(!result.success)fail('Some club fields have an invalid format.');return result.data;}
function denied():never{return fail('Current permission is required for this club resource.',403);}
function conflict():never{return fail('The club, account, or permissions changed. Reload and review before saving.',409);}
function sessionId(user:User){return (user as User&{sessionId?:string}).sessionId;}
function summary<T extends ClubHead>(head:T){const {history,...rest}=head;return {...rest,historyCount:history.length};}
function schemaFor(kind:ClubKind):z.ZodType<ClubHead>{return kind==='club'?clubSchema:kind==='membership'?clubMembershipSchema:clubAuthoritySchema;}
function decode<T extends ClubHead>(row:Stored,kind:ClubKind):T{const head=parse(schemaFor(kind),JSON.parse(row.body));if(head.id!==row.id||head.revision!==row.version)fail('The club record cannot be read safely.',503);return head as T;}
function decodeSummary<T extends ClubHead>(row:SummaryRow,kind:ClubKind):HeadSummary<T>{
 const value=JSON.parse(row.body) as Record<string,unknown>,{id,revision,...definition}=value;
 if(id!==row.id||revision!==row.version||row.historyCount!==revision||!Number.isSafeInteger(revision)||row.version<1||row.version>200)fail('The club record cannot be read safely.',503);
 parse<unknown>(kind==='club'?clubDefinitionSchema:kind==='membership'?clubMembershipDefinitionSchema:clubAuthorityDefinitionSchema,definition);
 return {...value,historyCount:row.historyCount} as HeadSummary<T>;
}
function boundedPage<T>(rows:T[]){return {rows:rows.slice(0,PAGE),more:rows.length>PAGE};}
function cursor(value:unknown){return value===undefined?'':parse(key,value);}
function verifiedAccountClause(env:Env){return hostedConfig(env)?' AND u.emailVerified=1':'';}

async function principal(db:D1Database,user:User,requireSession=false){
 const sid=sessionId(user);if(requireSession&&!sid)fail('A current signed-in session is required.',401);
 const row=await db.prepare(`SELECT u.id,u.name,u.email,m.roles,${ownPerson} FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=? AND m.active=1${sid?` AND EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=u.id AND ${sessionExpiry})`:''}`).bind(user.id,...(sid?[sid]:[])).first<AccountRow>();
 if(!row||row.roles!==JSON.stringify(user.roles))denied();
 return accountUser(row,sid);
}
async function context(db:D1Database,state:Site,user:User,clubId?:string,requireSession=false):Promise<Context>{
 const current=await principal(db,user,requireSession),admin=current.roles.includes('admin');
 const club=clubId?await get<Club>(db,state.generation,'clubs',clubId):null;
 if(club){parse(clubSchema,club.body);if(club.body.revision!==club.version)fail('The club record cannot be read safely.',503);}
 if(!clubId)return {state,user:current,club:null,authority:null,actions:admin?[...CLUB_ACTIONS]:[],admin};
 if(!club||!admin&&!club.body.active)denied();
 if(admin)return {state,user:current,club,authority:null,actions:[...CLUB_ACTIONS],admin};
 const row=await db.prepare(`SELECT a.id,a.version,a.body FROM aggregates a JOIN club_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version WHERE a.generation=? AND a.collection='clubAuthorities' AND a.deleted=0 AND json_extract(a.body,'$.clubId')=? AND json_extract(a.body,'$.userId')=? LIMIT 2`).bind(state.generation,clubId,user.id).all<Stored>();
 if(row.results.length!==1)denied();
 const found=row.results[0],body=decode<ClubAuthority>(found,'authority');
 if(body.revoked||body.issuedSiteId!==state.site_id||body.issuedGeneration!==state.generation||body.expiresAt!==null&&body.expiresAt<=now())denied();
 return {state,user:current,club,authority:{...found,body,collection:'clubAuthorities',generation:state.generation,deleted:0},actions:[...body.actions],admin};
}
function needs(ctx:Context,action:ClubAction){if(!ctx.actions.includes(action))denied();}
/** Commit-time form of what context() observed. Authority expiry is checked
 * against the database clock because time alone changes no revision. */
function contextGuard(ctx:Pick<Context,'state'|'club'|'authority'>,activeOnly:boolean){
 const conditions:string[]=[],values:(string|number)[]=[],{state}=ctx;
 if(ctx.club){conditions.push(`EXISTS(SELECT 1 FROM aggregates WHERE generation=? AND collection='clubs' AND id=? AND version=? AND deleted=0${activeOnly?` AND json_extract(body,'$.active')=1`:''})`);values.push(state.generation,ctx.club.id,ctx.club.version);}
 if(ctx.authority){conditions.push(`EXISTS(SELECT 1 FROM aggregates a JOIN club_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version WHERE a.generation=? AND a.collection='clubAuthorities' AND a.id=? AND a.version=? AND a.deleted=0 AND json_extract(a.body,'$.revoked')=0 AND json_extract(a.body,'$.issuedSiteId')=? AND json_extract(a.body,'$.issuedGeneration')=? AND (json_extract(a.body,'$.expiresAt') IS NULL OR json_extract(a.body,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);values.push(state.generation,ctx.authority.id,ctx.authority.version,state.site_id,state.generation);}
 return {conditions,values};
}
async function stable(db:D1Database,ctx:Context){
 const unchanged=(current:Site)=>current.site_id===ctx.state.site_id&&current.generation===ctx.state.generation&&current.revision===ctx.state.revision;
 const current=await site(db);if(!unchanged(current))conflict();
 const fresh=await context(db,current,ctx.user,ctx.club?.id);
 if(fresh.club?.version!==ctx.club?.version||fresh.authority?.version!==ctx.authority?.version||JSON.stringify(fresh.actions)!==JSON.stringify(ctx.actions))conflict();
 // The fresh permission query itself awaits D1. A narrowing can commit after
 // the first watermark read, so its result must not authorize an older payload.
 if(!unchanged(await site(db)))conflict();
 if(fresh.authority?.body.expiresAt!==null&&fresh.authority?.body.expiresAt!==undefined&&fresh.authority.body.expiresAt<=now())denied();
}

/** A club that exists on this site and is open for new declarations. */
export async function activeClub(db:D1Database,state:Site,clubId:string):Promise<Aggregate<Club>|null>{
 const club=isClubKey(clubId)?await get<Club>(db,state.generation,'clubs',clubId):null;
 return club&&clubSchema.safeParse(club.body).success&&club.body.revision===club.version&&club.body.active?club:null;
}
/** The one current membership covering today (UTC), or null. An absent,
 * duplicated or unreadable timeline is not membership. */
export async function currentClubMembership(db:D1Database,state:Site,clubId:string,personId:string):Promise<{id:string;version:number}|null>{
 const rows=await db.prepare(`SELECT id,version,body FROM aggregates WHERE generation=? AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.clubId')=? AND json_extract(body,'$.personId')=? LIMIT 2`).bind(state.generation,clubId,personId).all<Stored>();
 const found=clubMembershipAt(rows.results.map(row=>JSON.parse(row.body) as ClubMembership),{clubId,personId},now().slice(0,10));
 return found.status==='member'&&found.membership.revision===rows.results[0].version?{id:found.membership.id,version:found.membership.revision}:null;
}
/** Club names for scoped participant fields, plus the clubs where this
 * account's linked archers are current members. No rosters or histories. */
export async function fieldClubScope(db:D1Database,state:Site,user:User,data:{people:readonly Person[];fieldDefinitions?:readonly {scope:'site'|'club';clubId?:string}[]}){
 const admin=user.roles.includes('admin'),guardedClubs=new Set<string>();
 const referenced=JSON.stringify([...new Set((data.fieldDefinitions??[]).flatMap(field=>field.scope==='club'&&field.clubId?[field.clubId]:[]))]);
 if(!admin&&referenced==='[]')return {fieldClubs:undefined,guardedClubs};
 // Administrators also need the choices for a new club field.
 const rows=await db.prepare(`SELECT id,json_extract(body,'$.name') AS name,json_extract(body,'$.active') AS active FROM aggregates WHERE generation=? AND collection='clubs' AND deleted=0${admin?'':' AND id IN (SELECT value FROM json_each(?))'} ORDER BY id LIMIT ?`)
  .bind(state.generation,...(admin?[]:[referenced]),CLUB_LIMIT).all<{id:string;name:string;active:number}>();
 const fieldClubs=rows.results.map(row=>({id:row.id,name:row.name,active:!!row.active}));
 const guarded=data.people.filter(person=>person.guardianIds.includes(user.id)).map(person=>person.id);
 if(!admin&&guarded.length){
  const found=await db.prepare(`SELECT body FROM aggregates WHERE generation=? AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.clubId') IN (SELECT value FROM json_each(?)) AND json_extract(body,'$.personId') IN (SELECT value FROM json_each(?))`)
   .bind(state.generation,JSON.stringify(fieldClubs.filter(club=>club.active).map(club=>club.id)),JSON.stringify(guarded)).all<{body:string}>();
  const memberships=found.results.map(row=>JSON.parse(row.body) as ClubMembership),today=now().slice(0,10);
  for(const {clubId,personId} of memberships)if(clubMembershipAt(memberships,{clubId,personId},today).status==='member')guardedClubs.add(clubId);
 }
 return {fieldClubs,guardedClubs};
}
/** Authorize a new value belonging to a club. The archer must be a current
 * member of the active club. Supply the editor when nothing but their club role
 * entitles them: they then need the current roster grant for this same club
 * (workspace administrators hold every club action). The returned conditions
 * repeat both observations inside the write transaction. */
export async function clubValueGuard(db:D1Database,state:Site,clubId:string,personId:string,rosterEditor?:User):Promise<AuthorizationGuard>{
 const held=rosterEditor?await context(db,state,rosterEditor,clubId):null;
 if(held)needs(held,'roster');
 const club=await activeClub(db,state,clubId);
 if(!club)fail('This field’s club is not an active club on this site. Stored values are kept, but it cannot take new ones.',409);
 const membership=await currentClubMembership(db,state,clubId,personId);
 if(!membership)fail(`Only current members of ${club.body.name} can have a value for this field.`,403);
 const guard=contextGuard(held??{state,club,authority:null},true);
 guard.conditions.push(`EXISTS(SELECT 1 FROM aggregates m,json_each(m.body,'$.periods') p WHERE m.generation=? AND m.collection='clubMemberships' AND m.id=? AND m.version=? AND m.deleted=0 AND json_extract(p.value,'$.joinedOn')<=date('now') AND (json_extract(p.value,'$.leftOn') IS NULL OR json_extract(p.value,'$.leftOn')>date('now')))`);
 guard.values.push(state.generation,membership.id,membership.version);
 return guard;
}

/** Minimal navigation; membership and authority histories never enter bootstrap. */
async function clubAccessRows(db:D1Database,state:Site,user:User){
 const current=await principal(db,user),admin=current.roles.includes('admin');
 const rows=admin?await db.prepare(`SELECT id AS clubId,NULL AS expiresAt,json_extract(body,'$.name') AS name,'["metadata","roster","manage-access"]' AS actions FROM aggregates WHERE generation=? AND collection='clubs' AND deleted=0 ORDER BY id LIMIT ?`).bind(state.generation,CLUB_LIMIT+1).all<{clubId:string;name:string;actions:string;expiresAt:string|null}>():await db.prepare(`SELECT c.id AS clubId,json_extract(a.body,'$.expiresAt') AS expiresAt,json_extract(c.body,'$.name') AS name,json_extract(a.body,'$.actions') AS actions FROM aggregates a JOIN club_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version JOIN aggregates c ON c.generation=a.generation AND c.collection='clubs' AND c.id=json_extract(a.body,'$.clubId') AND c.deleted=0 AND json_extract(c.body,'$.active')=1 WHERE a.generation=? AND a.collection='clubAuthorities' AND a.deleted=0 AND json_extract(a.body,'$.userId')=? AND json_extract(a.body,'$.revoked')=0 AND json_extract(a.body,'$.issuedSiteId')=? AND json_extract(a.body,'$.issuedGeneration')=? AND (json_extract(a.body,'$.expiresAt') IS NULL OR json_extract(a.body,'$.expiresAt')>?) ORDER BY c.id LIMIT ?`).bind(state.generation,user.id,state.site_id,state.generation,now(),CLUB_LIMIT+1).all<{clubId:string;name:string;actions:string;expiresAt:string|null}>();
 if(rows.results.length>CLUB_LIMIT)fail('This account exceeds the supported club navigation limit.',413);
 return rows.results.map(row=>({clubId:row.clubId,name:row.name,expiresAt:row.expiresAt,actions:parse(z.array(z.enum(CLUB_ACTIONS)).min(1).max(3),JSON.parse(row.actions))}));
}
export async function clubNavigation(db:D1Database,state:Site,user:User){
 return (await clubAccessRows(db,state,user)).map(({clubId,name,actions})=>({clubId,name,actions}));
}
export type RosterPermissions=ReadonlyMap<string,string|null>;
function coachingPermissions(user:User,rows:Awaited<ReturnType<typeof clubAccessRows>>):RosterPermissions{
 const permissions=new Map<string,string|null>();
 if(!user.roles.includes('admin')&&!user.roles.includes('coach'))return permissions;
 for(const row of rows){
  if(!row.actions.includes('roster'))continue;
  if(permissions.has(row.clubId)||row.expiresAt!==null&&!isClubTimestamp(row.expiresAt))denied();
  permissions.set(row.clubId,row.expiresAt);
 }
 return permissions;
}

export async function rosterPermissions(db:D1Database,state:Site,user:User){
 return coachingPermissions(user,await clubAccessRows(db,state,user));
}
export async function clubScope(db:D1Database,state:Site,user:User,includeRosters:boolean){
 const admin=user.roles.includes('admin');
 if(admin&&!includeRosters){await principal(db,user);return {hasAccess:true};}
 const rows=await clubAccessRows(db,state,user);
 return {hasAccess:admin||!!rows.length,rosters:includeRosters?coachingPermissions(user,rows):undefined};
}

// Score refreshes can be frequent. Project only the relationship fields used by
// canCoach, without loading scores, goals, notes or evidence a second time.
async function coachingIds(db:D1Database,state:Site,user:User,clubId:string){
 const scope=await db.prepare(`SELECT collection,id,json_extract(body,'$.coachIds') AS coachIds,
   json_extract(body,'$.archerIds') AS archerIds FROM aggregates
   WHERE generation=? AND deleted=0 AND (collection='cohorts' OR
   (collection='people' AND id IN (SELECT json_extract(body,'$.personId') FROM aggregates
     WHERE generation=? AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.clubId')=?)))`)
   .bind(state.generation,state.generation,clubId).all<{collection:string;id:string;coachIds:string;archerIds:string|null}>();
 const ids=z.array(z.string());
 const cohorts=scope.results.filter(row=>row.collection==='cohorts').map(row=>({
  coachIds:parse(ids,JSON.parse(row.coachIds)),archerIds:parse(ids,JSON.parse(row.archerIds??'null'))
 }));
 return scope.results.filter(row=>row.collection==='people'&&canCoach(user,{id:row.id,coachIds:parse(ids,JSON.parse(row.coachIds))},{cohorts})).map(row=>row.id);
}

/** Intersect two independent permissions before applying the size limit. A
 * roster manager cannot discover how many other people have coaching records.
 * No account list, private fields, membership reasons or prior edits leave D1. */
export async function coachingRoster(db:D1Database,state:Site,user:User,clubId:string):Promise<CoachingRoster>{
 if(!isClubKey(clubId)||!user.roles.includes('admin')&&!user.roles.includes('coach'))denied();
 const ctx=await context(db,state,user,clubId);needs(ctx,'roster');
 const allowed=await coachingIds(db,state,user,clubId);
 const rows=await db.prepare(`SELECT ${summarySelect} FROM aggregates
   WHERE generation=? AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.clubId')=?
   AND json_extract(body,'$.personId') IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT ?`)
   .bind(state.generation,clubId,JSON.stringify(allowed),coachingRosterLimit+1).all<SummaryRow>();
 if(rows.results.length>coachingRosterLimit)fail('This roster is too large. Choose a coaching team or specific archers.',413);
 const members=rows.results.map(row=>{
  const {id,revision,personId,periods}=decodeSummary<ClubMembership>(row,'membership');
  return {id,revision,personId,periods};
 });
 const roster={siteId:state.site_id,generation:state.generation,revision:state.revision,actorId:user.id,clubId,expiresAt:ctx.authority?.body.expiresAt??null,members};
 if(!currentCoachingRoster(roster,{user,siteId:state.site_id,generation:state.generation,revision:state.revision},clubId,Date.now()))conflict();
 await stable(db,ctx);
 return roster;
}
export async function listClubs(env:Env,user:User){
 const state=await site(env.DB),ctx=await context(env.DB,state,user),navigation=await clubNavigation(env.DB,state,user);
 const ids=navigation.map(row=>row.clubId);const rows=ids.length?await env.DB.prepare(`SELECT id,json_extract(body,'$.active') AS active,version FROM aggregates WHERE generation=? AND collection='clubs' AND deleted=0 AND id IN (SELECT value FROM json_each(?)) ORDER BY id`).bind(state.generation,JSON.stringify(ids)).all<{id:string;active:number;version:number}>():{results:[]};
 await stable(env.DB,ctx);return {siteId:state.site_id,generation:state.generation,revision:state.revision,canCreate:ctx.admin,clubs:navigation.map(item=>{const row=rows.results.find(row=>row.id===item.clubId);if(!row)conflict();return {club:{id:item.clubId,name:item.name,active:!!row.active,revision:row.version},actions:item.actions};})};
}
export async function readClub(env:Env,user:User,clubId:string,query:{membersAfter?:string;accessAfter?:string;peopleAfter?:string;accountsAfter?:string}={}){
 parse(key,clubId);const state=await site(env.DB),ctx=await context(env.DB,state,user,clubId);
 const offsets=parse(z.object({membersAfter:key.optional(),accessAfter:key.optional(),peopleAfter:key.optional(),accountsAfter:key.optional()}).strict(),query);
 const memberships=ctx.actions.includes('roster')?boundedPage((await env.DB.prepare(`SELECT ${summarySelect} FROM aggregates WHERE generation=? AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.clubId')=? AND id>? ORDER BY id LIMIT ?`).bind(state.generation,clubId,cursor(offsets.membersAfter),PAGE+1).all<SummaryRow>()).results.map(row=>decodeSummary<ClubMembership>(row,'membership'))):{rows:[],more:false};
 const authorities=ctx.actions.includes('manage-access')?boundedPage((await env.DB.prepare(`SELECT ${summarySelect} FROM aggregates WHERE generation=? AND collection='clubAuthorities' AND deleted=0 AND json_extract(body,'$.clubId')=? AND id>? ORDER BY id LIMIT ?`).bind(state.generation,clubId,cursor(offsets.accessAfter),PAGE+1).all<SummaryRow>()).results.map(row=>decodeSummary<ClubAuthority>(row,'authority'))):{rows:[],more:false};
 const peopleQuery=ctx.admin?`SELECT id,json_extract(body,'$.name') AS name,json_extract(body,'$.bowTypes') AS bowTypes FROM aggregates WHERE generation=? AND collection='people' AND deleted=0 AND id>? ORDER BY id LIMIT ?`:`SELECT p.id,json_extract(p.body,'$.name') AS name,json_extract(p.body,'$.bowTypes') AS bowTypes FROM aggregates m JOIN aggregates p ON p.generation=m.generation AND p.collection='people' AND p.id=json_extract(m.body,'$.personId') AND p.deleted=0 WHERE m.generation=? AND m.collection='clubMemberships' AND m.deleted=0 AND json_extract(m.body,'$.clubId')=? AND p.id>? ORDER BY p.id LIMIT ?`;
 const people=ctx.actions.includes('roster')?boundedPage((await env.DB.prepare(peopleQuery).bind(state.generation,...(ctx.admin?[]:[clubId]),cursor(offsets.peopleAfter),PAGE+1).all<{id:string;name:string;bowTypes:string}>()).results.map(row=>({...row,bowTypes:JSON.parse(row.bowTypes)}))):{rows:[],more:false};
 // Include the current roster page's names even when the selectable-person page differs.
 const missing=memberships.rows.map(row=>row.personId).filter(id=>!people.rows.some(row=>row.id===id));
 const rosterPeople=missing.length?(await env.DB.prepare(`SELECT id,json_extract(body,'$.name') AS name,json_extract(body,'$.bowTypes') AS bowTypes FROM aggregates WHERE generation=? AND collection='people' AND deleted=0 AND id IN (SELECT value FROM json_each(?)) ORDER BY id`).bind(state.generation,JSON.stringify(missing)).all<{id:string;name:string;bowTypes:string}>()).results.map(row=>({...row,bowTypes:JSON.parse(row.bowTypes)})):[];
 const accountQuery=ctx.admin?`SELECT u.id,u.name FROM "user" u JOIN members m ON m.user_id=u.id WHERE m.active=1${verifiedAccountClause(env)} AND u.id>? ORDER BY u.id LIMIT ?`:`SELECT u.id,u.name FROM aggregates a JOIN "user" u ON u.id=json_extract(a.body,'$.userId') WHERE a.generation=? AND a.collection='clubAuthorities' AND a.deleted=0 AND json_extract(a.body,'$.clubId')=? AND u.id>? ORDER BY u.id LIMIT ?`;
 const accounts=ctx.actions.includes('manage-access')?boundedPage((await env.DB.prepare(accountQuery).bind(...(ctx.admin?[]:[state.generation,clubId]),cursor(offsets.accountsAfter),PAGE+1).all<{id:string;name:string}>()).results):{rows:[],more:false};
 const accountIds=authorities.rows.map(row=>row.userId).filter(id=>!accounts.rows.some(row=>row.id===id));
 const holders=accountIds.length?(await env.DB.prepare('SELECT id,name FROM "user" WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id').bind(JSON.stringify(accountIds)).all<{id:string;name:string}>()).results:[];
 await stable(env.DB,ctx);
 return {siteId:state.site_id,generation:state.generation,revision:state.revision,clubId,club:summary(ctx.club!.body),actions:ctx.actions,memberships:memberships.rows,authorities:authorities.rows,people:[...people.rows,...rosterPeople],accounts:[...accounts.rows,...holders],canCreatePerson:ctx.actions.includes('roster'),canAddAccount:ctx.admin,membersNext:memberships.more?memberships.rows.at(-1)!.id:null,accessNext:authorities.more?authorities.rows.at(-1)!.id:null,peopleNext:people.more?people.rows.at(-1)!.id:null,accountsNext:accounts.more?accounts.rows.at(-1)!.id:null};
}
export async function readClubRelationship(env:Env,user:User,clubId:string,input:unknown){
 const query=parse(z.object({kind:z.enum(['membership','authority']),targetId:key}).strict(),input),state=await site(env.DB),ctx=await context(env.DB,state,user,clubId);needs(ctx,query.kind==='membership'?'roster':'manage-access');
 const field=query.kind==='membership'?'personId':'userId';
 const row=await env.DB.prepare(`SELECT ${summarySelect} FROM aggregates WHERE generation=? AND collection=? AND deleted=0 AND json_extract(body,'$.clubId')=? AND json_extract(body,'$.${field}')=? LIMIT 1`).bind(state.generation,collections[query.kind],clubId,query.targetId).first<SummaryRow>();
 if(!row){if(!ctx.admin)denied();const exists=query.kind==='membership'?await get(env.DB,state.generation,'people',query.targetId):await env.DB.prepare(`SELECT 1 AS ok FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=?${verifiedAccountClause(env)} AND m.active=1`).bind(query.targetId).first();if(!exists)denied();}
 await stable(env.DB,ctx);return {siteId:state.site_id,generation:state.generation,revision:state.revision,clubId,kind:query.kind,targetId:query.targetId,record:row?decodeSummary(row,query.kind):null};
}
export async function readClubHistory(env:Env,user:User,clubId:string,input:unknown){
 const query=parse(z.object({kind:z.enum(['club','membership','authority']),id:key,before:z.coerce.number().int().positive().max(201).optional()}).strict(),input),state=await site(env.DB),ctx=await context(env.DB,state,user,clubId);
 if(query.kind!=='club')needs(ctx,query.kind==='membership'?'roster':'manage-access');
 const row=await get<ClubHead>(env.DB,state.generation,collections[query.kind],query.id);if(!row)denied();if(query.kind==='club'?row.id!==clubId:!('clubId'in row.body)||row.body.clubId!==clubId)denied();
 const head=parse(schemaFor(query.kind),row.body),history=[...head.history].reverse().filter(item=>!query.before||item.version<query.before),page=history.slice(0,PAGE);
 await stable(env.DB,ctx);return {siteId:state.site_id,generation:state.generation,revision:state.revision,clubId,kind:query.kind,recordId:query.id,recordVersion:head.revision,history:page,nextBefore:history.length>PAGE?page.at(-1)!.version:null};
}

type Command=z.infer<typeof clubCommandSchema>|z.infer<typeof clubMembershipCommandSchema>|z.infer<typeof clubAuthorityCommandSchema>;
async function replay(env:Env,ctx:Context,kind:ClubKind,value:Command,fingerprint:string,checkCurrent=true):Promise<ClubReceipt|null>{
 if(checkCurrent)needs(ctx,kind==='club'?'metadata':kind==='membership'?'roster':'manage-access');
 const row=await env.DB.prepare(`SELECT seq,body,mutation_id FROM journal WHERE generation=? AND collection='_commits' AND entity_id=? ORDER BY seq DESC LIMIT 1`).bind(ctx.state.generation,value.commandId).first<{seq:number;body:string;mutation_id:string}>();if(!row)return null;
 const stored=JSON.parse(row.body) as {actorId?:string;clubCommand?:{kind:ClubKind;id:string;clubId:string;requestHash:string}};
 if(stored.actorId!==ctx.user.id||stored.clubCommand?.kind!==kind||stored.clubCommand.id!==value.id||stored.clubCommand.clubId!==(ctx.club?.id??value.id)||stored.clubCommand.requestHash!==fingerprint)fail('This command already identifies different content.',409);
 const original=await env.DB.prepare(`SELECT body,version FROM journal WHERE generation=? AND collection=? AND entity_id=? AND mutation_id=? ORDER BY seq DESC LIMIT 1`).bind(ctx.state.generation,collections[kind],value.id,row.mutation_id).first<{body:string;version:number}>();
 if(!original)fail('The original club receipt is unavailable.',503);
 const record=parse(schemaFor(kind),JSON.parse(original.body));if(record.revision!==original.version)fail('The original club receipt is invalid.',503);
 if(checkCurrent)await stable(env.DB,ctx);
 return {siteId:ctx.state.site_id,generation:ctx.state.generation,revision:row.seq,clubId:ctx.club?.id??value.id,recordId:value.id,commandId:value.commandId,kind,record,...('newPerson'in value&&value.newPerson?{person:value.newPerson}:{})};
}
/** Club writes have a dedicated transaction gate because expiry is time-based:
 * a site revision CAS alone cannot guard a permission expiring during a request. */
type Join={account:string;digest:string;profile:string;name:string;bow:string};
async function commitClub(env:Env,ctx:Context,kind:ClubKind,value:Command,fingerprint:string,changes:Change[],target?:{id:string;active:boolean},join?:Join){
 const {state,user}=ctx,at=now(),marker=crypto.randomUUID(),sid=sessionId(user)!;
 const conditions=[`EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND revision=?)`,`EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=?)`,`EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`,`NOT EXISTS(SELECT 1 FROM journal WHERE generation=? AND collection='_commits' AND entity_id=?)`,`NOT EXISTS(SELECT 1 FROM json_each(?) e WHERE COALESCE((SELECT version FROM aggregates WHERE generation=? AND collection=json_extract(e.value,'$.collection') AND id=json_extract(e.value,'$.id')),0)<>json_extract(e.value,'$.version'))`];
 const bindings:(string|number)[]=[state.site_id,state.generation,state.revision,user.id,JSON.stringify(user.roles),sid,user.id,state.generation,value.commandId,JSON.stringify(changes.map(change=>({collection:change.collection,id:change.id,version:change.before?.version??0}))),state.generation];
 const held=contextGuard(ctx,!ctx.admin);conditions.push(...held.conditions);bindings.push(...held.values);
 if(target){conditions.push(`EXISTS(SELECT 1 FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=?${target.active?' AND m.active=1'+verifiedAccountClause(env):''})`);bindings.push(target.id);}
 if(join){
  conditions.push(`EXISTS(SELECT 1 FROM archer_tickets t JOIN members m ON t.user_id=m.user_id AND m.active=1
    JOIN archer_profiles p ON t.user_id=p.user_id AND t.generation=p.generation
    WHERE t.generation=? AND t.kind='CLUB' AND t.user_id=? AND t.digest=? AND p.person_id=? AND t.expires>unixepoch('now')*1000)`);
  bindings.push(state.generation,join.account,join.digest,join.profile);
 }
 const statements=[env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE ${conditions.join(' AND ')}`).bind(marker,state.generation,user.id,at,...bindings)];
 if(join)statements.push(env.DB.prepare(`DELETE FROM archer_tickets WHERE generation=? AND kind='CLUB' AND digest=? AND EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(state.generation,join.digest,marker));
 for(const change of changes){const body=JSON.stringify(change.body),version=(change.before?.version??0)+1;statements.push(env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,body,deleted) SELECT ?,?,?,?,?,0 WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?) ON CONFLICT(generation,collection,id) DO UPDATE SET version=excluded.version,body=excluded.body,deleted=0`).bind(state.generation,change.collection,change.id,version,body,marker));statements.push(env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,?,?,?,?,0,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,state.generation,change.collection,change.id,version,body,at,marker));}
 if(kind==='authority'){const changed=changes.find(change=>change.collection==='clubAuthorities')!;statements.push(env.DB.prepare(`INSERT INTO club_authority_activations(generation,authority_id,authority_version) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?) ON CONFLICT(generation,authority_id) DO UPDATE SET authority_version=excluded.authority_version`).bind(state.generation,value.id,(changed.before?.version??0)+1,marker));}
 const changed=changes.find(change=>change.collection===collections[kind])!;
 statements.push(env.DB.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,before_json,after_json,reason) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(crypto.randomUUID(),marker,state.generation,`club-${kind}-saved`,user.id,at,changed.before?JSON.stringify(changed.before.body):null,JSON.stringify(changed.body),value.reason,marker));
 statements.push(env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'_commits',?,1,?,0,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,state.generation,value.commandId,JSON.stringify({actorId:user.id,kind:`club-${kind}-saved`,clubCommand:{kind,id:value.id,clubId:ctx.club?.id??value.id,requestHash:fingerprint}}),at,marker));
 statements.push(env.DB.prepare('UPDATE site SET revision=(SELECT MAX(seq) FROM journal) WHERE id=1 AND EXISTS(SELECT 1 FROM mutations WHERE id=?)').bind(marker));
 const results=await env.DB.batch(statements);if(results.length!==statements.length||results.some(result=>(result as {success?:boolean}).success===false))fail('The club change could not be confirmed. Retry the same command.',503);
 return (results[0].meta.changes??0)>0;
}
async function save(env:Env,user:User,kind:ClubKind,clubId:string|undefined,input:unknown,join?:Join):Promise<ClubReceipt>{
 const value=parse<Command>(kind==='club'?clubCommandSchema:kind==='membership'?clubMembershipCommandSchema:clubAuthorityCommandSchema,input);
 const scope=kind==='club'?value.id:clubId;if(!scope||'clubId'in value.definition&&value.definition.clubId!==scope)denied();
 const state=await site(env.DB);if(value.expectedGeneration!==state.generation)conflict();
 const before=await get<ClubHead>(env.DB,state.generation,collections[kind],value.id);
 const ctx=await context(env.DB,state,user,kind==='club'&&!before?undefined:scope,true);
 if(kind==='club'&&!before&&!ctx.admin)denied();else needs(ctx,kind==='club'?'metadata':kind==='membership'?'roster':'manage-access');
 if(before&&kind!=='club'&&(!('clubId'in before.body)||before.body.clubId!==scope))denied();
 const fingerprint=await hash(JSON.stringify({kind,clubId:scope,...value}));
 const prior=await replay(env,ctx,kind,value,fingerprint);if(prior)return prior;
 if((before?.version??0)!==value.expectedVersion)conflict();
 if(before)parse(schemaFor(kind),before.body);
 if(kind==='club'&&!before){const existing=await env.DB.prepare("SELECT id FROM aggregates WHERE generation=? AND collection='clubs' AND deleted=0 ORDER BY id LIMIT ?").bind(state.generation,CLUB_LIMIT).all();if(existing.results.length>=CLUB_LIMIT)fail('This workspace has reached its supported limit of 200 clubs.',413);}
 const changes:Change[]=[];let target:{id:string;active:boolean}|undefined;
 if(kind==='membership'){
  const membership=value as z.infer<typeof clubMembershipCommandSchema>,existing=await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.clubId')=? AND json_extract(body,'$.personId')=? LIMIT 1`).bind(state.generation,scope,membership.definition.personId).first<{id:string}>();
  if(existing&&existing.id!==value.id)fail('This club and person already have a membership timeline.',409);
  if(!ctx.admin&&!existing&&!membership.newPerson&&!join)denied();
  if(join&&(membership.definition.personId!==join.profile||!ctx.club?.body.active))denied();
  if(membership.newPerson){if(before||membership.newPerson.id!==membership.definition.personId)denied();const person=await get(env.DB,state.generation,'people',membership.newPerson.id);if(person)denied();changes.push({collection:'people',id:membership.newPerson.id,before:null,body:{...membership.newPerson,fields:{},coachIds:[],guardianIds:join?[join.account]:[]} satisfies Person});}
  else{
   const existingPerson=await get<Person>(env.DB,state.generation,'people',membership.definition.personId);
   if(!existingPerson||join&&!existingPerson.body.guardianIds.includes(join.account))denied();
   if(join&&!existingPerson.body.bowTypes.includes(join.bow)){
    const person=existingPerson.body,bowTypes=[...person.bowTypes,join.bow];
    parse(personSchema,{id:person.id,name:person.name,bowTypes});
    changes.push({collection:'people',id:person.id,before:existingPerson,body:{...person,bowTypes}});
   }
  }
 }
 if(kind==='authority'){
  const authority=value as z.infer<typeof clubAuthorityCommandSchema>,previous=before?.body as ClubAuthority|undefined;
  const existing=await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='clubAuthorities' AND deleted=0 AND json_extract(body,'$.clubId')=? AND json_extract(body,'$.userId')=? LIMIT 1`).bind(state.generation,scope,authority.definition.userId).first<{id:string}>();
  if(existing&&existing.id!==value.id)fail('This club and account already have an authority record.',409);
  if(!ctx.admin){
   if(!previous||previous.userId!==authority.definition.userId||previous.revoked&&!authority.definition.revoked)denied();
   if(authority.definition.actions.some(action=>!previous.actions.includes(action))||!authority.definition.revoked&&authority.definition.actions.some(action=>!ctx.actions.includes(action)))denied();
   const ceilings=[previous.expiresAt,ctx.authority!.body.expiresAt].filter((item):item is string=>item!==null);
   if(ceilings.some(expiry=>authority.definition.expiresAt===null||authority.definition.expiresAt>expiry))denied();
   // Only workspace administrators can reactivate restored or otherwise inactive grants.
   if(!authority.definition.revoked){const activation=await env.DB.prepare('SELECT 1 AS ok FROM club_authority_activations WHERE generation=? AND authority_id=? AND authority_version=?').bind(state.generation,previous.id,previous.revision).first();if(!activation||previous.issuedSiteId!==state.site_id||previous.issuedGeneration!==state.generation||previous.expiresAt!==null&&previous.expiresAt<=now())denied();}
  }
  target={id:authority.definition.userId,active:!authority.definition.revoked};
  const account=await env.DB.prepare(`SELECT u.id,u.name,u.email,m.roles FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=?${target.active?' AND m.active=1'+verifiedAccountClause(env):''}`).bind(target.id).first<{id:string;name:string;email:string;roles:string}>();if(!account)denied();
  if(!await get(env.DB,state.generation,'identities',account.id))changes.push({collection:'identities',id:account.id,before:null,body:{id:account.id,name:account.name,email:account.email,roles:JSON.parse(account.roles)}});
 }
 const definition=kind==='authority'?{...value.definition,issuedSiteId:state.site_id,issuedGeneration:state.generation}:value.definition;
 const version=(before?.version??0)+1,history=before?.body.history??[],record=parse(schemaFor(kind),{id:value.id,...definition,revision:version,history:[...history,{id:value.commandId,version,...(history.length?{previousId:history.at(-1)!.id}:{}),at:now(),actorId:ctx.user.id,actorName:ctx.user.name,reason:value.reason,commandId:value.commandId,requestHash:fingerprint,definition}]});
 if(before&&validateClubAppend(before.body,record).length)fail('Club history or immutable scope cannot be replaced.');
 changes.push({collection:collections[kind],id:value.id,before,body:record});
 let saved=false;try{saved=await commitClub(env,ctx,kind,value,fingerprint,changes,target,join);}catch(error){if(error instanceof HTTPException)throw error;const latest=await site(env.DB);if(latest.generation===state.generation){const fresh=await context(env.DB,latest,user,kind==='club'&&!before?undefined:scope,true);const receipt=await replay(env,fresh,kind,value,fingerprint);if(receipt)return receipt;}fail('The club change could not be confirmed. Retry the same command.',503);}
 if(!saved){const latest=await site(env.DB);if(latest.generation!==state.generation)conflict();const fresh=await context(env.DB,latest,user,kind==='club'&&!before?undefined:scope,true),receipt=await replay(env,fresh,kind,value,fingerprint);if(receipt)return receipt;conflict();}
 // Read the original durable journal sequence, never a later workspace watermark.
 const receipt=await replay(env,ctx,kind,value,fingerprint,false);if(!receipt)fail('The club change could not be confirmed. Retry the same command.',503);return receipt;
}
export const saveClub=(env:Env,user:User,input:unknown)=>save(env,user,'club',undefined,input);
export const saveClubMembership=(env:Env,user:User,clubId:string,input:unknown)=>save(env,user,'membership',clubId,input);
export const saveClubAuthority=(env:Env,user:User,clubId:string,input:unknown)=>save(env,user,'authority',clubId,input);
export function clubRoutes(app:Hono<AppEnv>){
 // Club codes are issued by the archer for this purpose only. Lookup and
 // scorecard codes cannot authorize membership. Consume in the roster write.
 app.post('/api/clubs/:clubId/archer',settledSave(async c=>{
  const user=c.get('user'),env=c.env,state=await site(env.DB),clubId=c.req.param('clubId');
  const form=z.object({actor:key,siteId:key,generation:positive,token:z.string().min(1).max(96),confirm:z.boolean(),code:z.string().length(6).optional()}).strict().safeParse(await readJson(c.req.raw,4096));
  if(!form.success||form.data.actor!==user.id||form.data.generation!==state.generation||form.data.siteId!==state.site_id)return denied();
  const ctx=await context(env.DB,state,user,clubId,true);needs(ctx,'roster');
  if(!ctx.club?.body.active)return denied();
  await limitSearch(env.DB,user);
  const digest=await archerDigest('CLUB',form.data.token);
  const join=await env.DB.prepare(`SELECT p.code,p.person_id AS profile,t.user_id AS account,t.digest,u.name,t.bow FROM archer_tickets t
   JOIN archer_profiles p ON p.generation=t.generation AND p.user_id=t.user_id JOIN members m ON m.user_id=t.user_id AND m.active=1
   JOIN "user" u ON u.id=t.user_id WHERE t.kind='CLUB' AND t.generation=? AND t.digest=? AND t.expires>?`)
   .bind(state.generation,digest,Date.now()).first<Join&{code:string}>();
  if(!join)return unavailable();
  const existing=await get<Person>(env.DB,state.generation,'people',join.profile);
  if(existing&&!existing.body.guardianIds.includes(join.account))return unavailable();
  const duplicate=await env.DB.prepare(`SELECT 1 AS ok FROM aggregates WHERE generation=? AND collection='clubMemberships' AND deleted=0
    AND json_extract(body,'$.clubId')=? AND json_extract(body,'$.personId')=?`).bind(state.generation,clubId,join.profile).first();
  if(duplicate)fail('This archer is already on the roster. Edit their membership dates.',409);
  if(!form.data.confirm)return c.json({name:existing?.body.name??join.name,code:join.code});
  if(form.data.code!==join.code)return unavailable();
  const id=()=>crypto.randomUUID();
  await save(env,user,'membership',clubId,{id:id(),commandId:id(),expectedGeneration:state.generation,expectedVersion:0,reason:'Archer joined by code.',
    definition:{clubId,personId:join.profile,periods:[{id:id(),joinedOn:now().slice(0,10),leftOn:null}]},
    ...(!existing?{newPerson:{id:join.profile,name:join.name,bowTypes:[join.bow]}}:{})},join);
  return c.json({added:true});
 }));
 app.get('/api/clubs',async c=>c.json(await settledRead(c,user=>listClubs(c.env,user))));
 app.get('/api/clubs/:clubId',async c=>c.json(await settledRead(c,user=>readClub(c.env,user,c.req.param('clubId'),c.req.query()))));
 app.get('/api/clubs/:clubId/history',async c=>c.json(await settledRead(c,user=>readClubHistory(c.env,user,c.req.param('clubId'),c.req.query()))));
 app.get('/api/clubs/:clubId/relationship',async c=>c.json(await settledRead(c,user=>readClubRelationship(c.env,user,c.req.param('clubId'),c.req.query()))));
 app.post('/api/clubs',settledSave(async c=>c.json(await saveClub(c.env,c.get('user'),await readJson(c.req.raw,700_000)))));
 app.post('/api/clubs/:clubId/membership',settledSave(async c=>c.json(await saveClubMembership(c.env,c.get('user'),c.req.param('clubId')!,await readJson(c.req.raw,700_000)))));
 app.post('/api/clubs/:clubId/access',settledSave(async c=>c.json(await saveClubAuthority(c.env,c.get('user'),c.req.param('clubId')!,await readJson(c.req.raw,700_000)))));
}
