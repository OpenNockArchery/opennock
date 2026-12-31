import {pendingEvidenceCount} from '../domain/card-areas';
import {savePaperCardCheck,savePaperCheck} from './paper-check';
import {savePaperReassignment} from './paper-reassignment';
import {previousPaperSource,savePaperSourceChange} from './paper-source-change';
import {readConflicts} from './score-conflicts';
import {readScoreHistory} from './score-history';
import {cardOrderMatches,cardSequence,originalPageMatches,verifiedCardOrder} from '../domain/paper-order';
import {photoRetention} from '../domain/photo-retention';
import {coachingRoutes} from './coaching';
import {cohortRoutes} from './cohorts';
import {reviewSettingsRoutes} from './review-settings';
import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Event,Evidence,Health,HealthResponse,LaneVisit,OperationReceipt,Round,ScoreEnd,User} from '../domain/types';
import {grantAllows,roundIdOf} from '../domain/types';
import {findRound,roundPolicy,roundPreset,roundsForEvent} from '../domain/rounds';
import {loadRound,roundGuards} from './rounds';
import {readJson} from './request';
import {authorizeEventAction} from './event-access';
import {canImport} from './restore-target';
import {finishAdminRead} from './admin-read';
import {standings,validateMarks} from '../domain/scoring';
import {makeWrittenTotalRuling} from '../domain/paper-totals';
import {waitingSubmissions} from './submission-review';
import {scoringParticipant} from '../domain/scoring-assignments';
import {scoringRoles,assigned,canCorrectScore,canSeeScore,canSeeEvidence,canReviewEvidence,canReviewPublication,rawBootstrap,unrestrictedEvidenceAdmin} from './access';
import {hasRole} from './auth';
import {commit,get,hash,id,now,site,type Change,type Env} from './db';
import {settled,settledSave} from './settled-read';

function deny(message:string,status:400|401|403|404|409=400):never{throw new HTTPException(status,{message});}
function checked<T>(schema:z.ZodType<T>,input:unknown):T{const parsed=schema.safeParse(input);if(!parsed.success)return deny('Some fields have an invalid format.');return parsed.data;}
function admin(user:User){if(!hasRole(user,'admin'))deny('Administrator access is required.',403);}
const key=z.string().min(1).max(200);
const mark=z.object({id:key,symbol:z.string().max(20)});
async function snapshot(env:Env,user:User){const state=await site(env.DB),data=await rawBootstrap(env.DB,state,user);return {state:{...state,revision:data.revision},data};}

export function workflowRoutes(app:Hono<AppEnv>){
  coachingRoutes(app);
  cohortRoutes(app);
  reviewSettingsRoutes(app);
  app.post('/api/paper-reassignments',settledSave(async c=>{
    c.header('Cache-Control','private, no-store');
    return c.json(await savePaperReassignment(c.env,c.get('user'),await readJson(c.req.raw)));
  }));
  app.post('/api/paper-source-changes',settledSave(async c=>{
    c.header('Cache-Control','private, no-store');
    return c.json(await savePaperSourceChange(c.env,c.get('user'),await readJson(c.req.raw)));
  }));
  app.post('/api/paper-checks',settledSave(async c=>{
    c.header('Cache-Control','private, no-store');
    return c.json(await savePaperCheck(c.env,c.get('user'),await readJson(c.req.raw)));
  }));
  app.post('/api/paper-card-checks',settledSave(async c=>{
    c.header('Cache-Control','private, no-store');
    return c.json(await savePaperCardCheck(c.env,c.get('user'),await readJson(c.req.raw)));
  }));
  app.get('/api/score-conflicts',settled(async c=>{
    const user=c.get('user');
    const query=checked(z.object({scoreId:key,eventId:key.optional(),before:z.coerce.number().int().positive().safe().optional()}).strict(),c.req.query());
    const {state,data}=await snapshot(c.env,user);
    const score=data.scores.find(row=>row.id===query.scoreId) as (ScoreEnd&{_version:number})|undefined;
    if(query.eventId)await authorizeEventAction(c.env.DB,state,user,query.eventId,'correct');
    if(!score?.conflict||query.eventId&&query.eventId!==score.eventId||!canCorrectScore(user,score,data,!!query.eventId))
      deny('This review is unavailable.',404);
    const page=await readConflicts(c.env.DB,state.generation,score,score._version,query.before);
    if(query.eventId)await authorizeEventAction(c.env.DB,state,user,query.eventId,'correct');
    const head=await site(c.env.DB);
    if(head.generation!==state.generation||head.revision!==state.revision||!canCorrectScore(user,score,data,!!query.eventId))
      deny('The score changed. Refresh to review it.',409);
    c.header('Cache-Control','private, no-store');
    return c.json(page);
  }));
  app.get('/api/paper-review/previous',settled(async c=>{
    const query=checked(z.object({scoreId:key,revision:z.coerce.number().int().positive().safe()}).strict(),c.req.query());
    c.header('Cache-Control','private, no-store');
    return c.json(await previousPaperSource(c.env,c.get('user'),query.scoreId,query.revision));
  }));
  app.get('/api/paper-review',settled(async c=>{
    const user=c.get('user');
    const query=checked(z.object({scoreId:key,before:z.coerce.number().int().positive().safe().optional()}).strict(),c.req.query());
    const {state,data}=await snapshot(c.env,user),score=data.scores.find(row=>row.id===query.scoreId);
    // Seeing a paired total, coaching access or being the other keeper does
    // not grant access to another record's historical revisions and reasons.
    if(!score||!canCorrectScore(user,score,data))deny('This review is unavailable.',404);
    const original=data.evidence.find(item=>item.id===score.evidenceId);
    const history=await readScoreHistory(c.env.DB,state.generation,score,query.before,
      originalPageMatches(score,original)&&canSeeEvidence(user,original,data)&&canReviewEvidence(user,original,data),
      (evidenceId,evidencePage)=>{
        const prior=data.evidence.find(file=>file.id===evidenceId);
        return originalPageMatches({...score,evidenceId,evidencePage},prior)&&canSeeEvidence(user,prior,data)&&canReviewEvidence(user,prior,data);
      },originalPageMatches(score,original)&&unrestrictedEvidenceAdmin(user,original,data));
    const head=await site(c.env.DB);
    if(head.generation!==state.generation||head.revision!==state.revision||!canCorrectScore(user,score,data))deny('The score changed. Refresh to review it.',409);
    c.header('Cache-Control','private, no-store');
    return c.json({...history,revision:score.revision});
  }));
  app.post('/api/corrections',settledSave(async c=>{
    const user=c.get('user'),input=checked(z.object({operationId:key.optional(),scoreId:key,expectedRevision:z.number().int().nonnegative(),conflictVersion:z.number().int().positive().safe().optional(),marks:z.array(mark).max(100),orderKnown:z.boolean(),outOfOrder:z.boolean(),reason:z.string().trim().min(1).max(2000),laneVisitId:key.nullable().optional(),cardOrder:z.object({symbols:z.array(z.string().max(20)).min(1).max(100),evidenceVersion:z.number().int().positive().safe()}).strict().optional(),writtenTotalAction:z.enum(['accept-calculated','clear-ruling']).optional()}),await readJson(c.req.raw));
    const {state,data}=await snapshot(c.env,user),before=await get<ScoreEnd>(c.env.DB,state.generation,'scores',input.scoreId);
    if(!before||!canSeeScore(user,before.body,data))deny('This record is not available for correction.',403);
    const entry=data.entries.find(e=>e.id===before.body.entryId);if(!entry)deny('Entry not found.',404);
    if(!canCorrectScore(user,before.body,data))deny('You need permission to correct scores.',403);
    const own=assigned(data.grants,user,entry).filter(g=>roundIdOf(g)===roundIdOf(before.body)&&grantAllows(g,'correct')&&g.keeperId===before.body.keeperId&&g.slot===before.body.slot);
    const context=await loadRound(c.env.DB,state,before.body);if(!context)deny('Round not found.',404);const event=context.event;
    const preset=roundPreset(data,context.round);if(!preset)deny('Pinned rules are unavailable.',409);
    if(before.body.end>preset.ends)deny('The score is outside this round’s pinned rules.',409);
    if(!validateMarks(input.marks,preset).valid)deny('The corrected marks do not satisfy the pinned rules.');
    const commandId=input.operationId??id(),fingerprint=await hash(JSON.stringify({...input,operationId:commandId}));
    const project=({paperCheck:_check,visibleCheck:_visible,canCheckPaper:_permission,...row}:ScoreEnd)=>{
      if(!row.paperCardOrder)return row;
      const source=data.evidence.find(item=>item.id===row.evidenceId);
      if(source&&canSeeEvidence(user,source,data)&&verifiedCardOrder(row,source))return row;
      const {paperCardOrder:_,...visible}=row;return visible;
    };
    const commandReceipt=()=>c.env.DB.prepare('SELECT payload_hash,receipt,actor_id FROM operations WHERE generation=? AND id=?').bind(state.generation,commandId).first<{payload_hash:string;receipt:string;actor_id:string}>();
    const replay=async(prior:{payload_hash:string;receipt:string;actor_id:string})=>{if(prior.actor_id!==user.id)deny('This correction belongs to another actor.',403);if(prior.payload_hash!==fingerprint)deny('This correction ID already identifies different content.',409);const current=await get<ScoreEnd>(c.env.DB,state.generation,'scores',input.scoreId);return c.json({score:project(current?.body??before.body),receipt:JSON.parse(prior.receipt)});};
    const prior=await commandReceipt();if(prior)return replay(prior);
    if(before.body.revision!==input.expectedRevision)deny('The record changed. Review the current marks before applying a correction.',409);
    if((before.body.conflict?before.version:undefined)!==input.conflictVersion)deny('Another edit arrived. Review both versions before saving.',409);
    if(before.body.sortedImport&&(input.orderKnown||input.outOfOrder))deny('Sorted scores have no recorded shooting order.',400);
    if(before.body.contextReview&&input.laneVisitId===undefined)deny('Review the retained shooting context and explicitly choose the actual visit or historical context unknown.',409);
    const reviewedVisit=input.laneVisitId?await get<LaneVisit>(c.env.DB,state.generation,'laneVisits',input.laneVisitId):null;
    if(input.laneVisitId&&(!reviewedVisit||reviewedVisit.body.eventId!==before.body.eventId||roundIdOf(reviewedVisit.body)!==roundIdOf(before.body)||reviewedVisit.body.entryId!==before.body.entryId||reviewedVisit.body.firstEnd>before.body.end||(reviewedVisit.body.lastEnd!==null&&reviewedVisit.body.lastEnd<before.body.end)))deny('The reviewed shooting context does not cover this entry, round and end.');
    const at=now(),score:ScoreEnd={...before.body,paperCheck:undefined,marks:input.marks,orderKnown:input.orderKnown,outOfOrder:input.outOfOrder,conflict:false,revision:before.body.revision+1,lastOperationId:commandId,actorId:user.id,clientAt:at,receivedAt:at};
    let evidenceGuard:{collection:string;id:string;version:number}|undefined;
    if(score.paperCardOrder&&!cardOrderMatches(score,score.paperCardOrder))delete score.paperCardOrder;
    if(input.cardOrder){
      const original=data.evidence.find(item=>item.id===score.evidenceId) as (Evidence&{_version:number})|undefined;
      if(!originalPageMatches(score,original)||!canSeeEvidence(user,original,data)||!canReviewEvidence(user,original,data))
        deny('Open the original page with review access first.',403);
      if(original._version!==input.cardOrder.evidenceVersion)deny('This page changed. Check the current scan before recording its order.',409);
      const marks=cardSequence(score.marks,input.cardOrder.symbols);
      if(!marks||marks.length!==preset.arrowsPerEnd)deny('Enter every position as shown on the card. The arrows must match the transcription.');
      score.paperCardOrder={marks,scoreId:score.id,scoreRevision:score.revision,actorId:user.id,at,
        evidenceId:original.id,evidencePage:score.evidencePage!,evidenceVersion:original._version};
      evidenceGuard={collection:'evidence',id:original.id,version:original._version};
    }
    if(input.writtenTotalAction==='accept-calculated'){
      if(score.source==='paper'){
        if(!score.evidenceId||!score.evidencePage||!Number.isFinite(score.writtenTotal))deny('A paper total ruling requires the original written total and bound scorecard page.');
        const evidence=await get<Evidence>(c.env.DB,state.generation,'evidence',score.evidenceId),page=evidence?.body.pages.find(item=>item.page===score.evidencePage);
        if(!evidence||evidence.body.kind!=='scorecard'||evidence.body.eventId!==score.eventId||roundIdOf(evidence.body)!==roundIdOf(score)||evidence.body.slot!==score.slot||page?.status!=='bound'||page.entryId!==score.entryId)deny('A paper total ruling requires the current scorecard page to remain bound to this round, entry and record slot.');
        evidenceGuard={collection:'evidence',id:evidence.id,version:evidence.version};
      }
      const ruling=makeWrittenTotalRuling(score,preset,{id:commandId,actorId:user.id,at,reason:input.reason});
      if(!ruling)deny('Enter all arrows and check that the totals differ.');
      score.writtenTotalRuling=ruling;
    }else if(input.writtenTotalAction==='clear-ruling')delete score.writtenTotalRuling;
    if(input.laneVisitId!==undefined){if(input.laneVisitId===null)delete score.laneVisitId;else score.laneVisitId=input.laneVisitId;delete score.contextReview;}
    const receipt:OperationReceipt={operationId:commandId,status:'received',revision:score.revision,receivedAt:at};
    const revisedRound:Round={...context.round,status:context.round.status==='closed'?'open':context.round.status};delete revisedRound.publication;
    const changes:Change[]=[{collection:'scores',id:score.id,before,body:score},...(!context.stored||context.round.publication||context.round.status==='closed'?[{collection:'rounds',id:context.round.id,before:context.stored,body:revisedRound}]:[])];
    if(event.body.status==='published'||event.body.status==='closed'){const revisedEvent:Event={...event.body,status:'review'};delete revisedEvent.publication;changes.push({collection:'events',id:event.id,before:event,body:revisedEvent});}
    const guards=[...roundGuards(context),...(reviewedVisit?[{collection:'laneVisits',id:reviewedVisit.id,version:reviewedVisit.version}]:[]),...(evidenceGuard?[evidenceGuard]:[]),...own.filter(g=>g.keeperId===score.keeperId).map(g=>({collection:'grants',id:g.id,version:(g as typeof g&{_version:number})._version}))];
    let saved:boolean;try{saved=await commit(c.env.DB,state,user,changes,{kind:'score-correction',entryId:entry.id,before:before.body,after:score,reason:input.reason},guards,marker=>[
      c.env.DB.prepare(`INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at,mutation_id) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(state.generation,commandId,fingerprint,JSON.stringify({kind:'correction',...input}),JSON.stringify(receipt),'received',entry.id,user.id,at,marker,marker),
    ],state.revision);}catch(error){const raced=await commandReceipt();if(raced)return replay(raced);throw error;}
    if(!saved){const raced=await commandReceipt();if(raced)return replay(raced);deny('A concurrent change occurred. Review the current record before applying.',409);}
    return c.json({score:project(score),receipt});
  }));
  app.post('/api/publish',async c=>{
    const user=c.get('user');admin(user);const input=checked(z.object({eventId:key,roundId:key.optional()}).strict(),await readJson(c.req.raw)),{state,data}=await snapshot(c.env,user),context=await loadRound(c.env.DB,state,input);
    if(!context)deny('Round not found.',404);const {event,round}=context;
    // Fence the original snapshot before deriving or returning any diagnostics.
    const access=await authorizeEventAction(c.env.DB,state,user,event.id,'publish');
    if(!canReviewPublication(user,data,round))deny('Publication review is withheld until your independent records are complete and received.',409);
    if(round.legacyCaptureAmbiguous)deny('The legacy round has uncertain rule history. An official must reconcile it before publication.',409);
    const preset=roundPreset(data,round);if(!preset)deny('Pinned rules are unavailable.',409);
    const policy=roundPolicy(round),entries=data.entries.filter(e=>e.eventId===event.id),accepted=entries.filter(e=>e.status==='accepted');
    if(!accepted.length)deny('There are no accepted entries to publish.');
    const results=standings(entries,data.scores,preset,policy,round.id,data.laneVisits,{round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]});
    const unresolved=results.filter(row=>row.entry.status==='accepted'&&(row.status!=='valid'||row.contextStatus!=='known'||!row.entry.division||(round.classificationPolicy&&row.classificationStatus!=='eligible')));
    if(unresolved.length)deny(`${unresolved.length===1?'1 accepted entry needs':unresolved.length+' accepted entries need'} complete, agreed scores, a recorded shooting setup and a division before you can publish.`,409);
    const snapshotId=id(),at=now(),publication={at,actorId:user.id,revision:state.revision,snapshotId},publishedRound:Round={...round,status:'closed',sealedAt:round.sealedAt??at,publication};
    const allPublished=roundsForEvent(data,event.body).every(other=>other.id===round.id||!!other.publication);
    const published:Event={...event.body,status:allPublished?'published':'review'};
    if(allPublished)published.publication=publication;else delete published.publication;
    const changes:Change[]=[{collection:'rounds',id:round.id,before:context.stored,body:publishedRound},{collection:'events',id:event.id,before:event,body:published},{collection:'publications',id:snapshotId,before:null,body:{id:snapshotId,eventId:event.id,roundId:round.id,at,actorId:user.id,sourceRevision:state.revision,round:publishedRound,policyDeclarations:round.policyDeclarations,preset,results,classificationAssignments:(data.classificationAssignments??[]).filter(a=>a.roundId===round.id)}}];
    if(!await commit(c.env.DB,state,user,changes,{kind:'results-published',after:{eventId:event.id,roundId:round.id,snapshotId,sourceRevision:state.revision}},roundGuards(context),undefined,state.revision,[],access.guard))deny('Scores or eligibility changed during publication. Refresh and review again.',409);
    return c.json({event:published,round:publishedRound});
  });
  app.get('/api/audit',settled(async c=>{
    const user=c.get('user');admin(user);const state=await site(c.env.DB),entryId=c.req.query('entryId');
    const data=await rawBootstrap(c.env.DB,state,user);
    if(data.entries.some(e=>(!entryId||e.id===entryId)&&scoringRoles(data.grants,user,e).some(g=>findRound(data,g)?.policyDeclarations.some(declaration=>declaration.policy==='double'))))deny('Detailed audit is withheld while you hold an independent scoring assignment.',403);
    const result=await c.env.DB.prepare(`SELECT id,kind,actor_id,at,before_json,after_json,reason FROM audit
      WHERE generation=? AND EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND revision=?)
      ${entryId?'AND entry_id=?':''} ORDER BY at DESC LIMIT 500`).bind(data.generation,data.siteId,data.generation,data.revision,...(entryId?[entryId]:[])).all<{id:string;kind:string;actor_id:string;at:string;before_json:string|null;after_json:string|null;reason:string|null}>();
    await finishAdminRead(c.env,user,data,'audit');
    // Earlier saves of author-private comparisons recorded their contents.
    return c.json({items:result.results.map(r=>r.kind==='coaching-comparison-saved'?{...r,before_json:null,after_json:null,reason:null}:r).map(r=>({id:r.id,kind:r.kind,actorId:r.actor_id,at:r.at,before:r.before_json?JSON.parse(r.before_json):undefined,after:r.after_json?JSON.parse(r.after_json):undefined,reason:r.reason}))});
  }));
  app.get('/api/health',settled(async c=>{
    const user=c.get('user');admin(user);const {state,data}=await snapshot(c.env,user);
    // Even workspace-wide counts, request times and alerts can identify the
    // other keeper's activity when only one entry is being scored.
    if(data.grants.some(g=>scoringParticipant(g,user)&&
      findRound(data,g)?.policyDeclarations.some(d=>d.policy==='double'))){
      const limited:HealthResponse={status:'limited',database:'ok',build:c.env.BUILD_ID??'local'};
      await finishAdminRead(c.env,user,data,'health');
      return c.json(limited);
    }
    const [counts,metrics,waiting]=await Promise.all([
      c.env.DB.prepare(`SELECT status,COUNT(*) AS count,MAX(received_at) AS latest FROM operations WHERE generation=? GROUP BY status`).bind(state.generation).all<{status:string;count:number;latest:string|null}>(),
      c.env.DB.prepare('SELECT id AS requestId,route,method,status,duration_ms AS durationMs,at FROM metrics ORDER BY at DESC LIMIT 100').all<Health['requests'][number]>(),
      waitingSubmissions(c.env.DB,state.generation),
    ]);
    // Current record flags require correction; immutable conflict receipts remain history.
    const count=(status:string)=>counts.results.find(r=>r.status===status)?.count??0,conflicts=data.scores.filter(score=>score.conflict===true).length,rejectedOperations=count('rejected'),pendingEvidence=pendingEvidenceCount(data.evidence);
    const alerts:Health['alerts']=[];
    const ambiguousRounds=(data.rounds??[]).filter(round=>round.legacyCaptureAmbiguous).length;
    if(ambiguousRounds)alerts.push({severity:'warning',code:'AMBIGUOUS_LEGACY_ROUNDS',message:`${ambiguousRounds} legacy rounds have uncertain rule history. Original work is retained and publication is blocked pending official reconciliation.`});
    const classificationReviews=(data.rounds??[]).filter(r=>r.classificationPolicy).reduce((count,round)=>{const preset=roundPreset(data,round),entries=data.entries.filter(e=>e.eventId===round.eventId&&e.status==='accepted');if(!preset)return count+entries.length;return count+standings(entries,data.scores,preset,roundPolicy(round),round.id,data.laneVisits,{round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]}).filter(row=>row.classificationStatus!=='eligible'||row.status!=='unscored'&&row.contextStatus!=='known').length;},0);
    if(classificationReviews)alerts.push({severity:'warning',code:'CLASSIFICATION_REVIEW',message:`${classificationReviews} entry-round classifications require review. Their scores remain retained and unranked until eligibility is resolved.`});
    const contextReviews=data.scores.filter(score=>!!score.contextReview).length;
    if(contextReviews)alerts.push({severity:'warning',code:'CONTEXT_REVIEW',message:`${contextReviews} score records retain shooting context that requires official review. Original submissions are preserved; publication is blocked.`});
    if(conflicts)alerts.push({severity:'warning',code:'SCORE_CONFLICTS',message:`${conflicts} score records have unresolved concurrent edits. Review the retained submissions and apply a correction.`});
    const waitingCount=waiting.reduce((sum,row)=>sum+row.count,0),waitingScores=waiting.flatMap(({eventId,name,count})=>eventId?[{eventId,name:name??'Event',count}]:[]);
    if(waitingCount)alerts.push({severity:'warning',code:'RETAINED_SUBMISSIONS',message:waitingCount===1?'1 score wasn’t accepted and needs review.':`${waitingCount} scores weren’t accepted and need review.`});
    const expiredPhotos=data.evidence.filter(e=>e.kind==='photo'&&!e.deletion?.deletedAt).filter(e=>{
      if(e.deletion)return Date.parse(e.deletion.requestedAt)<Date.now()-3600000;
      const policy=photoRetention(e,data);return !e.keep&&!policy.holdReason&&policy.expiresAt!==null&&Date.parse(policy.expiresAt)<Date.now()-86400000;
    }).length;
    if(expiredPhotos)alerts.push({severity:'warning',code:'PHOTO_RETENTION_DELAYED',message:`${expiredPhotos} photos are awaiting expiry cleanup. Check the scheduled maintenance run.`});
    const failed=metrics.results.filter(m=>m.status>=500).length;if(failed)alerts.push({severity:'error',code:'REQUEST_ERRORS',message:`${failed} retained request measurements report server errors. Use correlation IDs to investigate.`});
    if(!state.last_export_at&&data.scores.length)alerts.push({severity:'warning',code:'NO_EXPORT',message:'No complete site export has been recorded for this active site.'});
    const result:Health={status:alerts.length?'attention':'healthy',database:'ok',build:c.env.BUILD_ID??'local',generation:state.generation,receivedOperations:count('received'),conflicts,rejectedOperations,waitingScores,pendingEvidence,evidenceBytes:data.evidence.reduce((sum,e)=>sum+(e.deletion?.deletedAt?0:e.bytes),0),lastReceiptAt:counts.results.find(r=>r.status==='received')?.latest??null,lastExportAt:state.last_export_at,lastRestoreAt:state.last_restore_at,canImport:await canImport(c.env,user,data),requests:metrics.results.reverse(),alerts};
    await finishAdminRead(c.env,user,data,'health');
    return c.json(result);
  }));
}
