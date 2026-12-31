import type {Hono,MiddlewareHandler} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Bootstrap,User} from '../domain/types';
import {roundIdOf} from '../domain/types';
import type {Note,NoteRevision,Goal,GoalRevision,GoalDefinition,ActivityDeclaration,GoalEvidence} from '../domain/coaching';
import {evaluateGoal,latestActivity,latestGoalEvidence,validateGoalDefinition} from '../domain/coaching';
import {goalDefinitionSchema,noteSchema,goalSchema,activityDeclarationSchema,goalEvidenceSchema} from './coaching-schema';
import {canCoach,canManageProgress,canReadCoachingScope,filterBootstrap,rawBootstrap} from './access';
import {hasRole} from './auth';
import {roundPolicy,roundPreset} from '../domain/rounds';
import {entryResult} from '../domain/scoring';
import {commit,get,hash,now,site,type Env} from './db';
import {loadRound,pinRound,roundGuards} from './rounds';
import {readJson} from './request';
import {limitAccount} from './account-limits';
import {settled,settledSave} from './settled-read';

const key=z.string().min(1).max(200),revision=z.number().int().nonnegative(),reason=z.string().trim().min(1).max(2000);
function fail(message:string,status:400|403|404|409=400):never{throw new HTTPException(status,{message});}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const result=schema.safeParse(input);if(!result.success)fail('Some coaching fields have an invalid format.');return result.data;}
export async function coachingSnapshot(env:Env,user:User){
 const member=await env.DB.prepare('SELECT user_id FROM members WHERE user_id=? AND active=1 AND roles=?').bind(user.id,JSON.stringify(user.roles)).first();
 if(!member)fail('Your current membership no longer permits this coaching request.',403);
 const sessionId=(user as User&{sessionId?:string}).sessionId;
 if(sessionId&&!await env.DB.prepare('SELECT id FROM "session" WHERE id=? AND userId=?').bind(sessionId,user.id).first())fail('Sign in again before continuing.',403);
 const state=await site(env.DB),data=await rawBootstrap(env.DB,state,user);return {state:{...state,revision:data.revision},data};
}
function permitted(user:User,data:Bootstrap,archerId:string,scope:Parameters<typeof canReadCoachingScope>[2]={archerId}){
 const person=data.people.find(p=>p.id===archerId);if(!person)fail('Archer not found.',404);
 if(!canManageProgress(user,person,data))fail('Access to this archer’s private progress is required.',403);
 if(!canReadCoachingScope(user,data,scope))fail('Private coaching is withheld while your independent scoring assignment has incomplete records.',403);
}
function bounded(value:unknown){if(new TextEncoder().encode(JSON.stringify(value)).byteLength>900_000)fail('This history exceeds the local review size limit. No changes were made.');}
const canonical=<T>(value:T):T=>JSON.parse(JSON.stringify(value));
function sameGeneration(current:number,original:number){if(current!==original)fail('The site was restored. Reload before retrying this coaching command.',409);}
function activityPermitted(user:User,data:Bootstrap,scope:{eventId:string;roundId:string}){
 if(!hasRole(user,'admin'))fail('Administrator access is required to declare a round’s activity.',403);
 if(data.entries.filter(e=>e.eventId===scope.eventId).some(e=>!canReadCoachingScope(user,data,{archerId:e.archerId,eventId:e.eventId,roundId:scope.roundId,entryId:e.id})))fail('Finish or revoke independent scoring before changing this round’s progress eligibility.',403);
}
const noteInput=z.object({id:key.optional(),commandId:key,expectedVersion:revision.default(0),entryId:key,eventId:key,roundId:key.optional(),end:z.number().int().positive().nullable(),text:z.string().trim().min(1).max(10000),kind:z.enum(['observation','reflection','trigger']).default('observation'),reason:z.string().trim().max(2000).default(''),
 // Only sent where the form offers the choice. An older device leaves it out, which means private.
 shared:z.boolean().optional(),
 // Who the text was written as. An older device leaves it out.
 side:z.enum(['archer','coach']).optional()}).strict();
/** Whether this person ever had coaching access to this archer. Accounts, profiles and
 * coaching groups keep every version in the journal, so ended access still shows. */
async function hasCoached(db:D1Database,generation:number,userId:string,archerId:string){
 return !!await db.prepare(`SELECT 1 AS found WHERE
  EXISTS(SELECT 1 FROM journal j WHERE j.generation=?1 AND j.collection='identities' AND j.entity_id=?2 AND EXISTS(SELECT 1 FROM json_each(j.body,'$.roles') WHERE value='admin'))
  OR EXISTS(SELECT 1 FROM journal j WHERE j.generation=?1 AND j.collection='people' AND j.entity_id=?3 AND EXISTS(SELECT 1 FROM json_each(j.body,'$.coachIds') WHERE value=?2))
  OR EXISTS(SELECT 1 FROM journal j WHERE j.generation=?1 AND j.collection='cohorts' AND instr(j.body,?2)>0
   AND EXISTS(SELECT 1 FROM json_each(j.body,'$.coachIds') WHERE value=?2) AND EXISTS(SELECT 1 FROM json_each(j.body,'$.archerIds') WHERE value=?3))`)
  .bind(generation,userId,archerId).first();
}

export async function saveNote(env:Env,user:User,input:unknown){
 const value=parse(noteInput,input),{state,data}=await coachingSnapshot(env,user),entry=data.entries.find(e=>e.id===value.entryId&&e.eventId===value.eventId);if(!entry)fail('Entry not found.',404);
 const scope={archerId:entry.archerId,eventId:value.eventId,roundId:roundIdOf(value),entryId:entry.id,end:value.end};
 const context=await loadRound(env.DB,state,value);if(!context)fail('Round not found.',404);permitted(user,data,entry.archerId,scope);const preset=roundPreset(data,context.round);if(!preset)fail('Pinned rules are unavailable.',409);
 if(value.end!==null&&value.end>preset.ends)fail('Choose an end in this round.');
 const commandId=value.commandId,noteId=value.id??commandId,fingerprint=await hash(JSON.stringify({...value,id:noteId,commandId})),before=await get<Note>(env.DB,state.generation,'notes',noteId);
 const replay=async()=>{const current=await coachingSnapshot(env,user);sameGeneration(current.state.generation,state.generation);permitted(user,current.data,entry.archerId,scope);const prior=await get<Note>(env.DB,current.state.generation,'notes',noteId);const found=prior?.body.history?.find(h=>h.id===commandId);if(!found)return null;if(found.actorId!==user.id)fail('This note command belongs to another author.',403);if(found.requestHash!==fingerprint)fail('This note command identifies different content.',409);return {note:{...prior!.body,_version:prior!.version}};};
 if(before?.body.history?.some(h=>h.id===commandId))return (await replay())!;
 if(before&&(before.body.authorId!==user.id||before.body.entryId!==entry.id||before.body.eventId!==entry.eventId||roundIdOf(before.body)!==context.round.id||before.body.end!==value.end||(before.body.kind??'observation')!==value.kind))fail('Only the author can revise a note, and its original context and kind cannot change.',403);
 if((before?.version??0)!==value.expectedVersion)fail('This note changed. Your draft is retained; review the latest version before saving.',409);
 if(before&&!value.reason)fail('Explain why this observation is being amended.');
 // Recorded once, so nobody has to guess later from today’s roles. An older note without it stays without it.
 const side=before?before.body.side:canCoach(user,data.people.find(p=>p.id===entry.archerId),data)?'coach' as const:'archer' as const;
 // Text written for one audience is never saved for another. Only a coach is offered the sharing choice, so sending it says who wrote this.
 if(value.side==='archer'&&value.shared!==undefined)fail('Only a coach’s note can be shared with the archer.');
 const writtenAs=value.side??(value.shared===undefined?undefined:'coach');
 if(writtenAs&&writtenAs!==(side??'coach'))fail('Who can read this note has changed. Check it, then save again. Your text is kept.',409);
 // An older device doesn’t say, and may have called this private.
 if(!writtenAs&&side==='archer'&&await hasCoached(env.DB,state.generation,user.id,entry.archerId))fail('This note wasn’t saved, because the archer could read it. Reload Open Nock, then choose who can read it. Your text is kept.',409);
 const sharing=value.shared?{shared:true as const}:{};
 const at=now(),result=entryResult(entry,data.scores,preset,roundPolicy(context.round),context.round.id),ends=result.ends.filter(e=>value.end===null||e.end===value.end),scores=data.scores.filter(s=>s.eventId===entry.eventId&&s.entryId===entry.id&&roundIdOf(s)===context.round.id&&(value.end===null||s.end===value.end));
 const activity=latestActivity(data.activityDeclarations??[],{eventId:entry.eventId,roundId:context.round.id});
 const captured:NoteRevision['context']={sourceRevision:state.revision,scoreRefs:scores.map(s=>({id:s.id,revision:s.revision})),total:scores.length?ends.reduce((sum,e)=>sum+e.total,0):null,status:value.end===null?result.status:ends[0]?.comparison.status??'unscored',...(activity.status==='resolved'?{activityDeclarationId:activity.declaration.id}:{})};
 const priorHistory:NoteRevision[]=before?.body.history??(before?[{id:`legacy:${await hash(before.id)}`,version:before.version,text:before.body.text,at:before.body.updatedAt,actorId:before.body.authorId,actorName:before.body.authorName,reason:'Original note retained; historical calculation context was not captured.',requestHash:'legacy',context:{sourceRevision:0,scoreRefs:[],total:null,status:'Historical context unavailable'}}]:[]);
 if(priorHistory.length>=200)fail('This note has reached the local revision limit. Its history is retained.');
 const history:NoteRevision[]=[...priorHistory,{id:commandId,version:(before?.version??0)+1,text:value.text,at,actorId:user.id,actorName:user.name,reason:value.reason||'Initial observation',requestHash:fingerprint,context:captured,...sharing}];
 const note:Note=canonical({id:noteId,entryId:entry.id,eventId:entry.eventId,roundId:context.round.id,end:value.end,kind:value.kind,authorId:user.id,authorName:before?.body.authorName??user.name,text:value.text,createdAt:before?.body.createdAt??at,updatedAt:at,revision:(before?.version??0)+1,history,...(side?{side}:{}),...sharing});bounded(note);parse(noteSchema,note);
 let saved:boolean;try{saved=await commit(env.DB,state,user,[...pinRound(context),{collection:'notes',id:noteId,before,body:note}],{kind:before?'coach-note-amended':'coach-note',entryId:entry.id,before:before?.body,after:note,reason:value.reason||undefined},roundGuards(context),undefined,state.revision);}catch(error){const raced=await replay();if(raced)return raced;throw error;}
 if(!saved){const raced=await replay();if(raced)return raced;fail('The note, records or permissions changed. Review before saving; your draft is retained.',409);}
 return {note:{...note,_version:(before?.version??0)+1}};
}

export async function saveGoal(env:Env,user:User,input:unknown){
 const raw=parse(z.object({id:key.optional(),commandId:key,expectedVersion:revision.default(0),archerId:key,reason:z.string().trim().max(2000).default('')}).passthrough(),input);
 const {id:providedId,commandId:providedCommandId,expectedVersion,archerId,reason:why,...definitionInput}=raw;
 const definition=parse(goalDefinitionSchema,definitionInput) as GoalDefinition,errors=validateGoalDefinition(definition);if(errors.length)fail(errors.join(' '));
 const {state,data}=await coachingSnapshot(env,user);permitted(user,data,archerId);
 if(definition.type==='score'&&!data.presets.some(p=>p.id===definition.criteria?.presetId&&p.version===definition.criteria?.presetVersion))fail('Choose an existing scoring rule version.');
 const commandId=providedCommandId,goalId=providedId??commandId,fingerprint=await hash(JSON.stringify({goalId,commandId,expectedVersion,archerId,reason:why,definition})),before=await get<Goal>(env.DB,state.generation,'goals',goalId);
 const replay=async()=>{const current=await coachingSnapshot(env,user);sameGeneration(current.state.generation,state.generation);permitted(user,current.data,archerId);const prior=await get<Goal>(env.DB,current.state.generation,'goals',goalId),found=prior?.body.history?.find(h=>h.id===commandId);if(!found)return null;if(found.actorId!==user.id)fail('This goal command belongs to another author.',403);if(found.requestHash!==fingerprint)fail('This goal command identifies different content.',409);return {goal:{...prior!.body,_version:prior!.version}};};
 if(before?.body.history?.some(h=>h.id===commandId))return (await replay())!;
 if(before&&(before.body.authorId!==user.id||before.body.archerId!==archerId))fail('Only the author can revise this goal for its original archer.',403);
 if((before?.version??0)!==expectedVersion)fail('This goal changed. Review the latest version before saving.',409);
 if(before&&!before.body.history?.length)fail('This historical goal has no captured requirements. Preserve it and create a new defined goal.',409);
 if(before&&!why)fail('Explain the goal revision.');
 if(before&&(before.body.type!==definition.type||before.body.activitySource!==definition.activitySource||before.body.unit!==definition.unit))fail('The kind and evidence unit of an existing goal cannot change. Create a separate goal.');
 if((before?.body.history?.length??0)>=200)fail('This goal has reached the local revision limit. Its history is retained.');
 const at=now(),history:GoalRevision[]=[...(before?.body.history??[]),{id:commandId,version:(before?.version??0)+1,at,actorId:user.id,actorName:user.name,reason:why||'Initial goal',requestHash:fingerprint,definition}];
 const goal:Goal=canonical({...definition,id:goalId,archerId,authorId:user.id,authorName:before?.body.authorName??user.name,createdAt:before?.body.createdAt??at,updatedAt:at,revision:(before?.version??0)+1,history});bounded(goal);parse(goalSchema,goal);
 let saved:boolean;try{saved=await commit(env.DB,state,user,[{collection:'goals',id:goalId,before,body:goal}],{kind:before?'goal-revised':'goal-created',before:before?.body,after:goal,reason:why||undefined},[],undefined,state.revision);}catch(error){const raced=await replay();if(raced)return raced;throw error;}
 if(!saved){const raced=await replay();if(raced)return raced;fail('The goal or coaching permissions changed. Review before retrying.',409);}
 return {goal:{...goal,_version:(before?.version??0)+1}};
}

export async function declareActivity(env:Env,user:User,input:unknown):Promise<{declaration:ActivityDeclaration}>{
 if(!hasRole(user,'admin'))fail('Administrator access is required to declare a round’s activity.',403);
 const value=parse(z.object({id:key,eventId:key,roundId:key,environment:z.enum(['practice','competition','unknown']),occurredOn:z.iso.date(),reason,expectedPreviousId:key.nullable(),expectedRevision:revision}).strict(),input),{state,data}=await coachingSnapshot(env,user),fingerprint=await hash(JSON.stringify(value));
 const context=await loadRound(env.DB,state,value);if(!context)fail('Round not found.',404);
 activityPermitted(user,data,value);
 const replay=async()=>{const current=await coachingSnapshot(env,user);sameGeneration(current.state.generation,state.generation);activityPermitted(user,current.data,value);const prior=await get<ActivityDeclaration>(env.DB,current.state.generation,'activityDeclarations',value.id);if(!prior)return null;if(prior.body.actorId!==user.id||prior.body.requestHash!==fingerprint)fail('This activity command already identifies different content.',409);return {declaration:prior.body};};
 const prior=await get<ActivityDeclaration>(env.DB,state.generation,'activityDeclarations',value.id);if(prior)return (await replay())!;
 // An unrelated save elsewhere moves the revision. Only a change to this record needs another look, and the checks below find that.
 if(state.revision<value.expectedRevision)fail('The site changed. Review activity classification before retrying.',409);
 const latest=latestActivity(data.activityDeclarations??[],value);if(latest.status==='ambiguous')fail('Activity history requires review.',409);
 const previous=latest.status==='resolved'?latest.declaration:undefined;if((previous?.id??null)!==value.expectedPreviousId)fail('The activity declaration changed. Refresh before retrying.',409);
 const declaration:ActivityDeclaration=canonical({id:value.id,eventId:value.eventId,roundId:value.roundId,environment:value.environment,occurredOn:value.occurredOn,sequence:(previous?.sequence??0)+1,...(previous?{previousId:previous.id}:{}),actorId:user.id,at:now(),reason:value.reason,requestHash:fingerprint});parse(activityDeclarationSchema,declaration);
 let saved:boolean;try{saved=await commit(env.DB,state,user,[...pinRound(context),{collection:'activityDeclarations',id:declaration.id,before:null,body:declaration}],{kind:'round-activity-declared',before:previous,after:declaration,reason:value.reason},roundGuards(context),undefined,state.revision);}catch(error){const raced=await replay();if(raced)return raced;throw error;}
 if(!saved){const raced=await replay();if(raced)return raced;fail('Round activity or permissions changed. Refresh before retrying.',409);}
 return {declaration};
}

export async function saveGoalEvidence(env:Env,user:User,input:unknown):Promise<{evidence:GoalEvidence}>{
 const value=parse(z.object({id:key,goalId:key,goalVersion:z.number().int().positive(),rootId:key.optional(),previousId:key.optional(),quantity:z.number().finite().positive(),unit:z.string().trim().min(1).max(100),occurredOn:z.iso.date(),text:z.string().trim().min(1).max(2000),status:z.enum(['confirmed','retracted']),reason,expectedRevision:revision}).strict(),input),{state,data}=await coachingSnapshot(env,user),goal=data.goals.find(g=>g.id===value.goalId);if(!goal)fail('Goal not found.',404);permitted(user,data,goal.archerId);
 const fingerprint=await hash(JSON.stringify(value));
 const replay=async()=>{const current=await coachingSnapshot(env,user);sameGeneration(current.state.generation,state.generation);permitted(user,current.data,goal.archerId);const prior=await get<GoalEvidence>(env.DB,current.state.generation,'goalEvidence',value.id);if(!prior)return null;if(prior.body.actorId!==user.id||prior.body.requestHash!==fingerprint)fail('This evidence command already identifies different content.',409);return {evidence:prior.body};};
 const prior=await get<GoalEvidence>(env.DB,state.generation,'goalEvidence',value.id);if(prior)return (await replay())!;
 if(goal.type==='score'||!goal.history?.length||goal.revision!==value.goalVersion)fail('Choose the current revision of an activity or process goal.',409);
 if(goal.unit!==value.unit)fail('The evidence unit must match this goal.');
 if(state.revision<value.expectedRevision)fail('The goal or evidence changed. Refresh before recording this attestation.',409);
 const rootId=value.rootId??value.id,chain=(data.goalEvidence??[]).filter(e=>e.rootId===rootId),resolved=latestGoalEvidence(chain);if(resolved.excluded.length)fail('This evidence history needs review.',409);
 const previous=resolved.resolved[0];if((previous?.id)!==value.previousId)fail('The evidence changed. Review its latest revision.',409);
 if(!previous&&(rootId!==value.id||value.status==='retracted'))fail('Start a new evidence record before amending or retracting it.');
 if(previous&&(previous.actorId!==user.id||previous.goalId!==goal.id||previous.archerId!==goal.archerId))fail('Only the original author can amend this evidence for its original goal.',403);
 const evidence:GoalEvidence=canonical({id:value.id,rootId,goalId:goal.id,goalVersion:value.goalVersion,archerId:goal.archerId,sequence:(previous?.sequence??0)+1,...(previous?{previousId:previous.id}:{}),kind:goal.type,quantity:value.quantity,unit:value.unit,occurredOn:value.occurredOn,text:value.text,status:value.status,actorId:user.id,actorName:user.name,at:now(),reason:value.reason,requestHash:fingerprint});parse(goalEvidenceSchema,evidence);
 let saved:boolean;try{saved=await commit(env.DB,state,user,[{collection:'goalEvidence',id:evidence.id,before:null,body:evidence}],{kind:previous?'goal-evidence-amended':'goal-evidence-recorded',before:previous,after:evidence,reason:value.reason},[],undefined,state.revision);}catch(error){const raced=await replay();if(raced)return raced;throw error;}
 if(!saved){const raced=await replay();if(raced)return raced;fail('The goal, evidence or permissions changed. Refresh before retrying.',409);}
 return {evidence};
}

export function coachingRoutes(app:Hono<AppEnv>){
 const limited:MiddlewareHandler<AppEnv>=async(c,next)=>{await limitAccount(c.env.DB,'coaching:'+c.get('user').id,60);await next();};
 app.post('/api/notes',limited,settledSave(async c=>c.json(await saveNote(c.env,c.get('user'),await readJson(c.req.raw)))));
 app.post('/api/goals',limited,settledSave(async c=>c.json(await saveGoal(c.env,c.get('user'),await readJson(c.req.raw)))));
 app.post('/api/coaching/activity',limited,settledSave(async c=>c.json(await declareActivity(c.env,c.get('user'),await readJson(c.req.raw)))));
 app.post('/api/coaching/evidence',limited,settledSave(async c=>c.json(await saveGoalEvidence(c.env,c.get('user'),await readJson(c.req.raw)))));
 app.get('/api/coaching/progress',settled(async c=>{const user=c.get('user'),{data}=await coachingSnapshot(c.env,user),goal=data.goals.find(g=>g.id===c.req.query('goalId'));if(!goal)fail('Goal not found.',404);permitted(user,data,goal.archerId);return c.json({progress:evaluateGoal(goal,filterBootstrap(data,user))});}));
}
