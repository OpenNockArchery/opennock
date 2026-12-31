import {HTTPException} from 'hono/http-exception';
import {setupDivision} from '../domain/assignments';
import type {Entry,Group,Lane,LaneVisit,Preset,User} from '../domain/types';
import {get,id,now,type Change,type Site} from './db';
import type {RoundContext} from './rounds';

async function selected<T>(db:D1Database,state:Site,collection:string,ids:string[]):Promise<T[]>{
  if(!ids.length)return [];
  const rows=await db.prepare(`SELECT body FROM aggregates WHERE generation=? AND collection=? AND deleted=0
    AND id IN (SELECT value FROM json_each(?))`).bind(state.generation,collection,JSON.stringify(ids)).all<{body:string}>();
  return rows.results.map(row=>JSON.parse(row.body) as T);
}
function invalid(message:string):never{throw new HTTPException(409,{message});}

/** Call only while preparing a scoring/correction grant and commit with the same
 * whole-site revision guard. Existing visits and other rounds are never changed. */
export async function prepareRoundLaneVisits(db:D1Database,state:Site,context:RoundContext,entryIds:string[],actor:User):Promise<Change[]>{
  const ids=[...new Set(entryIds)];if(!ids.length)return [];
  const [entries,visits,preset]=await Promise.all([
    selected<Entry>(db,state,'entries',ids),
    db.prepare(`SELECT body FROM aggregates WHERE generation=? AND collection='laneVisits' AND deleted=0
      AND event_id=? AND entry_id IN (SELECT value FROM json_each(?))
      AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=?
      AND json_extract(body,'$.supersededAt') IS NULL`).bind(state.generation,context.round.eventId,JSON.stringify(ids),context.round.id).all<{body:string}>(),
    get<Preset>(db,state.generation,'presets',`${context.round.presetId}@${context.round.presetVersion}`),
  ]);
  if(entries.length!==ids.length||entries.some(entry=>entry.eventId!==context.round.eventId))invalid('Every prepared entry must belong to this round’s event.');
  if(!preset)invalid('The round’s pinned lane context is unavailable.');
  const existing=new Set(visits.results.map(row=>(JSON.parse(row.body) as LaneVisit).entryId));
  const missing=entries.filter(entry=>!existing.has(entry.id));if(!missing.length)return [];
  const groups=await selected<Group>(db,state,'groups',[...new Set(missing.flatMap(entry=>entry.groupId?[entry.groupId]:[]))]);
  const assignments=missing.map(entry=>{
    const group=entry.groupId?groups.find(group=>group.id===entry.groupId):undefined;
    if(entry.groupId&&(!group||group.eventId!==entry.eventId))invalid('An entry’s inherited group is unavailable. Review its assignment before preparing this round.');
    return {entry,laneId:group?group.laneId:entry.laneId};
  });
  const lanes=await selected<Lane>(db,state,'lanes',[...new Set(assignments.flatMap(assignment=>assignment.laneId?[assignment.laneId]:[]))]),at=now();
  return assignments.map(({entry,laneId})=>{
    const lane=laneId?lanes.find(lane=>lane.id===laneId):undefined;
    if(laneId&&!lane)invalid('An assigned lane is unavailable. Review it before preparing this round.');
    const visit:LaneVisit={id:id(),eventId:entry.eventId,roundId:context.round.id,entryId:entry.id,groupId:entry.groupId,laneId,firstEnd:1,lastEnd:null,distance:entry.distance,unit:entry.unit??preset.body.unit,face:entry.face??preset.body.face,setup:{bow:entry.bow,division:setupDivision(entry,entry.division),archerNumber:entry.archerNumber},sequence:1,at,actorId:actor.id,kind:'assignment'};
    return {collection:'laneVisits',id:visit.id,before:null,body:visit};
  });
}
