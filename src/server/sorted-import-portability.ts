import {HTTPException} from 'hono/http-exception';
import type {Entry,Event,Evidence,Grant,Preset,Round,ScoreEnd,ScoreOperation} from '../domain/types';
import {roundIdOf,scoreRecordKey} from '../domain/types';
import {roundsForEvent} from '../domain/rounds';
import {originalPageMatches} from '../domain/paper-order';
import {validateMarks} from '../domain/scoring';
import {scoreEditError} from '../domain/score-edit';
import {canScoreEntry} from '../domain/scoring-assignments';
import {importOriginError} from '../domain/sorted-import';
import {canonicalPublicationJSON} from '../domain/publications';
import {operation,schemas} from './validation';
import type {Bundle} from './portability';

type Row=Bundle['journal'][number];
type Op=Bundle['operations'][number];
type Audit=Bundle['audit'][number];
const same=(a:unknown,b:unknown)=>canonicalPublicationJSON(a)===canonicalPublicationJSON(b);
function fail():never{throw new HTTPException(400,{message:'A sorted paper import does not match its original page, assignment or score history.'});}
function parse(value:string|null){try{return value===null?null:JSON.parse(value);}catch{return fail();}}
function group<T extends {mutation_id?:string}>(rows:readonly T[]){
 const map=new Map<string,T[]>();
 for(const row of rows)if(row.mutation_id){
  const list=map.get(row.mutation_id);if(list)list.push(row);else map.set(row.mutation_id,[row]);
 }
 return map;
}
function sameSource(score:ScoreEnd,record:ScoreEnd|ScoreOperation){
 return score.id===scoreRecordKey(record)&&record.eventId===score.eventId&&roundIdOf(record)===roundIdOf(score)&&
  record.entryId===score.entryId&&record.end===score.end&&record.keeperId===score.keeperId&&record.slot===score.slot&&
  record.source==='paper'&&record.evidenceId===score.evidenceId&&record.evidencePage===score.evidencePage;
}
function unknownOrder(value:Pick<ScoreEnd,'orderKnown'|'outOfOrder'|'orderDeclaration'>){
 return value.orderKnown===false&&value.outOfOrder===false&&value.orderDeclaration===undefined;
}
type Origin=Pick<Bundle,'siteId'|'generation'>;
function captureSites(bundle:Pick<Bundle,'journal'>&Origin,ids:Set<string>){
 // A restore appends its marker after the copied history. Walk backwards so
 // edits on a new site can be checked alongside the old site's original import.
 const sites=new Map<Row,Origin>();
 let origin:Origin=bundle;
 for(let i=bundle.journal.length-1;i>=0;i--){
  const row=bundle.journal[i];
  if(row.collection==='_commits'){
   const marker=parse(row.body);
   if(marker?.kind==='site-restored')origin={siteId:marker.sourceSiteId,generation:marker.sourceGeneration};
  }else if(row.collection==='scores'&&ids.has(row.entity_id))sites.set(row,origin);
 }
 return sites;
}

/** Use the original accepted command as the source of provenance. Corrections
 * may change the values, and an independent review may document the order on
 * the paper card. Neither can turn the import into an observed arrow sequence. */
export function validateSortedImportHistory(bundle:Pick<Bundle,'journal'|'audit'|'operations'>&Origin,history:readonly Pick<ScoreEnd,'id'|'sortedImport'>[],sourceChanges:ReadonlySet<string>=new Set(),restarts:ReadonlySet<string>=new Set()){
 const ids=new Set(history.filter(score=>score.sortedImport).map(score=>score.id));
 const pending=new Set<Op>(),trail=new Set<Audit>();
 for(const op of bundle.operations){
  // Rejected submissions are retained as submitted. They have no score head.
  if(op.status!=='received'&&op.status!=='conflict')continue;
  const command=parse(op.body);
  if(command?.sortedImport!==undefined){
   if(command.sortedImport!==true||!op.mutation_id||command.kind==='correction')fail();
   ids.add(scoreRecordKey(command));pending.add(op);
  }
 }
 for(const item of bundle.audit){
  if(typeof item.kind!=='string'||!item.kind.startsWith('score-')||item.kind==='score-quarantined')continue;
  for(const snapshot of [parse(item.before_json),item.kind==='score-conflict'?null:parse(item.after_json)]){
   if(snapshot?.sortedImport===undefined)continue;
   if(snapshot.sortedImport!==true||!item.mutation_id)fail();
   ids.add(snapshot.id);trail.add(item);
  }
 }
 if(!ids.size)return;
 const operations=group(bundle.operations),audits=group(bundle.audit),sites=captureSites(bundle,ids);
 const markers=group(bundle.journal.filter(row=>row.collection==='_commits'));
 // A new card may start with a sorted import after a misfiled card has
 // moved away. Its first command uses the exact retired revision as its
 // predecessor. That command and its audit were checked together on replay.
 const starts=new Map<string,Row>();
 for(const row of bundle.journal){
  if(row.collection!=='scores'||!restarts.has(row.mutation_id)||!parse(row.body).sortedImport)continue;
  if(starts.has(row.entity_id))fail();
  starts.set(row.entity_id,row);
  for(const op of operations.get(row.mutation_id)??[])pending.delete(op);
  for(const audit of audits.get(row.mutation_id)??[])trail.delete(audit);
 }
 const heads=new Map<string,Row>(),grants=new Map<string,Grant>();
 function read<T>(collection:string,id:string):T|undefined{
  const row=heads.get(collection+'\0'+id);return row?parse(row.body) as T:undefined;
 }
 for(const row of bundle.journal){
  const key=row.collection+'\0'+row.entity_id;
  if(row.collection==='grants'){
   if(row.deleted)grants.delete(row.entity_id);
   else{
    const parsed=schemas.grants.safeParse(parse(row.body));if(!parsed.success)fail();
    grants.set(row.entity_id,parsed.data);
   }
  }
  const start=starts.get(row.entity_id);
  if(row.collection==='scores'&&start&&row.seq<start.seq&&parse(row.body).sortedImport)fail();
  if(row.collection==='scores'&&ids.has(row.entity_id)&&(!start||row.seq>start.seq)){
   const score=parse(row.body) as ScoreEnd,prior=heads.get(key),before=read<ScoreEnd>('scores',row.entity_id);
   if(row.deleted||row.version!==(prior?.version??0)+1||!score.sortedImport||!unknownOrder(score)||
    score.source!=='paper'||score.id!==scoreRecordKey(score)||prior?.mutation_id===row.mutation_id||
    !score.evidenceId||!score.evidencePage||before&&!sourceChanges.has(row.mutation_id)&&!sameSource(score,before))fail();
   // Check and scan changes have their own verified audit arrays and no
   // score operation. They cannot change marks or restore an entered order.
   if(!score.paperCheck&&!sourceChanges.has(row.mutation_id)){
    const ops=operations.get(row.mutation_id),records=audits.get(row.mutation_id);
    if(ops?.length!==1||records?.length!==1)fail();
    const op=ops[0],audit=records[0],command=parse(op.body),receipt=parse(op.receipt);
    const commits=markers.get(row.mutation_id)??[],marker=commits.at(-1);
    if(!marker||marker.seq<=row.seq||marker.at!==row.at||audit.at!==row.at||
     !same(parse(marker.body),{actorId:op.actor_id,kind:audit.kind})||audit.actor_id!==op.actor_id||
     op.entry_id!==score.entryId||audit.entry_id!==score.entryId||!same(parse(audit.before_json),before??null)||
     receipt?.operationId!==op.id||receipt.status!==op.status||receipt.receivedAt!==op.received_at)fail();
    const conflict=op.status==='conflict';
    if(conflict){
     if(!before||command?.kind==='correction'||audit.kind!=='score-conflict'||receipt.conflictingRevision!==before.revision||
      !same(parse(audit.after_json),command)||!same(score,{...before,paperCheck:undefined,conflict:true}))fail();
    }else if(op.status!=='received'||audit.kind!=='score-'+command?.kind||!same(parse(audit.after_json),score)||
     score.conflict||score.revision!==(before?.revision??0)+1||score.revision!==receipt.revision||
     score.lastOperationId!==op.id||op.id===before?.lastOperationId||score.actorId!==op.actor_id||score.receivedAt!==op.received_at||
     !Array.isArray(command?.marks)||!same(score.marks,command.marks))fail();
    const event=read<Event>('events',score.eventId),id=roundIdOf(score);
    const round=read<Round>('rounds',id)??(id===event?.id?roundsForEvent({},event)[0]:undefined);
    const preset=round&&read<Preset>('presets',round.presetId+'@'+round.presetVersion);
    if(!event||!round||round.eventId!==event.id||!preset||!schemas.presets.safeParse(preset).success||
     score.end>preset.ends||!validateMarks(score.marks,preset).valid)fail();
    if(command.kind==='correction'){
     if(!before||command.scoreId!==score.id||command.expectedRevision!==before.revision||
      command.conflictVersion!==(before.conflict?prior!.version:undefined)||!unknownOrder(command)||
      !audit.reason?.trim()||command.reason!==audit.reason||command.operationId!==undefined&&command.operationId!==op.id)fail();
     for(const extra of commits.slice(0,-1)){
      const eventOp=parse(extra.body)?.eventOperation,result=eventOp?.result,input=eventOp?.submitted?.input;
      if(eventOp?.submitted?.commandId!==op.id||!input||input.scoreId!==score.id||!unknownOrder(input)||
       result?.sortedImport!==true||result.id!==score.id||result.revision!==score.revision||!unknownOrder(result)||
       !Array.isArray(result.marks)||!same(result.marks,score.marks))fail();
     }
    }else{
     const parsed=operation.safeParse(command);if(!parsed.success)fail();
     const input:ScoreOperation=parsed.data;
     const grant=grants.get(input.grantId),entry=read<Entry>('entries',score.entryId),origin=sites.get(row);
     const declarationId=input.policyDeclarationId??grant?.policyDeclarationId;
     const declaration=round.policyDeclarations.find(item=>item.id===(declarationId??event.id+':initial'));
     // Restore changes object keys and revokes imported assignments. Look at
     // the page and grant as of this mutation, never the destination's heads.
     if(!same(input,command)||!input.sortedImport||input.id!==op.id||!sameSource(score,input)||importOriginError(before,input,preset)||
      !origin||input.siteId!==origin.siteId||input.generation!==origin.generation||
      !grant||grant.mode!=='paper'||grant.userId!==op.actor_id||grant.keeperId!==score.keeperId||grant.slot!==score.slot||
      !declaration||score.slot==='B'&&declaration.policy==='single'||round.legacyCaptureAmbiguous&&!grant.policyDeclarationId||
      (input.policyDeclarationId||id!==event.id)&&grant.policyDeclarationId!==input.policyDeclarationId||
      grant.eventId!==score.eventId||roundIdOf(grant)!==id||!canScoreEntry(grant,score.entryId,[...grants.values()],Date.parse(op.received_at))||
      !entry||entry.eventId!==event.id||entry.status!=='accepted'||
      !originalPageMatches(score,read<Evidence>('evidence',score.evidenceId)))fail();
     if(!conflict&&(input.baseRevision!==(before?.revision??0)||input.predecessorId!==(before?.lastOperationId??null)||
      scoreEditError(before,input)||score.policyDeclarationId!==declarationId||score.keeperName!==grant.keeperName||score.clientAt!==input.clientAt||
      score.laneVisitId!==input.laneVisitId||score.writtenTotal!==input.writtenTotal))fail();
    }
    if(!trail.delete(audit))fail();
    pending.delete(op);
   }
  }
  if(row.deleted)heads.delete(key);else heads.set(key,row);
 }
 if(pending.size||trail.size)fail();
}
