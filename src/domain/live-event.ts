import type {Bootstrap,Entry,Group,LaneVisit,Preset,Round} from './types';
import {roundIdOf} from './types';
import {roundPolicy} from './rounds';
import {assignmentAt,capturedDivision} from './assignments';
import {checkInStatus} from './checkin';
import {entryResult,standings,validateScore} from './scoring';

export type LiveState='empty'|'partial'|'received'|'provisional'|'matched'|'mismatch'|'review';
export type LiveRow={
 id:string;name:string;number:string;bow:string;division:string;divisionKey:string;
 groupId:string|null;group:string|null;laneId:string|null;lane:string|null;visitId:string|null;
 distance:string|null;assignmentIssue:boolean;
 arrived:boolean;equipmentReview:boolean;receivedAt:string|null;end:number;ends:number;complete:number;
 total:number|null;state:LiveState;policy:'single'|'double';
};
export type LiveRecord={
 id:string;keeper:string;slot:'A'|'B';source:'digital'|'paper';revision:number;end:number;
 sortedImport?:true;symbols:string[];ordered:string[];receivedAt:string;total:number|null;visitId:string|null;
 evidence?:{id:string;page:number};card?:{symbols:string[];at:string};
 paperPending?:boolean;compare:'awaiting'|'agreed'|'disputed'|'invalid';canCorrect:boolean;canInspect:boolean;
};
export type LiveVisit={
 id:string;first:number;last:number|null;lane:string|null;group:string|null;distance:string;
 bow:string|null;at:string;replaced:boolean;
};
export type LiveField={
 siteId:string;generation:number;revision:number;eventId:string;roundId:string;
 rounds:{id:string;name:string;status:Round['status']}[];
 hold?:import('./event-hold').HoldNotice;trackArrivals:boolean;rows:LiveRow[];selected:{id:string;records:LiveRecord[];visits:LiveVisit[]}|null;
};

function byEntry<T extends {entryId:string;eventId:string;roundId?:string}>(list:T[],round:Round){
 const items=new Map<string,T[]>();
 for(const row of list){
  if(row.eventId!==round.eventId||roundIdOf(row)!==round.id)continue;
  const bucket=items.get(row.entryId);
  if(bucket)bucket.push(row);else items.set(row.entryId,[row]);
 }
 return items;
}
function liveState(result:ReturnType<typeof entryResult>,policy:LiveRow['policy']):LiveState{
 if(result.status==='invalid')return 'review';
 if(result.status==='disputed')return 'mismatch';
 const started=result.ends.filter(end=>end.score||end.partner);
 if(!started.length)return 'empty';
 if(policy==='double'&&started.some(end=>end.complete&&end.comparison.status==='awaiting'))return 'provisional';
 if(started.some(end=>!end.complete))return 'partial';
 return policy==='double'?'matched':'received';
}
function position(entry:Entry,visits:LaneVisit[],groups:Map<string,Group>,round:Round,end:number){
 const assignment=assignmentAt({laneVisits:visits},{eventId:entry.eventId,roundId:round.id,entryId:entry.id,end});
 if(assignment.status==='resolved'){
  const {visit,setup}=assignment;
  return {groupId:visit.groupId,laneId:visit.laneId,visitId:visit.id,
   distance:visit.distance+' '+visit.unit,setup,issue:false};
 }
 // A gap or two competing visits cannot be resolved from today's starting lane.
 if(visits.length)return {groupId:null,laneId:null,visitId:null,distance:null,issue:true};
 const group=entry.groupId?groups.get(entry.groupId):null;
 return {groupId:entry.groupId,laneId:entry.groupId?group?.laneId??null:entry.laneId,
  visitId:null,distance:entry.unit?entry.distance+' '+entry.unit:null,issue:!!entry.groupId&&!group};
}
/** Only pass scores the caller is entitled to see. Counts, totals, late indicators
 * and the current end are all derived from this same set of received records. */
export function liveRows(data:Bootstrap,round:Round,preset:Preset):LiveRow[]{
 const event=data.events.find(e=>e.id===round.eventId)!;
 const groups=new Map(data.groups.filter(g=>g.eventId===event.id).map(g=>[g.id,g]));
 const lanes=new Map(data.lanes.map(l=>[l.id,l]));
 const arrivals=new Map(data.arrivals?.filter(a=>a.eventId===event.id).map(a=>[a.archerId,a]));
 const scores=byEntry(data.scores.filter(s=>!!s.receivedAt),round),visits=byEntry(data.laneVisits,round);
 const policy=roundPolicy(round);
 const rows:LiveRow[]=[];
 for(const entry of data.entries){
  if(entry.eventId!==event.id||entry.status!=='accepted')continue;
  const records=scores.get(entry.id)??[],history=visits.get(entry.id)??[];
  const result=entryResult(entry,records,preset,policy,round.id);
  const last=[...result.ends].reverse().find(end=>end.score||end.partner);
  const focus=last?.end??1;
  // Once an end is finished, show its successor's group when a move has
  // taken effect. The last score still belongs to its captured assignment.
  const recorded=position(entry,history,groups,round,focus);
  const place=last?.complete&&last.comparison.status==='agreed'&&focus<preset.ends&&round.status==='open'?
   position(entry,history,groups,round,focus+1):recorded;
  const arrival=checkInStatus(entry,event,arrivals.get(entry.archerId));
  const classified=round.classificationPolicy?standings([entry],records,preset,policy,round.id,history,{
   round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]
  })[0]:undefined;
  const division=classified?.entry.division??(place.setup?capturedDivision(entry,place.setup.division):entry.division);
  const actual=records.filter(score=>score.end===focus);
  const state=liveState(result,policy);
  const row:LiveRow={
   id:entry.id,name:entry.name,number:place.setup?.archerNumber??entry.archerNumber,
   division,divisionKey:classified?.divisionKey||division,bow:place.setup?.bow??entry.bow,
   groupId:place.groupId,group:place.groupId?groups.get(place.groupId)?.name??null:null,
   laneId:place.laneId,lane:place.laneId?lanes.get(place.laneId)?.name??null:null,
   distance:place.distance,visitId:place.visitId,
   assignmentIssue:place.issue||recorded.issue||!!(place.groupId&&!groups.has(place.groupId)||place.laneId&&!lanes.has(place.laneId))
    ||actual.some(score=>!!score.contextReview||!!score.laneVisitId&&score.laneVisitId!==recorded.visitId),
   arrived:arrival.arrived,equipmentReview:arrival.needsReview,
   receivedAt:records.reduce<string|null>((at,r)=>!at||Date.parse(r.receivedAt)>Date.parse(at)?r.receivedAt:at,null),
   end:focus,ends:preset.ends,complete:result.completeEnds,
   total:result.ends.some(e=>e.score&&validateScore(e.score,preset).knownCount>0)?result.total:null,
   state,policy
  };
  rows.push(row);
 }
 return rows;
}
