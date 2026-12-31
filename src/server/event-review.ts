import {cardOrderMatches} from '../domain/paper-order';
import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Bootstrap,Entry,Event,Evidence,Grant,LaneVisit,OperationReceipt,Preset,Round,ScoreEnd,User} from '../domain/types';
import type {ClassificationAssignment,ClassificationScheme} from '../domain/classification';
import {roundIdOf} from '../domain/types';
import {roundPolicy,roundsForEvent} from '../domain/rounds';
import {standings,validateMarks} from '../domain/scoring';
import {makeWrittenTotalRuling,writtenTotalRulingActive} from '../domain/paper-totals';
import {audienceSettings} from '../domain/audiences';
import {isClubKey} from '../domain/clubs';
import {correctionInputSchema,publicationInputSchema,audienceOperationSettingsSchema,audienceOperationLinkSchema,type CorrectionView,type PublicationView,type ReviewScore} from '../domain/event-review';
import {canCorrectScore,canSeeEvidence,canSeeScore,canReviewPublication} from './access';
import {protectOriginals,restrictedOriginal} from './paper-source-privacy';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {commitEventCommand,replayEventCommand,type EventCommand} from './event-command';
import {get,hash,id,now,site,type Change,type Env} from './db';
import {loadRound,roundGuards,type RoundContext} from './rounds';
import {readJson} from './request';
import {settledRead,settledSave} from './settled-read';
const key=z.string().refine(isClubKey);
function deny(message:string,status:400|403|404|409|413=409):never{throw new HTTPException(status,{message});}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const result=schema.safeParse(input);if(!result.success)deny('Some event operation fields have an invalid format.',400);return result.data;}
const scope=(ctx:EventAccessContext)=>({siteId:ctx.state.site_id,generation:ctx.state.generation,revision:ctx.state.revision,eventId:ctx.event.id});
const envelope=z.object({commandId:z.uuid(),eventId:key,expectedGeneration:z.number().int().positive().safe(),kind:z.enum(['correction','publish','audience-settings','audience-link']),input:z.unknown()}).strict();
export const reviewReadBytes=2*1024*1024;
/** Bounded, indexed event/round reads. No people, profiles, coaching or other clubs. */
export async function rows<T>(env:Env,ctx:EventAccessContext,collection:string,limit:number,filter:{roundId?:string;entryId?:string;entryIds?:string[];userId?:string;scorer?:User}={}):Promise<(T&{_version:number})[]>{
 const conditions=['generation=?','collection=?','event_id=?','deleted=0'],values:(string|number)[]=[ctx.state.generation,collection,ctx.event.id];
 if(filter.roundId){
  // The field pages use the round/entry expression in aggregate_publication_entry_inputs.
  conditions.push(filter.entryIds?"COALESCE(json_extract(body,'$.roundId'),event_id)=?":"COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=?");
  values.push(filter.roundId);
 }
 if(filter.entryIds){conditions.push('entry_id IN (SELECT value FROM json_each(?))');values.push(JSON.stringify(filter.entryIds));}
 if(filter.entryId){conditions.push('entry_id=?');values.push(filter.entryId);}
 if(filter.userId){conditions.push("json_extract(body,'$.userId')=?");values.push(filter.userId);}
 // Include tasks transcribed for this keeper to detect conflicts. Only
 // userId confers authority, never the identity of the original keeper.
 if(filter.scorer){const {id,personId=id}=filter.scorer;conditions.push("(json_extract(body,'$.userId')=? OR keeper_id IN (?,?))");values.push(id,id,personId);}
 // Materialize only identity/version/byte-count metadata. The same SQLite
 // snapshot gates the payload join, including growth concurrent with the read.
 const result=await env.DB.prepare(`WITH selected AS MATERIALIZED (
  SELECT id,version,length(CAST(body AS BLOB))*2 AS charged_bytes FROM aggregates WHERE ${conditions.join(' AND ')} ORDER BY ${filter.entryIds?'entry_id,id':'id'} LIMIT ?
 ), budget AS (SELECT COUNT(*) AS row_count,COALESCE(SUM(charged_bytes),0) AS charged_bytes FROM selected)
 SELECT b.row_count,b.charged_bytes,a.body,s.version FROM budget b
 LEFT JOIN selected s ON b.row_count<=? AND b.charged_bytes<=?
 LEFT JOIN aggregates a ON a.generation=? AND a.collection=? AND a.id=s.id AND a.version=s.version AND a.deleted=0
 ORDER BY s.id`).bind(...values,limit+1,limit,reviewReadBytes,ctx.state.generation,collection).all<{row_count:number;charged_bytes:number;body:string|null;version:number|null}>();
 const budget=result.results[0];if(!budget)deny('This event operation could not be read safely.',413);
 if(budget.row_count>limit||budget.charged_bytes>reviewReadBytes)deny('This event operation exceeds its safe review size. Narrow the selected entry or round.',413);
 return result.results.filter((row):row is typeof row&{body:string;version:number}=>row.body!==null&&row.version!==null).map(row=>({...JSON.parse(row.body),_version:row.version}));
}
export async function reviewRounds(env:Env,ctx:EventAccessContext){
 const rounds=await rows<Round>(env,ctx,'rounds',200);
 if(!rounds.some(round=>round.id===ctx.event.id)){const legacy=await loadRound(env.DB,ctx.state,{eventId:ctx.event.id});if(legacy)rounds.push({...legacy.round,_version:legacy.stored?.version??0});}
 if(rounds.length>200)deny('This event exceeds the safe round review limit.',413);
 return rounds.sort((a,b)=>a.ordinal-b.ordinal||a.id.localeCompare(b.id));
}
const roundChoices=(rounds:(Round&{_version:number})[])=>rounds.map(round=>({id:round.id,name:round.name,status:round.status,version:round._version}));
export function reviewData(env:Env,ctx:EventAccessContext,roundId:string,entryId?:string){
 return readReviewInputs(env,ctx,roundId,{kind:'records',entryId});
}
// The live table consumes one bounded page of records at a time. Only the
// selected card needs the original-file permissions and paper provenance.
export function liveFieldInputs(env:Env,ctx:EventAccessContext,roundId:string,rounds:Round[],inspect:boolean){
 return readReviewInputs(env,ctx,roundId,{kind:'field',rounds,inspect});
}
async function readReviewInputs(env:Env,ctx:EventAccessContext,roundId:string,
 request:{kind:'records';entryId?:string}|{kind:'field';rounds:Round[];inspect:boolean}){
 const entryId=request.kind==='records'?request.entryId:undefined;
 const needEvidence=request.kind==='records'||request.inspect;
 const context=await loadRound(env.DB,ctx.state,{eventId:ctx.event.id,roundId});if(!context)deny('This round is unavailable.',404);
 const preset=await get<Preset>(env.DB,ctx.state.generation,'presets',context.round.presetId+'@'+context.round.presetVersion);if(!preset)deny('Pinned rules are unavailable.');
 const entry=entryId?await get<Entry>(env.DB,ctx.state.generation,'entries',entryId):null;
 if(entryId&&(!entry||entry.body.eventId!==ctx.event.id))deny('This entry is unavailable.',403);
 const [entries,scores,grants,visits,rounds,evidence]=await Promise.all([
  entry?Promise.resolve([entry.body]):rows<Entry>(env,ctx,'entries',2000),
  request.kind==='field'?[]:rows<ScoreEnd>(env,ctx,'scores',entry?2000:20_000,{roundId,entryId}),
  rows<Grant>(env,ctx,'grants',2000,{roundId,scorer:ctx.user}),
  rows<LaneVisit>(env,ctx,'laneVisits',entry?2000:20_000,{roundId,entryId}),
  request.kind==='field'?request.rounds:reviewRounds(env,ctx),
  needEvidence?rows<Evidence>(env,ctx,'evidence',2000,{roundId}):[],
 ]);
 const data:Bootstrap={...scope(ctx),user:ctx.user,people:[],presets:[preset.body],events:[ctx.event.body],rounds,entries,grants,scores,laneVisits:visits,cohorts:[],groups:[],lanes:[],notes:[],goals:[],evidence};
 if(needEvidence)await protectOriginals(env.DB,ctx.state,evidence,{eventId:ctx.event.id,roundId},ctx.user.id);
 return {context,preset:preset.body,data};
}
const scoreProjection=(score:ScoreEnd,canCorrect:boolean,preset:Preset):ReviewScore=>{const checked=validateMarks(score.marks,preset);return {id:score.id,entryId:score.entryId,roundId:roundIdOf(score),end:score.end,keeperId:score.keeperId,keeperName:score.keeperName,slot:score.slot,source:score.source,...(score.sortedImport?{sortedImport:true}:{}),revision:score.revision,marks:score.marks,orderKnown:score.orderKnown,outOfOrder:score.outOfOrder,laneVisitId:score.laneVisitId??null,contextReview:!!score.contextReview,conflict:!!score.conflict,...(score.conflict&&canCorrect?{conflictVersion:(score as ScoreEnd&{_version:number})._version}:{}),canCorrect,...(score.writtenTotal!==undefined?{writtenTotal:score.writtenTotal}:{}),...(score.writtenTotalRuling?{writtenTotalRuling:score.writtenTotalRuling}:{}),calculatedTotal:checked.valid&&checked.complete?checked.total:null,writtenTotalRulingActive:writtenTotalRulingActive(score,preset),...(score.evidenceId?{evidenceId:score.evidenceId}:{}),...(score.evidencePage?{evidencePage:score.evidencePage}:{})};};
async function publicationReview(env:Env,ctx:EventAccessContext,roundId:string){
 const loaded=await reviewData(env,ctx,roundId),{data,context,preset}=loaded;
 // Check before computing any totals/counts. Extra permissions never bypass a keeper's blind comparison.
 if(!canReviewPublication(ctx.user,data,context.round,true))deny('Publication review is withheld until your independent records are complete and received.',403);
 data.classificationAssignments=await rows<ClassificationAssignment>(env,ctx,'classificationAssignments',4000,{roundId});
 if(context.round.classificationPolicy){const ref=context.round.classificationPolicy,scheme=await get<ClassificationScheme>(env.DB,ctx.state.generation,'classificationSchemes',ref.id+'@'+ref.version);data.classificationSchemes=scheme?[scheme.body]:[];}
 const accepted=data.entries.filter(entry=>entry.status==='accepted');
 const results=standings(data.entries,data.scores,preset,roundPolicy(context.round),roundId,data.laneVisits,{round:context.round,assignments:data.classificationAssignments,schemes:data.classificationSchemes??[]});
 const unresolved=results.filter(row=>row.entry.status==='accepted'&&(row.status!=='valid'||row.contextStatus!=='known'||!row.entry.division||(context.round.classificationPolicy&&row.classificationStatus!=='eligible'))).length;
 const reason=context.round.legacyCaptureAmbiguous?'The original rule history requires reconciliation.':!accepted.length?'There are no accepted entries in this round.':unresolved?'Accepted entries still need complete, agreed records and a known captured setup and division.':null;
 return {...loaded,results,preview:{ready:reason===null,accepted:accepted.length,unresolved,reason,snapshotRevision:ctx.state.revision,roundVersion:context.stored?.version??0,publishedAt:context.round.publication?.at??null}};
}
export async function readEventReview(env:Env,user:User,eventId:string,input:unknown):Promise<CorrectionView|PublicationView>{
 const query=parse(z.object({kind:z.enum(['correction','publish']),roundId:key.optional(),entryId:key.optional(),after:key.optional()}).strict(),input),ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,query.kind==='correction'?'correct':'publish'),rounds=await reviewRounds(env,ctx);
 if(query.kind==='publish'){
  if(query.entryId||query.after)deny('Publication reviews select one complete round.',400);
  const review=query.roundId?await publicationReview(env,ctx,query.roundId):null;await authorizeEventAction(env.DB,ctx.state,user,eventId,'publish');
  return {...scope(ctx),kind:'publish',rounds:roundChoices(rounds),selectedRoundId:query.roundId??null,preview:review?.preview??null};
 }
 const page=await env.DB.prepare("SELECT id,json_extract(body,'$.name') AS name,json_extract(body,'$.archerNumber') AS archerNumber,json_extract(body,'$.bow') AS bow FROM aggregates WHERE generation=? AND collection='entries' AND event_id=? AND deleted=0 AND id>? ORDER BY id LIMIT 51").bind(ctx.state.generation,eventId,query.after??'').all<{id:string;name:string;archerNumber:string;bow:string}>();
 const loaded=query.roundId&&query.entryId?await reviewData(env,ctx,query.roundId,query.entryId):null;
 const privatePages=new Set(loaded?.data.evidence.filter(item=>restrictedOriginal(item,loaded.data.evidence)&&!canSeeEvidence(user,item,loaded.data)).map(item=>item.id));
 const records=loaded?loaded.data.scores.filter(score=>canSeeScore(user,score,loaded.data,true)).map(score=>{
  const view=scoreProjection(score,canCorrectScore(user,score,loaded.data,true),loaded.preset);
  // The correction form's download link is separate from the evidence
  // reference retained on the actual score and any written-total ruling.
  if(view.evidenceId&&privatePages.has(view.evidenceId)){delete view.evidenceId;delete view.evidencePage;}
  return view;
 }).sort((a,b)=>a.end-b.end||a.slot.localeCompare(b.slot)):[];
 await authorizeEventAction(env.DB,ctx.state,user,eventId,'correct');
 return {...scope(ctx),kind:'correction',rounds:roundChoices(rounds),entries:page.results.slice(0,50),entriesNext:page.results.length>50?page.results[49].id:null,selected:loaded?{roundId:query.roundId!,entryId:query.entryId!}:null,records,visits:(loaded?.data.laneVisits??[]).map(visit=>({id:visit.id,firstEnd:visit.firstEnd,lastEnd:visit.lastEnd,distance:visit.distance,unit:visit.unit,face:visit.face})),symbols:loaded?.preset.marks.map(mark=>mark.symbol)??[],markValues:loaded?.preset.marks.map(mark=>({symbol:mark.symbol,points:mark.points})),arrowsPerEnd:loaded?.preset.arrowsPerEnd??null};
}
/** Changing an official score withdraws any publication built from it. */
export function reopenRound(ctx:EventAccessContext,context:RoundContext):Change[]{
 const round:Round={...context.round,status:context.round.status==='closed'?'open':context.round.status};delete round.publication;
 const changes:Change[]=[];
 if(!context.stored||context.round.publication||context.round.status==='closed')changes.push({collection:'rounds',id:round.id,before:context.stored,body:round});
 if(['published','closed'].includes(ctx.event.body.status)){const event:Event={...ctx.event.body,status:'review'};delete event.publication;changes.push({collection:'events',id:ctx.event.id,before:ctx.event,body:event});}
 return changes;
}
export async function saveEventReview(env:Env,user:User,eventId:string,input:unknown){
 const value=parse(envelope,input);if(value.eventId!==eventId)deny('The command belongs to another event.',403);
 if(value.kind==='correction'){
  const fields=parse(correctionInputSchema,value.input),command:EventCommand<typeof fields>={...value,input:fields},ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,'correct'),before=await get<ScoreEnd>(env.DB,ctx.state.generation,'scores',fields.scoreId);
  if(!before||before.body.eventId!==eventId)deny('This record is unavailable for correction.',403);
  const {context,preset,data}=await reviewData(env,ctx,roundIdOf(before.body),before.body.entryId);
  if(!canCorrectScore(user,before.body,data,true))deny('This record is unavailable for correction while you hold an independent scoring assignment.',403);
  const replay=await replayEventCommand(env,ctx,command);if(replay)return replay;
  if(await env.DB.prepare('SELECT 1 AS ok FROM operations WHERE generation=? AND id=?').bind(ctx.state.generation,command.commandId).first())deny('This command ID already identifies another scoring operation.');
  if(before.body.revision!==fields.expectedVersion)deny('The record changed. Review the current marks before applying a correction.');
  if((before.body.conflict?before.version:undefined)!==fields.conflictVersion)deny('Another edit arrived. Review both versions before saving.');
  if(before.body.sortedImport&&(fields.orderKnown||fields.outOfOrder))deny('Sorted scores have no recorded shooting order.',400);
  if(before.body.end>preset.ends||!validateMarks(fields.marks,preset).valid)deny('The corrected marks do not satisfy this round’s pinned rules.',400);
  const visit=fields.laneVisitId?await get<LaneVisit>(env.DB,ctx.state.generation,'laneVisits',fields.laneVisitId):null;
  if(fields.laneVisitId&&(!visit||visit.body.eventId!==eventId||roundIdOf(visit.body)!==roundIdOf(before.body)||visit.body.entryId!==before.body.entryId||visit.body.firstEnd>before.body.end||visit.body.lastEnd!==null&&visit.body.lastEnd<before.body.end))deny('Choose the actual shooting visit covering this entry, round and end.',400);
  const at=now(),score:ScoreEnd={...before.body,paperCheck:undefined,marks:fields.marks,orderKnown:fields.orderKnown,outOfOrder:fields.outOfOrder,conflict:false,revision:before.body.revision+1,lastOperationId:command.commandId,actorId:user.id,clientAt:at,receivedAt:at};
  if(score.paperCardOrder&&!cardOrderMatches(score,score.paperCardOrder))delete score.paperCardOrder;
  let evidenceGuard:{collection:string;id:string;version:number}|undefined;
  if(fields.writtenTotalAction==='accept-calculated'){
   if(score.source==='paper'){
     if(!score.evidenceId||!score.evidencePage||!Number.isFinite(score.writtenTotal))deny('A paper total ruling requires the original written total and bound scorecard page.',400);
     const evidence=await get<Evidence>(env.DB,ctx.state.generation,'evidence',score.evidenceId),page=evidence?.body.pages.find(item=>item.page===score.evidencePage);
     if(!evidence||evidence.body.kind!=='scorecard'||evidence.body.eventId!==score.eventId||roundIdOf(evidence.body)!==roundIdOf(score)||evidence.body.slot!==score.slot||page?.status!=='bound'||page.entryId!==score.entryId)deny('A paper total ruling requires the current scorecard page to remain bound to this round, entry and record slot.',400);
     evidenceGuard={collection:'evidence',id:evidence.id,version:evidence.version};
   }
   const ruling=makeWrittenTotalRuling(score,preset,{id:command.commandId,actorId:user.id,at,reason:fields.reason});
   if(!ruling)deny('Enter all arrows and check that the totals differ.',400);
   score.writtenTotalRuling=ruling;
  }else if(fields.writtenTotalAction==='clear-ruling')delete score.writtenTotalRuling;
  // Scoring's next offline edit refers to lastOperationId as its predecessor.
  // Retain the same correction payload/hash contract used by /api/corrections
  // and portable archives; the event command receipt alone is not that chain.
  const operationCommand={operationId:command.commandId,scoreId:fields.scoreId,expectedRevision:fields.expectedVersion,...(fields.conflictVersion!==undefined?{conflictVersion:fields.conflictVersion}:{}),marks:fields.marks,orderKnown:fields.orderKnown,outOfOrder:fields.outOfOrder,reason:fields.reason,laneVisitId:fields.laneVisitId,...(fields.writtenTotalAction!==undefined?{writtenTotalAction:fields.writtenTotalAction}:{})};
  const operationHash=await hash(JSON.stringify(operationCommand)),operationReceipt:OperationReceipt={operationId:command.commandId,status:'received',revision:score.revision,receivedAt:at};
  if(fields.laneVisitId===null)delete score.laneVisitId;else score.laneVisitId=fields.laneVisitId;delete score.contextReview;
  const changes:Change[]=[{collection:'scores',id:score.id,before,body:score},...reopenRound(ctx,context)];
  return commitEventCommand(env,ctx,command,{changes,guards:[...roundGuards(context),...(visit?[{collection:'laneVisits',id:visit.id,version:visit.version}]:[]),...(evidenceGuard?[evidenceGuard]:[])],audit:{kind:'score-correction',entryId:score.entryId,before:before.body,after:score,reason:fields.reason},result:scoreProjection(score,true,preset),extra:marker=>[
   env.DB.prepare(`INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at,mutation_id) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(ctx.state.generation,command.commandId,operationHash,JSON.stringify({kind:'correction',...operationCommand}),JSON.stringify(operationReceipt),'received',score.entryId,user.id,at,marker,marker),
  ]});
 }
 if(value.kind!=='publish')deny('Choose a correction or publication command.',400);
 const fields=parse(publicationInputSchema,value.input),command:EventCommand<typeof fields>={...value,input:fields},ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,'publish'),review=await publicationReview(env,ctx,fields.roundId);
 const replay=await replayEventCommand(env,ctx,command);if(replay)return replay;
 if(fields.expectedVersion!==(review.context.stored?.version??0)||fields.expectedRevision!==ctx.state.revision)deny('Scores, eligibility or the round changed. Review publication again.');
 if(!review.preview.ready)deny(review.preview.reason!);
 const {context,data,preset,results}=review,at=now(),snapshotId=id(),publication={at,actorId:user.id,revision:ctx.state.revision,snapshotId},round:Round={...context.round,status:'closed',sealedAt:context.round.sealedAt??at,publication},event:Event={...ctx.event.body,status:'review'};
 if(roundsForEvent(data,event).every(other=>other.id===round.id||!!other.publication)){event.status='published';event.publication=publication;}else delete event.publication;
 return commitEventCommand(env,ctx,command,{changes:[{collection:'rounds',id:round.id,before:context.stored,body:round},{collection:'events',id:eventId,before:ctx.event,body:event},{collection:'publications',id:snapshotId,before:null,body:{id:snapshotId,eventId,roundId:round.id,at,actorId:user.id,sourceRevision:ctx.state.revision,round,policyDeclarations:round.policyDeclarations,preset,results,classificationAssignments:data.classificationAssignments}}],guards:roundGuards(context),audit:{kind:'results-published',reason:fields.reason,after:{eventId,roundId:round.id,snapshotId,sourceRevision:ctx.state.revision}},result:{roundId:round.id,snapshotId,publishedAt:at,sourceRevision:ctx.state.revision,roundVersion:(context.stored?.version??0)+1,eventVersion:ctx.event.version+1}});
}
function audienceProjection(event:Event,version:number){const settings=audienceSettings(event);return {version,participantLive:event.participantLive,spectatorLive:event.spectatorLive,venueLive:event.venueLive,spectatorIdentity:event.spectatorIdentity,venueIdentity:event.venueIdentity,settings,spectatorToken:settings.spectatorSharing?event.publicToken??null:null,venueToken:settings.venueSharing?event.venueToken??null:null};}
export async function readEventAudience(env:Env,user:User,eventId:string){const ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,'audience');return {...scope(ctx),kind:'audience' as const,audience:audienceProjection(ctx.event.body,ctx.event.version)};}
export async function saveEventAudience(env:Env,user:User,eventId:string,input:unknown){
 const value=parse(envelope,input);if(value.eventId!==eventId)deny('The command belongs to another event.',403);
 if(value.kind!=='audience-settings'&&value.kind!=='audience-link')deny('Choose an audience settings or sharing link command.',400);
 const fields=value.kind==='audience-settings'?parse(audienceOperationSettingsSchema,value.input):parse(audienceOperationLinkSchema,value.input),command:EventCommand<typeof fields>={...value,input:fields},ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,'audience');
 const replay=await replayEventCommand(env,ctx,command);if(replay)return replay;
 if(fields.expectedVersion!==ctx.event.version)deny('Audience settings changed. Review the current settings before saving.');
 const before=ctx.event.body,settings=audienceSettings(before),next:Event={...before,audience:{...settings}};
 if('settings'in fields){Object.assign(next,{participantLive:fields.participantLive,spectatorLive:fields.spectatorLive,venueLive:fields.venueLive,spectatorIdentity:fields.spectatorIdentity,venueIdentity:fields.venueIdentity,audience:fields.settings});if(fields.settings.spectatorSharing&&(!settings.spectatorSharing||!next.publicToken))next.publicToken=id();if(fields.settings.venueSharing&&(!settings.venueSharing||!next.venueToken))next.venueToken=id();}
 else {const sharing=fields.audience==='spectator'?'spectatorSharing':'venueSharing',token=fields.audience==='spectator'?'publicToken':'venueToken';next.audience![sharing]=fields.action==='replace';if(fields.action==='replace')next[token]=id();}
 const result=audienceProjection(next,ctx.event.version+1),audit=(event:Event)=>{const {spectatorToken,venueToken,...safe}=audienceProjection(event,ctx.event.version);return safe;};
 return commitEventCommand(env,ctx,command,{changes:[{collection:'events',id:eventId,before:ctx.event,body:next}],audit:{kind:value.kind+'-changed',reason:fields.reason,before:{eventId,...audit(before)},after:{eventId,...audit(next)}},result});
}
export function eventReviewRoutes(app:Hono<AppEnv>){
 app.get('/api/event-management/:eventId/operations/review',async c=>c.json(await settledRead(c,user=>readEventReview(c.env,user,c.req.param('eventId'),c.req.query()))));
 app.post('/api/event-management/:eventId/operations/review',settledSave(async c=>c.json(await saveEventReview(c.env,c.get('user'),c.req.param('eventId')!,await readJson(c.req.raw,50_000)))));
 app.get('/api/event-management/:eventId/operations/audience',async c=>c.json(await settledRead(c,user=>readEventAudience(c.env,user,c.req.param('eventId')))));
 app.post('/api/event-management/:eventId/operations/audience',settledSave(async c=>c.json(await saveEventAudience(c.env,c.get('user'),c.req.param('eventId')!,await readJson(c.req.raw,10_000)))));
}
