import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import {assignmentAt} from '../domain/assignments';
import {isClubKey} from '../domain/clubs';
import {cardOrderMatches} from '../domain/paper-order';
import {validateMarks} from '../domain/scoring';
import {keptBothRecords,scoringParticipant} from '../domain/scoring-assignments';
import {orderScopeKey,sameOrderDeclarationRef,type OrderRecord} from '../domain/shooting-order';
import {OUTCOME_BATCH,keptChains,keptReason,submissionInputSchema,type KeptEdit,type ReviewedHead,type ScoreDecision,
 type SubmissionItem,type SubmissionOutcome,type SubmissionResult,type SubmissionView} from '../domain/submission-review';
import {roundIdOf,scoreRecordKey,type Entry,type Grant,type Lane,type LaneVisit,type OperationReceipt,type Preset,type Round,type ScoreEnd,type ScoreOperation,type User} from '../domain/types';
import {canReviewSubmission} from './access';
import {get,hash,now,site,type Aggregate,type Change,type Env,type Guard} from './db';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {commitEventCommand,replayEventCommand,type EventCommand} from './event-command';
import {reopenRound,reviewRounds,rows} from './event-review';
import {checkPaperSource} from './operations';
import {loadRound,pinRound,roundGuards,type RoundContext} from './rounds';
import {readJson} from './request';
import {profileGuard,profileOwners} from './self-scoring';
import {operation} from './validation';
import {settledRead,settledSave} from './settled-read';

const PAGE=20,KEPT_LIMIT=5000;
const key=z.string().refine(isClubKey);
type Versioned<T>=T&{_version:number};
interface Kept extends KeptEdit {receivedAt:string;follows:ScoreDecision['outcome']|null}
interface Submitted {op:ScoreOperation;actorId:string;receivedAt:string;reason:string}
function deny(message:string,status:400|403|404|409|413=409):never{throw new HTTPException(status,{message});}
const unavailable=()=>deny('This score is unavailable for review.',403);

/** Kept edits nobody has decided. Read identities only; the arrows are loaded
 * later, after the blind-keeper check and only for one page. */
const undecided=`WITH decided AS MATERIALIZED (
  SELECT x.value AS id,json_extract(d.body,'$.outcome') AS outcome FROM aggregates d JOIN json_each(d.body,'$.operationIds') x
  WHERE d.generation=? AND d.collection='scoreDecisions' AND d.deleted=0)`;
async function keptEdits(env:Env,ctx:EventAccessContext,entryId?:string):Promise<{edits:Kept[];more:boolean}>{
 const {results}=await env.DB.prepare(`${undecided}
  SELECT o.id,o.actor_id AS actorId,o.received_at AS receivedAt,json_extract(o.body,'$.deviceId') AS deviceId,
   json_extract(o.body,'$.predecessorId') AS predecessorId,json_extract(o.body,'$.baseRevision') AS baseRevision,
   json_extract(o.body,'$.eventId') AS eventId,json_extract(o.body,'$.roundId') AS roundId,o.entry_id AS entryId,
   json_extract(o.body,'$.keeperId') AS keeperId,json_extract(o.body,'$.slot') AS slot,json_extract(o.body,'$.end') AS "end",
   (SELECT outcome FROM decided WHERE id=json_extract(o.body,'$.predecessorId')) AS follows
  FROM operations o WHERE o.generation=? AND o.status='rejected' AND json_extract(o.body,'$.eventId')=?
   AND NOT EXISTS(SELECT 1 FROM decided WHERE id=o.id) ${entryId?'AND o.entry_id=?':''}
  ORDER BY o.received_at,o.id LIMIT ?`)
  .bind(ctx.state.generation,ctx.state.generation,ctx.event.id,...(entryId?[entryId]:[]),KEPT_LIMIT+1).all<Kept&{roundId:string|null}>();
 return {edits:results.slice(0,KEPT_LIMIT).map(({roundId,...row})=>({...row,...(roundId===null?{}:{roundId})})),more:results.length>KEPT_LIMIT};
}
async function submitted(env:Env,ctx:EventAccessContext,ids:string[]):Promise<Map<string,Submitted>>{
 const {results}=await env.DB.prepare(`SELECT id,body,receipt,actor_id,received_at FROM operations WHERE generation=? AND status='rejected'
   AND json_extract(body,'$.eventId')=? AND id IN (SELECT value FROM json_each(?))`)
  .bind(ctx.state.generation,ctx.event.id,JSON.stringify(ids)).all<{id:string;body:string;receipt:string;actor_id:string;received_at:string}>();
 return new Map(results.flatMap(row=>{
  const parsed=operation.safeParse(JSON.parse(row.body));
  if(!parsed.success||parsed.data.id!==row.id)return [];
  const receipt=JSON.parse(row.receipt) as OperationReceipt;
  return [[row.id,{op:parsed.data as ScoreOperation,actorId:row.actor_id,receivedAt:row.received_at,reason:receipt.reason??''}]];
 }));
}
/** Every keeper's record in this exact slot. Two would make the end invalid. */
const sameSlot=<T extends ScoreEnd>(scores:T[],op:Pick<ScoreOperation,'eventId'|'roundId'|'entryId'|'end'|'slot'>)=>scores.filter(score=>score.entryId===op.entryId&&score.end===op.end&&score.slot===op.slot&&roundIdOf(score)===roundIdOf(op))
 .sort((a,b)=>a.id.localeCompare(b.id));
const reviewed=(heads:Versioned<ScoreEnd>[]):ReviewedHead[]=>heads.map(head=>({scoreId:head.id,revision:head.revision,version:head._version}));
/** An assignment of any kind may be to the other record of this entry. */
const mayReview=(ctx:EventAccessContext,op:Pick<ScoreEnd,'eventId'|'roundId'>,entry:Entry|undefined,grants:Grant[])=>
 entry?canReviewSubmission(ctx.user,op,entry,grants):!grants.some(grant=>scoringParticipant(grant,ctx.user));

interface Setting {context:RoundContext;preset:Preset|undefined}
async function setting(env:Env,ctx:EventAccessContext,ref:{eventId:string;roundId?:string}):Promise<Setting|null>{
 const context=await loadRound(env.DB,ctx.state,ref);if(!context)return null;
 const preset=await get<Preset>(env.DB,ctx.state.generation,'presets',context.round.presetId+'@'+context.round.presetVersion);
 return {context,preset:preset?.body};
}
type Role=Pick<Grant,'userId'|'keeperId'|'mode'>;
type Keepers=(op:Pick<ScoreOperation,'entryId'|'keeperId'|'slot'|'source'>,actorId:string)=>boolean;
/** Who has ever kept the other record in this round. Every version of a task
 * counts, so ending or shortening it cannot hide the keeper. A moved card has
 * no task of its own, so its score counts too. Archer profiles name the
 * account behind a paper keeper. */
async function otherKeepers(env:Env,ctx:EventAccessContext,roundId:string,entryIds:string[],scores:ScoreEnd[],people:string[]){
 const {results}=await env.DB.prepare(`SELECT DISTINCT x.value AS entryId,json_extract(j.body,'$.slot') AS slot,json_extract(j.body,'$.userId') AS userId,
   json_extract(j.body,'$.keeperId') AS keeperId,json_extract(j.body,'$.mode') AS mode
  FROM journal j JOIN json_each(j.body,'$.entryIds') x WHERE j.generation=? AND j.collection='grants' AND j.deleted=0 AND json_extract(j.body,'$.eventId')=?
   AND COALESCE(json_extract(j.body,'$.roundId'),json_extract(j.body,'$.eventId'))=? AND x.value IN (SELECT value FROM json_each(?))
   AND (json_type(j.body,'$.actions') IS NULL OR EXISTS(SELECT 1 FROM json_each(j.body,'$.actions') WHERE value='score'))`)
  .bind(ctx.state.generation,ctx.event.id,roundId,JSON.stringify(entryIds)).all<Role&{entryId:string;slot:string}>();
 // A correction names the official as actor, so a digital score names only its keeper.
 const kept=[...results,...scores.map(score=>({entryId:score.entryId,slot:score.slot as string,keeperId:score.keeperId,mode:score.source,userId:score.source==='paper'?score.actorId:score.keeperId}))];
 const papers=[...new Set([...people,...kept.filter(role=>role.mode==='paper').map(role=>role.keeperId)])],owners=await profileOwners(env.DB,ctx.state,papers);
 const account=<T extends Role>(role:T):T=>role.mode==='paper'?{...role,keeperId:owners.get(role.keeperId)??role.keeperId}:role;
 const keptBoth:Keepers=(op,actorId)=>{
  const role:Role={userId:actorId,keeperId:op.keeperId,mode:op.source};
  return kept.some(other=>other.entryId===op.entryId&&other.slot!==op.slot&&(keptBothRecords(role,other)||keptBothRecords(account(role),account(other))));
 };
 return {keptBoth,guard:profileGuard(ctx.state,papers,owners,ctx.guard)};
}
/** The first score for an end must match the archer's setup for that end. */
function newScoreContext(op:ScoreOperation,visits:LaneVisit[]):ScoreEnd['contextReview']{
 if(!visits.length&&!op.laneVisitId||op.source==='paper'&&!op.laneVisitId)return;
 const expected=assignmentAt({laneVisits:visits},op),expectedVisitId=expected.status==='resolved'?expected.visit.id:null;
 if(expected.status!=='resolved'||expectedVisitId!==op.laneVisitId)return {expectedVisitId,reason:expected.status==='resolved'?'The captured assignment differs from the effective end assignment. Original marks and source were retained for official review.':expected.reason};
}
/** Why these arrows cannot become the score as submitted. Dismissing is always
 * possible, and a correction can still enter what the official decides. */
function acceptIssue(op:ScoreOperation,actorId:string,entry:Entry|undefined,grant:Grant|undefined,place:Setting|null,scores:ScoreEnd[],visits:LaneVisit[],keptBoth:Keepers):string|null{
 if(op.sortedImport)return 'Scores sorted from a photo can’t be accepted here. Enter them again from the card.';
 if(!entry||entry.status!=='accepted')return 'This archer isn’t active in the event.';
 if(!place?.preset)return 'This round is no longer available.';
 const {context:{round,stored},preset}=place;
 if(round.status==='draft'&&stored)return 'Open this round before accepting scores.';
 if(!grant||grant.userId!==actorId||grant.keeperId!==op.keeperId||grant.slot!==op.slot||grant.eventId!==op.eventId||roundIdOf(grant)!==roundIdOf(op)||
   (grant.mode??'digital')!==op.source||op.source==='digital'&&op.keeperId!==actorId)return 'This score doesn’t match the scorer’s assignment.';
 const policyId=op.policyDeclarationId??grant.policyDeclarationId;
 if(round.legacyCaptureAmbiguous&&!policyId)return 'The scoring rules for this round are uncertain.';
 const declaration=round.policyDeclarations.find(item=>item.id===(policyId??`${op.eventId}:initial`));
 if(!declaration)return 'The scoring rules for this round are uncertain.';
 if(op.slot==='B'&&declaration.policy==='single')return 'This round uses one record for each archer.';
 if(op.end>preset.ends||!validateMarks(op.marks,preset).valid||new Set(op.marks.map(mark=>mark.id)).size!==op.marks.length)return 'The arrows don’t fit this round.';
 const heads=sameSlot(scores,op),mine=heads.find(head=>head.id===scoreRecordKey(op)),others=heads.filter(head=>head!==mine);
 // The record key has no slot. Never replace a score the official wasn't shown.
 if(!mine&&scores.some(score=>score.id===scoreRecordKey(op)))return 'This scorer’s other record is stored for this end. Correct that score instead.';
 if(keptBoth(op,actorId))return op.source==='paper'?'This person also kept the other record. Someone else must enter this card.':'This person also kept the other record. Each record needs a different scorekeeper.';
 if(others.length)return 'Another keeper has scored this end. If these arrows are right, correct that score first, then dismiss this one.';
 if(mine){
  if(mine.conflict)return 'This end has conflicting edits. Settle them in Corrections first.';
  if(mine.keeperId!==op.keeperId||mine.source!==op.source||!!mine.sortedImport!==!!op.sortedImport||(mine.evidenceId??null)!==(op.evidenceId??null)||(mine.evidencePage??null)!==(op.evidencePage??null))return 'The current score came from a different source. Correct it instead.';
  if((mine.laneVisitId??null)!==(op.laneVisitId??null))return 'The shooting setup is different from the current score. If these arrows are right, correct that score first, then dismiss this one.';
  if(mine.orderDeclaration&&(mine.orderKnown!==op.orderKnown||op.orderDeclaration&&!sameOrderDeclarationRef(mine.orderDeclaration,op.orderDeclaration)))return 'The shooting order setting has changed. Correct the current score instead.';
 }else if(op.laneVisitId&&!visits.some(visit=>visit.id===op.laneVisitId))return 'The archer’s lane history has changed. Enter this end again.';
 return null;
}
const scoreTotal=(marks:ScoreOperation['marks'],preset:Preset|undefined)=>{
 const checked=preset&&validateMarks(marks,preset);return checked?.valid&&checked.complete?{total:checked.total}:{};
};
/** The same words the scorer's phone uses, from what was captured then. */
function setupLabels(groups:{id:string;name:string}[],lanes:Map<string,Lane>,visits:LaneVisit[]){
 return (value:Pick<ScoreEnd,'laneVisitId'|'entryId'>):string|null=>{
  if(!value.laneVisitId)return null;
  const visit=visits.find(item=>item.id===value.laneVisitId&&item.entryId===value.entryId);if(!visit)return 'Unknown setup';
  const group=visit.groupId?groups.find(item=>item.id===visit.groupId)?.name??'Unknown group':null,lane=visit.laneId?lanes.get(visit.laneId)?.name??'Unknown lane':null;
  return [group,lane,visit.distance+' '+visit.unit,visit.face,visit.sequence?'Visit '+visit.sequence:null].filter(Boolean).join(' · ').slice(0,500);
 };
}
const version=(value:ScoreOperation|ScoreEnd,preset:Preset|undefined,setup:(value:ScoreOperation|ScoreEnd)=>string|null)=>({setup:setup(value),symbols:value.marks.map(mark=>mark.symbol),orderKnown:value.orderKnown,outOfOrder:value.outOfOrder,
 ...(value.writtenTotal!==undefined?{writtenTotal:value.writtenTotal}:{}),...scoreTotal(value.marks,preset),source:value.source});
async function names(env:Env,ctx:EventAccessContext,ids:string[]):Promise<Map<string,string>>{
 const {results}=await env.DB.prepare(`SELECT r.value AS id,COALESCE(
   (SELECT json_extract(body,'$.name') FROM aggregates WHERE generation=? AND collection='identities' AND id=r.value AND deleted=0),
   CASE WHEN ?=1 THEN (SELECT name FROM "user" WHERE id=r.value) END) AS name FROM json_each(?) r`)
  .bind(ctx.state.generation,ctx.state.generation,JSON.stringify([...new Set(ids)])).all<{id:string;name:string|null}>();
 return new Map(results.flatMap(row=>row.name?[[row.id,row.name.slice(0,200)]]:[]));
}
async function byId<T>(env:Env,ctx:EventAccessContext,collection:'grants'|'entries'|'lanes',ids:string[]):Promise<Map<string,T>>{
 const {results}=await env.DB.prepare(`SELECT id,body FROM aggregates WHERE generation=? AND collection=? AND deleted=0 AND id IN (SELECT value FROM json_each(?))`)
  .bind(ctx.state.generation,collection,JSON.stringify([...new Set(ids)])).all<{id:string;body:string}>();
 return new Map(results.map(row=>[row.id,JSON.parse(row.body) as T]));
}

/** The late scores this official may decide, in shooting order. */
async function reviewable(env:Env,ctx:EventAccessContext){
 const [{edits,more},grants]=await Promise.all([keptEdits(env,ctx),rows<Grant>(env,ctx,'grants',2000,{scorer:ctx.user})]);
 const entries=new Map([...await byId<Entry>(env,ctx,'entries',edits.map(edit=>edit.entryId))].filter(([,entry])=>entry.eventId===ctx.event.id));
 const label=(edit:Kept)=>entries.get(edit.entryId)?.archerNumber??'';
 const chains=keptChains(edits).map(chain=>({chain,leaf:chain.at(-1)!}))
  .filter(({leaf})=>mayReview(ctx,leaf,entries.get(leaf.entryId),grants))
  .sort((a,b)=>roundIdOf(a.leaf).localeCompare(roundIdOf(b.leaf))||label(a.leaf).localeCompare(label(b.leaf),undefined,{numeric:true})||
   a.leaf.entryId.localeCompare(b.leaf.entryId)||a.leaf.end-b.leaf.end||a.leaf.slot.localeCompare(b.leaf.slot)||a.leaf.receivedAt.localeCompare(b.leaf.receivedAt));
 return {chains,entries,grants,more};
}
/** For the event overview: only a number, and only of scores this official can open. */
export async function countSubmissions(env:Env,ctx:EventAccessContext){
 const {chains,more}=await reviewable(env,ctx);return {waiting:chains.length,more};
}
export async function readSubmissions(env:Env,user:User,eventId:string,input:unknown):Promise<SubmissionView>{
 const query=z.object({offset:z.coerce.number().int().min(0).max(KEPT_LIMIT).default(0)}).strict().safeParse(input);
 if(!query.success)deny('Choose a page of scores to review.',400);
 const ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,'correct');
 const {chains,entries,grants,more}=await reviewable(env,ctx);
 const offset=query.data.offset<chains.length?query.data.offset:0,page=chains.slice(offset,offset+PAGE),items:SubmissionItem[]=[];
 if(page.length){
  const earlierShown=200;
  const [work,rounds,groups]=await Promise.all([
   submitted(env,ctx,page.flatMap(({chain})=>chain.slice(-earlierShown-1).map(edit=>edit.id))),reviewRounds(env,ctx),rows<{id:string;name:string}>(env,ctx,'groups',2000)]);
  const leaves=page.flatMap(({leaf})=>work.get(leaf.id)??[]);
  const [assignments,people]=await Promise.all([byId<Grant>(env,ctx,'grants',leaves.map(({op})=>op.grantId)),names(env,ctx,leaves.flatMap(({op,actorId})=>[actorId,op.keeperId]))]);
  const places=new Map<string,{place:Setting|null;scores:Versioned<ScoreEnd>[];visits:LaneVisit[];setup:(value:ScoreOperation|ScoreEnd)=>string|null;keptBoth:Keepers}>();
  for(const roundId of new Set(page.map(({leaf})=>roundIdOf(leaf)))){
   const entryIds=[...new Set(page.filter(({leaf})=>roundIdOf(leaf)===roundId).map(({leaf})=>leaf.entryId))];
   const [place,scores,visits]=await Promise.all([setting(env,ctx,{eventId,roundId}),rows<ScoreEnd>(env,ctx,'scores',5000,{roundId,entryIds}),rows<LaneVisit>(env,ctx,'laneVisits',5000,{roundId,entryIds})]);
   const [lanes,{keptBoth}]=await Promise.all([byId<Lane>(env,ctx,'lanes',visits.flatMap(visit=>visit.laneId??[])),
    otherKeepers(env,ctx,roundId,entryIds,scores,leaves.filter(({op})=>roundIdOf(op)===roundId&&op.source==='paper').map(({op})=>op.keeperId))]);
   places.set(roundId,{place,scores,visits,keptBoth,setup:setupLabels(groups,lanes,visits)});
  }
  for(const {chain,leaf} of page){
   const found=work.get(leaf.id),{place,scores,visits,keptBoth,setup}=places.get(roundIdOf(leaf))!,entry=entries.get(leaf.entryId),heads=sameSlot(scores,leaf);
   if(!found)continue;
   const {op,actorId}=found,mine=visits.filter(visit=>visit.entryId===op.entryId),checked=place?.preset&&validateMarks(op.marks,place.preset),grant=assignments.get(op.grantId),earlier=chain.slice(-earlierShown-1,-1).flatMap(edit=>work.get(edit.id)??[]);
   items.push({id:op.id,roundName:rounds.find(round=>round.id===roundIdOf(op))?.name??null,group:groups.find(group=>group.id===entry?.groupId)?.name??null,
    archer:entry?.name??null,archerNumber:entry?.archerNumber??null,end:op.end,slot:op.slot,
    keeper:(grant?.keeperId===op.keeperId?grant.keeperName:people.get(op.keeperId))??'Unknown scorer',
    enteredBy:actorId===op.keeperId?null:people.get(actorId)??'Unknown person',clientAt:op.clientAt,receivedAt:found.receivedAt,why:keptReason(chain.length>1?work.get(chain[0].id)?.reason??found.reason:found.reason),
    ...version(op,place?.preset,setup),earlier:earlier.map(row=>row.op.marks.map(mark=>mark.symbol)),earlierCount:chain.length-1,follows:chain[0].follows,
    current:heads.map((head,index)=>({...reviewed(heads)[index],keeper:head.keeperName,receivedAt:head.receivedAt,conflict:!!head.conflict,...version(head,place?.preset,setup)})),
    unfinished:checked?.valid&&!checked.complete?{arrows:op.marks.length,of:place!.preset!.arrowsPerEnd}:null,setupReview:!heads.length&&!!newScoreContext(op,mine),
    published:!!place&&(place.context.round.status==='closed'||!!place.context.round.publication||['published','closed'].includes(ctx.event.body.status)),
    acceptIssue:acceptIssue(op,actorId,entry,grant,place,scores,mine,keptBoth)});
  }
 }
 await authorizeEventAction(env.DB,ctx.state,user,eventId,'correct');
 return {siteId:ctx.state.site_id,generation:ctx.state.generation,revision:ctx.state.revision,eventId,kind:'submissions',items,total:chains.length,offset,
  more:more||offset+PAGE<chains.length,scoring:grants.some(grant=>scoringParticipant(grant,user))};
}

const envelope=z.object({commandId:z.uuid(),eventId:key,expectedGeneration:z.number().int().positive().safe(),kind:z.literal('submission'),input:z.unknown()}).strict();
export async function decideSubmission(env:Env,user:User,eventId:string,input:unknown){
 const value=envelope.safeParse(input),parsed=value.success?submissionInputSchema.safeParse(value.data.input):undefined;
 if(!value.success||!parsed?.success)deny('Choose a score and enter a reason.',400);
 if(value.data.eventId!==eventId)deny('The command belongs to another event.',403);
 const fields=parsed.data,command:EventCommand<typeof fields>={...value.data,input:fields};
 const ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,'correct'),{generation}=ctx.state;
 const found=(await submitted(env,ctx,[fields.submissionId])).get(fields.submissionId);if(!found)return unavailable();
 const {op,actorId}=found,roundId=roundIdOf(op),record=scoreRecordKey(op);
 const [stored,grants,scores]=await Promise.all([get<Entry>(env.DB,generation,'entries',op.entryId),rows<Grant>(env,ctx,'grants',2000,{scorer:ctx.user}),
  rows<ScoreEnd>(env,ctx,'scores',5000,{roundId,entryIds:[op.entryId]})]);
 const entry=stored?.body.eventId===eventId?stored.body:undefined,heads=sameSlot(scores,op);
 // Privacy comes before replay, so an old receipt cannot outlive the boundary.
 if(!mayReview(ctx,op,entry,grants))unavailable();
 const replay=await replayEventCommand<typeof fields,SubmissionResult>(env,ctx,command);if(replay)return replay;
 if(await env.DB.prepare('SELECT 1 AS ok FROM operations WHERE generation=? AND id=?').bind(generation,command.commandId).first())deny('This command ID already identifies another scoring operation.');
 const {edits}=await keptEdits(env,ctx,op.entryId);
 if(!edits.some(edit=>edit.id===op.id))deny('This score has already been reviewed.');
 const chain=keptChains(edits).find(rows=>rows.at(-1)!.id===op.id);
 if(!chain)deny('A later edit to this score arrived. Review the latest arrows.');
 const current=reviewed(heads),same=(a:ReviewedHead,b:ReviewedHead)=>a.scoreId===b.scoreId&&a.revision===b.revision&&a.version===b.version;
 if(fields.current.length!==current.length||!current.every(head=>fields.current.some(seen=>same(seen,head))))deny('The current score changed. Compare it again before deciding.');
 const at=now(),accepted=fields.outcome==='accepted'?await acceptedScore():undefined;
 const decision:ScoreDecision={id:op.id,eventId,roundId,entryId:op.entryId,keeperId:op.keeperId,slot:op.slot,end:op.end,outcome:fields.outcome,
  operationIds:chain.map(edit=>edit.id),submittedBy:actorId,reason:fields.reason,actorId:user.id,actorName:user.name.slice(0,200),at,commandId:command.commandId,current,
  ...(accepted?{score:{id:accepted.score.id,revision:accepted.score.revision}}:{})};
 const result:SubmissionResult={submissionId:op.id,outcome:fields.outcome,score:decision.score??null};
 const save:Change={collection:'scoreDecisions',id:op.id,before:null,body:decision};
 if(!accepted)return commitEventCommand(env,ctx,command,{changes:[save],result,
  audit:{kind:'submission-dismissed',entryId:op.entryId,after:{submissionId:op.id,operationIds:decision.operationIds},reason:fields.reason}});
 const {score,before,guards,changes,guard}=accepted;
 // The original edit stays exactly as submitted. A separate received command
 // carries the revision, so later offline edits have a real predecessor.
 const body=JSON.stringify({kind:'submission-accept',submissionId:op.id,reason:fields.reason,siteId:ctx.state.site_id,generation,eventId,...(score.roundId?{roundId}:{}),entryId:score.entryId,
  keeperId:score.keeperId,slot:score.slot,end:score.end,source:score.source,...(score.evidenceId?{evidenceId:score.evidenceId,evidencePage:score.evidencePage}:{}),
  baseRevision:before?.body.revision??0,predecessorId:before?.body.lastOperationId??null,marks:score.marks,orderKnown:score.orderKnown,outOfOrder:score.outOfOrder,
  ...(score.orderDeclaration?{orderDeclaration:score.orderDeclaration}:{})});
 const receipt:OperationReceipt={operationId:command.commandId,status:'received',revision:score.revision,receivedAt:at},payload=await hash(body);
 return commitEventCommand(env,{...ctx,guard},command,{changes:[...changes,{collection:'scores',id:score.id,before:before??null,body:score},save],guards,result,
  audit:{kind:'submission-accepted',entryId:op.entryId,before:before?.body,after:score,reason:fields.reason},
  extra:marker=>[env.DB.prepare(`INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at,mutation_id) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`)
   .bind(generation,command.commandId,payload,body,JSON.stringify(receipt),'received',op.entryId,user.id,at,marker,marker)]});

 async function acceptedScore(){
  const [place,visits,assignments,{keptBoth,guard}]=await Promise.all([setting(env,ctx,op),rows<LaneVisit>(env,ctx,'laneVisits',5000,{roundId,entryIds:[op.entryId]}),byId<Grant>(env,ctx,'grants',[op.grantId]),
   otherKeepers(env,ctx,roundId,[op.entryId],scores,op.source==='paper'?[op.keeperId]:[])]);
  const grant=assignments.get(op.grantId),issue=acceptIssue(op,actorId,entry,grant,place,scores,visits,keptBoth);
  if(issue||!grant||!place||!stored)return deny(issue??'This score can’t be accepted.');
  // A moved paper card leaves a deleted head under the same key.
  const raw=await env.DB.prepare(`SELECT * FROM aggregates WHERE generation=? AND collection='scores' AND id=?`).bind(generation,record).first<Aggregate<string>>();
  if(raw?.deleted)deny('This scorecard was moved. Enter the score again from the card.');
  const before=raw?{...raw,body:JSON.parse(raw.body) as ScoreEnd} as Aggregate<ScoreEnd>:undefined,existing=before?.body;
  const {context}=place,guards:Guard[]=[...roundGuards(context),{collection:'entries',id:stored.id,version:stored.version}];
  if(op.source==='paper'){
   const checked=await checkPaperSource(env,ctx.state,op,!!existing);
   if('issue' in checked)return deny('This paper score can’t be accepted. '+checked.issue);
   guards.push(checked.guard);
  }
  let orderDeclaration=existing?.orderDeclaration;
  if(!existing&&op.orderDeclaration){
   // The setting itself may never have reached the server. The original edit
   // still names it, but an official score only cites a declaration we hold.
   const ref=op.orderDeclaration,held=await get<OrderRecord>(env.DB,generation,'orderRecords',ref.recordId),selected=held?.body.history.find(item=>item.id===ref.declarationId);
   if(held&&selected){
    if(orderScopeKey(held.body)!==orderScopeKey({eventId,roundId,entryId:op.entryId,keeperId:op.keeperId,slot:op.slot,source:op.source})||selected.firstEnd>op.end||selected.enabled!==op.orderKnown)
     deny('The shooting order setting doesn’t match this score. Enter this end again.');
    orderDeclaration=ref;guards.push({collection:'orderRecords',id:held.id,version:held.version});
   }
  }
  const contextReview=existing?existing.contextReview:newScoreContext(op,visits);
  const policyDeclarationId=op.policyDeclarationId??grant.policyDeclarationId;
  // The scorer stays the author. Only the decision names the official.
  const captured={marks:op.marks,orderKnown:op.orderKnown,outOfOrder:op.outOfOrder,writtenTotal:op.writtenTotal,revision:(existing?.revision??0)+1,lastOperationId:command.commandId,
   actorId,clientAt:op.clientAt,receivedAt:at};
  const score:ScoreEnd=existing?{...existing,...captured,conflict:undefined,paperCheck:undefined}:{id:record,eventId,entryId:op.entryId,keeperId:op.keeperId,keeperName:grant.keeperName,slot:op.slot,end:op.end,
   ...captured,source:op.source,laneVisitId:op.laneVisitId,evidenceId:op.evidenceId,evidencePage:op.evidencePage,...(orderDeclaration?{orderDeclaration}:{}),
   ...(contextReview?{contextReview}:{}),...(op.roundId?{roundId:op.roundId}:{}),...(policyDeclarationId?{policyDeclarationId}:{})};
  if(score.paperCardOrder&&!cardOrderMatches(score,score.paperCardOrder))delete score.paperCardOrder;
  // The first score fixes the round's rules. Changing a published one reopens it.
  const pinned=pinRound(context,true),reopened=reopenRound(ctx,pinned.length?{...context,round:pinned[0].body as Round}:context);
  const changes=reopened.some(change=>change.collection==='rounds')?reopened:[...pinned,...reopened];
  return {score,before,guards,changes,guard};
 }
}

/** Only the person who sent the edit learns its outcome, even after their
 * access ends. This returns nothing else from the event. */
export async function submissionOutcomes(env:Env,user:User,input:unknown):Promise<{outcomes:SubmissionOutcome[]}>{
 const parsed=z.object({operationIds:z.array(z.string().min(1).max(200)).min(1).max(OUTCOME_BATCH)}).strict().safeParse(input);
 if(!parsed.success)deny('Choose the saved scores to check.',400);
 const {results}=await env.DB.prepare(`SELECT o.id AS operationId,d.id AS submissionId,json_extract(d.body,'$.outcome') AS outcome,json_extract(d.body,'$.reason') AS reason,json_extract(d.body,'$.at') AS at
  FROM site s JOIN operations o ON o.generation=s.generation JOIN aggregates d ON d.generation=o.generation AND d.collection='scoreDecisions' AND d.entry_id=o.entry_id AND d.deleted=0
  WHERE s.id=1 AND o.actor_id=? AND o.status='rejected' AND o.id IN (SELECT value FROM json_each(?))
   AND EXISTS(SELECT 1 FROM json_each(d.body,'$.operationIds') x WHERE x.value=o.id)`)
  .bind(user.id,JSON.stringify(parsed.data.operationIds)).all<SubmissionOutcome>();
 return {outcomes:results};
}

/** Ends still waiting, by event. Several edits to one end count once. */
export async function waitingSubmissions(db:D1Database,generation:number):Promise<{eventId:string|null;name:string|null;count:number}[]>{
 const {results}=await db.prepare(`${undecided}
  SELECT e.id AS eventId,json_extract(e.body,'$.name') AS name,
   COUNT(DISTINCT json_array(o.actor_id,o.entry_id,json_extract(o.body,'$.roundId'),json_extract(o.body,'$.keeperId'),json_extract(o.body,'$.end'))) AS count
  FROM operations o LEFT JOIN aggregates e ON e.generation=o.generation AND e.collection='events' AND e.id=json_extract(o.body,'$.eventId') AND e.deleted=0
  WHERE o.generation=? AND o.status='rejected' AND NOT EXISTS(SELECT 1 FROM decided WHERE id=o.id)
  GROUP BY e.id ORDER BY name,eventId LIMIT 200`).bind(generation,generation).all<{eventId:string|null;name:string|null;count:number}>();
 return results;
}

export function submissionRoutes(app:Hono<AppEnv>){
 app.get('/api/event-management/:eventId/operations/submissions',async c=>c.json(await settledRead(c,user=>readSubmissions(c.env,user,c.req.param('eventId'),c.req.query()))));
 app.post('/api/event-management/:eventId/operations/submissions',settledSave(async c=>c.json(await decideSubmission(c.env,c.get('user'),c.req.param('eventId')!,await readJson(c.req.raw,50_000)))));
 app.post('/api/submission-outcomes',async c=>c.json(await submissionOutcomes(c.env,c.get('user'),await readJson(c.req.raw,60_000))));
}
