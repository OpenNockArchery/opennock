import {HTTPException} from 'hono/http-exception';
import {canonicalOrderJSON} from '../domain/shooting-order';
import {scoreDecisionSchema,submissionInputSchema,type ScoreDecision} from '../domain/submission-review';
import {roundIdOf,scoreRecordKey,type ScoreEnd,type ScoreOperation} from '../domain/types';
import {operation} from './validation';
import type {Bundle} from './portability';

type Row=Bundle['journal'][number];
type Audit=Bundle['audit'][number];
type Op=Bundle['operations'][number];
function fail():never{throw new HTTPException(400,{message:'A score review decision does not match the submitted edits, score history or audit.'});}
function parse(value:string|null):any{try{return value===null?null:JSON.parse(value);}catch{return fail();}}
const same=(a:unknown,b:unknown)=>canonicalOrderJSON(a??null)===canonicalOrderJSON(b??null);
const kinds=['submission-accepted','submission-dismissed'];
function group<T extends {mutation_id?:string}>(items:readonly T[]){
 const result=new Map<string,T[]>();
 for(const item of items)if(item.mutation_id){const rows=result.get(item.mutation_id);if(rows)rows.push(item);else result.set(item.mutation_id,[item]);}
 return result;
}

/** Replay each decision against the edits and the score it was compared with.
 * Returns mutations that replaced a score by accepting a kept edit. */
export function validateScoreDecisions(bundle:Pick<Bundle,'journal'|'audit'|'operations'>):ReadonlySet<string>{
 const accepted=new Set<string>(),decided=new Map<string,ScoreDecision>(),mutations=new Map<string,ScoreDecision>();
 for(const row of bundle.journal){
  if(row.collection!=='scoreDecisions')continue;
  // A decision is final. Nothing may revise, delete or reuse it.
  const parsed=scoreDecisionSchema.safeParse(parse(row.body));
  if(!parsed.success||row.deleted||row.version!==1||parsed.data.id!==row.entity_id||mutations.has(row.mutation_id))fail();
  for(const id of parsed.data.operationIds){if(decided.has(id))fail();decided.set(id,parsed.data);}
  mutations.set(row.mutation_id,parsed.data);
  if(parsed.data.outcome==='accepted')accepted.add(row.mutation_id);
 }
 const commands=new Set([...mutations.values()].map(item=>item.commandId));
 for(const audit of bundle.audit)if(kinds.includes(audit.kind)&&(!audit.mutation_id||!mutations.has(audit.mutation_id)))fail();
 for(const op of bundle.operations)if(parse(op.body)?.kind==='submission-accept'&&!commands.has(op.id))fail();
 for(const row of bundle.journal)if(row.collection==='_commits'&&kinds.includes(parse(row.body)?.kind)&&!mutations.has(row.mutation_id))fail();
 if(!mutations.size)return accepted;

 const audits=group<Audit>(bundle.audit),operations=group<Op>(bundle.operations),byId=new Map(bundle.operations.map(op=>[op.id,op]));
 const blocks=new Map<string,Row[]>(),arrived=new Map<string,number>();
 for(const row of bundle.journal){
  if(!arrived.has(row.mutation_id))arrived.set(row.mutation_id,row.seq);
  if(mutations.has(row.mutation_id))blocks.set(row.mutation_id,[...(blocks.get(row.mutation_id)??[]),row]);
 }
 const heads=new Map<string,Row>(),checked=new Set<string>();
 for(const row of bundle.journal){
  const decision=mutations.get(row.mutation_id);
  if(decision&&!checked.has(row.mutation_id)){checked.add(row.mutation_id);check(decision,blocks.get(row.mutation_id)!,row.seq);}
  if(row.collection==='scores')heads.set(row.entity_id,row);
 }
 return accepted;

 function check(item:ScoreDecision,block:Row[],seq:number){
  const mutation=block[0].mutation_id,records=audits.get(mutation)??[],audit=records[0],scores=block.filter(row=>row.collection==='scores'),ops=operations.get(mutation)??[];
  if(records.length!==1||audit.kind!=='submission-'+item.outcome||audit.actor_id!==item.actorId||audit.entry_id!==item.entryId||audit.reason!==item.reason)fail();
  const commits=block.filter(row=>row.collection==='_commits').map(row=>({id:row.entity_id,body:parse(row.body)}));
  const command=commits.find(row=>row.id===item.commandId)?.body?.eventOperation?.submitted,input=submissionInputSchema.safeParse(command?.input);
  if(commits.some(row=>row.body?.actorId!==item.actorId||row.body?.kind!==audit.kind)||command?.commandId!==item.commandId||command.eventId!==item.eventId||!input.success||
   input.data.submissionId!==item.id||input.data.outcome!==item.outcome||input.data.reason!==item.reason||
   !same([...input.data.current].sort((a,b)=>a.scoreId.localeCompare(b.scoreId)),[...item.current].sort((a,b)=>a.scoreId.localeCompare(b.scoreId))))fail();
  const edits=item.operationIds.map(id=>{
   const op=byId.get(id),parsed=op&&operation.safeParse(parse(op.body));
   if(!op||!parsed?.success||op.status!=='rejected'||op.actor_id!==item.submittedBy||op.entry_id!==item.entryId||parsed.data.id!==id||
    op.mutation_id!==undefined&&!((arrived.get(op.mutation_id)??Infinity)<seq))fail();
   const edit=parsed.data as ScoreOperation;
   if(edit.eventId!==item.eventId||roundIdOf(edit)!==item.roundId||edit.entryId!==item.entryId||edit.keeperId!==item.keeperId||edit.slot!==item.slot||edit.end!==item.end)fail();
   return edit;
  });
  if(edits.some((edit,index)=>index>0&&(edit.predecessorId!==edits[index-1].id||edit.baseRevision!==edits[index-1].baseRevision+1)))fail();
  for(const seen of item.current){
   const head=heads.get(seen.scoreId),score=head&&parse(head.body) as ScoreEnd;
   if(!head||head.deleted||head.version!==seen.version||score!.revision!==seen.revision||score!.entryId!==item.entryId||score!.end!==item.end||score!.slot!==item.slot||roundIdOf(score!)!==item.roundId)fail();
  }
  if(item.outcome==='dismissed'){
   if(scores.length||ops.length||!same(parse(audit.after_json),{submissionId:item.id,operationIds:item.operationIds}))fail();
   return;
  }
  const edit=edits.at(-1)!,row=scores[0],op=ops[0];if(scores.length!==1||ops.length!==1||row.deleted)fail();
  const score=parse(row.body) as ScoreEnd,head=heads.get(row.entity_id),before=head&&!head.deleted?parse(head.body) as ScoreEnd:null,body=parse(op.body),receipt=parse(op.receipt);
  // The accepted score is exactly the scorer's last edit, still in their name.
  if(row.entity_id!==scoreRecordKey(edit)||item.score!.id!==row.entity_id||item.score!.revision!==score.revision||score.revision!==(before?.revision??0)+1||row.version!==(head?.version??0)+1||
   item.current.length!==(before?1:0)||before&&item.current[0].scoreId!==before.id||
   score.actorId!==item.submittedBy||score.keeperId!==edit.keeperId||score.slot!==edit.slot||score.end!==edit.end||score.entryId!==edit.entryId||score.eventId!==edit.eventId||roundIdOf(score)!==roundIdOf(edit)||
   score.source!==edit.source||score.evidenceId!==edit.evidenceId||score.evidencePage!==edit.evidencePage||score.laneVisitId!==edit.laneVisitId||score.clientAt!==edit.clientAt||score.receivedAt!==item.at||score.lastOperationId!==item.commandId||
   !same(score.marks,edit.marks)||score.orderKnown!==edit.orderKnown||score.outOfOrder!==edit.outOfOrder||score.writtenTotal!==edit.writtenTotal||score.conflict||score.paperCheck||
   !same(parse(audit.before_json),before)||!same(parse(audit.after_json),score))fail();
  if(op.id!==item.commandId||op.status!=='received'||op.actor_id!==item.actorId||op.entry_id!==item.entryId||op.received_at!==item.at||body?.kind!=='submission-accept'||
   body.submissionId!==item.id||body.reason!==item.reason||!same(body.marks,score.marks)||body.baseRevision!==(before?.revision??0)||body.predecessorId!==(before?.lastOperationId??null)||
   receipt?.operationId!==op.id||receipt.status!=='received'||receipt.revision!==score.revision||receipt.receivedAt!==op.received_at)fail();
 }
}
