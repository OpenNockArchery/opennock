import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Entry,Grant,LaneVisit,Movement,User} from '../domain/types';
import {grantAllows,roundIdOf} from '../domain/types';
import {assignmentAt,capturedDivision,setupDivision} from '../domain/assignments';
import {roundPreset} from '../domain/rounds';
import {activeGrant,rawBootstrap} from './access';
import {commit,get,hash,id,list,now,site,type Env,type Guard,type Site} from './db';
import {loadRound,pinRound,roundGuards} from './rounds';
import {readJson} from './request';
import {settledSave} from './settled-read';

const key=z.string().min(1).max(200),text=z.string().trim().min(1).max(200);
const schema=z.object({id:key,eventId:key,roundId:key,kind:z.enum(['group-move','entry-assignment','entry-setup']),firstEnd:z.number().int().positive().max(1000),groupId:key.nullable().optional(),entryId:key.optional(),laneId:key.nullable(),reason:z.string().trim().min(1).max(2000),entries:z.array(z.object({entryId:key,expectedVisitId:key.nullable(),bow:text,division:z.string().trim().max(200),distance:z.number().finite().positive().max(1000),unit:z.enum(['m','yd']),face:text}).strict()).min(1).max(1000)}).strict();
type Input=z.infer<typeof schema>;
function deny(message:string,status:400|403|404|409=400):never{throw new HTTPException(status,{message});}
function laneGrants<T extends Grant>(user:User,grants:T[],eventId:string,roundId:string,entryId:string):T[]{
  return grants.filter(grant=>grant.userId===user.id&&grant.eventId===eventId&&(!grant.roundId||grant.roundId===roundId)&&grant.entryIds.includes(entryId)&&activeGrant(grant)&&grantAllows(grant,'assign-lane'));
}
async function replay(env:Env,state:Site,user:User,movement:Movement,requestHash:string){
  if(movement.actorId!==user.id)deny('This movement belongs to another actor.',403);
  if(movement.requestHash!==requestHash)deny('This movement ID already identifies a different change.',409);
  const rows=await env.DB.prepare(`SELECT body FROM aggregates WHERE generation=? AND collection='laneVisits' AND deleted=0 AND id IN (SELECT value FROM json_each(?))`).bind(state.generation,JSON.stringify(movement.visitIds)).all<{body:string}>();
  const byId=new Map(rows.results.map(row=>{const visit=JSON.parse(row.body) as LaneVisit;return [visit.id,visit];}));
  if(movement.visitIds.some(id=>!byId.has(id)))deny('The committed movement history is unavailable. Keep this receipt for recovery.',409);
  const visits=movement.visitIds.map(id=>byId.get(id)!);
  // A receipt needs the same permission as the change, even for the person who made it.
  if(!user.roles.includes('admin')){
    const grants=await list<Grant>(env.DB,state.generation,'grants');
    if(visits.some(visit=>!laneGrants(user,grants,movement.eventId,movement.roundId,visit.entryId).length))deny('You no longer have permission to change these assignments. Ask an organizer whether this change was saved.',403);
  }
  return {movement,visits,warnings:movement.warnings};
}
function appendVisits(db:D1Database,state:Site,visits:LaneVisit[],marker:string){
  const encoded=JSON.stringify(visits);
  return [
    db.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted)
      SELECT ?,'laneVisits',json_extract(value,'$.id'),1,json_extract(value,'$.eventId'),json_extract(value,'$.entryId'),NULL,value,0
      FROM json_each(?) WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(state.generation,encoded,marker),
    db.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at)
      SELECT ?,?,'laneVisits',json_extract(value,'$.id'),1,value,0,json_extract(value,'$.at')
      FROM json_each(?) WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,state.generation,encoded,marker),
  ];
}
function sameSet(first:string[],second:string[]){return first.length===second.length&&new Set(first).size===first.length&&first.every(id=>second.includes(id));}

async function executeMovement(env:Env,user:User,value:Input,requestHash:string){
  const initial=await site(env.DB),prior=await get<Movement>(env.DB,initial.generation,'movements',value.id);
  if(prior)return replay(env,initial,user,prior.body,requestHash);
  if(new Set(value.entries.map(entry=>entry.entryId)).size!==value.entries.length)deny('An entry can appear only once in a movement.');
  const data=await rawBootstrap(env.DB,initial,user),state={...initial,revision:data.revision},context=await loadRound(env.DB,state,value);
  if(!context)deny('Round not found.',404);
  // Ask for permission before anything that depends on the round's records, so a refusal says nothing about them.
  if(!user.roles.includes('admin')&&value.entries.some(entry=>!laneGrants(user,data.grants,value.eventId,value.roundId,entry.entryId).length))deny('You need permission to change these assignments.',403);
  if(context.round.status==='closed'||['published','closed'].includes(context.event.body.status))deny('This round is closed. Reopen it through the authorized review flow before changing future assignments.',409);
  const preset=roundPreset(data,context.round);if(!preset)deny('Pinned round rules are unavailable.',409);
  if(value.firstEnd>preset.ends)deny('Choose an effective end in this round.');
  const entries=data.entries.filter(entry=>entry.eventId===value.eventId),group=value.groupId?data.groups.find(group=>group.id===value.groupId&&group.eventId===value.eventId):undefined;
  if(value.groupId&&!group)deny('Choose a group in this event.');
  if(value.laneId&&!data.lanes.some(lane=>lane.id===value.laneId))deny('Choose an existing lane.');
  const scope={eventId:value.eventId,roundId:value.roundId,end:value.firstEnd};
  const resolution=(entry:Entry)=>assignmentAt(data,{...scope,entryId:entry.id});
  const hasHistory=(entry:Entry)=>data.laneVisits.some(visit=>visit.eventId===value.eventId&&roundIdOf(visit)===value.roundId&&visit.entryId===entry.id);
  const effectiveGroup=(entry:Entry):string|null=>{const result=resolution(entry);if(result.status==='ambiguous'||result.status==='missing'&&hasHistory(entry))deny('An entry has missing or conflicting assignment history. Review it before moving the group.',409);return result.status==='resolved'?result.visit.groupId:entry.groupId;};
  const groupMembers=(groupId:string)=>entries.filter(entry=>{
    // An unrelated entry with damaged history cannot change this group's
    // membership. A possible past/present member still requires resolution.
    const couldBelong=entry.groupId===groupId||data.laneVisits.some(visit=>visit.eventId===value.eventId&&roundIdOf(visit)===value.roundId&&visit.entryId===entry.id&&visit.groupId===groupId);
    return couldBelong&&effectiveGroup(entry)===groupId;
  });
  let affected:Entry[];
  if(value.kind==='group-move'){
    if(!group||value.entryId)deny('Choose one group for this movement.');
    affected=groupMembers(group.id);
  }else{
    if(!value.entryId)deny('Choose one entry for this change.');
    const entry=entries.find(entry=>entry.id===value.entryId);if(!entry)deny('Entry not found.',404);affected=[entry];
    if(value.kind==='entry-assignment'&&!Object.hasOwn(value,'groupId'))deny('Explicitly choose a group or leave this entry ungrouped.');
  }
  if(!sameSet(value.entries.map(entry=>entry.entryId),affected.map(entry=>entry.id)))deny('Group membership or the selected entries changed. Review every affected entry before applying.',409);
  const assignments=new Map(affected.map(entry=>[entry.id,resolution(entry)]));
  const sourceVisits:LaneVisit[]=[],guards:Guard[]=[...roundGuards(context)],guardedGrants=new Set<string>();
  for(const entry of affected){
    const expected=value.entries.find(item=>item.entryId===entry.id)!,resolved=assignments.get(entry.id)!;
    if(resolved.status==='ambiguous'||resolved.status==='missing'&&hasHistory(entry))deny('Assignment history is missing or ambiguous. Keep the original records and review this entry.',409);
    const current=resolved.status==='resolved'?resolved.visit:undefined;
    if((current?.id??null)!==expected.expectedVisitId)deny('An assignment changed. Refresh the movement preview before applying.',409);
    const history=data.laneVisits.filter(visit=>visit.eventId===value.eventId&&roundIdOf(visit)===value.roundId&&visit.entryId===entry.id);
    if(history.some(visit=>!visit.supersededAt&&visit.firstEnd>value.firstEnd))deny('A later assignment is already scheduled. Changes must follow the existing end sequence.',409);
    if(data.scores.some(score=>score.eventId===value.eventId&&roundIdOf(score)===value.roundId&&score.entryId===entry.id&&score.receivedAt&&score.end>=value.firstEnd))deny('Received scores already use this end or a later end. Choose a future end or apply an attributable context correction.',409);
    if(!user.roles.includes('admin')){
      const authority=laneGrants(user,data.grants,value.eventId,value.roundId,entry.id);
      if(!authority.length)deny('You need permission to change these assignments.',403);
      // Moving archers changes where they shoot. What they shoot with, and at, stays with an organizer.
      const division=(name:string)=>setupDivision(entry,name,current),{bow,distance,unit,face}=expected;
      if(value.kind==='entry-setup'||bow!==(current?.setup?.bow??entry.bow)||division(expected.division)!==division(current?.setup?.division??entry.division)
        ||distance!==(current?.distance??entry.distance)||unit!==(current?.unit??entry.unit??preset.unit)||face!==(current?.face??entry.face??preset.face))
        deny('Only an organizer can change an archer’s bow, division, distance or target face.',403);
      const grant=authority[0] as Grant&{_version:number};if(!guardedGrants.has(grant.id)){guards.push({collection:'grants',id:grant.id,version:grant._version});guardedGrants.add(grant.id);}
    }
    if(current){sourceVisits.push(current);guards.push({collection:'laneVisits',id:current.id,version:(current as LaneVisit&{_version:number})._version});}
  }
  const single=affected[0],singleCurrent=assignments.get(single.id)!;
  const currentGroup=singleCurrent.status==='resolved'?singleCurrent.visit.groupId:single.groupId;
  const currentLane=singleCurrent.status==='resolved'?singleCurrent.visit.laneId:currentGroup?data.groups.find(group=>group.id===currentGroup)?.laneId??null:single.laneId;
  const targetGroup=value.kind==='group-move'?group!.id:value.kind==='entry-setup'?currentGroup:value.groupId??null;
  if(value.kind==='entry-setup'&&((Object.hasOwn(value,'groupId')&&value.groupId!==currentGroup)||value.laneId!==currentLane))deny('Setup changes retain the current group and lane. Use an explicit assignment change to move this entry.');
  if(value.kind==='entry-assignment'&&group){
    const members=groupMembers(group.id),lanes=new Set(members.map(entry=>{const current=resolution(entry);return current.status==='resolved'?current.visit.laneId:group.laneId;}));
    const inherited=members.length?[...lanes][0]:group.laneId;
    if(lanes.size>1)deny('The destination group has conflicting lane assignments. Review the group before joining.',409);
    if(value.laneId!==inherited)deny('Joining this group must inherit its effective lane. Review the destination before applying.');
  }
  const at=now(),visits:LaneVisit[]=affected.map(entry=>{
    const setup=value.entries.find(item=>item.entryId===entry.id)!,resolved=assignments.get(entry.id)!,previous=resolved.status==='resolved'?resolved.visit:undefined;
    return {id:id(),eventId:value.eventId,roundId:value.roundId,entryId:entry.id,groupId:targetGroup,laneId:value.laneId,firstEnd:value.firstEnd,lastEnd:null,sequence:(previous?.sequence??0)+1,...(previous?{previousVisitId:previous.id}:{}),movementId:value.id,reason:value.reason,distance:setup.distance,unit:setup.unit,face:setup.face,setup:{bow:setup.bow,division:setupDivision(entry,setup.division,previous),archerNumber:entry.archerNumber},at,actorId:user.id,kind:'visit'};
  });
  // Another of the archer's entries elsewhere at this end is informational.
  // Group numbers are enough; lanes are optional and groups can share them.
  const warnings=new Set<string>(),nextData={...data,laneVisits:[...data.laneVisits,...visits]};
  // An entry with no recorded assignment still declares its starting group.
  const placement=(entry:Entry)=>{const result=assignmentAt(nextData,{...scope,entryId:entry.id});if(result.status==='resolved')return [{groupId:result.visit.groupId,laneId:result.visit.laneId}];return result.status==='missing'&&!hasHistory(entry)?[{groupId:entry.groupId,laneId:null}]:[];};
  for(const entry of affected){
    const mine=assignmentAt(nextData,{...scope,entryId:entry.id});
    if(mine.status!=='resolved')deny('The proposed movement would create ambiguous history.',409);
    const prior=assignments.get(entry.id)!,before=prior.status==='resolved'?prior.visit:undefined,after=mine.visit;
    if(!before?.setup||before.setup.bow!==after.setup!.bow||capturedDivision(entry,before.setup.division)!==capturedDivision(entry,after.setup!.division)||before.distance!==after.distance||before.unit!==after.unit||before.face!==after.face)warnings.add(`Archer #${entry.archerNumber} has a changed or newly recorded setup. Equipment readiness needs review; prior checks do not confirm this setup.`);
    const others=entries.filter(other=>other.id!==entry.id&&other.archerId===entry.archerId&&other.status==='accepted').flatMap(placement);
    // One conflict, one warning: a different lane already says they are apart.
    if(others.some(other=>after.laneId&&other.laneId&&after.laneId!==other.laneId))warnings.add(`Archer #${entry.archerNumber} has another entry on a different lane for this end.`);
    else if(others.some(other=>after.groupId&&other.groupId&&after.groupId!==other.groupId))warnings.add(`Archer #${entry.archerNumber} has another entry in a different group for this end.`);
  }
  const movement:Movement={id:value.id,eventId:value.eventId,roundId:value.roundId,firstEnd:value.firstEnd,kind:value.kind,...(value.groupId!==undefined?{groupId:value.groupId}:{}),...(value.entryId?{entryId:value.entryId}:{}),laneId:value.laneId,reason:value.reason,actorId:user.id,at,visitIds:visits.map(visit=>visit.id),warnings:[...warnings],requestHash};
  const auditBefore={eventId:value.eventId,roundId:value.roundId,visits:sourceVisits};
  // Bound encoded parameters and audit rows as well as entry count. Repeated
  // long descriptions must fail before any history or receipt is committed.
  const encodedBytes=(value:unknown)=>new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if(encodedBytes(visits)>1_000_000||encodedBytes(auditBefore)>1_000_000||encodedBytes(movement)>1_000_000)deny('This movement exceeds the supported history size. Use shorter setup descriptions or a shorter reason.');
  let saved:boolean;
  try{saved=await commit(env.DB,state,user,[...pinRound(context),{collection:'movements',id:movement.id,before:null,body:movement}],{kind:'round-movement',before:auditBefore,after:movement,reason:value.reason},guards,marker=>appendVisits(env.DB,state,visits,marker),state.revision);}
  catch(error){const raced=await get<Movement>(env.DB,state.generation,'movements',value.id);if(raced)return replay(env,state,user,raced.body,requestHash);throw error;}
  if(!saved){const raced=await get<Movement>(env.DB,state.generation,'movements',value.id);if(raced)return replay(env,state,user,raced.body,requestHash);deny('Assignments, scores or authority changed during this movement. Refresh and review before applying.',409);}
  return {movement,visits,warnings:movement.warnings};
}
export async function saveMovement(env:Env,user:User,input:unknown){
  const parsed=schema.safeParse(input);if(!parsed.success)deny('Choose a round, effective end, assignment and actual setup for every affected entry.');
  const requestHash=await hash(JSON.stringify(parsed.data));
  try{return await executeMovement(env,user,parsed.data,requestHash);}
  catch(error){
    // A concurrent retry may have committed after the first receipt lookup but
    // before validation. The original actor-bound receipt wins over stale views.
    const state=await site(env.DB),raced=await get<Movement>(env.DB,state.generation,'movements',parsed.data.id);
    if(raced)return replay(env,state,user,raced.body,requestHash);throw error;
  }
}
export function movementRoutes(app:Hono<AppEnv>){app.post('/api/movements',settledSave(async c=>c.json(await saveMovement(c.env,c.get('user'),await readJson(c.req.raw,1_000_000)))));}
