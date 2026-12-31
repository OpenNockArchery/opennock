import {HTTPException} from 'hono/http-exception';
import {validateScoringAccess} from './self-scoring';
import {protectOriginals,sharingPaused} from './paper-source-privacy';
import {importOriginError} from '../domain/sorted-import';
import {cardOrderMatches} from '../domain/paper-order';
import type { Entry, Event, Evidence, Grant, LaneVisit, OperationReceipt, Preset, Round, ScoreEnd, ScoreOperation, User } from '../domain/types';
import { grantAllows, roundIdOf, scoreRecordKey } from '../domain/types';
import {assignmentAt} from '../domain/assignments';
import { validateMarks } from '../domain/scoring';
import {changedRecordReasons} from '../domain/score-rejections';
import {scoreEditError} from '../domain/score-edit';
import {orderScopeKey,sameOrderDeclarationRef,type OrderRecord} from '../domain/shooting-order';
import { activeGrant, currentScoringAssignment } from './access';
import {paperOriginWasUsed} from './evidence';
import {paperReferences} from './paper-card-scoring';
import {scoringCard} from '../domain/paper-card-scores';
import { commit, get, hash, list, now, type Aggregate, type Env, type Site, type Guard, type AuthorizationGuard } from './db';
import {scheduleUpload} from './score-scheduling';
import {editInputs,commitEdits,type Edit,type EditInputs} from './digital-edits';
import { operation } from './validation';
import {currentScoreHistory} from './score-history';
import {loadRound,pinRound,roundGuards,storedRoundContext} from './rounds';

type SavedOperation = { payload_hash: string; receipt: string; status: string; actor_id:string };
const movedCard='This scorecard was moved. Refresh before entering another score.';

// Keys include the keeper, so a previously issued grant could otherwise add a
// second head for the transferred end under a different keeper ID. Check at
// commit even for digital submissions, which do not fence the site revision.
const movedIntoSlot=`EXISTS(SELECT 1 FROM aggregates s WHERE s.generation=? AND s.collection='scores' AND s.deleted=0
  AND s.event_id=? AND s.entry_id=? AND s.id<>? AND COALESCE(json_extract(s.body,'$.roundId'),s.event_id)=?
  AND json_extract(s.body,'$.end')=? AND json_extract(s.body,'$.slot')=? AND json_extract(s.body,'$.source')='paper'
  AND EXISTS(SELECT 1 FROM journal j JOIN operations transfer ON transfer.generation=j.generation
    AND transfer.id=json_extract(j.body,'$.lastOperationId') AND transfer.mutation_id=j.mutation_id
    AND transfer.entry_id=s.entry_id AND transfer.status='received' AND json_extract(transfer.body,'$.kind')='paper-reassignment'
    WHERE j.generation=s.generation AND j.collection='scores' AND j.entity_id=s.id
      AND j.version=1 AND j.deleted=0 AND ${currentScoreHistory}))`;

/** An old paper head still owns its version after reassignment. The deleted
 * filter belongs only on the preset. A missing predecessor stays retryable. */
async function scoreInputs(db:D1Database,generation:number,key:string,presetId:string,predecessorId:string|null){
  const {results}=await db.prepare(`SELECT *,EXISTS(SELECT 1 FROM operations WHERE generation=? AND id=?) AS predecessor
    FROM aggregates WHERE generation=? AND collection='presets' AND id=? AND deleted=0
    UNION ALL SELECT *,0 FROM aggregates WHERE generation=? AND collection='scores' AND id=?`)
    .bind(generation,predecessorId,generation,presetId,generation,key).all<Aggregate<string>&{predecessor:number}>();
  return {preset:aggregate<Preset>(results,'presets'),prior:aggregate<ScoreEnd>(results,'scores'),
    missingPredecessor:!!predecessorId&&!results.find(row=>row.collection==='presets')?.predecessor};
}

/** Only on a stale submission. Neither a late edit from before a move nor a
 * rejected descendant may mark a freshly captured score as disputed. */
async function predatesTransfer(db:D1Database,generation:number,key:string,op:ScoreOperation){
  const barrier=await db.prepare(`SELECT j.seq,json_extract(j.body,'$.revision') AS revision,
    json_extract(j.body,'$.lastOperationId') AS predecessor FROM journal j
    WHERE j.generation=? AND j.collection='scores' AND j.entity_id=? AND (j.deleted=1 OR
      (j.version=1 AND EXISTS(SELECT 1 FROM audit a WHERE a.generation=j.generation AND a.mutation_id=j.mutation_id AND a.kind='paper-reassignment')))
    ORDER BY j.seq DESC LIMIT 1`).bind(generation,key).first<{seq:number;revision:number;predecessor:string}>();
  if(!barrier)return false;
  if(op.baseRevision<=barrier.revision)return op.baseRevision!==barrier.revision||op.predecessorId!==barrier.predecessor;
  return !op.predecessorId||!await db.prepare(`SELECT 1 FROM journal WHERE generation=? AND collection='scores' AND entity_id=?
    AND deleted=0 AND seq>? AND json_extract(body,'$.revision')=? AND json_extract(body,'$.lastOperationId')=? LIMIT 1`)
    .bind(generation,key,barrier.seq,op.baseRevision,op.predecessorId).first();
}
async function receiptRow(db: D1Database, generation: number, opId: string) {
  return db.prepare('SELECT payload_hash,receipt,status,actor_id FROM operations WHERE generation=? AND id=?').bind(generation,opId).first<SavedOperation>();
}
function duplicate(row: SavedOperation, fingerprint: string, opId: string, actorId:string): OperationReceipt {
  if(row.actor_id!==actorId)return {operationId:opId,status:'rejected',reason:'This session cannot access that operation.'};
  if (row.payload_hash !== fingerprint) return {operationId:opId,status:'rejected',reason:'An operation ID cannot be reused for different content.'};
  const receipt = JSON.parse(row.receipt) as OperationReceipt;
  return {...receipt,status:receipt.status==='received' ? 'duplicate' : receipt.status};
}
/** Only a complete replay can skip serial processing. In a mixed batch a later
 * command can depend on a receipt created earlier in the very same request. */
export async function replayBatch(db:D1Database,user:User,inputs:unknown[]):Promise<OperationReceipt[]|undefined>{
  if(inputs.length<2||inputs.length>100)return;
  const commands:ScoreOperation[]=[];
  for(const input of inputs){
    const parsed=operation.safeParse(input);
    if(!parsed.success)return;
    const op=parsed.data;
    if(commands.length&&(op.siteId!==commands[0].siteId||op.generation!==commands[0].generation))return;
    commands.push(op);
  }
  // Probe the first ID before expanding the JSON list: new batches usually
  // miss here. Count repeated IDs against the budget once per returned row.
  // Keep the generation check, sizing and receipt reads in one snapshot.
  const first=commands[0];
  const {results}=await db.prepare(`WITH matched AS MATERIALIZED (
    SELECT requested.key AS position,o.generation,o.id,
      length(CAST(o.id AS BLOB))+length(CAST(o.receipt AS BLOB))+length(CAST(o.payload_hash AS BLOB))+
      length(CAST(o.actor_id AS BLOB))+length(CAST(o.status AS BLOB)) AS bytes
    FROM site s CROSS JOIN operations head CROSS JOIN json_each(?) requested CROSS JOIN operations o
    WHERE s.id=1 AND s.site_id=? AND s.generation=?
      AND head.generation=s.generation AND head.id=?
      AND o.generation=s.generation AND o.id=requested.value
  ), budget AS (SELECT COUNT(*) AS n,SUM(bytes) AS bytes FROM matched)
  SELECT o.id,o.actor_id,o.payload_hash,o.status,
    CASE WHEN o.actor_id=? THEN o.receipt ELSE '' END AS receipt
  FROM budget b CROSS JOIN matched m CROSS JOIN operations o
  WHERE b.n=? AND b.bytes<=? AND o.generation=m.generation AND o.id=m.id
  ORDER BY m.position`)
    .bind(JSON.stringify(commands.map(op=>op.id)),first.siteId,first.generation,first.id,user.id,commands.length,256*1024)
    .all<SavedOperation&{id:string}>();
  if(results.length!==commands.length||results.some((row,index)=>row.id!==commands[index].id))return;
  // Hash only after a hit. Use the same normalized payload and actor checks as receive().
  return Promise.all(commands.map(async(op,i)=>duplicate(results[i],await hash(JSON.stringify(op)),op.id,user.id)));
}

// Match the site and the operation in one snapshot. A receipt must never
// cross a restore or be read on behalf of a different scorer.
async function operationState(db:D1Database,op:ScoreOperation,user:User){
  const row=await db.prepare(`SELECT s.*,o.id AS operation_id,o.actor_id,o.status,o.payload_hash,
    CASE WHEN o.actor_id=? THEN o.receipt ELSE '' END AS receipt
    FROM site s LEFT JOIN operations o ON s.site_id=? AND s.generation=?
      AND o.generation=s.generation AND o.id=? WHERE s.id=1`)
    .bind(user.id,op.siteId,op.generation,op.id)
    .first<Site&({operation_id:null}|({operation_id:string}&SavedOperation))>();
  if(!row)throw new Error('Database migrations are required.');
  return row;
}

function aggregate<T>(rows:Aggregate<string>[],collection:string):Aggregate<T>|null{
  const row=rows.find(item=>item.collection===collection);
  return row?{...row,body:JSON.parse(row.body) as T}:null;
}

// Read all four assignment records by primary key for each new command.
// Nothing is reused across commands. Commit still checks every version.
async function assignmentInputs(db:D1Database,generation:number,op:ScoreOperation){
  const {results}=await db.prepare(`SELECT * FROM aggregates WHERE generation=? AND collection='grants' AND id=? AND deleted=0
    UNION ALL SELECT * FROM aggregates WHERE generation=? AND collection='entries' AND id=? AND deleted=0
    UNION ALL SELECT * FROM aggregates WHERE generation=? AND collection='events' AND id=? AND deleted=0
    UNION ALL SELECT * FROM aggregates WHERE generation=? AND collection='rounds' AND id=? AND deleted=0`)
    .bind(generation,op.grantId,generation,op.entryId,generation,op.eventId,generation,roundIdOf(op)).all<Aggregate<string>>();
  return {grant:aggregate<Grant>(results,'grants'),entry:aggregate<Entry>(results,'entries'),
    event:aggregate<Event>(results,'events'),stored:aggregate<Round>(results,'rounds')};
}

export async function receive(env: Env, user: User, input: unknown): Promise<OperationReceipt> {
  const parsed = operation.safeParse(input);
  if (!parsed.success) return {operationId:typeof input==='object' && input && 'id' in input ? String(input.id).slice(0,200) : 'invalid',status:'rejected',reason:'The operation has an invalid format.'};
  const op = parsed.data as ScoreOperation, state = await operationState(env.DB,op,user), fingerprint = await hash(JSON.stringify(op));
  if (op.siteId !== state.site_id || op.generation !== state.generation) return {operationId:op.id,status:'rejected',reason:'This work belongs to another site generation. Keep it for recovery review.'};
  if(state.operation_id!==null)return duplicate(state,fingerprint,op.id,user.id);
  const result=await evaluate(env,user,op,state,fingerprint);
  if(!result||'score' in result)throw Error('Missing score receipt.');
  return result;
}

/** Only expose a receipt after commit. A speculative validation that would
 * reject, pend or conflict must be repeated serially against fresh records. */
export async function receiveEdits(env:Env,user:User,inputs:unknown[],signal?:AbortSignal):Promise<OperationReceipt[]|undefined>{
  const group=await editInputs(env,user,inputs);
  if(!group)return;
  const {state,commands,rows}=group;
  const fingerprints=await Promise.all(commands.map(op=>hash(JSON.stringify(op))));
  const edits:Edit[]=[],projected=new Map<string,Aggregate<ScoreEnd>>();
  for(const [i,op] of commands.entries()){
    const row=rows[i],key=scoreRecordKey(op);
    // Only a validated earlier link in this batch can advance the local
    // head. A mismatch sends the entire request back through receive().
    const prior=projected.get(key)??row.prior;
    const candidate=await evaluate(env,user,op,state,fingerprints[i],{...row,prior});
    if(!candidate||!('score' in candidate))return;
    projected.set(key,{generation:state.generation,collection:'scores',id:key,deleted:0,
      version:(prior?.version??0)+1,body:candidate.score});
    edits.push(candidate);
  }
  const saved=await scheduleUpload(env.DB,commands.length,signal,()=>commitEdits(env,state,user,rows,edits));
  if(saved===undefined)return;
  if(saved)return edits.map(edit=>edit.receipt);
  const replay=await replayBatch(env.DB,user,commands);
  return replay??commands.map(op=>({operationId:op.id,status:'blocked',retry:'concurrent-change',
    reason:'A concurrent change occurred. Refresh and retry without changing the operation.'}));
}

/** The original page must still belong to this exact record. An official's
 * review of kept work uses the same rule as ordinary paper entry. */
export async function checkPaperSource(env:Env,state:Site,op:ScoreOperation,hasScore:boolean,retiredEvidenceId?:string):Promise<{issue:string}|{guard:Guard}>{
  const issue=(message:string)=>({issue:message});
  if(!op.evidenceId||!op.evidencePage)return issue('Paper entry requires its original evidence and page.');
  const evidence=await get<Evidence>(env.DB,state.generation,'evidence',op.evidenceId),page=evidence?.body.pages.find(p=>p.page===op.evidencePage);
  if(!evidence||evidence.body.kind!=='scorecard'||evidence.body.cardPart||evidence.body.withdrawal||evidence.body.deletion||evidence.body.entryId&&evidence.body.entryId!==op.entryId||evidence.body.eventId!==op.eventId||roundIdOf(evidence.body)!==roundIdOf(op)||evidence.body.slot!==op.slot||page?.status!=='bound'||page.entryId!==op.entryId)return issue('Bind the original paper page to this round, entry and keeper slot first.');
  const files=await list<Evidence>(env.DB,state.generation,'evidence');
  if(retiredEvidenceId){
    const old=files.find(file=>file.id===retiredEvidenceId);
    if(!old||(old.extract?.originalHash??old.hash)===(evidence.body.extract?.originalHash??evidence.body.hash))return issue(movedCard);
  }
  if(files.some(file=>file.pauseSharing)){
    await protectOriginals(env.DB,state,files);
    if(sharingPaused(evidence.body,files))return issue('This scan is unavailable. Ask an organizer to review your score.');
  }
  if(await paperOriginWasUsed(env.DB,state.generation,evidence.body,[{entryId:op.entryId,page:op.evidencePage}],op.slot))return issue('The same original paper page cannot supply both independent keeper records.');
  if(files.some(e=>e.id!==op.evidenceId&&e.eventId===op.eventId&&roundIdOf(e)===roundIdOf(op)&&e.hash===evidence.body.hash&&e.slot!==op.slot&&e.pages.some(p=>p.page===op.evidencePage&&p.entryId===op.entryId&&p.status==='bound')))return issue('The same original paper page cannot supply both independent keeper records.');
  if(!hasScore){
    const {cards,captures}=await paperReferences(env,state.generation,op,[{item:evidence.body,page:op.evidencePage}]);
    try{scoringCard(op,evidence.body,op.evidencePage,cards.values(),captures);}
    catch(error){return issue(error instanceof Error?error.message:'Review this paper card before scoring.');}
  }
  return {guard:{collection:'evidence',id:evidence.id,version:evidence.version}};
}

async function evaluate(env:Env,user:User,op:ScoreOperation,state:Site,fingerprint:string,batch?:EditInputs):Promise<OperationReceipt|Edit|undefined>{
  const {grant,entry,event,stored}=batch??await assignmentInputs(env.DB,state.generation,op);
  // Rejected work is retained only for a grant belonging to this actual authenticated actor.
  if (!grant || grant.body.userId !== user.id) return {operationId:op.id,status:'rejected',reason:'This session does not own the scoring grant.'};
  const fail = async (reason: string) => batch?undefined:saveRejected(env.DB,state,user,op,fingerprint,reason);
  if (!grantAllows(grant.body,'score')) return fail('This assignment does not authorize scoring. Work is retained for an official to review.');
  const expired=()=>fail('The scoring grant expired or was revoked. Work is retained for an official to review.');
  if (!activeGrant(grant.body)) return expired();
  if((grant.body.mode??'digital')==='digital'&&(op.source!=='digital'||grant.body.keeperId!==user.id))return fail('This digital assignment requires its authenticated keeper.');
  if(grant.body.mode==='paper'&&op.source!=='paper')return fail('This assignment is only for transcription of original paper evidence.');
  if(op.source==='digital'&&(op.evidenceId!==undefined||op.evidencePage!==undefined))return fail('Attach a scorecard to a paper record.');
  if(op.orderDeclaration&&op.source!=='digital')return fail('Only a digital keeper can capture a shooting-order declaration.');
  if (grant.body.eventId !== op.eventId || !grant.body.entryIds.includes(op.entryId) || grant.body.keeperId !== op.keeperId || grant.body.slot !== op.slot) return fail('The scoring operation is outside the prepared assignment.');
  const legacyOmission=!op.policyDeclarationId&&roundIdOf(op)===op.eventId;
  if(roundIdOf(grant.body)!==roundIdOf(op)||(!legacyOmission&&grant.body.policyDeclarationId!==op.policyDeclarationId))return fail('The round or policy declaration does not match the prepared assignment.');
  if(op.source==='paper'&&!(await currentScoringAssignment(env.DB,state,grant.body,op.entryId)).entryIds.includes(op.entryId))
    return fail('A keeper cannot enter the other record. Work is retained for an official to review.');
  if (!entry || !event || entry.body.eventId !== op.eventId || entry.body.status !== 'accepted') return fail('The entry is no longer available for scoring.');
  if (event.body.status === 'published' || event.body.status === 'closed') return fail('This event is closed. An organizer can still correct its scores.');
  // Older ordinary assignments may predate the self-scoring rule. Validate
  // the current entry even for those IDs, including an offline edit arriving late.
  let access:AuthorizationGuard;
  try{
    access=batch?.access??await validateScoringAccess(env,state,grant.body,[entry.body],{conditions:[],values:[]});
  }catch(error){
    if(error instanceof HTTPException&&[400,403,409].includes(error.status))
      return fail('You no longer have permission to score this entry. Your changes are saved for review.');
    throw error;
  }
  const context=stored?storedRoundContext(event,stored):await loadRound(env.DB,state,op);
  if(!context)return fail('The original round is unavailable. Keep this work for review.');
  if(['published','closed'].includes(context.event.body.status))return fail('This event is closed. An organizer can still correct its scores.');
  if(context.round.legacyCaptureAmbiguous&&!grant.body.policyDeclarationId)return fail('Historical changes make the original legacy policy ambiguous. Work is retained for an official to review.');
  if(context.round.status==='closed')return fail('This round is closed. An organizer can still correct its scores.');
  if(context.round.status==='draft'&&context.stored)return fail('Open or prepare this round before capturing scores.');
  const declaration=context.round.policyDeclarations.find(d=>d.id===(op.policyDeclarationId??grant.body.policyDeclarationId??`${op.eventId}:initial`));
  if(!declaration)return fail('The prepared policy declaration is unavailable.');
  const key=scoreRecordKey(op);
  const {preset,prior,missingPredecessor}=batch??await scoreInputs(env.DB,state.generation,key,`${context.round.presetId}@${context.round.presetVersion}`,op.predecessorId??null);
  if (!preset) return fail('The event rule version is unavailable.');
  if (op.slot==='B' && declaration.policy==='single') return fail('The prepared round policy uses a single keeper record.');
  const retired=prior?.deleted?prior:null,existing=retired?null:prior;
  const slotValues=[state.generation,op.eventId,op.entryId,key,roundIdOf(op),op.end,op.slot];
  // Grouped writes fence all paper heads for each new entry in commitEdits.
  if(!existing&&!batch)access={conditions:[...access.conditions,'NOT '+movedIntoSlot],values:[...access.values,...slotValues]};
  async function retry(reason:string):Promise<OperationReceipt|undefined>{
    const raced=await receiptRow(env.DB,state.generation,op.id);
    if(raced)return duplicate(raced,fingerprint,op.id,user.id);
    if(!existing&&await env.DB.prepare('SELECT 1 WHERE '+movedIntoSlot).bind(...slotValues).first())
      return fail('Your scoring assignment changed. Ask an organizer to check this end.');
    return {operationId:op.id,status:'blocked',retry:'concurrent-change',reason};
  }
  if(retired){
    const old=retired.body;
    if(op.source!=='paper'||op.kind!=='marks'||old.source!=='paper'||old.eventId!==op.eventId||roundIdOf(old)!==roundIdOf(op)||
       old.entryId!==op.entryId||old.keeperId!==op.keeperId||old.slot!==op.slot||old.end!==op.end||
       old.revision!==op.baseRevision||!old.lastOperationId||old.lastOperationId!==op.predecessorId||
       !old.evidenceId||old.evidenceId===op.evidenceId)return fail(movedCard);
  }
  const evidenceGuards:Guard[]=[];
  if(op.source==='paper'){
    const checked=await checkPaperSource(env,state,op,!!existing,retired?.body.evidenceId);
    if('issue' in checked)return fail(checked.issue);
    evidenceGuards.push(checked.guard);
  }
  // Seek the requested round and the implicit event round in aggregate_publication_entry_inputs.
  // Keep the body check authoritative even if an old visit disagrees with its event_id column.
  const visitRound=roundIdOf(op);
  const visitRows=batch?null:await env.DB.prepare(`SELECT body,version FROM aggregates WHERE generation=? AND collection='laneVisits' AND deleted=0
    AND event_id=? AND entry_id=?
    AND COALESCE(json_extract(body,'$.roundId'),event_id) IN (?,?)
    AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=?`)
    .bind(state.generation,op.eventId,op.entryId,visitRound,op.eventId,visitRound).all<{body:string;version:number}>();
  const visits=batch?.visits??visitRows!.results.map(row=>({...JSON.parse(row.body),_version:row.version} as LaneVisit&{_version:number}));
  if(op.laneVisitId&&!visits.some(visit=>visit.id===op.laneVisitId))return fail('Lane history does not match the round and entry.');
  const visitGuards:Guard[]=visits.map(visit=>({collection:'laneVisits',id:visit.id,version:visit._version}));
  if(existing&&(existing.body.source!==op.source||(existing.body.evidenceId??null)!==(op.evidenceId??null)||(existing.body.evidencePage??null)!==(op.evidencePage??null)))return fail(changedRecordReasons.scan);
  if(existing&&(existing.body.laneVisitId??null)!==(op.laneVisitId??null))return fail(changedRecordReasons.setup);
  let contextReview=existing?.body.contextReview;
  // A received head already established its source. Later mark edits do not
  // reinterpret it using scheduling changes or a device clock.
  if(!existing&&(visits.length||op.laneVisitId)&&!(op.source==='paper'&&!op.laneVisitId)){
    const expected=assignmentAt({laneVisits:visits},op),expectedVisitId=expected.status==='resolved'?expected.visit.id:null;
    if(expected.status!=='resolved'||expectedVisitId!==op.laneVisitId)contextReview={expectedVisitId,reason:expected.status==='resolved'?'The captured assignment differs from the effective end assignment. Original marks and source were retained for official review.':expected.reason};
  }
  if (missingPredecessor) return {operationId:op.id,status:'blocked',retry:'predecessor-pending',reason:'Waiting for an earlier operation.'};
  const stale=existing&&(existing.body.revision!==op.baseRevision||existing.body.lastOperationId!==op.predecessorId);
  if(stale&&existing.body.source==='paper'&&await predatesTransfer(env.DB,state.generation,key,op))return fail(movedCard);
  // The first end on the new scan starts its own provenance chain. Keep the
  // actual predecessor and revision intact on the operation and receipt.
  const originError=importOriginError(existing?.body,retired?{...op,baseRevision:0,predecessorId:null}:op,preset.body);
  if(originError)return fail(originError);
  if ((prior?.body.revision ?? 0)!==op.baseRevision || (prior?.body.lastOperationId ?? null)!==op.predecessorId || existing?.body.conflict) {
    if(batch)return;
    // The edit before this one was kept for review. This one depends on it, so
    // keep them together. It must not dispute the score that is there now.
    if(op.predecessorId&&(await receiptRow(env.DB,state.generation,op.predecessorId))?.status==='rejected')
      return fail('An earlier edit to this end is waiting for review. Work is retained for an official to review.');
    const receivedAt=now();
    if(!activeGrant(grant.body,Date.parse(receivedAt)))return expired();
    const receipt:OperationReceipt={operationId:op.id,status:'conflict',receivedAt,conflictingRevision:existing?.body.revision,reason:'Another version exists. Both versions are retained for correction.'};
    const changes = existing ? [{collection:'scores',id:key,before:existing,body:{...existing.body,paperCheck:undefined,conflict:true}}] : [];
    let saved:boolean;
    try{saved = await commit(env.DB,state,user,changes,{kind:'score-conflict',entryId:op.entryId,before:existing?.body,after:op},
      [{collection:'grants',id:grant.id,version:grant.version},...roundGuards(context),...visitGuards],marker=>[operationInsert(env.DB,state,op,user,fingerprint,receipt,marker)],state.revision,[],access);}
    catch(error){const raced=await receiptRow(env.DB,state.generation,op.id);if(raced)return duplicate(raced,fingerprint,op.id,user.id);throw error;}
    if(!saved)return retry('The assignment changed. Refresh before retrying.');
    return receipt;
  }
  // A received head fixes its original provenance. Ordinary mark, order and
  // undo operations cannot manufacture or revise a captured declaration.
  if(existing&&(existing.body.orderDeclaration&&existing.body.orderKnown!==op.orderKnown||!sameOrderDeclarationRef(existing.body.orderDeclaration,op.orderDeclaration)))
    return fail('This received score can only change its captured order through a reasoned correction.');
  let declarationGuard:{conditions:string[];values:(string|number)[]}|undefined;
  if(op.orderDeclaration){
    if(op.source!=='digital')return fail('Only a digital keeper can capture a shooting-order declaration.');
    if(!existing){
      const {recordId,declarationId}=op.orderDeclaration;
      const stored=batch?batch.orderRecord:await get<OrderRecord>(env.DB,state.generation,'orderRecords',recordId);
      // A score may arrive before its offline settings command. Do not create
      // a rejected receipt: the exact operation must remain retryable.
      if(!stored||!stored.body.history.some(item=>item.id===declarationId))
        return {operationId:op.id,status:'blocked',retry:'declaration-pending',reason:'Waiting for the captured shooting-order declaration.'};
      const scope={eventId:op.eventId,roundId:roundIdOf(op),entryId:op.entryId,keeperId:op.keeperId,slot:op.slot,source:op.source};
      if(orderScopeKey(stored.body)!==orderScopeKey(scope))return fail('The captured shooting-order declaration belongs to another record.');
      const selected=stored.body.history.find(item=>item.id===declarationId)!;
      if(selected.firstEnd>op.end||selected.enabled!==op.orderKnown)return fail('The captured shooting-order declaration does not apply to this end and known-order flag.');
      // A grouped write checked the indexed scope when loading this row.
      // Lock that exact version, including the selected historical declaration.
      if(batch)evidenceGuards.push({collection:'orderRecords',id:stored.id,version:stored.version});
      else declarationGuard={conditions:[`EXISTS(SELECT 1 FROM aggregates r JOIN json_each(r.body,'$.history') d
        WHERE r.generation=? AND r.collection='orderRecords' AND r.id=? AND r.deleted=0
        AND r.event_id=? AND r.entry_id=? AND r.keeper_id=?
        AND json_extract(r.body,'$.roundId')=? AND json_extract(r.body,'$.slot')=? AND json_extract(r.body,'$.source')='digital'
        AND json_extract(d.value,'$.id')=? AND json_extract(d.value,'$.firstEnd')<=? AND json_extract(d.value,'$.enabled')=?)`],
        values:[state.generation,recordId,op.eventId,op.entryId,op.keeperId,roundIdOf(op),op.slot,declarationId,op.end,Number(op.orderKnown)]};
    }
  }
  // A stale correction is retained as an alternative above. Only validate the
  // edit's relationship to marks once this operation still targets the head.
  const validation = validateMarks(op.marks,preset.body);
  if (!validation.valid || op.end > preset.body.ends || new Set(op.marks.map(m=>m.id)).size !== op.marks.length) return fail('The marks do not satisfy the pinned round rules.');
  const editError=scoreEditError(existing?.body,op);
  if(editError)return fail(editError);
  const receivedAt = now(), revision = op.baseRevision+1;
  // Authorization can expire while checking the page, assignment or order.
  if(!activeGrant(grant.body,Date.parse(receivedAt)))return expired();
  const preservingEdit=op.kind==='delete'||op.kind==='sequence';
  const score:ScoreEnd={id:key,eventId:op.eventId,entryId:op.entryId,keeperId:op.keeperId,keeperName:grant.body.keeperName,
    slot:op.slot,end:op.end,marks:op.marks,revision,lastOperationId:op.id,orderKnown:preservingEdit?existing!.body.orderKnown:op.orderKnown,...(op.orderDeclaration?{orderDeclaration:op.orderDeclaration}:{}),outOfOrder:preservingEdit?existing!.body.outOfOrder:op.outOfOrder,
    source:op.source,...(op.sortedImport?{sortedImport:true}:{}),actorId:user.id,clientAt:op.clientAt,receivedAt,writtenTotal:preservingEdit?existing!.body.writtenTotal:op.writtenTotal,laneVisitId:op.laneVisitId,evidenceId:op.evidenceId,evidencePage:op.evidencePage,
    // A retained ruling is effective only while its marks, evidence and pinned
    // rules still match. Order flags alone must not change score validation.
    ...(existing?.body.writtenTotalRuling?{writtenTotalRuling:existing.body.writtenTotalRuling}:{}),
    ...(contextReview?{contextReview}:{}),...(op.roundId?{roundId:op.roundId}:{}),...((op.policyDeclarationId??grant.body.policyDeclarationId)?{policyDeclarationId:op.policyDeclarationId??grant.body.policyDeclarationId}:{})};
  if(existing?.body.paperCardOrder&&cardOrderMatches(score,existing.body.paperCardOrder))score.paperCardOrder=existing.body.paperCardOrder;
  const receipt:OperationReceipt={operationId:op.id,status:'received',revision,receivedAt,...(contextReview?{reason:'Marks received durably; their original assignment needs official review.'}:{})};
  const guards:Guard[]=[{collection:'grants',id:grant.id,version:grant.version},{collection:'entries',id:entry.id,version:entry.version},{collection:'presets',id:preset.id,version:preset.version},...roundGuards(context),...evidenceGuards,...visitGuards];
  if(batch){
    if((!existing&&!op.orderDeclaration)||declarationGuard||pinRound(context,true).length||access!==batch.access)return;
    return {op,score,receipt,prior:existing,guards,fingerprint};
  }
  try {
    const saved = await commit(env.DB,state,user,[...pinRound(context,true),{collection:'scores',id:key,before:prior,body:score}],
      {kind:`score-${op.kind}`,entryId:op.entryId,before:prior?.body,after:score},
      guards,
      marker=>[operationInsert(env.DB,state,op,user,fingerprint,receipt,marker)],
      // Paper's canonical-original checks span retained histories and aliases.
      // Digital records only depend on their own head, authority and exact visit
      // set; append-only successors must still invalidate the captured read.
      op.source==='paper'?state.revision:undefined,
      op.source==='digital'?[{eventId:op.eventId,roundId:visitRound,entryId:op.entryId,count:visits.length}]:[],declarationGuard?{
        conditions:[...access.conditions,...declarationGuard.conditions],
        values:[...access.values,...declarationGuard.values],
      }:access);
    if (saved) return receipt;
  } catch (error) {
    const raced = await receiptRow(env.DB,state.generation,op.id);
    if (raced) return duplicate(raced,fingerprint,op.id,user.id);
    throw error;
  }
  return retry('A concurrent change occurred. Refresh and retry without changing the operation.');
}
function operationInsert(db:D1Database,state:Site,op:ScoreOperation,user:User,fingerprint:string,receipt:OperationReceipt,marker:string) {
  return db.prepare(`INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at,mutation_id)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`)
    .bind(state.generation,op.id,fingerprint,JSON.stringify(op),JSON.stringify(receipt),receipt.status,op.entryId,user.id,receipt.receivedAt ?? now(),marker,marker);
}
async function saveRejected(db:D1Database,state:Site,user:User,op:ScoreOperation,fingerprint:string,reason:string):Promise<OperationReceipt> {
  const receipt:OperationReceipt={operationId:op.id,status:'rejected',receivedAt:now(),reason};
  let saved:boolean;
  try{saved=await commit(db,state,user,[],{kind:'score-quarantined',entryId:op.entryId,after:op,reason},[],marker=>[operationInsert(db,state,op,user,fingerprint,receipt,marker)]);}
  catch(error){const raced=await receiptRow(db,state.generation,op.id);if(raced)return duplicate(raced,fingerprint,op.id,user.id);throw error;}
  if (!saved){const raced=await receiptRow(db,state.generation,op.id);return raced?duplicate(raced,fingerprint,op.id,user.id):{operationId:op.id,status:'blocked',reason:'The session or site changed. Sign in again to deliver retained work.'};}
  return receipt;
}
