import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Bootstrap,Entry,Event,Grant,LaneVisit,Preset,Round,ScoreEnd,User} from '../domain/types';
import {grantAllows} from '../domain/types';
import type {ClassificationAssignment,ClassificationScheme} from '../domain/classification';
import {standings} from '../domain/scoring';
import {roundPolicy,roundsForEvent} from '../domain/rounds';
import {PUBLICATION_PART_MAX_BYTES,PUBLICATION_MANIFEST_MAX_BYTES,canonicalPublicationJSON,publicationPartDigest,rankPublicationSummaries,summarizePublicationStanding,type PublicationPart,type PublicationSummary,type PublicationV2} from '../domain/publications';
import {advancePublicationReviewSchema,publicationReviewViewSchema,reviewedPublicationInputSchema,startPublicationReviewSchema,type PublicationReviewView} from '../domain/publication-review';
import {activeGrant,canReviewPublication} from './access';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {commitEventCommand,replayEventCommand} from './event-command';
import {hash,id,now,site,type Env,type Guard} from './db';
import {loadRound,roundGuards} from './rounds';
import {readJson} from './request';
import {publicationPartSchema,publicationV2Schema} from './validation';
import {settledRead} from './settled-read';
const PAGE=5,MAX_ENTRIES=1000,JOB_BYTES=32*1024*1024,WORKSPACE_BYTES=128*1024*1024;
function fail(message:string,status:400|403|404|409|413|503=409):never{throw new HTTPException(status,{message});}
const parse=<T>(schema:z.ZodType<T>,value:unknown):T=>{const result=schema.safeParse(value);return result.success?result.data:fail('The publication review request is invalid.',400);};
const bytes=(value:string)=>new TextEncoder().encode(value).byteLength;
type Frozen={round:Round;roundVersion:number;preset:Preset;schemes:ClassificationScheme[];guards:Guard[];snapshotId:string};
type Preview=NonNullable<PublicationReviewView['preview']>;
type Job={id:string;site_id:string;generation:number;actor_id:string;event_id:string;round_id:string;source_revision:number;input_version:number;request_hash:string;body:string;status:'building'|'ready'|'published';after_id:string;part_count:number;part_bytes:number;preview:string|null;proof_version:number|null;check_version:number|null;check_after:string;created_at:string;expires_at:string|null};
const clockSQL="COALESCE((SELECT version FROM event_input_versions WHERE generation=? AND event_id=?),0)";
async function clock(env:Env,ctx:EventAccessContext){return (await env.DB.prepare(`SELECT ${clockSQL} AS version`).bind(ctx.state.generation,ctx.event.id).first<{version:number}>())!.version;}
/** Payload is joined only after row and UTF-8 byte budgets pass in the same SQL snapshot. */
async function bounded<T>(env:Env,ctx:EventAccessContext,collection:string,where:string='',values:(string|number)[]=[],limit=2000,maxBytes=512*1024){
 const response=await env.DB.prepare(`WITH selected AS MATERIALIZED (SELECT id,version,length(CAST(body AS BLOB)) AS bytes FROM aggregates WHERE generation=? AND collection=? AND deleted=0 ${where} ORDER BY id LIMIT ?), budget AS (SELECT COUNT(*) AS count,COALESCE(SUM(bytes),0) AS bytes FROM selected)
 SELECT b.count,b.bytes,a.body,s.version FROM budget b LEFT JOIN selected s ON b.count<=? AND b.bytes<=? LEFT JOIN aggregates a ON a.generation=? AND a.collection=? AND a.id=s.id AND a.version=s.version AND a.deleted=0 ORDER BY s.id`).bind(ctx.state.generation,collection,...values,limit+1,limit,maxBytes,ctx.state.generation,collection).all<{count:number;bytes:number;body:string|null;version:number|null}>();
 const budget=response.results[0];if(!budget||budget.count>limit||budget.bytes>maxBytes)fail('This publication input exceeds the bounded review size.',413);
 return response.results.filter(row=>row.body!==null).map(row=>({body:JSON.parse(row.body!) as T,version:row.version!}));
}
function guardsSQL(frozen:Frozen){return {condition:`NOT EXISTS(SELECT 1 FROM json_each(?) g WHERE COALESCE((SELECT version FROM aggregates a WHERE a.generation=? AND a.collection=json_extract(g.value,'$.collection') AND a.id=json_extract(g.value,'$.id') AND a.deleted=0),0)!=json_extract(g.value,'$.version'))`,values:[JSON.stringify(frozen.guards),0] as (string|number)[]};}
function fence(ctx:EventAccessContext,inputVersion:number,frozen?:Frozen,pinWorkspace=false){
 const conditions=[...ctx.guard.conditions,`${clockSQL}=?`],values:(string|number)[]=[...ctx.guard.values,ctx.state.generation,ctx.event.id,inputVersion];
 if(pinWorkspace){conditions.push('EXISTS(SELECT 1 FROM site WHERE id=1 AND revision=?)');values.push(ctx.state.revision);}
 if(frozen){const pinned=guardsSQL(frozen);conditions.push(pinned.condition);values.push(pinned.values[0],ctx.state.generation);}
 return {sql:conditions.join(' AND '),values};
}
async function pinned(env:Env,ctx:EventAccessContext,frozen:Frozen){const guard=guardsSQL(frozen);return !!await env.DB.prepare(`SELECT 1 AS ok WHERE ${guard.condition}`).bind(guard.values[0],ctx.state.generation).first();}
async function jobFor(env:Env,ctx:EventAccessContext,reviewId:string){
 if(!z.uuid().safeParse(reviewId).success)fail('This publication review is unavailable.',404);
 const job=await env.DB.prepare('SELECT * FROM publication_reviews WHERE id=? AND site_id=? AND generation=? AND actor_id=? AND event_id=?').bind(reviewId,ctx.state.site_id,ctx.state.generation,ctx.user.id,ctx.event.id).first<Job>();
 if(!job)fail('This publication review is unavailable.',404);
 if(job.status!=='published'&&(!job.expires_at||job.expires_at<=now()))fail('This publication review expired. Start a new review.');
 return job;
}
async function view(env:Env,ctx:EventAccessContext,job:Job):Promise<PublicationReviewView>{
 const current=await clock(env,ctx),frozen=JSON.parse(job.body) as Frozen;
 const status=job.status==='published'?(job.proof_version===current?'published':'checking-access'):current!==job.input_version||!await pinned(env,ctx,frozen)?'stale':job.status;
 // No partial scores, diagnostics or counts escape before the entire privacy pass.
 const preview=(status==='ready'||status==='published')&&job.preview?JSON.parse(job.preview) as Preview:null;
 await authorizeEventAction(env.DB,ctx.state,ctx.user,ctx.event.id,'publish');
 return publicationReviewViewSchema.parse({siteId:ctx.state.site_id,generation:ctx.state.generation,revision:ctx.state.revision,eventId:ctx.event.id,roundId:job.round_id,reviewId:job.id,status,after:status==='checking-access'?(job.check_version===current?job.check_after||null:null):job.after_id||null,preview});
}
async function context(env:Env,user:User,eventId:string,generation?:number){const ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,'publish');if(generation!==undefined&&generation!==ctx.state.generation)fail('This review belongs to another restored workspace generation.');return ctx;}
export async function startPublicationReview(env:Env,user:User,eventId:string,input:unknown){
 const request=parse(startPublicationReviewSchema,input),ctx=await context(env,user,eventId,request.expectedGeneration),requestHash=await hash(canonicalPublicationJSON(request));
 const existing=await env.DB.prepare('SELECT id FROM publication_reviews WHERE id=?').bind(request.reviewId).first();
 if(existing){const job=await jobFor(env,ctx,request.reviewId);if(job.request_hash!==requestHash)fail('This review ID already identifies a different request.');return view(env,ctx,job);}
 const loaded=await loadRound(env.DB,ctx.state,{eventId,roundId:request.roundId});if(!loaded)fail('This round is unavailable.',404);
 if((loaded.stored?.version??0)!==request.expectedVersion)fail('The round changed. Refresh before starting publication review.');
 const presets=await bounded<Preset>(env,ctx,'presets','AND id=?',[loaded.round.presetId+'@'+loaded.round.presetVersion],1,128*1024),preset=presets[0];if(!preset)fail('Pinned rules are unavailable.');
 const ref=loaded.round.classificationPolicy,schemes=ref?await bounded<ClassificationScheme>(env,ctx,'classificationSchemes','AND id=?',[ref.id+'@'+ref.version],1,128*1024):[];if(ref&&!schemes.length)fail('Pinned classification rules are unavailable.');
 const frozen:Frozen={round:loaded.round,roundVersion:request.expectedVersion,preset:preset.body,schemes:schemes.map(row=>row.body),snapshotId:id(),guards:[...roundGuards(loaded),{collection:'presets',id:loaded.round.presetId+'@'+loaded.round.presetVersion,version:preset.version},...(ref?[{collection:'classificationSchemes',id:ref.id+'@'+ref.version,version:schemes[0].version}]:[])]},encoded=JSON.stringify(frozen);
 if(bytes(encoded)>256*1024)fail('Pinned publication rules exceed the safe review size.',413);
 const inputVersion=await clock(env,ctx),guard=fence(ctx,inputVersion,frozen,true),at=now(),expiry=new Date(Date.now()+24*3600_000).toISOString();
 // Cleanup is bounded; a replacement deliberately supersedes unfinished work
 // for this same actor/round. Published receipts retain a small replay handle.
 const cleanup=env.DB.prepare("DELETE FROM publication_reviews WHERE id IN (SELECT id FROM publication_reviews WHERE status!='published' AND expires_at<=? ORDER BY expires_at LIMIT 8)").bind(at);
 const replace=env.DB.prepare(`DELETE FROM publication_reviews WHERE site_id=? AND generation=? AND actor_id=? AND event_id=? AND round_id=? AND status!='published' AND ${guard.sql}`).bind(ctx.state.site_id,ctx.state.generation,user.id,eventId,request.roundId,...guard.values);
 const insert=env.DB.prepare(`INSERT INTO publication_reviews(id,site_id,generation,actor_id,event_id,round_id,source_revision,input_version,request_hash,body,status,created_at,expires_at) SELECT ?,?,?,?,?,?,?,?,?,?,'building',?,? WHERE ${guard.sql} AND (SELECT COUNT(*) FROM publication_reviews WHERE status!='published')<32 AND (SELECT COUNT(*) FROM publication_reviews WHERE actor_id=? AND status!='published')<8 AND COALESCE((SELECT SUM(part_bytes) FROM publication_reviews WHERE status!='published'),0)<?`).bind(request.reviewId,ctx.state.site_id,ctx.state.generation,user.id,eventId,request.roundId,ctx.state.revision,inputVersion,requestHash,encoded,at,expiry,...guard.values,user.id,WORKSPACE_BYTES);
 try{await env.DB.batch([cleanup,replace,insert]);}catch{fail('The review could not be confirmed. Retry the same review request.',503);}
 const current=await context(env,user,eventId,request.expectedGeneration);return view(env,current,await jobFor(env,current,request.reviewId));
}
export async function readPublicationReview(env:Env,user:User,eventId:string,reviewId:string){const ctx=await context(env,user,eventId);return view(env,ctx,await jobFor(env,ctx,reviewId));}
async function grants(env:Env,ctx:EventAccessContext,roundId:string){return (await bounded<Grant>(env,ctx,'grants',"AND event_id=? AND COALESCE(json_extract(body,'$.roundId'),event_id)=? AND (json_extract(body,'$.userId')=? OR json_extract(body,'$.keeperId') IN (?,?))",[ctx.event.id,roundId,ctx.user.id,ctx.user.id,ctx.user.personId??ctx.user.id])).map(row=>row.body);}
async function entryPage(env:Env,ctx:EventAccessContext,after:string){
 // Six IDs reveal whether another page exists. Bodies are fetched individually.
 return (await env.DB.prepare("SELECT id FROM aggregates WHERE generation=? AND collection='entries' AND event_id=? AND deleted=0 AND id>? ORDER BY id LIMIT ?").bind(ctx.state.generation,ctx.event.id,after,PAGE+1).all<{id:string}>()).results.map(row=>row.id);
}
async function entryData(env:Env,ctx:EventAccessContext,frozen:Frozen,entryId:string,currentGrants:Grant[],privacyOnly=false){
 const entry=(await bounded<Entry>(env,ctx,'entries','AND id=? AND event_id=?',[entryId,ctx.event.id],1))[0]?.body;if(!entry)fail('Publication inputs changed. Start a new review.');
 const applies=currentGrants.some(grant=>activeGrant(grant)&&grantAllows(grant,'score')&&grant.entryIds.includes(entryId));
 if(privacyOnly&&!applies)return null;
 const where="AND event_id=? AND COALESCE(json_extract(body,'$.roundId'),event_id)=? AND entry_id=?",values=[ctx.event.id,frozen.round.id,entryId];
 const scores=(await bounded<ScoreEnd>(env,ctx,'scores',where,values)).map(row=>row.body);
 const data:Bootstrap={siteId:ctx.state.site_id,generation:ctx.state.generation,revision:ctx.state.revision,user:ctx.user,events:[ctx.event.body],rounds:[frozen.round],presets:[frozen.preset],entries:[entry],grants:currentGrants,scores,laneVisits:[],people:[],cohorts:[],groups:[],lanes:[],notes:[],goals:[],evidence:[]};
 if(!canReviewPublication(ctx.user,data,frozen.round,true))fail('Publication review is withheld until your independent records are complete and received.',403);
 if(privacyOnly)return null;
 const laneVisits=(await bounded<LaneVisit>(env,ctx,'laneVisits',where,values)).map(row=>row.body),classificationAssignments=(await bounded<ClassificationAssignment>(env,ctx,'classificationAssignments',where,values)).map(row=>row.body);
 const result=standings([entry],scores,frozen.preset,roundPolicy(frozen.round),frozen.round.id,laneVisits,{round:frozen.round,assignments:classificationAssignments,schemes:frozen.schemes})[0];
 return {entry,scores,laneVisits,classificationAssignments,result:{...result,rank:null,gap:null,tied:false}};
}
async function stagedSummaries(env:Env,reviewId:string){
 const rows=await env.DB.prepare(`WITH selected AS MATERIALIZED (SELECT entry_id,id,hash,length(CAST(summary AS BLOB)) AS bytes FROM publication_review_parts WHERE review_id=? ORDER BY entry_id LIMIT ?), budget AS (SELECT COUNT(*) AS count,COALESCE(SUM(bytes),0) AS bytes FROM selected)
 SELECT b.count,b.bytes,s.id,s.entry_id,s.hash,p.summary FROM budget b LEFT JOIN selected s ON b.count<=? AND b.bytes<=? LEFT JOIN publication_review_parts p ON p.review_id=? AND p.entry_id=s.entry_id ORDER BY s.entry_id`).bind(reviewId,MAX_ENTRIES+1,MAX_ENTRIES,600*1024,reviewId).all<{count:number;bytes:number;id:string|null;entry_id:string|null;hash:string|null;summary:string|null}>();
 const budget=rows.results[0];if(!budget||budget.count>MAX_ENTRIES||budget.bytes>600*1024)fail('This round exceeds the compact publication size.',413);
 return rows.results.filter(row=>row.summary!==null).map(row=>({id:row.id!,entryId:row.entry_id!,hash:row.hash!,summary:JSON.parse(row.summary!) as PublicationSummary}));
}
async function recheckPublished(env:Env,ctx:EventAccessContext,job:Job,after:string|null){
 const current=await clock(env,ctx);if(job.proof_version===current)return view(env,ctx,job);
 const expectedAfter=job.check_version===current?job.check_after:'';if((after??'')!==expectedAfter)return view(env,ctx,job);
 const loaded=await loadRound(env.DB,ctx.state,{eventId:ctx.event.id,roundId:job.round_id});if(!loaded)fail('This round is unavailable.',403);
 const presets=await bounded<Preset>(env,ctx,'presets','AND id=?',[loaded.round.presetId+'@'+loaded.round.presetVersion],1,128*1024);if(!presets[0])fail('Pinned rules are unavailable.');
 const frozen:Frozen={...JSON.parse(job.body),round:loaded.round,preset:presets[0].body},currentGrants=await grants(env,ctx,job.round_id),ids=currentGrants.some(grant=>activeGrant(grant)&&grantAllows(grant,'score'))?await entryPage(env,ctx,expectedAfter):[];
 for(const entryId of ids.slice(0,PAGE))await entryData(env,ctx,frozen,entryId,currentGrants,true);
 const complete=ids.length<=PAGE,next=ids.slice(0,PAGE).at(-1)??expectedAfter,guard=fence(ctx,current);
 await env.DB.batch([env.DB.prepare(`UPDATE publication_reviews SET check_version=?,check_after=?,proof_version=CASE WHEN ?=1 THEN ? ELSE proof_version END WHERE id=? AND status='published' AND ${guard.sql} AND (check_version IS ? OR check_version=?) AND check_after=?`).bind(current,next,complete?1:0,current,job.id, ...guard.values,job.check_version,job.check_version,job.check_after)]);
 const latest=await context(env,ctx.user,ctx.event.id,ctx.state.generation);return view(env,latest,await jobFor(env,latest,job.id));
}
export async function advancePublicationReview(env:Env,user:User,eventId:string,reviewId:string,input:unknown){
 const request=parse(advancePublicationReviewSchema,input),ctx=await context(env,user,eventId,request.expectedGeneration),job=await jobFor(env,ctx,reviewId),current=await view(env,ctx,job);
 if(job.status==='published')return recheckPublished(env,ctx,job,request.after);
 if(current.status==='stale')fail('Scores, assignments or round rules changed. Start a new publication review.');
 if(job.status==='ready'||(request.after??'')!==job.after_id)return current;
 const frozen=JSON.parse(job.body) as Frozen,currentGrants=await grants(env,ctx,job.round_id),ids=await entryPage(env,ctx,job.after_id),parts=[];
 if(job.part_count+ids.length>MAX_ENTRIES)fail('This round exceeds the bounded publication entry count.',413);
 for(const entryId of ids.slice(0,PAGE)){
  const evidence=(await entryData(env,ctx,frozen,entryId,currentGrants))!,part:PublicationPart={schemaVersion:1,id:id(),publicationId:frozen.snapshotId,eventId,roundId:job.round_id,entryId,sourceRevision:job.source_revision,...evidence};
  if(!publicationPartSchema.safeParse(part).success)fail('A publication record does not satisfy the frozen evidence format.');
  const body=canonicalPublicationJSON(part);if(bytes(body)>PUBLICATION_PART_MAX_BYTES)fail('An entry exceeds the bounded publication evidence size.',413);
  parts.push({part,body,hash:await publicationPartDigest(part),summary:summarizePublicationStanding(evidence.result,frozen.preset,frozen.round)});
 }
 const addedBytes=parts.reduce((sum,part)=>sum+bytes(part.body),0),guard=fence(ctx,job.input_version,frozen),next=ids.slice(0,PAGE).at(-1)??job.after_id,complete=ids.length<=PAGE;
 if(job.part_bytes+addedBytes>JOB_BYTES)fail('This round exceeds the staged publication budget.',413);
 const condition=`${guard.sql} AND EXISTS(SELECT 1 FROM publication_reviews WHERE id=? AND status='building' AND after_id=? AND part_count=?) AND COALESCE((SELECT SUM(part_bytes) FROM publication_reviews WHERE status!='published'),0)+?<=?`,values=[...guard.values,job.id,job.after_id,job.part_count,addedBytes,WORKSPACE_BYTES];
 const statements=parts.map(part=>env.DB.prepare(`INSERT INTO publication_review_parts(review_id,entry_id,id,hash,body,summary) SELECT ?,?,?,?,?,? WHERE ${condition}`).bind(job.id,part.part.entryId,part.part.id,part.hash,part.body,JSON.stringify(part.summary),...values));
 statements.push(env.DB.prepare(`UPDATE publication_reviews SET after_id=?,part_count=part_count+?,part_bytes=part_bytes+? WHERE id=? AND ${condition}`).bind(next,parts.length,addedBytes,job.id,...values));
 try{await env.DB.batch(statements);}catch{fail('The review page could not be confirmed. Resume the same review.',503);}
 const latest=await context(env,user,eventId,request.expectedGeneration),stored=await jobFor(env,latest,job.id);
 if(stored.after_id!==next||stored.part_count!==job.part_count+parts.length)return view(env,latest,stored);
 if(complete){
  const rows=await stagedSummaries(env,job.id),summaries=rankPublicationSummaries(rows.map(row=>row.summary),{round:frozen.round,assignments:[],schemes:frozen.schemes}),accepted=summaries.filter(row=>row.entry.status==='accepted').length,unresolved=summaries.filter(row=>row.entry.status==='accepted'&&(row.status!=='valid'||row.contextStatus!=='known'||!row.entry.division||(frozen.round.classificationPolicy&&row.classificationStatus!=='eligible'))).length;
  const reason=frozen.round.legacyCaptureAmbiguous?'The original rule history requires reconciliation.':!accepted?'There are no accepted entries in this round.':unresolved?'Accepted entries still need complete, agreed records and a known captured setup and division.':null;
  const digest=await hash(canonicalPublicationJSON({snapshotId:frozen.snapshotId,sourceRevision:job.source_revision,parts:rows.map(({id,entryId,hash})=>({id,entryId,hash}))})),preview:Preview={ready:reason===null,accepted,unresolved,reason,sourceRevision:job.source_revision,roundVersion:frozen.roundVersion,digest},final=fence(latest,job.input_version,frozen);
  await env.DB.batch([env.DB.prepare(`UPDATE publication_reviews SET status='ready',preview=?,proof_version=? WHERE id=? AND status='building' AND after_id=? AND part_count=? AND ${final.sql}`).bind(JSON.stringify(preview),job.input_version,job.id,next,rows.length,...final.values)]);
 }
 const end=await context(env,user,eventId,request.expectedGeneration);return view(env,end,await jobFor(env,end,job.id));
}
export async function publishReviewedRound(env:Env,user:User,eventId:string,input:unknown){
 const command=parse(z.object({commandId:z.uuid(),eventId:z.string(),expectedGeneration:z.number().int().positive(),kind:z.literal('publish-reviewed'),input:reviewedPublicationInputSchema}).strict(),input),fields=command.input,ctx=await context(env,user,eventId,command.expectedGeneration);if(command.eventId!==eventId)fail('This command belongs to another event.',403);
 const job=await jobFor(env,ctx,fields.reviewId),current=await view(env,ctx,job);
 if(current.status==='checking-access')fail('Resume the current access review before retrying this exact publication command.',503);
 if(current.status==='stale'||current.status==='building')fail('Complete a current publication review before publishing.');
 const preview=current.preview!,frozen=JSON.parse(job.body) as Frozen;
 if(fields.roundId!==job.round_id||fields.expectedVersion!==frozen.roundVersion||fields.sourceRevision!==job.source_revision||fields.digest!==preview.digest)fail('This command does not match the completed publication review.');
 const replay=await replayEventCommand(env,ctx,command);if(replay)return replay;
 if(job.status==='published')fail('This review already published under another command.');
 if(!preview.ready)fail(preview.reason??'This round is not ready for publication.');
 const rows=await stagedSummaries(env,job.id);if(rows.length!==job.part_count)fail('Publication evidence is incomplete.');
 const digest=await hash(canonicalPublicationJSON({snapshotId:frozen.snapshotId,sourceRevision:job.source_revision,parts:rows.map(({id,entryId,hash})=>({id,entryId,hash}))}));if(digest!==fields.digest)fail('Publication evidence changed. Start a new review.');
 const loaded=await loadRound(env.DB,ctx.state,{eventId,roundId:job.round_id});if(!loaded)fail('This round is unavailable.');
 const at=now(),publication={at,actorId:user.id,revision:job.source_revision,snapshotId:frozen.snapshotId},round:Round={...frozen.round,status:'closed',sealedAt:frozen.round.sealedAt??at,publication},event:Event={...ctx.event.body,status:'review'};
 const rounds=await bounded<Round>(env,ctx,'rounds','AND event_id=?',[eventId],200);
 const eventRounds=roundsForEvent({rounds:rounds.map(row=>row.body)},ctx.event.body);if(eventRounds.length>200)fail('This event exceeds the safe round count.',413);
 if(eventRounds.every(other=>other.id===round.id||!!other.publication)){event.status='published';event.publication=publication;}else delete event.publication;
 const manifest:PublicationV2={schemaVersion:2,evaluatorVersion:1,id:frozen.snapshotId,eventId,roundId:round.id,at,actorId:user.id,sourceRevision:job.source_revision,round,policyDeclarations:round.policyDeclarations,preset:frozen.preset,results:rankPublicationSummaries(rows.map(row=>row.summary),{round,assignments:[],schemes:frozen.schemes}),parts:rows.map(({id,entryId,hash})=>({id,entryId,hash}))};
 if(bytes(JSON.stringify(manifest))>PUBLICATION_MANIFEST_MAX_BYTES||!publicationV2Schema.safeParse(manifest).success)fail('This publication exceeds the compact manifest format.',413);
 // Verify staged identities, hashes and total bytes inside the marker CAS. Raw
 // evidence remains inside SQLite during the atomic INSERT SELECT activation.
 const staged=JSON.stringify(rows.map(({id,entryId,hash})=>({id,entryId,hash}))),guard=fence(ctx,job.input_version,frozen),activation:EventAccessContext={...ctx,guard:{conditions:[guard.sql,`EXISTS(SELECT 1 FROM publication_reviews WHERE id=? AND status='ready' AND preview=? AND part_count=? AND part_bytes=?)`,`(SELECT COUNT(*) FROM publication_review_parts WHERE review_id=?)=?`,`(SELECT COALESCE(SUM(length(CAST(body AS BLOB))),0) FROM publication_review_parts WHERE review_id=?)=?`,`NOT EXISTS(SELECT 1 FROM json_each(?) r WHERE NOT EXISTS(SELECT 1 FROM publication_review_parts p WHERE p.review_id=? AND p.id=json_extract(r.value,'$.id') AND p.entry_id=json_extract(r.value,'$.entryId') AND p.hash=json_extract(r.value,'$.hash')))`,`NOT EXISTS(SELECT 1 FROM aggregates a JOIN publication_review_parts p ON p.id=a.id WHERE a.generation=? AND a.collection='publicationParts' AND p.review_id=?)`],values:[...guard.values,job.id,job.preview!,job.part_count,job.part_bytes,job.id,job.part_count,job.id,job.part_bytes,staged,job.id,ctx.state.generation,job.id]}};
 return commitEventCommand(env,activation,command,{changes:[{collection:'rounds',id:round.id,before:loaded.stored,body:round},{collection:'events',id:eventId,before:ctx.event,body:event},{collection:'publications',id:manifest.id,before:null,body:manifest}],guards:frozen.guards,audit:{kind:'results-published',reason:fields.reason,after:{eventId,roundId:round.id,snapshotId:manifest.id,sourceRevision:job.source_revision}},result:{roundId:round.id,snapshotId:manifest.id,publishedAt:at,sourceRevision:job.source_revision,roundVersion:frozen.roundVersion+1,eventVersion:ctx.event.version+1},extra:marker=>[
  env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,body,deleted) SELECT ?,'publicationParts',id,1,body,0 FROM publication_review_parts WHERE review_id=? AND EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(ctx.state.generation,job.id,marker),
  env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'publicationParts',id,1,body,0,? FROM publication_review_parts WHERE review_id=? AND EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,ctx.state.generation,at,job.id,marker),
  env.DB.prepare(`UPDATE publication_reviews SET status='published',proof_version=${clockSQL},expires_at=NULL WHERE id=? AND EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(ctx.state.generation,eventId,job.id,marker),
  env.DB.prepare('DELETE FROM publication_review_parts WHERE review_id=? AND EXISTS(SELECT 1 FROM mutations WHERE id=?)').bind(job.id,marker),
 ]});
}
export function publicationReviewRoutes(app:Hono<AppEnv>){
 const path='/api/event-management/:eventId/operations/publication-reviews';
 app.post(path,async c=>c.json(await startPublicationReview(c.env,c.get('user'),c.req.param('eventId')!,await readJson(c.req.raw,5000))));
 app.get(path+'/:reviewId',async c=>c.json(await settledRead(c,user=>readPublicationReview(c.env,user,c.req.param('eventId')!,c.req.param('reviewId')!))));
 app.post(path+'/:reviewId/advance',async c=>c.json(await advancePublicationReview(c.env,c.get('user'),c.req.param('eventId')!,c.req.param('reviewId')!,await readJson(c.req.raw,5000))));
 app.post(path+'/:reviewId/publish',async c=>{const value=await readJson(c.req.raw,10000) as {input?:{reviewId?:string}};if(value?.input?.reviewId!==c.req.param('reviewId')!)fail('This command belongs to another publication review.',403);return c.json(await publishReviewedRound(c.env,c.get('user'),c.req.param('eventId')!,value));});
}
