import {HTTPException} from 'hono/http-exception';
import type {Preset,Round,ScoreEnd,WrittenTotalRuling,Evidence} from '../domain/types';
import {roundIdOf} from '../domain/types';
import {cardOrderMatches,cardSequence,restoredPageVersions,verifiedCardOrder} from '../domain/paper-order';
import {writtenTotalRulingApplies} from '../domain/paper-totals';
import {canonicalPublicationJSON} from '../domain/publications';
type Journal={version?:number;collection:string;entity_id:string;mutation_id:string;body:string;deleted:number};
type Audit={mutation_id?:string;kind:string;actor_id:string;at:string;entry_id:string|null;before_json:string|null;after_json:string|null;reason:string|null};
type Operation={id:string;mutation_id?:string;body:string;receipt:string;status:string;entry_id:string;actor_id:string;received_at:string};
const same=(a:unknown,b:unknown)=>canonicalPublicationJSON(a)===canonicalPublicationJSON(b);
function fail():never{throw new HTTPException(400,{message:'A total decision is missing its original correction, evidence or audit history.'});}
function json(text:string|null){try{return text===null?null:JSON.parse(text);}catch{return fail();}}

/** A checksum is not evidence that a score was formally reviewed. Require the
 * original correction and audit in the same preserved mutation as a new ruling.
 * Subsequent score versions may retain it, including when its binding is stale. */
export function validatePaperTotalHistory(journal:readonly Journal[],audit:readonly Audit[],operations:readonly Operation[],presets:readonly Preset[],rounds:ReadonlyMap<string,Round>,sourceChanges:ReadonlySet<string>=new Set()){
 const scores=new Map<string,ScoreEnd>(),evidence=new Map<string,Evidence>(),rulings=new Map<string,WrittenTotalRuling>();
 const sourceVersions=new Map<string,number>();
 const restores=new Set(journal.filter(row=>row.collection==='_commits'&&json(row.body)?.kind==='site-restored').map(row=>row.mutation_id));
 const operationById=new Map(operations.map(operation=>[operation.id,operation]));
 const auditByMutation=new Map<string,Audit[]>();
 for(const entry of audit){if(!entry.mutation_id)continue;const items=auditByMutation.get(entry.mutation_id)??[];items.push(entry);auditByMutation.set(entry.mutation_id,items);}
 for(const row of journal){
  if(row.collection==='evidence'){
   const item=json(row.body) as Evidence&{objectKey?:string},prior=evidence.get(row.entity_id);
   const version=sourceVersions.get(row.entity_id);
   if(version&&item?.kind==='scorecard'&&row.version!==version+1)fail();
   if(item?.restoredPageVersions&&!same(prior?.restoredPageVersions??null,item.restoredPageVersions)){
    if(row.deleted||!prior||!version||row.version!==version+1||!restores.has(row.mutation_id)||item.kind!=='scorecard'||
     !same(item.restoredPageVersions,restoredPageVersions(prior,version))||
     !same(item,{...prior,objectKey:item.objectKey,restoredPageVersions:item.restoredPageVersions}))fail();
   }
   if(row.version)sourceVersions.set(row.entity_id,row.version);
   if(row.deleted)evidence.delete(row.entity_id);else evidence.set(row.entity_id,item);
   continue;
  }
  if(row.collection!=='scores')continue;
  const score=json(row.body) as ScoreEnd,before=scores.get(row.entity_id),ruling=score.writtenTotalRuling;
  // Card order is independently read from an identified page. A reorder of
  // entered marks may keep that observation. Changed arrow identity cannot.
  const order=score.paperCardOrder;
  if(order){
   if(!cardOrderMatches(score,order)||!before||row.deleted)fail();
   if(!before.paperCardOrder||!same(order,before.paperCardOrder)){
    const source=evidence.get(order.evidenceId);
    if(!source||sourceVersions.get(source.id)!==order.evidenceVersion||!verifiedCardOrder(score,{...source,_version:sourceVersions.get(source.id)}))fail();
    const round=rounds.get(roundIdOf(score)),preset=presets.find(item=>item.id===round?.presetId&&item.version===round?.presetVersion);
    if(!preset||order.marks.length!==preset.arrowsPerEnd||order.scoreRevision!==score.revision||score.revision!==before.revision+1||
     order.actorId!==score.actorId||order.at!==score.receivedAt||before.keeperId!==score.keeperId||before.slot!==score.slot||
     before.entryId!==score.entryId||before.source!==score.source||before.evidenceId!==score.evidenceId||before.evidencePage!==score.evidencePage)fail();
    const operation=operationById.get(score.lastOperationId),command=operation?json(operation.body):null,receipt=operation?json(operation.receipt):null;
    if(!operation||operation.mutation_id!==row.mutation_id||operation.status!=='received'||operation.actor_id!==order.actorId||
     operation.entry_id!==score.entryId||operation.received_at!==order.at||command?.kind!=='correction'||command.scoreId!==score.id||
     command.expectedRevision!==before.revision||command.cardOrder?.evidenceVersion!==order.evidenceVersion||
     !Array.isArray(command.cardOrder?.symbols)||!same(command.cardOrder.symbols,order.marks.map(mark=>mark.symbol))||
     !same(cardSequence(score.marks,command.cardOrder.symbols),order.marks)||!same(command.marks,score.marks)||
     typeof command.reason!=='string'||!command.reason.trim()||receipt?.operationId!==score.lastOperationId||receipt.revision!==score.revision||receipt.status!=='received')fail();
    const audits=auditByMutation.get(row.mutation_id)??[];
    if(audits.filter(item=>item.kind==='score-correction'&&item.actor_id===order.actorId&&item.entry_id===score.entryId&&
      item.reason===command.reason&&same(json(item.before_json),before)&&same(json(item.after_json),score)).length!==1)fail();
   }
  }else if(before?.paperCardOrder&&!row.deleted&&cardOrderMatches(score,before.paperCardOrder))fail();
  if(ruling){
   const prior=rulings.get(ruling.id);
   if(prior){if(!same(prior,ruling)||before?.writtenTotalRuling?.id!==ruling.id)fail();}
   else{
    const round=rounds.get(roundIdOf(score)),preset=presets.find(item=>item.id===round?.presetId&&item.version===round?.presetVersion);
    const original=ruling.source==='digital'?undefined:evidence.get(ruling.evidenceId),page=Array.isArray(original?.pages)?original.pages.find(item=>item.page===ruling.evidencePage):undefined;
    if(row.deleted||!before||!preset||!writtenTotalRulingApplies(score,preset)||ruling.scoreRevision!==score.revision||score.revision!==before.revision+1||score.lastOperationId!==ruling.id||score.actorId!==ruling.actorId||score.receivedAt!==ruling.at||score.writtenTotal!==before.writtenTotal||score.evidenceId!==before.evidenceId||score.evidencePage!==before.evidencePage||score.keeperId!==before.keeperId||score.source!==before.source)fail();
    if(score.source==='paper'&&(!original||original.kind!=='scorecard'||original.eventId!==score.eventId||roundIdOf(original)!==roundIdOf(score)||original.slot!==score.slot||page?.status!=='bound'||page.entryId!==score.entryId))fail();
    const operation=operationById.get(ruling.id),command=operation?json(operation.body):null,receipt=operation?json(operation.receipt):null;
    if(!operation||operation.mutation_id!==row.mutation_id||operation.status!=='received'||operation.actor_id!==ruling.actorId||operation.entry_id!==score.entryId||operation.received_at!==ruling.at||command?.kind!=='correction'||command.writtenTotalAction!=='accept-calculated'||command.scoreId!==score.id||command.expectedRevision!==before.revision||command.reason!==ruling.reason||!same(command.marks,score.marks)||receipt?.operationId!==ruling.id||receipt.revision!==score.revision||receipt.status!=='received')fail();
    const audits=auditByMutation.get(row.mutation_id)??[];
    // Commit time may differ from the command's received time by a few ms;
    // the shared mutation and exact before/after values bind the audit.
    if(audits.filter(item=>item.kind==='score-correction'&&item.actor_id===ruling.actorId&&item.entry_id===score.entryId&&item.reason===ruling.reason&&same(json(item.before_json),before)&&same(json(item.after_json),score)).length!==1)fail();
    rulings.set(ruling.id,ruling);
   }
  }
  // A verified replacement always clears the old page's ruling. An edit
  // retaining the original page still requires an explicit correction.
  if(before?.writtenTotalRuling&&!ruling&&!row.deleted&&!sourceChanges.has(row.mutation_id)){
   const operation=operationById.get(score.lastOperationId),command=operation?json(operation.body):null,receipt=operation?json(operation.receipt):null;
   if(!operation||operation.mutation_id!==row.mutation_id||operation.status!=='received'||operation.entry_id!==score.entryId||operation.received_at!==score.receivedAt||command?.kind!=='correction'||command.writtenTotalAction!=='clear-ruling'||command.scoreId!==score.id||command.expectedRevision!==before.revision||score.revision!==before.revision+1||operation.actor_id!==score.actorId||!same(command.marks,score.marks)||receipt?.operationId!==score.lastOperationId||receipt.revision!==score.revision||receipt.status!=='received')fail();
   if((auditByMutation.get(row.mutation_id)??[]).filter(item=>item.kind==='score-correction'&&item.actor_id===score.actorId&&item.entry_id===score.entryId&&item.reason===command.reason&&same(json(item.before_json),before)&&same(json(item.after_json),score)).length!==1)fail();
  }
  if(row.deleted)scores.delete(row.entity_id);else scores.set(row.entity_id,score);
 }
}
