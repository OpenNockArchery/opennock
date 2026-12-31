import {HTTPException} from 'hono/http-exception';
import type {Entry,Group,Grant,Lane,LaneVisit,Preset,ScoreEnd,User} from '../domain/types';
import {grantAllows,roundIdOf} from '../domain/types';
import {assignmentAt,setupDivision} from '../domain/assignments';
import {get,id,list,now,type Change,type Site} from './db';
import {loadRound} from './rounds';

/** Starting defaults may create a successor only before any capture assignment.
 * The caller commits these changes with the same site revision guard. */
export async function prepareStartingContexts(db:D1Database,state:Site,actor:User,changes:Change[]):Promise<Change[]>{
  const entries=changes.filter(change=>change.collection==='entries').filter(change=>{
    const old=change.before?.body as Entry|undefined,next=change.body as Entry;
    return !old||(['groupId','laneId','distance','unit','face','bow','division','archerNumber'] as const).some(key=>old[key]!==next[key]);
  });
  if(!entries.length)return [];
  const [grants,visits,scores]=await Promise.all([list<Grant>(db,state.generation,'grants'),list<LaneVisit>(db,state.generation,'laneVisits'),list<ScoreEnd>(db,state.generation,'scores')]);
  const result:Change[]=[];
  for(const change of entries){
    const entry=change.body as Entry;
    if(scores.some(s=>s.entryId===entry.id)||grants.some(g=>g.eventId===entry.eventId&&g.entryIds.includes(entry.id)&&(grantAllows(g,'score')||grantAllows(g,'correct'))))continue;
    const context=await loadRound(db,state,{eventId:entry.eventId});if(!context)throw new HTTPException(409,{message:'Starting round is unavailable.'});
    const preset=await get<Preset>(db,state.generation,'presets',`${context.round.presetId}@${context.round.presetVersion}`);if(!preset)throw new HTTPException(409,{message:'Starting rules are unavailable.'});
    const pendingGroup=changes.find(c=>c.collection==='groups'&&c.id===entry.groupId)?.body as Group|undefined;
    const group=entry.groupId?pendingGroup??(await get<Group>(db,state.generation,'groups',entry.groupId))?.body:undefined;
    const laneId=group?group.laneId:entry.laneId,lane=laneId?(await get<Lane>(db,state.generation,'lanes',laneId))?.body:undefined;
    const current=assignmentAt({laneVisits:visits},{eventId:entry.eventId,entryId:entry.id,end:1});
    if(current.status==='ambiguous')throw new HTTPException(409,{message:'Starting assignment history is ambiguous. Use an explicit reviewed assignment.'});
    if(visits.some(v=>v.entryId===entry.id&&roundIdOf(v)===entry.eventId&&v.firstEnd>1))throw new HTTPException(409,{message:'This round has effective assignment history. Use Groups & lanes to change its setup.'});
    const previous=current.status==='resolved'?current.visit:undefined;
    const visit:LaneVisit={id:id(),eventId:entry.eventId,roundId:entry.eventId,entryId:entry.id,groupId:entry.groupId,laneId,
      firstEnd:1,lastEnd:null,distance:entry.distance,unit:entry.unit??preset.body.unit,face:entry.face??lane?.face??preset.body.face,
      setup:{bow:entry.bow,division:setupDivision(entry,entry.division,previous),archerNumber:entry.archerNumber},sequence:(previous?.sequence??0)+1,
      ...(previous?{previousVisitId:previous.id}:{}),at:now(),actorId:actor.id,kind:'assignment',reason:'Starting setup prepared before capture access.'};
    result.push({collection:'laneVisits',id:visit.id,before:null,body:visit});
  }
  return result;
}
