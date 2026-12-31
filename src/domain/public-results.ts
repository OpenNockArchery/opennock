import type {Entry,LaneVisit,Preset,RecordPolicy,ScoreEnd} from './types';
import {roundIdOf} from './types';
import type {AudienceArrows} from './audiences';
import {byEntryId,displayStandings,entryResult,latestScores,markValue,sortMarks,standings,validateMarks,validateScore,type Standing,type StandingsClassification} from './scoring';

function publicVisibility(entry:Entry,scores:readonly ScoreEnd[],preset:Preset,policy:RecordPolicy,roundId?:string){
  const scoped=scores.filter(s=>s.eventId===entry.eventId&&s.entryId===entry.id&&roundIdOf(s)===(roundId??entry.eventId));
  if(!scoped.length)return 'unscored';
  const records=latestScores(scoped);
  // A ruling cannot use public results to disclose a still-blind submitted partner copy.
  const paired=policy==='double'||records.some(s=>s.slot==='B');
  const byEnd=new Map<number,ScoreEnd[]>();
  let known=false;
  for(const score of records){
    if(!score.id||!score.keeperId||!score.lastOperationId||!Number.isSafeInteger(score.revision)||score.revision<1||
       !Number.isFinite(Date.parse(score.receivedAt)))return 'hidden';
    if(score.source==='paper'&&(!score.evidenceId||!Number.isSafeInteger(score.evidencePage)||(score.evidencePage??0)<1))return 'hidden';
    const validation=validateScore(score,preset);
    if(!validation.valid||paired&&!validation.complete)return 'hidden';
    if(validation.knownCount>0)known=true;
    const end=byEnd.get(score.end)??[];
    end.push(score);
    byEnd.set(score.end,end);
  }
  for(const end of byEnd.values()){
    if(end.length!==(paired?2:1))return 'hidden';
    const [a,b]=end;
    if(b&&(a.id===b.id||a.slot===b.slot||a.keeperId===b.keeperId||a.laneVisitId!==b.laneVisitId))return 'hidden';
  }
  // Retries and older history are harmless. A second, different receipt at the
  // current revision is ambiguous even when it repeats exactly the same marks.
  if(scoped.length!==records.length&&scoped.some(score=>byEnd.get(score.end)?.some(head=>
    head!==score&&head.slot===score.slot&&head.keeperId===score.keeperId&&head.revision===score.revision&&
    (score.id!==head.id||score.lastOperationId!==head.lastOperationId||score.receivedAt!==head.receivedAt||score.conflict))))return 'hidden';
  // Each visible end has one keeper or two complete keepers. Only now can
  // the known mark count from validation distinguish a miss from a blank.
  return known?'known':'unknown';
}
/** Anonymous audiences must not provide a second route to a hidden keeper value. */
export function publicEntryWithheld(entry:Entry,scores:readonly ScoreEnd[],preset:Preset,policy:RecordPolicy,roundId?:string):boolean {
  return publicVisibility(entry,scores,preset,policy,roundId)==='hidden';
}
/** Empty/unreadable received evidence is not a numeric zero or a ranked miss. */
export function publicEntryHasKnownMarks(entry:Entry,scores:readonly ScoreEnd[],preset:Preset,roundId?:string):boolean {
  return entryResult(entry,scores,preset,preset.recordPolicy,roundId).ends.some(end=>end.received&&!!end.score&&validateMarks(end.score.marks,preset).knownCount>0);
}
/** The last end that counts toward a public total. Call this only for a row whose
 * total is shown. Two records must hold the same arrows, so a disputed end shows
 * nothing, and an earlier end is not shown in its place. Unreadable arrows add
 * nothing to the total and are left out. */
export function lastCountedArrows(entry:Pick<Entry,'status'>,ends:Standing['ends'],preset:Preset):AudienceArrows|null {
  if(entry.status!=='accepted')return null;
  for(const {end,received,score,partner,comparison} of [...ends].reverse()){
    if(!received||!score)continue;
    const counted=score.marks.filter(mark=>markValue(mark.symbol,preset)!==null);
    if(!counted.length)continue;
    if(partner&&comparison.scoreAgrees!==true)return null;
    return {end,symbols:sortMarks(counted,preset).map(mark=>mark.symbol)};
  }
  return null;
}
export interface PublicStandingDetails {
  lastRecordedEnd:number|null;
  lastEndStatus:string|null;
  lastReceivedAt:string|null;
  provisional:boolean;
}

function publicDetails(ends:Standing['ends']):PublicStandingDetails {
  const result:PublicStandingDetails={lastRecordedEnd:null,lastEndStatus:null,lastReceivedAt:null,provisional:false};
  for(const end of ends){
    if(!end.received)continue;
    result.lastRecordedEnd=end.end;
    result.lastEndStatus=end.comparison.status==='agreed'?'valid':end.comparison.status;
    if(end.comparison.status==='awaiting'&&end.comparison.scoreAgrees===true)result.provisional=true;
    // A correction to an earlier end can be the most recent receipt.
    for(const at of [end.score?.receivedAt,end.partner?.receivedAt]){
      if(at&&(!result.lastReceivedAt||at>result.lastReceivedAt))result.lastReceivedAt=at;
    }
  }
  return result;
}

function evaluateField(details:Map<string,PublicStandingDetails>|undefined,shown:Map<string,Standing>|undefined,entries:Entry[],scores:ScoreEnd[],preset:Preset,policy:RecordPolicy,roundId?:string,laneVisits?:readonly LaneVisit[],classification?:StandingsClassification) {
  // Keep every original in receipt order until the independent keeper and
  // duplicate checks have run. The checks still enforce event and round scope.
  const records=byEntryId(scores),hidden=new Set<string>(),originalStatus=new Map<string,Standing['status']>();
  for(const entry of entries){
    const input=records.get(entry.id)??[];
    const visibility=publicVisibility(entry,input,preset,policy,roundId);
    if(visibility==='hidden')hidden.add(entry.id);
    else if(visibility==='unscored')originalStatus.set(entry.id,'unscored');
    else if(visibility==='unknown')originalStatus.set(entry.id,entryResult(entry,input,preset,policy,roundId).status);
  }
  // Only visible records can affect standings. Rank once across the whole
  // field. For a pinned division tree, build its display order just once too.
  const visible=latestScores(scores).filter(s=>!!s.receivedAt&&!hidden.has(s.entryId)&&!originalStatus.has(s.entryId));
  const ranked=displayStandings(standings(entries,visible,preset,policy,roundId,laneVisits,classification),entries,scores,laneVisits,roundId,classification);
  if(details)for(const row of ranked){
    const allowed=!hidden.has(row.entryId)&&!originalStatus.has(row.entryId)&&row.status!=='unscored';
    details.set(row.entryId,publicDetails(allowed?row.ends:[]));
    if(allowed)shown?.set(row.entryId,row);
  }
  return ranked.map(row=>({
    entry:row.entry,contextStatus:row.contextStatus,contextReason:row.contextReason,
    divisionKey:row.divisionKey,classificationStatus:row.classificationStatus,
    entryId:row.entryId,total:hidden.has(row.entryId)||originalStatus.has(row.entryId)?null:row.total,
    status:hidden.has(row.entryId)?'awaiting' as const:originalStatus.get(row.entryId)??row.status,
    rank:row.rank,gap:row.gap,tied:row.tied,completeEnds:row.completeEnds,
  }));
}

export function publicStandings(entries:Entry[],scores:ScoreEnd[],preset:Preset,policy:RecordPolicy,roundId?:string,laneVisits?:readonly LaneVisit[],classification?:StandingsClassification){
  return evaluateField(undefined,undefined,entries,scores,preset,policy,roundId,laneVisits,classification);
}

/** Only public display values leave this calculation. Keeper records stay private. */
export function publicStandingsWithDetails(...args:Parameters<typeof publicStandings>){
  const details=new Map<string,PublicStandingDetails>(),shown=new Map<string,Standing>();
  const rows=evaluateField(details,shown,...args);
  /** Read only for a venue screen whose event shows arrows. */
  const arrows=(entryId:string)=>{const row=shown.get(entryId);return row?lastCountedArrows(row.entry,row.ends,args[2]):null;};
  return {rows,details,arrows};
}
