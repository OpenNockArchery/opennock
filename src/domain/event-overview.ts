import type {LiveRow} from './live-event';
import type {Entry,Grant,Round} from './types';
import {grantAllows,roundIdOf} from './types';
import {roundPolicy} from './rounds';

export interface OverviewScoring {
 roundId:string;name:string;status:Round['status'];
 /** null when this round is too large to summarize. */
 cards:{total:number;started:number;finished:number;review:number;assignment:number;reviewEntryId:string|null;
  /** Whose positions need checking, so the link can name them. */
  assignmentEntryIds?:string[]}|null;
}
/** Each section is present only when this person holds an action that already
 * lets them read the same information in full. */
export interface EventOverview {
 siteId:string;generation:number;revision:number;eventId:string;
 registrations?:{waiting:number};
 groups?:{archers:number;groups:number;ungrouped:number};
 scorers?:{roundId:string;name:string;archers:number;missing:number;names:string[]}[];
 scoring?:{rounds:OverviewScoring[];more:number};
 /** Present only while late scores wait for this person's decision. */
 lateScores?:{waiting:number;more:boolean};
 publication?:{roundId:string;name:string;status:Round['status'];published:boolean}[];
}
/** Archers in this round who lack an active scorer for a required record. */
export function scorersNeeded(entries:Entry[],grants:Grant[],round:Round,at=Date.now()){
 const covered={A:new Set<string>(),B:new Set<string>()};
 for(const grant of grants){
  if(roundIdOf(grant)!==round.id||grant.revoked||!(Date.parse(grant.expiresAt)>at)||!grantAllows(grant,'score'))continue;
  for(const id of grant.entryIds)covered[grant.slot].add(id);
 }
 const slots=roundPolicy(round)==='double'?['A','B'] as const:['A'] as const;
 const all=new Set<string>(),missing=new Map<string,string>();
 for(const entry of entries){
  if(entry.status!=='accepted')continue;
  all.add(entry.archerId);
  // One record can use either slot under single scoring.
  const ready=slots.length===2?slots.every(slot=>covered[slot].has(entry.id)):covered.A.has(entry.id)||covered.B.has(entry.id);
  if(!ready)missing.set(entry.archerId,entry.name);
 }
 return {archers:all.size,missing:missing.size,names:[...missing.values()].sort((a,b)=>a.localeCompare(b)).slice(0,3)};
}
/** Rows must come from liveRows, which only receives scores this person can see. */
export function summarizeRows(rows:LiveRow[]):NonNullable<OverviewScoring['cards']>{
 const review=rows.filter(row=>row.state==='mismatch'||row.state==='review'),assignment=rows.filter(row=>row.assignmentIssue);
 return {
  total:rows.length,started:rows.filter(row=>row.state!=='empty').length,
  finished:rows.filter(row=>row.complete>=row.ends&&(row.state==='matched'||row.state==='received')).length,
  review:review.length,assignment:assignment.length,
  reviewEntryId:review.length===1?review[0].id:null,...(assignment.length?{assignmentEntryIds:assignment.slice(0,20).map(row=>row.id)}:{})
 };
}
