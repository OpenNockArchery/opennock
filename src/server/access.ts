import {HTTPException} from 'hono/http-exception';
import {canScoreEntry,scopedPaperAssignment,scoringParticipant} from '../domain/scoring-assignments';
import {paperCheckCurrent} from '../domain/paper-check';
import {originalPageMatches,verifiedCardOrder} from '../domain/paper-order';
import type { Bootstrap, Entry, Evidence, Grant, Person, Preset, ScoreEnd, Round, User } from '../domain/types';
import { grantAllows,roundIdOf } from '../domain/types';
import {findRound,roundPreset,roundPolicy,roundsForEvent} from '../domain/rounds';
import {archerNote,canCoach} from '../domain/coaching';
import {canCheckIn} from '../domain/checkin';
import { hasRole } from './auth';
import { latestScores,validateMarks } from '../domain/scoring';
import { onlyArrowsSince, ReadChanged, site, siteValues, stillCurrent, type Env, type Site } from './db';
import {eligibleSelfScorers,profileOwners,selfOnly} from './self-scoring';
import {loadRound} from './rounds';
import type {RosterPermissions} from './clubs';
import type {ComparisonViewDefinition} from '../domain/cohorts';
import type {ReviewScope} from '../domain/review-settings';
import {photoSubjects} from '../domain/photo-evidence';
import {publicHold} from '../domain/event-hold';
import {photoRetention} from '../domain/photo-retention';
import {pausedForAdmin,projectPaperMoves,protectOriginals,reassignedOriginal,restrictedOriginal,sharingPaused} from './paper-source-privacy';
import {projectCardCopies} from './card-copies';

export function activeGrant(grant: Grant, at = Date.now()) { return !grant.revoked && new Date(grant.expiresAt).getTime() > at; }
export function assigned(grants: Grant[], user: User, entry: Entry) { return grants.filter(g => g.userId === user.id && g.eventId === entry.eventId && g.entryIds.includes(entry.id) && activeGrant(g)); }
/** Both people are subject to comparison rules. Only the operator is assigned. */
export function scoringRoles(grants:Grant[],user:User,entry:Entry,roundId?:string){
  const roles=grants.filter(g=>g.eventId===entry.eventId&&(!roundId||roundIdOf(g)===roundId)&&
    scoringParticipant(g,user)&&g.entryIds.includes(entry.id));
  // A blocked transcription stays blocked. Being named on the opposite
  // card cannot substitute for an operator's own (possibly invalid) task.
  if(roles.length<2)return roles;
  const assignedRounds=new Set(roles.filter(g=>g.userId===user.id).map(g=>roundIdOf(g)));
  return roles.filter(g=>g.userId===user.id||!assignedRounds.has(roundIdOf(g)));
}
/** Reads only the active opposite assignments relevant to this operator.
 * Digital submission never reads other assignments. The site revision is
 * fenced at commit for paper and order changes. */
export async function currentScoringAssignment(db:D1Database,state:Site,grant:Grant,entryId?:string):Promise<Grant>{
 if(grant.mode!=='paper')return grant;
 const values=[state.generation,grant.eventId,roundIdOf(grant),grant.slot,grant.userId,grant.userId];
 if(entryId)values.push(entryId);
 const rows=await db.prepare(`SELECT body FROM aggregates
   WHERE generation=? AND collection='grants' AND deleted=0 AND event_id=?
   AND COALESCE(json_extract(body,'$.roundId'),event_id)=? AND json_extract(body,'$.slot')<>?
   AND (json_extract(body,'$.userId')=? OR keeper_id=?)
   AND json_extract(body,'$.revoked')=0 AND julianday(json_extract(body,'$.expiresAt'))>julianday('now')
   ${entryId?"AND EXISTS(SELECT 1 FROM json_each(body,'$.entryIds') WHERE value=?)":''}
   LIMIT 1001`).bind(...values).all<{body:string}>();
 if(!rows.success||rows.results.length>1000)throw new HTTPException(503,{message:'The scoring assignment could not be verified.'});
 // The projection helper preserves historical assignments for display.
 // Never treat a grant that expired during this read as an unrestricted task.
 const at=Date.now();
 if(!activeGrant(grant,at))return {...grant,entryIds:[]};
 return scopedPaperAssignment(grant,rows.results.map(row=>JSON.parse(row.body) as Grant),at);
}
export {canCoach};
/** When the first of a person's current assignments runs out. What they may see can change then, without a save. */
export const assignmentsEnd=(user:User,data:Pick<Bootstrap,'grants'>)=>Math.min(Infinity,...data.grants.filter(grant=>activeGrant(grant)&&[grant.userId,grant.keeperId].some(id=>id===user.id||user.personId!==undefined&&id===user.personId)).map(grant=>Date.parse(grant.expiresAt)));
/** Entries where an arrow can change what this person may see: the ones they score. */
export const entriesScoredBy=(user:User,data:Pick<Bootstrap,'grants'>)=>[...new Set(data.grants.filter(grant=>scoringParticipant(grant,user)).flatMap(grant=>grant.entryIds))];
export function canManageProgress(user:User,person:Person|undefined,data:Pick<Bootstrap,'cohorts'>){
  return !!person&&(canCoach(user,person,data)||hasRole(user,'participant')&&person.guardianIds.includes(user.id));
}
export interface CoachingScope {archerId:string;eventId?:string;roundId?:string;entryId?:string;end?:number|null}
type CoachingData=Pick<Bootstrap,'people'|'cohorts'|'entries'|'events'|'rounds'|'presets'|'grants'|'scores'>;
function independentScopes(user:User,data:CoachingData,entries:readonly Entry[],roundId?:string){
  const scopes=new Map<string,{entry:Entry;roundId:string;grants:Grant[]}>();
  for(const entry of entries)for(const grant of scoringRoles(data.grants,user,entry,roundId)){
    const round=findRound(data,grant),records=data.scores.filter(score=>score.entryId===entry.id&&score.eventId===entry.eventId&&roundIdOf(score)===roundIdOf(grant));
    // A later single-record ruling does not erase the independent history or
    // make a retained, unfinished second record available through coaching.
    if(!round?.policyDeclarations.some(declaration=>declaration.policy==='double')&&!records.some(score=>score.keeperId!==grant.keeperId&&score.slot!==grant.slot))continue;
    const key=JSON.stringify([entry.id,roundIdOf(grant)]),scope=scopes.get(key)??{entry,roundId:roundIdOf(grant),grants:[]};
    // Keep the restriction even when every scoring task for this entry is blocked.
    if(canScoreEntry(grant,entry.id,data.grants))scope.grants.push(grant);
    scopes.set(key,scope);
  }
  return [...scopes.values()];
}
function ownsRecord(grant:Grant,score:Pick<ScoreEnd,'keeperId'|'slot'>){
  return grant.keeperId===score.keeperId&&grant.slot===score.slot;
}
/** One entry, round and end. Arithmetic disagreements need comparison too.
 * An older completed copy cannot authorize an unfinished replacement. */
function comparablePair(records:ScoreEnd[],grants:Grant[],preset:Preset){
  const pair=records.length>2?latestScores(records):records;
  if(pair.length!==2||pair[0].id===pair[1].id||pair[0].slot===pair[1].slot||pair[0].keeperId===pair[1].keeperId||
     !pair.some(score=>grants.some(grant=>ownsRecord(grant,score))))return;
  if(pair.some(score=>!score.id||!score.keeperId||!score.lastOperationId||
     !Number.isSafeInteger(score.end)||score.end<1||score.end>preset.ends||
     !Number.isSafeInteger(score.revision)||score.revision<1||!Number.isFinite(Date.parse(score.receivedAt))||
     score.conflict||score.contextReview||!validateMarks(score.marks,preset).complete))return;
  // Multiple different heads for the same revision are not a receipt.
  if(records.length>2&&records.some(row=>pair.some(head=>head!==row&&row.keeperId===head.keeperId&&row.revision===head.revision&&
    (row.id!==head.id||row.lastOperationId!==head.lastOperationId||row.receivedAt!==head.receivedAt||row.conflict))))return;
  return pair;
}
function comparisonAvailable(data:CoachingData,scope:{entry:Entry;roundId:string;grants:Grant[]},end?:number|null){
  const round=findRound(data,{eventId:scope.entry.eventId,roundId:scope.roundId}),preset=round&&roundPreset(data,round);
  if(!preset||end!==undefined&&end!==null&&(!Number.isSafeInteger(end)||end<1||end>preset.ends))return false;
  const byEnd=new Map<number,ScoreEnd[]>();
  for(const score of data.scores){
    if(score.entryId!==scope.entry.id||score.eventId!==scope.entry.eventId||roundIdOf(score)!==scope.roundId)continue;
    const rows=byEnd.get(score.end);
    if(rows)rows.push(score);else byEnd.set(score.end,[score]);
  }
  const first=end??1,last=end??preset.ends;
  for(let current=first;current<=last;current++){
    if(!comparablePair(byEnd.get(current)??[],scope.grants,preset))return false;
  }
  return true;
}
/** Notes and progress require today's relationship as well as keeper privacy. */
export function canReadCoachingScope(user:User,data:CoachingData,scope:CoachingScope){
  const person=data.people.find(person=>person.id===scope.archerId);
  if(!canManageProgress(user,person,data))return false;
  if(scope.end!==undefined&&scope.end!==null&&(!Number.isSafeInteger(scope.end)||scope.end<1))return false;
  const entries=data.entries.filter(entry=>entry.archerId===scope.archerId&&(!scope.entryId||entry.id===scope.entryId)&&(!scope.eventId||entry.eventId===scope.eventId));
  if(scope.entryId&&!entries.length)return false;
  if(scope.roundId&&!data.events.some(event=>(!scope.eventId||event.id===scope.eventId)&&(!scope.entryId||entries.some(entry=>entry.eventId===event.id))&&roundsForEvent(data,event).some(round=>round.id===scope.roundId)))return false;
  return independentScopes(user,data,entries,scope.roundId).every(independent=>comparisonAvailable(data,independent,scope.end));
}
export function canSeeScore(user: User, score: ScoreEnd, data: Pick<Bootstrap,'grants'|'entries'|'people'|'cohorts'|'events'|'presets'|'scores'|'rounds'>, eventPermission=false) {
  const entry = data.entries.find(e => e.id === score.entryId && e.eventId === score.eventId);
  if (!entry) return false;
  const scoped=assigned(data.grants,user,entry).filter(g=>roundIdOf(g)===roundIdOf(score));
  const own=scoringRoles(data.grants,user,entry,roundIdOf(score));
  const authorized=scoped.some(g=>grantAllows(g,'score')||grantAllows(g,'correct')&&ownsRecord(g,score))||
    eventPermission||!!score.receivedAt&&canManageProgress(user,data.people.find(p=>p.id===entry.archerId),data);
  if(!authorized)return false;
  // A scorer's additional roles must not expose the other keeper's raw record.
  if (own.length) {
    const permitted=own.filter(g=>canScoreEntry(g,entry.id,data.grants));
    if(!permitted.length)return false;
    if(permitted.some(g=>ownsRecord(g,score)))return true;
    const round=findRound(data,score),preset=round&&roundPreset(data,round);
    if(!preset)return false;
    const records=data.scores.filter(s=>s.eventId===score.eventId&&s.entryId===score.entryId&&roundIdOf(s)===roundIdOf(score)&&s.end===score.end);
    const pair=comparablePair(records,permitted,preset);
    return !!pair?.some(s=>s.id===score.id&&s.keeperId===score.keeperId&&s.slot===score.slot&&s.source===score.source&&
      s.revision===score.revision&&s.lastOperationId===score.lastOperationId&&s.receivedAt===score.receivedAt);
  }
  return true;
}
export function canCorrectScore(user:User,score:ScoreEnd,data:Bootstrap,eventPermission=false) {
  if(!canSeeScore(user,score,data,eventPermission))return false;
  const source=score.source==='paper'&&data.evidence.find(file=>file.id===score.evidenceId);
  if(source&&sharingPaused(source,data.evidence))return false;
  const entry=data.entries.find(e=>e.id===score.entryId);if(!entry)return false;
  const grants=assigned(data.grants,user,entry).filter(g=>roundIdOf(g)===roundIdOf(score)),scoring=scoringRoles(data.grants,user,entry,roundIdOf(score));
  if(scoring.length&&!scoring.some(g=>ownsRecord(g,score)&&canScoreEntry(g,entry.id,data.grants)))return false;
  return eventPermission||hasRole(user,'admin')||grants.some(g=>grantAllows(g,'correct')&&ownsRecord(g,score));
}
/** Someone scoring this entry sees no kept score for it, not even their own.
 * Showing theirs until another keeper's record appears would reveal that record. */
export function canReviewSubmission(user:User,score:Pick<ScoreEnd,'eventId'|'roundId'>,entry:Entry,grants:Grant[]):boolean{
  return !scoringRoles(grants,user,entry,roundIdOf(score)).length;
}
/** A reviewed whole-round single-record ruling may accept a sole record. It
 * cannot expose any retained partner record; other independent scopes still
 * require complete pairs before deriving publication diagnostics. Coaching and
 * other private-history access retain their separate, stricter boundary. */
export function canReviewPublication(user:User,data:Bootstrap,round:Round,eventPermission=false){
  const entries=data.entries.filter(entry=>entry.eventId===round.eventId),scores=data.scores.filter(score=>score.eventId===round.eventId&&roundIdOf(score)===round.id);
  if(scores.some(score=>!canSeeScore(user,score,data,eventPermission)))return false;
  const current=round.policyDeclarations.at(-1);
  if(current?.policy==='single'&&current.kind==='ruling'&&current.scope==='whole-round'&&current.reason?.trim())return true;
  return independentScopes(user,data,entries,round.id).every(scope=>comparisonAvailable(data,scope));
}
function evidenceScoringGrants(user:User,evidence:Evidence,data:Bootstrap){
  return data.grants.filter(g=>g.eventId===evidence.eventId&&roundIdOf(g)===roundIdOf(evidence)&&scoringParticipant(g,user));
}
export function unrestrictedEvidenceAdmin(user:User,evidence:Evidence,data:Bootstrap){
  return hasRole(user,'admin')&&!evidenceScoringGrants(user,evidence,data).length&&!pausedForAdmin(evidence,data.evidence,user.id);
}
function evidenceEntryAccess(user:User,evidence:Evidence,entryId:string|undefined|null,data:Bootstrap,write:boolean){
  const entry=data.entries.find(e=>e.id===entryId&&e.eventId===evidence.eventId);if(!entry)return false;
  const own=assigned(data.grants,user,entry).filter(g=>roundIdOf(g)===roundIdOf(evidence));
  const scoring=evidenceScoringGrants(user,evidence,data);
  // An additional role or correction assignment cannot reveal a partner's paper.
  if(scoring.length)return scoringRoles(scoring,user,entry,roundIdOf(evidence)).some(g=>(evidence.kind==='photo'||g.slot===evidence.slot)&&
    canScoreEntry(g,entry.id,data.grants)&&(g.userId===user.id||!write&&canCoach(user,data.people.find(p=>p.id===entry.archerId),data)));
  if(evidence.kind==='photo'&&own.some(g=>g.entryIds.includes(entry.id)&&(grantAllows(g,'score')||grantAllows(g,'correct'))))return true;
  if(own.some(g=>g.slot===evidence.slot&&(grantAllows(g,'score')||grantAllows(g,'correct'))))return true;
  return !write&&canCoach(user,data.people.find(p=>p.id===entry.archerId),data);
}
function completeEvidencePages(evidence:Evidence){
  return evidence.pageCount>0&&evidence.pages.length===evidence.pageCount&&new Set(evidence.pages.map(p=>p.page)).size===evidence.pageCount&&evidence.pages.every(p=>Number.isSafeInteger(p.page)&&p.page>=1&&p.page<=evidence.pageCount);
}
/** A photo must not provide an alternate download of a hidden scorecard.
 * Index the immutable request snapshot once. Recheck the permissions for
 * each read, including when the assignment changed after the upload. */
const cardFiles=new WeakMap<readonly Evidence[],Map<string,Evidence[]>>();
export function canAccessPhotoSource(user:User,evidence:Evidence,data:Bootstrap){
  if(evidence.kind!=='photo'||!data.evidence?.length)return true;
  let cards=cardFiles.get(data.evidence);
  if(!cards){
    cards=new Map();
    for(const file of data.evidence)if(file.kind==='scorecard'){
      const matches=cards.get(file.hash);
      if(matches)matches.push(file);else cards.set(file.hash,[file]);
    }
    cardFiles.set(data.evidence,cards);
  }
  return cards.get(evidence.hash)?.every(card=>canSeeEvidence(user,card,data))??true;
}
/** Whole originals cannot be cropped by permission: every page must be authorized. */
export function canSeeEvidence(user:User,evidence:Evidence,data:Bootstrap){
  if(!canAccessPhotoSource(user,evidence,data))return false;
  if(unrestrictedEvidenceAdmin(user,evidence,data))return true;
  if(evidence.withdrawal||evidence.cardPart||restrictedOriginal(evidence,data.evidence))return false;
  return assignedPagesVisible(user,evidence,data);
}
function assignedPagesVisible(user:User,evidence:Evidence,data:Bootstrap){
  if(evidence.kind==='photo'&&evidence.photoContext!==undefined){const subjects=photoSubjects(evidence,data);return !!subjects?.length&&subjects.every(subject=>evidenceEntryAccess(user,evidence,subject.entryId,data,false));}
  return completeEvidencePages(evidence)&&!!evidence.entryId&&evidenceEntryAccess(user,evidence,evidence.entryId,data,false)&&evidence.pages.every(page=>page.status==='bound'&&evidenceEntryAccess(user,evidence,page.entryId,data,false));
}
/** Reviewing is an explicit record assignment, never a consequence of coaching read access. */
export function canReviewEvidence(user:User,evidence:Evidence,data:Bootstrap){
  if(sharingPaused(evidence,data.evidence)||!canAccessPhotoSource(user,evidence,data))return false;
  if(unrestrictedEvidenceAdmin(user,evidence,data))return true;
  if(evidence.withdrawal||evidence.cardPart||restrictedOriginal(evidence,data.evidence))return false;
  return assignedPagesReviewable(user,evidence,data);
}
function assignedPagesReviewable(user:User,evidence:Evidence,data:Bootstrap){
  if(evidence.kind==='photo'&&evidence.photoContext!==undefined){const subjects=photoSubjects(evidence,data);return !!subjects?.length&&subjects.every(subject=>evidenceEntryAccess(user,evidence,subject.entryId,data,true));}
  if(!completeEvidencePages(evidence)||!evidenceEntryAccess(user,evidence,evidence.entryId,data,true))return false;
  return evidence.pages.every(page=>page.status==='bound'?evidenceEntryAccess(user,evidence,page.entryId,data,true):evidence.actorId===user.id&&(!page.entryId||evidenceEntryAccess(user,evidence,page.entryId,data,true)));
}
/** The first crop makes the original restricted. Its author may still
 * confirm an exact, committed upload while the same assignments remain
 * current. This never permits viewing the source or making another crop. */
export function mayConfirmExtract(user:User,source:Evidence,copy:Evidence,data:Bootstrap){
  if(sharingPaused(source,data.evidence)||sharingPaused(copy,data.evidence))return false;
  return copy.actorId===user.id&&copy.extract?.originalId===source.id&&copy.extract.originalHash===source.hash&&
    !source.deletion&&canSeeEvidence(user,copy,data)&&
    (unrestrictedEvidenceAdmin(user,source,data)||assignedPagesVisible(user,source,data)&&assignedPagesReviewable(user,source,data));
}
/** Pending own uploads remain reviewable without releasing a mixed original. */
export function visibleEvidence(user:User,evidence:Evidence,data:Bootstrap){
  return projectEvidence(user,evidence,data);
}
function projectEvidence(user:User,evidence:Evidence,data:Bootstrap,visibleScores?:ScoreEnd[]){
  if(!canSeeEvidence(user,evidence,data)&&!canReviewEvidence(user,evidence,data))return null;
  // A hidden keeper's conflict or disputed marks must not change the photo
  // status shown to a scorer. Actual retention still uses the complete history.
  let photoData=data;
  if(evidence.kind==='photo'&&evidenceScoringGrants(user,evidence,data).length){
    const scores=visibleScores??projectedScores(data,user,new Set(photoSubjects(evidence,data)?.map(subject=>subject.entryId)));
    photoData={...data,scores};
  }
  const paused=sharingPaused(evidence,data.evidence);
  const admin=unrestrictedEvidenceAdmin(user,evidence,data);
  return {...evidence,objectKey:undefined,...(admin&&reassignedOriginal(evidence,data.evidence)?{reassigned:true as const}:{}),...(paused?{sharingPaused:true as const}:{}),...(evidence.kind==='photo'?{retention:photoRetention(evidence,photoData)}:{}),...(admin?{}:{pages:evidence.pages.map(page=>page.status==='bound'?page:{page:page.page,status:page.status})})};
}
/** Selections filter existing relationships; they never establish access. */
export function canUseComparisonDefinition(user:User,data:Bootstrap,definition:ComparisonViewDefinition,rosters?:RosterPermissions){
  const allowed=(archerId:string)=>canManageProgress(user,data.people.find(p=>p.id===archerId),data);
  if(definition.population.kind==='cohort'){
    const cohortId=definition.population.cohortId,cohort=data.cohorts.find(c=>c.id===cohortId);
    if(!cohort||!hasRole(user,'admin')&&!(hasRole(user,'coach')&&cohort.coachIds.includes(user.id)))return false;
  }else if(definition.population.kind==='club'){
    const expires=rosters?.get(definition.population.clubId);
    if(!hasRole(user,'admin')&&!hasRole(user,'coach')||expires===undefined||expires!==null&&!(Date.parse(expires)>Date.now()))return false;
  }else if(definition.population.archerIds.some(id=>!allowed(id)))return false;
  return definition.selection.kind!=='explicit'||definition.selection.rounds.every(ref=>{
    const entry=data.entries.find(e=>e.id===ref.entryId&&e.eventId===ref.eventId);
    return !!entry&&allowed(entry.archerId)&&!!findRound(data,ref);
  });
}
/** Private settings follow the entry's current access. Scores never affect
 * this answer, so a keeper learns nothing about the other record from it. */
export function canUseReviewSettings(user:User,data:Bootstrap,scope:ReviewScope){
  const entry=data.entries.find(e=>e.id===scope.entryId&&e.eventId===scope.eventId);
  return !!entry&&!!findRound(data,scope)&&canManageProgress(user,data.people.find(p=>p.id===entry.archerId),data);
}
const bootstrapCollections = ['orderPreferences','orderRecords','fieldDefinitions','profileFieldValues','classificationSchemes','classificationAssignments','people','presets','events','rounds','activityDeclarations','entries','arrivals','groups','lanes','laneVisits','movements','grants','scores','notes','goals','goalEvidence','cohorts','cohortMemberships','comparisonViews','reviewSettings','evidence'] as const;
type SnapshotRow={site_id:string;generation:number;revision:number;collection:string|null;body:string|null;version:number|null;deleted:number|null};

// A monitor's authority is checked by the live event route. It cannot put
// that event's entries or records into the monitor's offline workspace.
type EntryAccess = Pick<Bootstrap,'entries'|'people'|'cohorts'|'grants'>;
function accountEntries(data:EntryAccess,user:User){
  const admin=hasRole(user,'admin');
  return data.entries.filter(e => admin || assigned(data.grants,user,e).length || canCoach(user,data.people.find(p=>p.id===e.archerId),data) || (hasRole(user,'participant') && data.people.some(p=>p.id===e.archerId && p.guardianIds.includes(user.id))));
}

export function rawBootstrap(db:D1Database,state:Site,user:User){
  return readBootstrap(db,state,user,false,false);
}

// Internal input to filterBootstrap only. Arrows may land during this read, so its
// caller must finish with stillCurrent. Mutation, evidence and export
// checks still need rawBootstrap and the complete independent score history.
export function accountBootstrap(db:D1Database,state:Site,user:User){
  return readBootstrap(db,state,user,!hasRole(user,'admin'),true);
}

async function readBootstrap(db:D1Database,state:Site,user:User,scopeScores:boolean,arrows:boolean):Promise<Bootstrap>{
  const names=scopeScores?bootstrapCollections.filter(n=>n!=='scores'):bootstrapCollections;
  const rows=await db.prepare(`SELECT s.site_id,s.generation,s.revision,a.collection,a.body,a.version,a.deleted
    FROM site s LEFT JOIN aggregates a ON a.generation=s.generation AND ${scopeScores?'a.deleted=0':"(a.deleted=0 OR a.collection='scores')"}
      AND a.collection IN (${names.map(()=>'?').join(',')})
    WHERE s.id=1 AND s.generation=? ORDER BY a.collection,a.id`).bind(...names,state.generation).all<SnapshotRow>();
  const current=rows.results[0];let revision=current?.revision;
  if(!current)throw new ReadChanged('The site generation changed during this request. Refresh before continuing.');
  const values=Object.fromEntries(bootstrapCollections.map(name=>[name,[]])) as Record<string,unknown[]>;
  function include(row:SnapshotRow){
    if(!row.collection||!row.body)return;
    if(!row.deleted)values[row.collection].push({...JSON.parse(row.body),_version:row.version});
    const retired=row.deleted&&row.body;
    if(retired&&row.collection==='scores'){
      const {id,eventId,roundId,entryId,keeperId,slot,end,revision,lastOperationId,source,marks}=JSON.parse(retired) as ScoreEnd;
      if(source!=='paper'||marks.length||revision<2||!lastOperationId)return;
      (values.retiredScores??=[]).push({id,eventId,...(roundId?{roundId}:{}),entryId,keeperId,slot,end,revision,lastOperationId});
    }
  }
  for(const row of rows.results)include(row);
  if(scopeScores){
    // Eligibility uses only the roster, coaching links and grants. Fetch
    // both keepers and deleted paper barriers for those entries together.
    // Anything but newer arrows between the two queries invalidates the whole read,
    // which is then as recent as the scores that decide what may be shown.
    const allowed=accountEntries(values as EntryAccess,user);
    if(allowed.length){
      const events=[...new Set(allowed.map(e=>e.eventId))];
      // Unary + keeps the existing string order while allowing SQLite to
      // seek by entry instead of walking the entire primary key in ID order.
      const scores=await db.prepare(`SELECT s.site_id,s.generation,s.revision,a.collection,a.body,a.version,a.deleted
        FROM site s LEFT JOIN aggregates a ON a.generation=s.generation AND a.collection='scores'
          AND a.event_id IN (SELECT value FROM json_each(?)) AND a.entry_id IN (SELECT value FROM json_each(?))
        WHERE s.id=1 AND s.site_id=? AND s.generation=? AND ${onlyArrowsSince} ORDER BY +a.id`)
        .bind(JSON.stringify(events),JSON.stringify(allowed.map(e=>e.id)),current.site_id,current.generation,...siteValues(current.revision,arrows))
        .all<SnapshotRow>();
      if(!scores.results.length)throw new HTTPException(409,{message:'Scores changed. Refresh to try again.'});
      revision=scores.results[0].revision;
      for(const row of scores.results)include(row);
    }
  }
  const data={siteId:current.site_id,generation:current.generation,revision,user,...values} as unknown as Bootstrap;
  await protectOriginals(db,data,data.evidence,undefined,user.id,arrows);
  await projectPaperMoves(db,data,arrows);
  let legacyRead=false;
  for(const event of data.events)if(!data.rounds!.some(r=>r.id===event.id)){
    legacyRead=true;
    const legacy=await loadRound(db,{...state,revision},{eventId:event.id});
    if(legacy)data.rounds!.push({...legacy.round,_version:0} as typeof legacy.round);
  }
  if(legacyRead){
    const final=arrows?null:await site(db);
    if(final?final.generation!==current.generation||final.revision!==revision:!await stillCurrent(db,data,entriesScoredBy(user,data)))throw new ReadChanged('Round history changed during this snapshot. Refresh before continuing.');
  }
  return data;
}
export function canCheckPaper(user:User,data:Bootstrap,paper:ScoreEnd,other:ScoreEnd,original:Evidence|undefined):boolean {
 if(paper.source!=='paper'||other.source!=='digital'||paper.eventId!==other.eventId||roundIdOf(paper)!==roundIdOf(other)||
  paper.entryId!==other.entryId||paper.end!==other.end||paper.keeperId===other.keeperId||paper.slot===other.slot)return false;
 const round=findRound(data,paper);
 return !!round&&round.status!=='draft'&&!round.publication&&!round.legacyCaptureAmbiguous&&roundPolicy(round)==='double'&&
  data.entries.some(e=>e.id===paper.entryId&&e.eventId===paper.eventId&&e.status==='accepted')&&
  !!paper.receivedAt&&!!other.receivedAt&&originalPageMatches(paper,original)&&
  canSeeEvidence(user,original,data)&&canReviewEvidence(user,original,data)&&
  canCorrectScore(user,paper,data)&&canSeeScore(user,other,data);
}

const endKey=(s:ScoreEnd)=>JSON.stringify([s.eventId,roundIdOf(s),s.entryId,s.end]);
function groupEnds(scores:ScoreEnd[]){
 const groups=new Map<string,ScoreEnd[]>();
 for(const score of scores){
  const key=endKey(score),pair=groups.get(key);
  if(pair)pair.push(score);else groups.set(key,[score]);
 }
 return groups;
}
function projectedScores(data:Bootstrap,user:User,entryIds:Set<string>):ScoreEnd[] {
 // Bound comparisons to their own end, preserving the response order.
 const candidates=data.scores.filter(s=>entryIds.has(s.entryId)),byEnd=groupEnds(candidates);
 const visible=latestScores(candidates).filter(score=>canSeeScore(user,score,{...data,scores:byEnd.get(endKey(score))!}));
 if(!visible.some(score=>score.source==='paper'))return visible;
 // A paper annotation can describe only the pair this user actually sees.
 const visibleEnds=groupEnds(visible),sources=new Map(data.evidence.map(item=>[item.id,item]));
 return visible.map(score=>{
  if(score.source!=='paper')return score;
  const {paperCardOrder,paperCheck,...base}=score,projection:ScoreEnd=base;
  const original=score.evidenceId?sources.get(score.evidenceId):undefined;
  if(paperCardOrder&&original&&canSeeEvidence(user,original,data)&&verifiedCardOrder(score,original))projection.paperCardOrder=paperCardOrder;
  const pair=visibleEnds.get(endKey(score)),other=pair?.length===2&&pair.find(s=>s!==score);
  if(other){
   if(canCheckPaper(user,data,score,other,original))projection.canCheckPaper=true;
   if(paperCheck&&paperCheckCurrent(score,other)){
    if(projection.canCheckPaper)projection.paperCheck=paperCheck;
    else projection.visibleCheck={paperRevision:paperCheck.paperRevision,otherId:other.id,otherRevision:other.revision};
   }
  }
  return projection;
 });
}

/** Limit current scoring choices without changing the audited assignment.
 * A membership, a guardian or a name match alone is never the scorer's proof. */
export async function accountScoringGrants(env:Env,state:Site,data:Bootstrap):Promise<Grant[]>{
  const current=data.grants.filter(g=>g.userId===data.user.id&&activeGrant(g)&&grantAllows(g,'score'));
  if(!current.length)return data.grants;
  const ids=new Set(current.flatMap(g=>g.entryIds));
  const entries=new Map(data.entries.filter(e=>ids.has(e.id)).map(e=>[e.id,e]));
  const [eligible,owners]=await Promise.all([
    eligibleSelfScorers(env,state,current.filter(g=>g.selfScoring).flatMap(g=>g.entryIds)),
    profileOwners(env.DB,state,[...entries.values()].map(e=>e.archerId)),
  ]);
  const active=new Set(current);
  const enabled=new Set(data.events.filter(e=>e.allowSelfScoring).map(e=>e.id));
  return data.grants.flatMap(g=>{
    if(!active.has(g))return [g];
    if(g.selfScoring)return selfOnly(g)&&enabled.has(g.eventId)&&entries.get(g.entryIds[0])?.eventId===g.eventId&&
      eligible.get(g.entryIds[0])===data.user.id?[g]:[];
    // Existing grants can predate explicit self-scoring. Keep other archers selectable.
    const entryIds=g.entryIds.filter(id=>{
      const entry=entries.get(id);
      if(!entry||entry.eventId!==g.eventId)return false;
      const owner=owners.get(entry.archerId);
      return owner!==g.userId&&owner!==g.keeperId&&!(g.mode==='paper'&&entry.archerId===g.keeperId);
    });
    return entryIds.length===g.entryIds.length?[g]:entryIds.length?[{...g,entryIds}]:[];
  });
}

export function filterBootstrap(data: Bootstrap, user: User,rosters?:RosterPermissions,guardedClubs?:ReadonlySet<string>): Bootstrap {
  const admin = hasRole(user,'admin');
  const ownGrants = data.grants.filter(g => g.userId === user.id);
  const entries=accountEntries(data,user);
  const entryIds = new Set(entries.map(e=>e.id)), eventIds = new Set(entries.map(e=>e.eventId));
  const people = data.people.filter(p=>admin || entries.some(e=>e.archerId===p.id) || canCoach(user,p,data) || p.guardianIds.includes(user.id));
  // A club's values are for workspace administrators, the archer's guardians
  // and that club's current roster staff. Coaching alone is outside the club.
  const fieldClub=(id?:string,version?:number)=>data.fieldDefinitions?.find(f=>f.id===id&&f.version===version&&f.scope==='club')?.clubId;
  const insideClub=(person:Person|undefined,id?:string,version?:number)=>{if(admin)return true;const club=fieldClub(id,version);return !club||!!person?.guardianIds.includes(user.id)||!!rosters?.has(club);};
  const coachedPerson=(entryId:string)=>data.people.find(p=>p.id===entries.find(e=>e.id===entryId)?.archerId);
  const capturedValues=(assignment:NonNullable<Bootstrap['classificationAssignments']>[number])=>{const person=coachedPerson(assignment.entryId);return canCoach(user,person,data)?assignment.values.filter(v=>insideClub(person,v.fieldId,v.fieldVersion)&&insideClub(person,v.sourceFieldId,v.sourceFieldVersion)):[];};
  const profileFieldValues=(data.profileFieldValues??[]).filter(v=>admin||(canCoach(user,data.people.find(p=>p.id===v.personId),data)&&insideClub(data.people.find(p=>p.id===v.personId),v.fieldId,v.fieldVersion))||(data.people.some(p=>p.id===v.personId&&p.guardianIds.includes(user.id))&&(data.fieldDefinitions??[]).some(f=>f.id===v.fieldId&&f.version===v.fieldVersion&&f.editors.includes('guardian'))));
  const visibleAssignmentFields=(data.classificationAssignments??[]).filter(a=>entryIds.has(a.entryId)).flatMap(capturedValues);
  const fieldDefinitions=(data.fieldDefinitions??[]).filter(f=>admin||profileFieldValues.some(v=>v.fieldId===f.id&&v.fieldVersion===f.version)||visibleAssignmentFields.some(v=>v.fieldId===f.id&&v.fieldVersion===f.version||v.sourceFieldId===f.id&&v.sourceFieldVersion===f.version)||f.placement!=='entry'&&(f.editors.includes('coach')&&hasRole(user,'coach')&&people.some(p=>canCoach(user,p,data))&&(f.scope!=='club'||!!rosters?.has(f.clubId!))||f.editors.includes('guardian')&&people.some(p=>p.guardianIds.includes(user.id))&&(f.scope!=='club'||!!guardedClubs?.has(f.clubId!))));
  const coachingRestrictions=independentScopes(user,data,entries).filter(scope=>!comparisonAvailable(data,scope)).map(scope=>({entryId:scope.entry.id,eventId:scope.entry.eventId,roundId:scope.roundId,reason:'Round totals will appear when both scorers finish and sync.'}));
  const goals=data.goals.filter(goal=>canReadCoachingScope(user,data,{archerId:goal.archerId}));
  const scores=projectedScores(data,user,entryIds);
  const retiredScores=data.retiredScores?.filter(score=>
    entries.some(e=>e.id===score.entryId&&e.eventId===score.eventId&&e.status==='accepted')&&
    ownGrants.some(g=>g.mode==='paper'&&g.eventId===score.eventId&&roundIdOf(g)===roundIdOf(score)&&
      g.keeperId===score.keeperId&&g.slot===score.slot&&canScoreEntry(g,score.entryId,data.grants)));
  return {...data,
    // Club rosters and authority histories use bounded, separately authorized routes.
    // Never allow a raw/bootstrap spread to publish their private records.
    clubs:undefined,clubMemberships:undefined,clubAuthorities:undefined,
    eventHosts:undefined,eventAuthorities:undefined,eventRegistrations:undefined,
    coachingRestrictions,
    orderPreferences:(data.orderPreferences??[]).filter(preference=>preference.keeperId===user.id&&people.some(person=>person.id===preference.archerId)),
    orderRecords:(data.orderRecords??[]).filter(record=>{
      if(!entryIds.has(record.entryId))return false;
      const tasks=ownGrants.filter(g=>activeGrant(g)&&g.eventId===record.eventId&&roundIdOf(g)===record.roundId&&g.entryIds.includes(record.entryId));
      const independent=data.grants.some(g=>g.eventId===record.eventId&&roundIdOf(g)===record.roundId&&
        scoringParticipant(g,user)&&g.entryIds.includes(record.entryId));
      return tasks.some(g=>(canScoreEntry(g,record.entryId,data.grants)||!independent&&grantAllows(g,'correct'))&&g.keeperId===record.keeperId&&g.slot===record.slot&&(g.mode??'digital')===record.source);
    }),
    fieldDefinitions,
    fieldClubs:admin?data.fieldClubs:data.fieldClubs?.filter(club=>fieldDefinitions.some(f=>f.scope==='club'&&f.clubId===club.id)),
    profileFieldValues,
    classificationSchemes: (data.classificationSchemes??[]).filter(s=>admin||!!s.eventId&&eventIds.has(s.eventId)),
    classificationAssignments: (data.classificationAssignments??[]).filter(a=>entryIds.has(a.entryId)).map(a=>({...a,impact:undefined,...(admin?{}:canCoach(user,coachedPerson(a.entryId),data)?{values:capturedValues(a)}:{values:[],reason:'',issues:[],requestHash:''})})),
    people: people.map(p=>admin || canCoach(user,p,data) ? p : {...p,...(p.guardianIds.includes(user.id)?{}:{externalId:undefined,source:undefined}),fields:{},coachIds:[],guardianIds:p.guardianIds.includes(user.id)?[user.id]:[]}),
    events:data.events.filter(e=>admin || eventIds.has(e.id)).map(e=>admin ? e : {...e,...publicHold(e),publicToken:undefined,venueToken:undefined,audienceCommand:undefined}),
    rounds:(data.rounds??[]).filter(r=>admin||eventIds.has(r.eventId)),
    activityDeclarations:(data.activityDeclarations??[]).filter(declaration=>(admin||eventIds.has(declaration.eventId))&&!!findRound(data,declaration)).map(declaration=>({...declaration,requestHash:''})),
    arrivals:(data.arrivals??[]).flatMap(a=>{
      if(admin)return [a];
      const own=entries.filter(e=>e.eventId===a.eventId&&e.archerId===a.archerId);
      return own.length?[own.some(e=>canCheckIn(user,e,data.grants))?a:{...a,notes:''}]:[];
    }),
    entries,groups:data.groups.filter(g=>admin || eventIds.has(g.eventId)).map(g=>({...g,entryIds:g.entryIds.filter(x=>entryIds.has(x))})),
    grants: admin ? data.grants : ownGrants.map(g=>scopedPaperAssignment(g,data.grants)).filter(g=>g.entryIds.length),
    scores,retiredScores:retiredScores?.length?retiredScores:undefined,
    laneVisits:data.laneVisits.filter(v=>entryIds.has(v.entryId)),
    movements:(data.movements??[]).filter(m=>admin||m.visitIds.every(id=>data.laneVisits.some(v=>v.id===id&&entryIds.has(v.entryId)))),
    // Coaching access shows every note. The archer’s side sees their own notes and what a coach shared.
    notes:data.notes.flatMap(note=>{
      const entry=data.entries.find(entry=>entry.id===note.entryId&&entry.eventId===note.eventId);
      if(!entry||!canReadCoachingScope(user,data,{archerId:entry.archerId,eventId:entry.eventId,roundId:roundIdOf(note),entryId:entry.id,end:note.end}))return [];
      if(note.authorId===user.id||canCoach(user,data.people.find(p=>p.id===entry.archerId),data))return [note];
      return archerNote(note)??[];
    }),
    goals,
    goalEvidence:(data.goalEvidence??[]).filter(evidence=>goals.some(goal=>goal.id===evidence.goalId&&goal.archerId===evidence.archerId)).map(evidence=>({...evidence,requestHash:''})),
    cohorts:data.cohorts.filter(c=>admin || hasRole(user,'coach')&&c.coachIds.includes(user.id)).map(c=>admin?c:{...c,history:undefined,coachIds:[user.id],archerIds:c.archerIds.filter(id=>canManageProgress(user,data.people.find(p=>p.id===id),data))}),
    cohortMemberships:(data.cohortMemberships??[]).filter(m=>canManageProgress(user,data.people.find(p=>p.id===m.archerId),data)&&data.cohorts.some(c=>c.id===m.cohortId&&(admin||hasRole(user,'coach')&&c.coachIds.includes(user.id)))).map(m=>({...m,requestHash:''})),
    comparisonViews:(data.comparisonViews??[]).filter(v=>v.authorId===user.id&&canUseComparisonDefinition(user,data,v.definition,rosters)&&v.history.every(h=>canUseComparisonDefinition(user,data,h.definition,rosters))).map(v=>({...v,history:v.history.map(h=>({...h,requestHash:''}))})),
    reviewSettings:(data.reviewSettings??[]).filter(s=>s.authorId===user.id&&canUseReviewSettings(user,data,s)).map(s=>({...s,history:[]})),
    cardCopies:projectCardCopies(data,user),
    evidence:data.evidence.flatMap(e=>{const visible=projectEvidence(user,e,data,scores);return visible?[visible]:[];}),
  };
}
