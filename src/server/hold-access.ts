import {HTTPException} from 'hono/http-exception';
import {accessEnd,dayEnd,endsBefore,nextDay,type AccessStatus,type EndingAccess,type ExtendAccess,type HoldAccess,type HoldInput} from '../domain/event-hold';
import {isClubDate} from '../domain/clubs';
import type {EventAction} from '../domain/event-management';
import {assignmentActive} from '../domain/scoring-assignments';
import {grantAllows,roundIdOf,type Entry,type Event,type Grant,type Round,type User} from '../domain/types';
import {independentKeepers} from './assignment-lifecycle';
import {site,type Aggregate,type AuthorizationGuard,type Change,type Env,type Site} from './db';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {rows} from './event-preparation';
import {reviewRounds} from './event-review';
import {hostedConfig} from './hosted-auth';
import {savedScoringAccess} from './self-scoring';

function deny(message:string,status:400|409=409):never{throw new HTTPException(status,{message});}
const changedAccess='Scoring access changed. Nothing was saved. Review it before postponing.';
const tasks=(grant:Grant)=>grant.actions??['score'];

/** Another assignment already does all of this work on that day, so this one needs nothing. */
function replaced(grant:Grant,active:readonly Grant[],dayEnds:string):boolean{
 const ended=!assignmentActive(grant),scoring=grantAllows(grant,'score');
 const others=active.filter(other=>other.id!==grant.id&&roundIdOf(other)===roundIdOf(grant)&&(!scoring||other.slot===grant.slot)&&
  // An ended card can pass to anyone. A current one keeps its own scorer.
  (ended||other.userId===grant.userId&&other.keeperId===grant.keeperId&&(other.mode??'digital')===(grant.mode??'digital')&&!endsBefore(other.expiresAt,dayEnds)));
 return grant.entryIds.every(id=>tasks(grant).every(task=>others.some(other=>other.entryIds.includes(id)&&grantAllows(other,task))));
}
interface Ending {row:Aggregate<Grant>;round:Round|undefined;status:AccessStatus}
/** Uses the rules for saving an assignment again. Extending never gives access a new assignment would refuse. */
async function endingAccess(env:Env,ctx:EventAccessContext,dayEnds:string):Promise<{ending:Ending[];guard:AuthorizationGuard}>{
 const {state}=ctx,all=await rows<Grant>(env,state,'grants',ctx.event.id),saved=all.filter(row=>!row.body.revoked);
 const rounds=new Map((await reviewRounds(env,ctx)).map(round=>[round.id,round as Round])),active=saved.map(row=>row.body).filter(grant=>assignmentActive(grant));
 const listed=Date.parse(dayEnds)<=Date.now()?[]:saved.filter(({body})=>endsBefore(body.expiresAt,dayEnds)&&
  !(grantAllows(body,'score')&&rounds.get(roundIdOf(body))?.status==='closed')&&!replaced(body,active,dayEnds));
 const items=listed.map(row=>row.body).filter(grant=>assignmentActive(grant)),current=new Set(items);
 if(!items.length)return {ending:listed.map(row=>({row,round:rounds.get(roundIdOf(row.body)),status:'ended'})),guard:ctx.guard};
 const entries=(await rows<Entry>(env,state,'entries',ctx.event.id)).map(row=>row.body),known=new Set(entries.map(entry=>entry.id)),archers=new Set(entries.map(entry=>entry.archerId));
 const people=[...new Set(items.flatMap(item=>[item.userId,item.keeperId]))],verified=hostedConfig(env)?' AND u.emailVerified=1':'';
 const accounts=new Set((await env.DB.prepare(`SELECT u.id FROM "user" u JOIN members m ON m.user_id=u.id WHERE m.active=1${verified} AND u.id IN (SELECT value FROM json_each(?))`)
  .bind(JSON.stringify(people)).all<{id:string}>()).results.map(row=>row.id));
 const access=await savedScoringAccess(env,state,ctx.event.body,items,entries,ctx.guard);
 // Removed access still shows who kept the other card.
 const keepers=await independentKeepers(env.DB,state,items,all.map(row=>row.body),access.guard);
 const pinned=(item:Grant)=>{
  const declaration=rounds.get(roundIdOf(item))?.policyDeclarations.find(row=>row.id===(item.policyDeclarationId??`${ctx.event.id}:initial`));
  return !!declaration&&(item.slot==='A'||declaration.policy==='double');
 };
 const allowed=(item:Grant)=>rounds.has(roundIdOf(item))&&item.entryIds.every(id=>known.has(id))&&accounts.has(item.userId)&&(accounts.has(item.keeperId)||archers.has(item.keeperId))&&
  (item.mode==='paper'||!grantAllows(item,'score')||item.keeperId===item.userId)&&(!grantAllows(item,'score')||pinned(item))&&!access.refused.has(item.id)&&!keepers.issues.has(item.id);
 const status=(row:Aggregate<Grant>):AccessStatus=>!current.has(row.body)?'ended':!allowed(row.body)?'review':grantAllows(row.body,'correct')&&!ctx.actions.includes('correct')?'corrections':'extend';
 const ending=listed.map(row=>({row,round:rounds.get(roundIdOf(row.body)),status:status(row)}));
 // Accounts can be switched off, and access can run out, without changing the event's history.
 const kept=ending.filter(item=>item.status==='extend').map(item=>item.row.body),needed=[...new Set(kept.flatMap(item=>[item.userId,...(accounts.has(item.keeperId)?[item.keeperId]:[])]))];
 return {ending,guard:{conditions:[...keepers.guard.conditions,`NOT EXISTS(SELECT 1 FROM json_each(?) needed WHERE NOT EXISTS(SELECT 1 FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=needed.value AND m.active=1${verified}))`],
  values:[...keepers.guard.values,JSON.stringify(needed)]}};
}
/** What postponing to this day would leave without scoring access. Reads only. */
export async function readHoldAccess(env:Env,user:User,eventId:string,date:unknown):Promise<HoldAccess>{
 if(!isClubDate(date)||!isClubDate(nextDay(date)))deny('Choose a valid date.',400);
 const state=await site(env.DB),ctx=await authorizeEventAction(env.DB,state,user,eventId,'configure'),canExtend=ctx.actions.includes('assign-tasks');
 const {timezone}=ctx.event.body,dayEnds=dayEnd(date,timezone),until=accessEnd(date,timezone),{ending}=await endingAccess(env,ctx,dayEnds);
 const named=canExtend&&ending.length?new Map((await env.DB.prepare('SELECT id,name FROM "user" WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify([...new Set(ending.map(item=>item.row.body.userId))])).all<{id:string;name:string}>()).results.map(row=>[row.id,row.name])):new Map<string,string>();
 const assignments=!canExtend?[]:ending.map(({row,round,status}):EndingAccess=>({id:row.id,version:row.version,name:named.get(row.body.userId)??row.body.keeperName,round:round?.name??'',
  archers:row.body.entryIds.length,actions:tasks(row.body),selfScoring:row.body.selfScoring===true,expiresAt:row.body.expiresAt,status})).sort((a,b)=>a.name.localeCompare(b.name)||a.round.localeCompare(b.round)||a.id.localeCompare(b.id));
 await authorizeEventAction(env.DB,state,user,eventId,'configure');
 return {siteId:state.site_id,generation:state.generation,revision:state.revision,eventId,date,timezone,dayEnds,until,ending:ending.length,canExtend,assignments};
}
/** Read from the versions the organizer reviewed, so a retry always needs the same permissions. */
export async function holdActionsRequired(env:Env,state:Site,input:HoldInput):Promise<EventAction[]>{
 if(input.action!=='postpone'||!input.extendAccess)return ['configure'];
 const corrects=await env.DB.prepare(`SELECT 1 AS ok FROM json_each(?) w JOIN journal j ON j.generation=? AND j.collection='grants' AND j.entity_id=json_extract(w.value,'$.id') AND j.version=json_extract(w.value,'$.expectedVersion') AND j.deleted=0
  WHERE EXISTS(SELECT 1 FROM json_each(j.body,'$.actions') WHERE value='correct') LIMIT 1`).bind(JSON.stringify(input.extendAccess.assignments),state.generation).first();
 return ['configure','assign-tasks',...(corrects?['correct' as const]:[])];
}
export async function extendForHold(env:Env,ctx:EventAccessContext,event:Event,{until,assignments}:ExtendAccess){
 if(!isClubDate(nextDay(event.date))||until!==accessEnd(event.date,event.timezone))deny(changedAccess);
 const {ending,guard}=await endingAccess(env,ctx,dayEnd(event.date,event.timezone)),offered=new Map(ending.filter(item=>item.status==='extend').map(item=>[item.row.id,item.row]));
 const chosen=assignments.map(({id,expectedVersion})=>{const row=offered.get(id);if(!row||row.version!==expectedVersion)deny(changedAccess);return row;});
 const first=chosen.map(row=>row.body.expiresAt).reduce((a,b)=>Date.parse(a)<Date.parse(b)?a:b);
 return {changes:chosen.map((row):Change=>({collection:'grants',id:row.id,before:row,body:{...row.body,expiresAt:until}})),
  before:chosen.map(row=>({id:row.id,expiresAt:row.body.expiresAt})),after:chosen.map(row=>({id:row.id,expiresAt:until})),
  // An assignment that ends while this is being saved stays ended.
  ctx:{...ctx,guard:{conditions:[...guard.conditions,"julianday(?)>julianday('now')"],values:[...guard.values,first]}}};
}
