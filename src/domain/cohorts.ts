import {clubPeriodAt,isClubKey,isClubTimestamp,validateClubMembershipDefinition,type ClubMembership} from './clubs';
import type {Bootstrap,ScoreEnd} from './types';
import {roundIdOf} from './types';
import {isClassificationDate} from './classification';
import {latestActivity} from './coaching';
import {roundPolicy,roundPreset,roundsForEvent} from './rounds';
import {latestScores,standings} from './scoring';
import {capturedEntryProjection} from './assignments';
import {analyzeRound,analysisMetricsKey,compareRoundSets,validateAnalysisMetrics,type AnalysisMetrics,type Comparison,type RoundAnalysis} from './analysis';

/** Membership is historical affiliation, never a grant of coaching authority. */
export interface CohortMembership {
  id:string;cohortId:string;archerId:string;effectiveOn:string;member:boolean;sequence:number;previousId?:string;
  actorId:string;at:string;reason:string;requestHash:string;
}
export type ComparisonColumn='total'|'arrowMean'|'rings'|'halves'|'positions'|'recovery'|'status'|'coverage'|'notes';
export interface ComparisonRoundRef {eventId:string;roundId:string;entryId:string}
export interface ComparisonViewDefinition {
  population:{kind:'club';clubId:string}|{kind:'cohort';cohortId:string}|{kind:'archers';archerIds:string[]};from:string;to:string;
  setup:{presetId:string;presetVersion:number;bow:string;distance:number;unit:'m'|'yd';face:string};
  metrics:AnalysisMetrics;
  includeProvisional:boolean;doubleOnly:boolean;
  selection:{kind:'matching'}|{kind:'explicit';rounds:ComparisonRoundRef[]};
  display:{tab:'archers'|'rounds';sort:'date-desc'|'date-asc'|'archer';columns:ComparisonColumn[]};
}
export interface ComparisonViewRevision {id:string;version:number;name:string;at:string;actorId:string;actorName:string;reason:string;requestHash:string;definition:ComparisonViewDefinition}
export interface ComparisonView {id:string;name:string;authorId:string;authorName:string;createdAt:string;updatedAt:string;revision:number;definition:ComparisonViewDefinition;history:ComparisonViewRevision[]}
// A club is a filter over existing coaching access. Fetch this small projection
// separately, never include rosters or administrative history in saved views.
export type CoachingMember=Pick<ClubMembership,'id'|'revision'|'personId'|'periods'>;
export interface CoachingRoster {
  siteId:string;generation:number;revision:number;actorId:string;clubId:string;
  expiresAt:string|null;members:CoachingMember[];
}
export const coachingRosterLimit=500;
export interface ComparisonAccess {archerIds:readonly string[];cohortIds:readonly string[];clubRoster?:CoachingRoster}
export function currentCoachingRoster(roster:CoachingRoster|undefined,data:Pick<Bootstrap,'siteId'|'generation'|'revision'|'user'>,clubId:string,at:number):roster is CoachingRoster{
  if(!roster||roster.clubId!==clubId||roster.actorId!==data.user.id||roster.siteId!==data.siteId||
    roster.generation!==data.generation||roster.revision!==data.revision||
    (roster.expiresAt!==null&&(!isClubTimestamp(roster.expiresAt)||Date.parse(roster.expiresAt)<=at))||
    !Array.isArray(roster.members)||roster.members.length>coachingRosterLimit)return false;
  const ids=new Set<string>(),people=new Set<string>();
  for(const row of roster.members){
    if(!row||!isClubKey(row.id)||ids.has(row.id)||people.has(row.personId)||!Number.isSafeInteger(row.revision)||row.revision<1||
       validateClubMembershipDefinition({clubId,personId:row.personId,periods:row.periods}).length)return false;
    ids.add(row.id);people.add(row.personId);
  }
  return true;
}
export type CohortData=Bootstrap&{cohortMemberships?:CohortMembership[];comparisonViews?:ComparisonView[]};
export interface ComparisonRound extends ComparisonRoundRef {
  id:string;archerId:string;date:string;environment:'practice'|'competition';eventName:string;roundName:string;
  analysis:RoundAnalysis;scoreRefs:{id:string;revision:number}[];activityDeclarationId:string;membershipId?:string;membershipRevision?:number;membershipPeriodId?:string;provisional:boolean;
}
export interface ComparisonCoverage {rounds:number;archers:number;orderedEnds:number;expectedEnds:number;orderedArrows:number;expectedArrows:number;pairedEnds:number;positionRounds:number;halfRounds:number;recoverySuccesses:number;recoveryOpportunities:number}
export interface ComparisonViewResult {
  status:'ready'|'invalid';issues:string[];sourceRevision:number;
  roster:{archerId:string;name:string;membership:'member'|'not-member'|'unknown'|'ambiguous';reason:string|null}[];population:number;
  comparison:Comparison;
  archers:{archerId:string;name:string;comparison:Comparison;hasEligibleRounds:boolean;missingReason:string|null}[];
  included:ComparisonRound[];active:ComparisonRound[];
  excluded:{id:string;eventId?:string;roundId?:string;entryId?:string;archerId?:string;reason:string}[];
  contributors:{practice:string[];competition:string[]};coverage:{practice:ComparisonCoverage;competition:ComparisonCoverage};method:string;
}

type MembershipScope={cohortId:string;archerId:string};
export type LatestMembership={status:'resolved';membership:CohortMembership}|{status:'missing'|'ambiguous';reason:string};
export type MembershipAt={status:'member';membership:CohortMembership}|{status:'not-member';membership:CohortMembership}|{status:'unknown'|'ambiguous';reason:string};

/** Sequences establish append order; dates establish effective membership. Neither uses wall-clock ordering. */
export function latestMembership(memberships:readonly CohortMembership[],scope:MembershipScope):LatestMembership {
  const selected=memberships.filter(item=>item.cohortId===scope.cohortId&&item.archerId===scope.archerId);
  if(!selected.length)return {status:'missing',reason:'No effective membership history has been recorded.'};
  if(selected.length>10000)return {status:'ambiguous',reason:'Membership history exceeds its supported bound.'};
  const ordered=[...selected].sort((a,b)=>a.sequence-b.sequence),ids=new Set<string>();
  for(let index=0;index<ordered.length;index++){
    const item=ordered[index],previous=ordered[index-1];
    if(!item.id||ids.has(item.id)||item.sequence!==index+1||!isClassificationDate(item.effectiveOn)||typeof item.member!=='boolean'||(previous?(item.previousId!==previous.id||item.effectiveOn<previous.effectiveOn):item.previousId!==undefined))return {status:'ambiguous',reason:'Membership history has a duplicate, fork, missing predecessor, invalid date, or retroactive declaration.'};
    ids.add(item.id);
  }
  // A reused immutable identity in another scope is also a conflict.
  if(memberships.some(item=>ids.has(item.id)&&(item.cohortId!==scope.cohortId||item.archerId!==scope.archerId)))return {status:'ambiguous',reason:'A membership identity belongs to conflicting scopes.'};
  return {status:'resolved',membership:ordered[ordered.length-1]};
}
export function membershipAt(memberships:readonly CohortMembership[],scope:MembershipScope,date:string):MembershipAt {
  if(!isClassificationDate(date))return {status:'unknown',reason:'A real activity date is required to establish membership.'};
  const latest=latestMembership(memberships,scope);
  if(latest.status!=='resolved')return {status:latest.status==='missing'?'unknown':'ambiguous',reason:latest.reason};
  const membership=memberships.filter(item=>item.cohortId===scope.cohortId&&item.archerId===scope.archerId&&item.effectiveOn<=date).sort((a,b)=>b.sequence-a.sequence)[0];
  return membership?{status:membership.member?'member':'not-member',membership}:{status:'unknown',reason:'The activity predates the first recorded membership declaration.'};
}

const text=(value:unknown,max:number):value is string=>typeof value==='string'&&!!value.trim()&&value.length<=max;
const count=(value:unknown,max:number,min=1):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=min&&value<=max;
const refKey=(ref:ComparisonRoundRef)=>JSON.stringify([ref.eventId,ref.roundId,ref.entryId]);
const columns:ComparisonColumn[]=['total','arrowMean','rings','halves','positions','recovery','status','coverage','notes'];
export function validateComparisonViewDefinition(definition:ComparisonViewDefinition):string[] {
  if(!definition||typeof definition!=='object')return ['A comparison definition is required.'];
  const issues:string[]=[],d=definition;
  if(!isClassificationDate(d.from)||!isClassificationDate(d.to)||d.from>d.to)issues.push('Choose a real, inclusive date range in chronological order.');
  if(d.population?.kind==='cohort'){if(!text(d.population.cohortId,200))issues.push('Choose a cohort.');}
  else if(d.population?.kind==='club'){if(!isClubKey(d.population.clubId))issues.push('Choose a club.');}
  else if(d.population?.kind==='archers'){if(!Array.isArray(d.population.archerIds)||!d.population.archerIds.length||d.population.archerIds.length>500||d.population.archerIds.some(id=>!text(id,200))||new Set(d.population.archerIds).size!==d.population.archerIds.length)issues.push('Choose up to 500 distinct archers.');}
  else issues.push('Choose an explicit population.');
  const s=d.setup;
  if(!s||!text(s.presetId,200)||!count(s.presetVersion,1e9)||!text(s.bow,200)||!text(s.face,200)||!Number.isFinite(s.distance)||s.distance<=0||s.distance>1000||!['m','yd'].includes(s.unit))issues.push('Pin a scoring format and known bow, distance, unit, and face.');
  issues.push(...validateAnalysisMetrics(d.metrics));
  if(typeof d.includeProvisional!=='boolean'||typeof d.doubleOnly!=='boolean')issues.push('Declare provisional and double-scoring filters.');
  if(d.selection?.kind==='explicit'){
    const refs=d.selection.rounds;
    if(!Array.isArray(refs)||refs.length>2000||refs.some(ref=>!ref||![ref.eventId,ref.roundId,ref.entryId].every(id=>text(id,200)))||new Set(refs.map(refKey)).size!==refs.length)issues.push('Select up to 2000 distinct event, round, and entry references.');
  }else if(d.selection?.kind!=='matching')issues.push('Choose matching rounds or explicit round references.');
  if(!d.display||!['archers','rounds'].includes(d.display.tab)||!['date-desc','date-asc','archer'].includes(d.display.sort)||!Array.isArray(d.display.columns)||!d.display.columns.length||d.display.columns.length>columns.length||d.display.columns.some(column=>!columns.includes(column))||new Set(d.display.columns).size!==d.display.columns.length)issues.push('Choose supported display settings and distinct columns.');
  return issues;
}
/** Object property order and set selection order cannot manufacture a new definition. */
export function sameComparisonViewDefinition(a:ComparisonViewDefinition,b:ComparisonViewDefinition):boolean {
  const key=(d:ComparisonViewDefinition)=>JSON.stringify([d.population.kind,d.population.kind==='cohort'?d.population.cohortId:d.population.kind==='club'?d.population.clubId:[...d.population.archerIds].sort(),d.from,d.to,[d.setup.presetId,d.setup.presetVersion,d.setup.bow,d.setup.distance,d.setup.unit,d.setup.face],analysisMetricsKey(d.metrics),d.includeProvisional,d.doubleOnly,d.selection.kind,d.selection.kind==='explicit'?d.selection.rounds.map(refKey).sort():null,[d.display.tab,d.display.sort,d.display.columns]]);
  return key(a)===key(b);
}

/** These checks precede latestScores, which deliberately projects one latest record per logical slot. */
function scoreIdentityIssue(records:readonly ScoreEnd[]):boolean {
  const scopes=new Map<string,string>(),ids=new Map<string,string>(),versions=new Map<string,string>();
  for(const score of records){
    const scope=JSON.stringify([score.eventId,roundIdOf(score),score.entryId,score.keeperId,score.slot,score.end]);
    if(!Number.isSafeInteger(score.revision)||score.revision<1||scopes.has(scope)&&scopes.get(scope)!==score.id||ids.has(score.id)&&ids.get(score.id)!==scope)return true;
    scopes.set(scope,score.id);ids.set(score.id,scope);
    const version=JSON.stringify([score.id,score.revision]);
    const content=JSON.stringify([scope,score.marks.map(mark=>[mark.id,mark.symbol]),score.sortedImport,score.orderKnown,score.orderDeclaration?[score.orderDeclaration.recordId,score.orderDeclaration.declarationId]:null,score.outOfOrder,score.source,score.actorId,score.receivedAt,score.policyDeclarationId??null,score.laneVisitId??null,score.writtenTotal??null,score.evidenceId??null,score.evidencePage??null,score.conflict??false,score.contextReview?[score.contextReview.expectedVisitId,score.contextReview.reason]:null]);
    if(versions.has(version)&&versions.get(version)!==content)return true;
    versions.set(version,content);
  }
  return false;
}
function coverage(rounds:readonly ComparisonRound[]):ComparisonCoverage {
  return {rounds:rounds.length,archers:new Set(rounds.map(round=>round.archerId)).size,
    orderedEnds:rounds.reduce((sum,round)=>sum+round.analysis.orderCoverage.ends,0),expectedEnds:rounds.reduce((sum,round)=>sum+round.analysis.orderCoverage.expectedEnds,0),
    orderedArrows:rounds.reduce((sum,round)=>sum+round.analysis.orderCoverage.arrows,0),expectedArrows:rounds.reduce((sum,round)=>sum+round.analysis.expectedArrows,0),
    pairedEnds:rounds.reduce((sum,round)=>sum+round.analysis.pairedPosition.pairs,0),positionRounds:rounds.filter(round=>round.analysis.pairedPosition.difference!==null).length,
    halfRounds:rounds.filter(round=>round.analysis.halves.difference!==null).length,recoverySuccesses:rounds.reduce((sum,round)=>sum+round.analysis.recovery.successes,0),recoveryOpportunities:rounds.reduce((sum,round)=>sum+round.analysis.recovery.opportunities,0)};
}
function grouped<T>(values:readonly T[],key:(value:T)=>string):Map<string,T[]> {
  const result=new Map<string,T[]>();for(const value of values){const k=key(value),list=result.get(k)??[];list.push(value);result.set(k,list);}return result;
}
function unique<T>(values:readonly T[]):T|undefined {
  return values.length&&new Set(values.map(value=>JSON.stringify(value))).size===1?values[0]:undefined;
}

/** Current authority is supplied explicitly; historical affiliation and view selection cannot add it. */
export function evaluateComparisonView(definition:ComparisonViewDefinition,data:CohortData,access:ComparisonAccess,at=Date.now()):ComparisonViewResult {
  const result:ComparisonViewResult={status:'ready',issues:validateComparisonViewDefinition(definition),sourceRevision:data.revision,roster:[],population:0,comparison:compareRoundSets([],[]),archers:[],included:[],active:[],excluded:[],contributors:{practice:[],competition:[]},coverage:{practice:coverage([]),competition:coverage([])},method:'Each canonical event, round, and entry is counted once. Mean scores, ring counts, half differences, and position differences weight each eligible round equally; arrow means weight valid arrows; recovery pools successes and opportunities. Gaps are competition minus practice. Pooled gaps can involve different archers and do not establish within-person improvement or causation. Membership is evaluated on the declared activity date; dates are inclusive. Active rounds are separate from completed benchmarks.'};
  if(!access||!Array.isArray(access.archerIds)||!Array.isArray(access.cohortIds))result.issues.push('Explicit current coaching access is required.');
  if(result.issues.length){result.status='invalid';return result;}
  const allowed=new Set(access.archerIds),allowedCohorts=new Set(access.cohortIds),people=grouped(data.people,person=>person.id),memberships=data.cohortMemberships??[];
  // Resolve each scope once. Round/date lookups use a binary search over its
  // validated timeline, never repeated filtering and sorting of all history.
  const membershipGroups=grouped(memberships,item=>JSON.stringify([item.cohortId,item.archerId])),membershipScopes=new Map<string,string>(),conflictingMemberships=new Set<string>();
  for(const item of memberships){const scope=JSON.stringify([item.cohortId,item.archerId]);if(membershipScopes.has(item.id)&&membershipScopes.get(item.id)!==scope)conflictingMemberships.add(item.id);membershipScopes.set(item.id,scope);}
  type Timeline={status:'resolved';ordered:CohortMembership[]}|{status:'missing'|'ambiguous';reason:string};
  const timelines=new Map<string,Timeline>();
  const timeline=(cohortId:string,archerId:string):Timeline=>{
    const key=JSON.stringify([cohortId,archerId]),cached=timelines.get(key);if(cached)return cached;
    const selected=membershipGroups.get(key)??[],resolved=latestMembership(selected,{cohortId,archerId});
    const value:Timeline=selected.some(item=>conflictingMemberships.has(item.id))?{status:'ambiguous',reason:'A membership identity belongs to conflicting scopes.'}:resolved.status==='resolved'?{status:'resolved',ordered:[...selected].sort((a,b)=>a.sequence-b.sequence)}:resolved;
    timelines.set(key,value);return value;
  };
  const datedMembership=(cohortId:string,archerId:string,date:string):MembershipAt=>{
    const selected=timeline(cohortId,archerId);
    if(selected.status!=='resolved')return {status:selected.status==='missing'?'unknown':'ambiguous',reason:selected.reason};
    let low=0,high=selected.ordered.length;
    while(low<high){const middle=Math.floor((low+high)/2);if(selected.ordered[middle].effectiveOn<=date)low=middle+1;else high=middle;}
    const membership=selected.ordered[low-1];
    return membership?{status:membership.member?'member':'not-member',membership}:{status:'unknown',reason:'The activity predates the first recorded membership declaration.'};
  };
  const pinnedPresets=data.presets.filter(preset=>preset.id===definition.setup.presetId&&preset.version===definition.setup.presetVersion),pinnedPreset=unique(pinnedPresets);
  if(!pinnedPreset){result.status='invalid';result.issues.push('The pinned format is unavailable or conflicting.');return result;}
  const metricIssues=validateAnalysisMetrics(definition.metrics,pinnedPreset);if(metricIssues.length){result.status='invalid';result.issues.push(...metricIssues);return result;}
  result.method+=definition.metrics.algorithmVersion==='2'&&definition.metrics.halfComparison==='mean-end'?' Half differences are explicitly normalized as second-range mean points per end minus first-range mean points per end.':' Half differences use second-range total points minus first-range total points; unequal-length total comparisons are unavailable.';
  const clubMembers=new Map<string,CoachingMember>();
  let ids:string[]=[];
  if(definition.population.kind==='archers'){
    if(definition.population.archerIds.some(id=>!allowed.has(id)||!unique(people.get(id)??[]))){result.status='invalid';result.issues.push('The selected population is unavailable under current coaching access.');return result;}
    ids=[...definition.population.archerIds];
    result.roster=ids.map(archerId=>({archerId,name:unique(people.get(archerId)!)!.name,membership:'member',reason:null}));
  }else if(definition.population.kind==='club'){
    const roster=access.clubRoster;
    if(!currentCoachingRoster(roster,data,definition.population.clubId,at)){
      result.status='invalid';result.issues.push('Refresh the club roster to compare these rounds.');return result;
    }
    for(const member of roster.members){
      const archerId=member.personId,person=unique(people.get(archerId)??[]);
      if(!allowed.has(archerId)||!person)continue;
      if(!member.periods.some(p=>p.joinedOn<=definition.to&&(p.leftOn===null||definition.from<p.leftOn)))continue;
      clubMembers.set(archerId,member);
      result.roster.push({archerId,name:person.name,membership:'member',reason:null});
    }
    ids=[...clubMembers.keys()];
    result.method+=' Club membership includes the joining day and ends before the leaving day.';
  }else{
    const cohortId=definition.population.cohortId,cohort=unique(data.cohorts.filter(item=>item.id===cohortId));
    if(!allowedCohorts.has(cohortId)||!cohort){result.status='invalid';result.issues.push('The selected cohort is unavailable under current coaching access.');return result;}
    const candidateIds=new Set([...cohort.archerIds,...memberships.filter(item=>item.cohortId===cohortId).map(item=>item.archerId)]);
    for(const archerId of candidateIds){
      if(!allowed.has(archerId))continue;
      const person=unique(people.get(archerId)??[]);if(!person)continue;
      const head=timeline(cohortId,archerId),currentRoster=cohort.archerIds.includes(archerId);
      if(head.status!=='resolved'){
        // Retain current roster and unresolved historical members as explicit missing-data rows.
        result.roster.push({archerId,name:person.name,membership:head.status==='ambiguous'?'ambiguous':'unknown',reason:head.reason});continue;
      }
      const dates=[definition.from,...new Set(head.ordered.filter(item=>item.effectiveOn>=definition.from&&item.effectiveOn<=definition.to).map(item=>item.effectiveOn))];
      const overlaps=dates.some(date=>datedMembership(cohortId,archerId,date).status==='member');
      if(!overlaps&&!currentRoster)continue;
      const before=datedMembership(cohortId,archerId,definition.from);
      result.roster.push({archerId,name:person.name,membership:overlaps?'member':before.status==='unknown'?'unknown':'not-member',reason:overlaps?null:before.status==='unknown'?before.reason:'No declared membership interval overlaps the selected dates.'});
    }
    ids=result.roster.map(row=>row.archerId);
  }
  result.roster.sort((a,b)=>a.name.localeCompare(b.name)||a.archerId.localeCompare(b.archerId));result.population=result.roster.length;
  const selectedPeople=new Set(ids),entries=grouped(data.entries,entry=>JSON.stringify([entry.eventId,entry.id])),events=grouped(data.events,event=>event.id),rounds=grouped(data.rounds??[],round=>JSON.stringify([round.eventId,round.id]));
  const records=grouped(data.scores,score=>refKey({eventId:score.eventId,roundId:roundIdOf(score),entryId:score.entryId})),visits=grouped(data.laneVisits,visit=>refKey({eventId:visit.eventId,roundId:roundIdOf(visit),entryId:visit.entryId}));
  const restrictions=new Set((data.coachingRestrictions??[]).map(refKey)),seen=new Set<string>();
  const requested=definition.selection.kind==='explicit'?new Set(definition.selection.rounds.map(refKey)):null;
  const activityGroups=grouped(data.activityDeclarations??[],declaration=>JSON.stringify([declaration.eventId,declaration.roundId]));
  const reusedScores=new Set<string>(),scoreScopes=new Map<string,string>();
  for(const score of data.scores){const scope=refKey({eventId:score.eventId,roundId:roundIdOf(score),entryId:score.entryId});if(scoreScopes.has(score.id)&&scoreScopes.get(score.id)!==scope)reusedScores.add(score.id);scoreScopes.set(score.id,scope);}
  for(const copies of entries.values()){
    if(!copies.some(entry=>selectedPeople.has(entry.archerId)))continue;
    const entry=unique(copies);
    if(!entry){const copy=copies.find(candidate=>selectedPeople.has(candidate.archerId))!;result.excluded.push({id:JSON.stringify([copy.eventId,copy.id]),eventId:copy.eventId,entryId:copy.id,archerId:copy.archerId,reason:'Conflicting copies of this entry require review.'});continue;}
    if(!selectedPeople.has(entry.archerId))continue;
    const event=unique(events.get(entry.eventId)??[]);
    if(!event){result.excluded.push({id:entry.id,eventId:entry.eventId,entryId:entry.id,archerId:entry.archerId,reason:'The event context is unavailable or conflicting.'});continue;}
    for(const round of roundsForEvent(data,event)){
      const ref={eventId:event.id,roundId:round.id,entryId:entry.id},id=refKey(ref);
      if(seen.has(id))continue;seen.add(id);
      const exclude=(reason:string)=>result.excluded.push({id,...ref,archerId:entry.archerId,reason});
      if(requested&&!requested.has(id)){exclude('This round is not in the explicit selected records.');continue;}
      if(restrictions.has(id)){exclude('This round is restricted by independent-keeper privacy.');continue;}
      const roundCopies=rounds.get(JSON.stringify([event.id,round.id]));
      if(roundCopies&&!unique(roundCopies)){exclude('Conflicting round definitions require review.');continue;}
      const activity=latestActivity(activityGroups.get(JSON.stringify([event.id,round.id]))??[],{eventId:event.id,roundId:round.id});
      if(activity.status!=='resolved'){exclude(activity.reason);continue;}
      const declaration=activity.declaration;
      if(declaration.environment==='unknown'){exclude('The activity environment is unknown.');continue;}
      if(declaration.occurredOn<definition.from||declaration.occurredOn>definition.to){exclude('The declared activity date is outside the selected range.');continue;}
      let affiliation:Pick<ComparisonRound,'membershipId'|'membershipRevision'|'membershipPeriodId'>={};
      if(definition.population.kind==='cohort'){
        const membership=datedMembership(definition.population.cohortId,entry.archerId,declaration.occurredOn);
        if(membership.status!=='member'){exclude(membership.status==='not-member'?'The archer was not a declared cohort member on this activity date.':membership.reason);continue;}
        affiliation={membershipId:membership.membership.id};
      }else if(definition.population.kind==='club'){
        const member=clubMembers.get(entry.archerId)!;
        const period=clubPeriodAt(member.periods,declaration.occurredOn);
        if(!period){exclude('This round falls outside the archer’s club membership dates.');continue;}
        affiliation={membershipId:member.id,membershipRevision:member.revision,membershipPeriodId:period.id};
      }
      if(entry.status!=='accepted'){exclude('The entry is not accepted.');continue;}
      const preset=roundPreset(data,round);
      if(!preset||preset.id!==pinnedPreset.id||preset.version!==pinnedPreset.version){exclude('The pinned scoring format does not match this view.');continue;}
      if(!round.policyDeclarations.length||round.legacyCaptureAmbiguous){exclude('Historical scoring requirements are unknown.');continue;}
      const policy=roundPolicy(round);
      if(definition.doubleOnly&&policy!=='double'){exclude('This view requires a declared double-scoring policy.');continue;}
      const raw=records.get(id)??[];
      if(raw.some(score=>reusedScores.has(score.id))||scoreIdentityIssue(raw)){exclude('Conflicting score identities or revisions require review.');continue;}
      const scores=latestScores(raw);
      if(scores.some(score=>!score.receivedAt||!score.policyDeclarationId||!round.policyDeclarations.some(item=>item.id===score.policyDeclarationId))){exclude('Current records must have durable receipts and captured scoring requirements.');continue;}
      // Attendance and an assigned lane do not mean anyone has scored an arrow.
      if(!scores.some(score=>score.marks.length)){exclude('No arrows have been recorded for this round.');continue;}
      const laneVisits=visits.get(id)??[],projection=capturedEntryProjection(entry,scores,laneVisits,round.id,{classificationOverlay:!!round.classificationPolicy});
      if(scores.length&&projection.contextStatus!=='known'){exclude(projection.reason??'Captured shooting conditions are unresolved.');continue;}
      const analysis=analyzeRound(scores,preset,{...ref,archerId:entry.archerId,environment:declaration.environment,recordPolicy:policy,metrics:definition.metrics,laneVisits});
      // Old first-round display keys contain ':' and can collide across valid
      // event/entry identities. Aggregation uses the complete structured scope.
      analysis.resultId=id;
      if(!analysis.context.comparable){exclude(analysis.context.reason??'Captured shooting conditions are unresolved.');continue;}
      if(analysis.context.segments.some(segment=>!segment.setup||(['bow','distance','unit','face'] as const).some(key=>segment.setup![key]!==definition.setup[key]))){exclude('Captured shooting conditions do not match this view.');continue;}
      if(round.classificationPolicy){
        const row=standings([entry],scores,preset,policy,round.id,laneVisits,{round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]})[0];
        if(row.classificationStatus!=='eligible'){exclude('Configured event eligibility is unresolved or not met.');continue;}
      }
      if(analysis.status==='invalid'||analysis.status==='disputed'){exclude(`The result is ${analysis.status}; unresolved results are excluded.`);continue;}
      const item:ComparisonRound={id,...ref,archerId:entry.archerId,date:declaration.occurredOn,environment:declaration.environment,eventName:event.name,roundName:round.name,analysis,scoreRefs:scores.map(score=>({id:score.id,revision:score.revision})).sort((a,b)=>a.id.localeCompare(b.id)),activityDeclarationId:declaration.id,...affiliation,provisional:analysis.status!=='valid'};
      if(!analysis.complete){result.active.push(item);continue;}
      if(!analysis.eligible&&(!definition.includeProvisional||analysis.status!=='awaiting'||definition.doubleOnly)){exclude(definition.doubleOnly?'A complete, fulfilled double-scored result is required.':'Only completed valid results enter this benchmark unless provisional inclusion is selected.');continue;}
      result.included.push(item);
    }
  }
  if(definition.selection.kind==='explicit')for(const ref of definition.selection.rounds){const id=refKey(ref);if(!seen.has(id))result.excluded.push({id,...ref,reason:'This selected record is unavailable in the permitted population.'});}
  const sort=(a:ComparisonRound,b:ComparisonRound)=>definition.display.sort==='archer'?(result.roster.find(row=>row.archerId===a.archerId)!.name.localeCompare(result.roster.find(row=>row.archerId===b.archerId)!.name)||a.date.localeCompare(b.date)||a.id.localeCompare(b.id)):(definition.display.sort==='date-desc'?-1:1)*a.date.localeCompare(b.date)||a.id.localeCompare(b.id);
  result.included.sort(sort);result.active.sort(sort);
  const practice=result.included.filter(item=>item.environment==='practice'),competition=result.included.filter(item=>item.environment==='competition'),options={includeProvisional:definition.includeProvisional};
  result.comparison=compareRoundSets(practice.map(item=>item.analysis),competition.map(item=>item.analysis),options);
  result.coverage={practice:coverage(practice),competition:coverage(competition)};
  result.contributors={practice:[...new Set(practice.map(item=>item.archerId))].sort(),competition:[...new Set(competition.map(item=>item.archerId))].sort()};
  result.archers=result.roster.map(row=>{const selected=result.included.filter(item=>item.archerId===row.archerId),comparison=compareRoundSets(selected.filter(item=>item.environment==='practice').map(item=>item.analysis),selected.filter(item=>item.environment==='competition').map(item=>item.analysis),options);return {archerId:row.archerId,name:row.name,comparison,hasEligibleRounds:selected.length>0,missingReason:selected.length?null:row.reason??result.excluded.find(item=>item.archerId===row.archerId)?.reason??(result.active.some(item=>item.archerId===row.archerId)?'Only active or incomplete rounds are available.':'No eligible rounds match these dates, setup, and record selections.')};});
  return result;
}
