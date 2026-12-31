import {HTTPException} from 'hono/http-exception';
import {assignmentAt} from '../domain/assignments';
import type {PaperCapture} from '../domain/paper-card';
import {PAPER_CHECK_AUDIT_BYTES} from '../domain/paper-check';
import {paperReopening} from '../domain/paper-source-change';
import {canReassignPaperFile,canReassignPaperScore,paperReassignmentReceipt,paperReassignmentSchema,reassignPaperFile,reassignPaperScore,targetVisitId} from '../domain/paper-reassignment';
import {originalPageMatches} from '../domain/paper-order';
import {canonicalPublicationJSON} from '../domain/publications';
import {roundsForEvent} from '../domain/rounds';
import {assignmentActive,canScoreEntry,oppositeRolesConflict} from '../domain/scoring-assignments';
import {validateMarks} from '../domain/scoring';
import {importOriginError} from '../domain/sorted-import';
import {grantAllows,roundIdOf,scoreRecordKey,type Entry,type Event,type Evidence,type Grant,type LaneVisit,type Preset,type Round,type ScoreEnd} from '../domain/types';
import {operation,schemas} from './validation';
import type {Bundle} from './portability';

type Row=Bundle['journal'][number];
type Audit=Bundle['audit'][number];
type Operation=Bundle['operations'][number];
type Origin=Pick<Bundle,'siteId'|'generation'>;
type Archive=Pick<Bundle,'journal'|'audit'|'operations'>&Origin;
type Block={rows:Row[];audits:Audit[];operations:Operation[];origin:Origin};
export type PaperReassignments={
 transfers:ReadonlySet<string>;
 restarts:ReadonlySet<string>;
};
const kind='paper-reassignment';
const same=(a:unknown,b:unknown)=>canonicalPublicationJSON(a)===canonicalPublicationJSON(b);
function fail():never{throw new HTTPException(400,{message:'A scorecard reassignment does not match the original scan, scores or review history.'});}
function parse(value:string|null){try{return value===null?null:JSON.parse(value);}catch{return fail();}}

// Restore prefixes mutation IDs and relocates rows. The marker and the exact
// order of writes survive, including the source site of a restored command.
function indexBlocks(bundle:Archive,ids:ReadonlySet<string>){
 const blocks=new Map<string,Block>();
 let origin:Origin=bundle;
 for(let i=bundle.journal.length-1;i>=0;i--){
  const row=bundle.journal[i];
  if(row.collection==='_commits'){
   const marker=parse(row.body);
   if(marker?.kind==='site-restored')origin={siteId:marker.sourceSiteId,generation:marker.sourceGeneration};
  }
  if(!ids.has(row.mutation_id))continue;
  const block:Block=blocks.get(row.mutation_id)??{rows:[],audits:[],operations:[],origin};
  block.rows.push(row);
  blocks.set(row.mutation_id,block);
 }
 for(const block of blocks.values())block.rows.reverse();
 for(const audit of bundle.audit)if(audit.mutation_id)blocks.get(audit.mutation_id)?.audits.push(audit);
 for(const op of bundle.operations)if(op.mutation_id)blocks.get(op.mutation_id)?.operations.push(op);
 return blocks;
}

function envelope({rows,audits}:Block,kind:string){
 const marker=rows.at(-1),audit=audits[0];
 if(!marker||audits.length!==1||audit.kind!==kind||!audit.actor_id||!Number.isFinite(Date.parse(audit.at))||
    marker.collection!=='_commits'||marker.version!==1||marker.deleted!==0||
    marker.entity_id!==marker.mutation_id.split(':').at(-1)||
    !same(parse(marker.body),{kind,actorId:audit.actor_id})||
    rows.some((row,i)=>row.at!==audit.at||row.seq!==marker.seq-rows.length+1+i))fail();
 return audit;
}

/** A deleted score must be the exact old head of an attributed whole-card
 * transfer. Include the first later use of each retired key in the proof. */
export function validatePaperReassignments(bundle:Archive):PaperReassignments{
 const transfers=new Set<string>(),restarts=new Set<string>(),retired=new Set<string>();
 for(const row of bundle.journal){
  if(row.collection==='_commits'&&parse(row.body)?.kind===kind){
   if(transfers.has(row.mutation_id))fail();
   transfers.add(row.mutation_id);
  }
  if(row.collection!=='scores')continue;
  if(row.deleted)retired.add(row.entity_id);
  else if(retired.delete(row.entity_id))restarts.add(row.mutation_id);
 }
 for(const audit of bundle.audit)if(audit.kind===kind&&(!audit.mutation_id||!transfers.has(audit.mutation_id)))fail();
 for(const op of bundle.operations)if(parse(op.body)?.kind===kind&&(!op.mutation_id||!transfers.has(op.mutation_id)))fail();
 for(const row of bundle.journal)if(row.collection==='scores'&&row.deleted&&!transfers.has(row.mutation_id))fail();
 if(!transfers.size)return {transfers,restarts};
 const blocks=indexBlocks(bundle,new Set([...transfers,...restarts]));
 const prepared=new Map<string,{at:string;rules:Set<string>}>();
 const signature=(event:Event)=>JSON.stringify([event.presetId,event.presetVersion,event.recordPolicy]);
 const heads=new Map<string,Map<string,{row:Row;value:unknown}>>();
 const head=(collection:string,id:string)=>heads.get(collection)?.get(id)?.row;
 function read<T>(collection:string,id:string):T|undefined{
  const current=heads.get(collection)?.get(id);
  return current&&!current.row.deleted?current.value as T:undefined;
 }
 const active=<T>(collection:string)=>[...(heads.get(collection)?.values()??[])].filter(item=>!item.row.deleted).map(item=>item.value as T);
 function context(file:Evidence){
  const event=read<Event>('events',file.eventId),id=roundIdOf(file);
  if(!event||!schemas.events.safeParse(event).success)fail();
  let round=read<Round>('rounds',id);
  if(!round&&event.id===id){
   const legacy=prepared.get(event.id);
   if(legacy?legacy.rules.size>1:event.status==='draft')fail();
   round=roundsForEvent({},event)[0];
   if(legacy)round.sealedAt=legacy.at;
  }
  const preset=round&&read<Preset>('presets',round.presetId+'@'+round.presetVersion);
  if(!round||round.status==='draft'||round.legacyCaptureAmbiguous||round.eventId!==event.id||
   !preset||!schemas.presets.safeParse(preset).success)fail();
  return {round,event,preset};
 }
 function entry(id:string,eventId:string){
  const item=read<Entry>('entries',id);
  if(!item||item.eventId!==eventId||item.status!=='accepted'||!schemas.entries.safeParse(item).success)fail();
  return item;
 }
 function expectRow(row:Row,collection:string,id:string,value:unknown,deleted=0){
  if(!row||row.collection!==collection||row.entity_id!==id||row.deleted!==deleted||
   row.version!==(head(collection,id)?.version??0)+1||!same(parse(row.body),value))fail();
 }
 const usedFiles=new Set<string>(),linked=new Set<string>(),captures=new Set<string>();
 const fileEntries=new Map<string,Set<string>>(),fileScores=new Map<string,Set<string>>();
 const reservations=new Map<string,Grant[]>();
 const scoreVersions=new Map<string,ScoreEnd[]>(),usedIds=new Set<string>();
 const destinations=new Map<string,string>();
 const slotKey=(s:ScoreEnd)=>JSON.stringify([s.eventId,roundIdOf(s),s.entryId,s.slot,s.end]);
 const seenOperations=new Set<string>();
 for(const op of bundle.operations){
  if(seenOperations.has(op.id))fail();
  seenOperations.add(op.id);
 }
 function transfer(block:Block){
  const {rows,operations,origin}=block,audit=envelope(block,kind);
  if(operations.length!==1||!audit.before_json||!audit.after_json||
     new TextEncoder().encode('['+audit.before_json+','+audit.after_json+']').byteLength>PAPER_CHECK_AUDIT_BYTES)fail();
  const op=operations[0],after=parse(audit.after_json),input=paperReassignmentSchema.safeParse(after?.request);
  if(!input.success)fail();
  const request=input.data,{id,actorId,evidenceId,evidenceVersion,fromEntryId,toEntryId}=request;
  const before={evidenceId,entryId:fromEntryId,version:evidenceVersion,scores:request.scores.map(({id,revision})=>({id,revision}))};
  if(!same(after,{request})||!same(parse(audit.before_json),before)||request.siteId!==origin.siteId||
    request.generation!==origin.generation||actorId!==audit.actor_id||request.reason!==audit.reason||
    audit.entry_id!==toEntryId||op.id!==id||op.entry_id!==toEntryId||op.status!=='received'||
    op.received_at!==audit.at||op.actor_id!==actorId||!same(parse(op.body),{kind,...request}))fail();
  const file=read<Evidence>('evidence',evidenceId);
  const requested=new Set(request.scores.map(ref=>ref.id));
  if(!file||!canReassignPaperFile(file,fromEntryId)||head('evidence',evidenceId)?.version!==evidenceVersion||
    usedFiles.has(evidenceId)||linked.has(evidenceId)||captures.has(file.hash)||
    [...(fileEntries.get(evidenceId)??[])].some(entryId=>entryId!==fromEntryId)||
    [...(fileScores.get(evidenceId)??[])].some(scoreId=>!requested.has(scoreId))||
    active<Evidence>('evidence').some(other=>other.id!==file.id&&(file.hash===other.hash||file.hash===other.extract?.originalHash)))fail();
  const {event,round,preset}=context(file),time=Date.parse(audit.at);
  const from=entry(fromEntryId,event.id),to=entry(toEntryId,event.id);
  if(from.archerId===to.archerId||paperReopening(event,round)!==request.reopen)fail();
  const visits=active<LaneVisit>('laneVisits'),current=active<ScoreEnd>('scores');
  const sameRound=(s:Grant|ScoreEnd)=>s.eventId===event.id&&roundIdOf(s)===round.id;
  const grants=active<Grant>('grants').filter(g=>sameRound(g)&&grantAllows(g,'score')&&assignmentActive(g,time));
  if(grants.some(g=>g.userId===actorId))fail();
  const source=current.filter(s=>s.evidenceId===file.id).sort((a,b)=>a.end-b.end);
  if(source.length!==request.scores.length)fail();
  // Keep the original keeper reserved even after cancellation. Private
  // account links and sessions are never exported or reactivated on restore.
  const first=source[0],ends=new Set(source.map(score=>score.end));
  const target=current.filter(s=>sameRound(s)&&s.entryId===to.id);
  const assigned=grants.filter(g=>g.entryIds.includes(to.id));
  if(first.keeperId===to.archerId||reservations.get(first.keeperId)?.some(g=>sameRound(g)&&g.slot!==first.slot&&g.entryIds.includes(to.id))||
    assigned.some(g=>g.slot===first.slot&&(g.keeperId!==first.keeperId||g.mode!=='paper'))||
    target.some(other=>other.slot===first.slot&&ends.has(other.end)))fail();
  const opposite=[...assigned.filter(g=>g.slot!==first.slot),
   ...target.filter(s=>s.slot!==first.slot).map(s=>({userId:s.actorId,keeperId:s.keeperId,mode:s.source}))];
  let index=0;
  const moved=source.map((score,i)=>{
   const ref=request.scores[i],history=scoreVersions.get(score.id);
   if(!canReassignPaperScore(score,file)||!history||ref.id!==score.id||ref.revision!==score.revision||
     score.entryId!==from.id||score.keeperId!==source[0].keeperId||score.end>preset.ends||i&&source[i-1].end>=score.end||
     !validateMarks(score.marks,preset).valid||new Set(score.marks.map(mark=>mark.id)).size!==score.marks.length||
     targetVisitId(visits,score,to.id)!==ref.laneVisitId||usedIds.has(score.id)||
     history.some(old=>old.conflict||old.contextReview||old.sortedImport||old.orderDeclaration||old.writtenTotalRuling||
      old.paperCardOrder||old.evidencePage!==score.evidencePage||!originalPageMatches(old,file)))fail();
   const {retired,moved}=reassignPaperScore(score,request);
   if(head('scores',moved.id)||opposite.some(other=>oppositeRolesConflict(
    {userId:score.actorId,keeperId:score.keeperId,mode:'paper'},other)))fail();
   expectRow(rows[index++],'scores',score.id,retired,1);
   return moved;
  });
  expectRow(rows[index++],'evidence',file.id,reassignPaperFile(file,request));
  for(const score of moved){
   expectRow(rows[index++],'scores',score.id,score);
   usedIds.add(score.id);
   destinations.set(slotKey(score),score.id);
  }
  usedFiles.add(file.id);
  if(!same(parse(op.receipt),paperReassignmentReceipt(request,source.map(s=>s.end))))fail();
  if(round.status==='closed'||round.publication)expectRow(rows[index++],'rounds',round.id,{...round,status:'open',publication:undefined,closedAt:undefined});
  if(event.status==='published'||event.status==='closed')expectRow(rows[index++],'events',event.id,{...event,status:'review',publication:undefined});
  if(index!==rows.length-1)fail();
 }
 // The old key is reserved, not empty. Its first new entry must be a fresh
 // transcription on a different scan with the exact retirement predecessor.
 function restart(block:Block){
  const {rows,operations,origin}=block,audit=envelope(block,'score-marks');
  if(operations.length!==1||audit.reason!==null)fail();
  const op=operations[0],raw=parse(op.body),input=operation.safeParse(raw);
  if(!input.success)fail();
  const command=input.data,id=scoreRecordKey(command),prior=head('scores',id);
  if(!same(raw,command)||!prior?.deleted||!transfers.has(prior.mutation_id)||command.source!=='paper'||
   command.kind!=='marks'||!command.evidenceId||!command.evidencePage||command.orderDeclaration||
   command.siteId!==origin.siteId||command.generation!==origin.generation||op.id!==command.id||
   op.status!=='received'||op.entry_id!==command.entryId||audit.entry_id!==op.entry_id||op.actor_id!==audit.actor_id)fail();
  const old=parse(prior.body) as ScoreEnd,original=old.evidenceId&&read<Evidence>('evidence',old.evidenceId);
  const file=read<Evidence>('evidence',command.evidenceId);
  if(!original||!file||file.withdrawal||!originalPageMatches(command,file)||file.id===original.id||
    (file.extract?.originalHash??file.hash)===(original.extract?.originalHash??original.hash)||
    !same(parse(audit.before_json),old)||command.baseRevision!==old.revision||command.predecessorId!==old.lastOperationId||
    command.eventId!==old.eventId||roundIdOf(command)!==roundIdOf(old)||command.entryId!==old.entryId||
    command.keeperId!==old.keeperId||command.slot!==old.slot||command.end!==old.end)fail();
  const {round,event,preset}=context(file),grant=read<Grant>('grants',command.grantId);
  entry(command.entryId,event.id);
  const policyDeclarationId=command.policyDeclarationId??grant?.policyDeclarationId;
  const policy=round.policyDeclarations.find(p=>p.id===(policyDeclarationId??event.id+':initial'));
  if(round.status==='closed'||event.status==='published'||event.status==='closed'||!grant||!schemas.grants.safeParse(grant).success||
   grant.mode!=='paper'||grant.eventId!==event.id||roundIdOf(grant)!==round.id||grant.userId!==op.actor_id||
   grant.keeperId!==command.keeperId||grant.slot!==command.slot||!policy||policy.policy==='single'&&command.slot==='B'||
   (command.policyDeclarationId||round.id!==event.id)&&grant.policyDeclarationId!==command.policyDeclarationId||
   !canScoreEntry(grant,command.entryId,active<Grant>('grants'),Date.parse(op.received_at))||
   command.end>preset.ends||new Set(command.marks.map(m=>m.id)).size!==command.marks.length||
   !validateMarks(command.marks,preset).valid||importOriginError(undefined,{...command,baseRevision:0,predecessorId:null},preset))fail();
  let contextReview:ScoreEnd['contextReview'];
  if(command.laneVisitId){
   const laneVisits=active<LaneVisit>('laneVisits').filter(v=>v.eventId===event.id&&roundIdOf(v)===round.id&&v.entryId===command.entryId);
   if(!laneVisits.some(v=>v.id===command.laneVisitId))fail();
   const expected=assignmentAt({laneVisits},command);
   if(expected.status!=='resolved')contextReview={expectedVisitId:null,reason:expected.reason};
   else if(expected.visit.id!==command.laneVisitId)contextReview={expectedVisitId:expected.visit.id,reason:'The captured assignment differs from the effective end assignment.'};
  }
  const score:ScoreEnd={id,eventId:event.id,entryId:command.entryId,roundId:command.roundId,policyDeclarationId,
   keeperName:grant.keeperName,keeperId:grant.keeperId,slot:command.slot,end:command.end,lastOperationId:op.id,
   revision:old.revision+1,clientAt:command.clientAt,receivedAt:op.received_at,actorId:op.actor_id,source:'paper',
   evidenceId:file.id,evidencePage:command.evidencePage,marks:command.marks,writtenTotal:command.writtenTotal,
   sortedImport:command.sortedImport,orderKnown:command.orderKnown,outOfOrder:command.outOfOrder,laneVisitId:command.laneVisitId,contextReview};
  const receipt={operationId:op.id,status:'received',receivedAt:op.received_at,revision:score.revision,
   reason:contextReview?'Marks received durably; their original assignment needs official review.':undefined};
  if(!same(parse(audit.after_json),score)||!same(parse(op.receipt),receipt))fail();
  if(round.sealedAt&&read<Round>('rounds',round.id)){
   if(rows.length!==2)fail();
  }else{
   const sealedAt=parse(rows[0].body)?.sealedAt;
   if(rows.length!==3||!Number.isFinite(Date.parse(sealedAt))||round.sealedAt&&sealedAt!==round.sealedAt)fail();
   expectRow(rows[0],'rounds',round.id,{...round,sealedAt});
  }
  expectRow(rows[rows.length-2],'scores',id,score);
 }
 for(const row of bundle.journal){
  const block=blocks.get(row.mutation_id);
  if(block?.rows[0]===row){
   if(transfers.has(row.mutation_id))transfer(block);
   else restart(block);
  }
  if(!['scores','events','rounds','presets','entries','grants','laneVisits','evidence','paperCaptures'].includes(row.collection))continue;
  const value=parse(row.body);
  if(row.collection==='grants'){
   const grant=value as Grant;
   if(!schemas.grants.safeParse(grant).success)fail();
   if(grantAllows(grant,'score')){
    const list=reservations.get(grant.keeperId)??[];
    list.push(grant);reservations.set(grant.keeperId,list);
   }
   if(!prepared.has(grant.eventId)&&grantAllows(grant,'score')){
    const prior=read<Event>('events',grant.eventId);
    prepared.set(grant.eventId,{at:row.at,rules:new Set(prior?[signature(prior)]:[])});
   }
  }
  if(row.collection==='events')prepared.get(row.entity_id)?.rules.add(signature(value));
  if(row.collection==='evidence'){
   const file=value as Evidence;
   if(file.extract)linked.add(file.extract.originalId);
   const claims=fileEntries.get(file.id)??new Set<string>();
   if(file.entryId!==null)claims.add(file.entryId);
   for(const page of file.pages){
    if(page.entryId!==undefined)claims.add(page.entryId);
    if(page.areas)linked.add(file.id);
    if(page.linkedPage){linked.add(file.id);linked.add(page.linkedPage.evidenceId);}
   }
   fileEntries.set(file.id,claims);
  }
  if(row.collection==='paperCaptures'){
   const capture=value as PaperCapture;
   if(!Array.isArray(capture.parts))fail();
   for(const part of capture.parts){if(!part)fail();linked.add(part.originalId);captures.add(part.originalHash);}
  }
  if(row.collection==='scores'){
   if(row.deleted)scoreVersions.delete(row.entity_id);
   else{
    const versions=scoreVersions.get(row.entity_id)??[];
    const score=value as ScoreEnd;
    const destination=destinations.get(slotKey(score));
    if(destination&&destination!==score.id)fail();
    if(score.evidenceId){
     const ids=fileScores.get(score.evidenceId)??new Set<string>();
     ids.add(score.id);fileScores.set(score.evidenceId,ids);
    }
    versions.push(score);scoreVersions.set(row.entity_id,versions);
   }
  }
  const group=heads.get(row.collection)??new Map<string,{row:Row;value:unknown}>();
  group.set(row.entity_id,{row,value});heads.set(row.collection,group);
 }
 return {transfers,restarts};
}
