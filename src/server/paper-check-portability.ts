import {HTTPException} from 'hono/http-exception';
import type {Entry,Event,Evidence,Preset,Round,ScoreEnd,User} from '../domain/types';
import {roundIdOf,scoreRecordKey} from '../domain/types';
import {PAPER_CHECK_AUDIT_BYTES,PAPER_CHECK_MAX_ENDS,paperCheckCurrent} from '../domain/paper-check';
import {originalPageMatches} from '../domain/paper-order';
import {roundPolicy,roundsForEvent} from '../domain/rounds';
import {compareEnds} from '../domain/scoring';
import {canonicalPublicationJSON} from '../domain/publications';
import type {Bundle} from './portability';

type Row=Bundle['journal'][number];
type Audit=Bundle['audit'][number];
type Operation=Bundle['operations'][number];
const same=(a:unknown,b:unknown)=>canonicalPublicationJSON(a)===canonicalPublicationJSON(b);
function fail():never{throw new HTTPException(400,{message:'A paper check does not match its original scores, page or audit history.'});}
function parse(text:string|null){try{return text===null?null:JSON.parse(text);}catch{return fail();}}
function add<T>(index:Map<string,T[]>,key:string,value:T){
 const list=index.get(key);if(list)list.push(value);else index.set(key,[value]);
}
const scoreScope=(score:ScoreEnd)=>JSON.stringify([score.eventId,roundIdOf(score),score.entryId,score.end]);

/** Only a real edit, correction or conflict can clear an attestation. A later
 * edit to the digital record leaves the paper annotation as history. */
function validateEdit(before:ScoreEnd,score:ScoreEnd,audits:Audit[],operations:Operation[]){
 const audit=audits[0],operation=operations[0];
 if(audits.length!==1||operations.length!==1||audit.entry_id!==score.entryId||operation.entry_id!==score.entryId||
  audit.actor_id!==operation.actor_id||!same(parse(audit.before_json),before))fail();
 const command=parse(operation.body),receipt=parse(operation.receipt);
 if(receipt?.operationId!==operation.id||receipt.status!==operation.status)fail();
 if(audit.kind==='score-conflict'){
  if(operation.status!=='conflict'||command?.id!==operation.id||!same(parse(audit.after_json),command)||
   !same(score,{...before,paperCheck:undefined,conflict:true}))fail();
  return;
 }
 if(operation.status!=='received'||operation.id!==score.lastOperationId||operation.id===before.lastOperationId||
  operation.actor_id!==score.actorId||operation.received_at!==score.receivedAt||score.revision!==before.revision+1||
  score.source!==before.source||score.slot!==before.slot||score.keeperId!==before.keeperId||score.evidenceId!==before.evidenceId||
  score.evidencePage!==before.evidencePage||receipt.revision!==score.revision||!same(parse(audit.after_json),score)||
  !Array.isArray(command?.marks)||audit.kind!=='score-'+command.kind||!same(command.marks,score.marks))fail();
 if(command.kind==='correction'){
  if(command.scoreId!==score.id||command.expectedRevision!==before.revision||!audit.reason?.trim()||command.reason!==audit.reason)fail();
 }else if(command.id!==operation.id||command.baseRevision!==before.revision||command.predecessorId!==before.lastOperationId||
  command.source!==before.source||scoreRecordKey(command)!==score.id)fail();
}

const checkKind=(kind:unknown)=>kind==='paper-check'||kind==='paper-card-check';

/** Validate the atomic envelope once. Multi-end review is one ordered journal
 * block for one original page. The digital keeper may change between ends. */
function indexCheckMutation(rows:Row[],trail:Audit[],ops:Operation[],approved:Map<Row,ScoreEnd>){
 const audit=trail[0];
 if(trail.length!==1||ops.length||!checkKind(audit.kind))fail();
 const multi=audit.kind==='paper-card-check',count=rows.length-1,marker=rows[count];
 if(multi?count<2||count>PAPER_CHECK_MAX_ENDS:count!==1)fail();
 if(typeof audit.before_json!=='string'||typeof audit.after_json!=='string')fail();
 // Apply the server's size limit to the exact snapshot bytes the restore would insert.
 if(multi&&new TextEncoder().encode('['+audit.before_json+','+audit.after_json+']').byteLength>PAPER_CHECK_AUDIT_BYTES)fail();
 // Restores prefix mutation IDs and relocate sequence numbers. The original
 // terminal marker and relative positions inside the transaction survive.
 if(marker.collection!=='_commits'||marker.version!==1||marker.deleted||marker.at!==audit.at||
  marker.entity_id!==marker.mutation_id.split(':').at(-1)||
  !same(parse(marker.body),{kind:audit.kind,actorId:audit.actor_id}))fail();
 const before=parse(audit.before_json),after=parse(audit.after_json);
 const prior=multi?before:[before],next=multi?after:[after];
 if(!Array.isArray(prior)||!Array.isArray(next)||prior.length!==count||next.length!==count)fail();
 let page:string|undefined,lastEnd=0;
 for(let i=0;i<count;i++){
  const row=rows[i];
  if(row.collection!=='scores'||row.deleted||row.at!==audit.at||row.seq!==marker.seq-count+i)fail();
  const score=parse(row.body) as ScoreEnd,check=score.paperCheck;
  if(!check||score.entryId!==audit.entry_id||check.actorId!==audit.actor_id||score.end<=lastEnd||
   !same(score,next[i])||!prior[i]||prior[i].id!==score.id)fail();
  const scope=JSON.stringify([score.eventId,roundIdOf(score),score.entryId,score.keeperId,score.slot,score.evidenceId,
   score.evidencePage,check.evidenceVersion,check.at,check.checkerName]);
  if(page!==undefined&&page!==scope)fail();
  page=scope;lastEnd=score.end;
  approved.set(row,prior[i]);
 }
}

/** Replay the heads visible when each check was made. Today's policy,
 * partner revision or relocated evidence version may legitimately differ. */
export function validatePaperCheckHistory(bundle:Pick<Bundle,'journal'|'audit'|'operations'>,sourceChanges:ReadonlySet<string>=new Set(),reassignments:ReadonlySet<string>=new Set()){
 const audits=new Map<string,Audit[]>(),operations=new Map<string,Operation[]>(),mutations=new Map<string,Row[]>();
 const checks=new Set<string>(),pending=new Set<string>(),checkedPartners=new Set<string>();
 for(const audit of bundle.audit){
  if(checkKind(audit.kind)){if(!audit.mutation_id)fail();pending.add(audit.mutation_id);}
  if(audit.mutation_id)add(audits,audit.mutation_id,audit);
 }
 for(const row of bundle.journal){
  add(mutations,row.mutation_id,row);
  if(row.collection==='_commits'&&checkKind(parse(row.body)?.kind))pending.add(row.mutation_id);
  if(row.collection==='scores'&&parse(row.body)?.paperCheck)pending.add(row.mutation_id);
 }
 if(!pending.size)return;
 for(const op of bundle.operations)if(op.mutation_id)add(operations,op.mutation_id,op);
 const approved=new Map<Row,ScoreEnd>();
 for(const id of pending)indexCheckMutation(mutations.get(id)??[],audits.get(id)??[],operations.get(id)??[],approved);
 const heads=new Map<string,Row>(),byEnd=new Map<string,Set<string>>();
 const read=<T>(collection:string,id:string):T|undefined=>{
  const row=heads.get(collection+'\0'+id);return row?parse(row.body) as T:undefined;
 };
 for(const row of bundle.journal){
  const key=row.collection+'\0'+row.entity_id,prior=heads.get(key);
  if(row.collection==='scores'){
   const score=parse(row.body) as ScoreEnd,before=prior?parse(prior.body) as ScoreEnd:undefined;
   if(before)byEnd.get(scoreScope(before))?.delete(score.id);
   const scope=scoreScope(score),pair=byEnd.get(scope)??new Set<string>();
   if(!row.deleted)pair.add(score.id);byEnd.set(scope,pair);
   const check=score.paperCheck;
   // A partner edit must advance the digital revision. An old revision cannot
   // be restored by rewriting the marks to match a historical attestation.
   if(check||before?.paperCheck||checkedPartners.has(score.id)){
    const retired=row.deleted&&reassignments.has(row.mutation_id)&&!check&&before?.source==='paper';
    if(row.deleted&&!retired||!prior||!before||row.version!==prior.version+1||score.id!==scoreRecordKey(score)||scoreScope(before)!==scope)fail();
    const evidence=score.evidenceId&&heads.get('evidence\0'+score.evidenceId);
    if(!check){
     if(!retired&&!sourceChanges.has(row.mutation_id))validateEdit(before,score,audits.get(row.mutation_id)??[],operations.get(row.mutation_id)??[]);
    }
    else{
     const other=read<ScoreEnd>('scores',check.otherId),entry=read<Entry>('entries',score.entryId);
     const event=read<Event>('events',score.eventId),roundId=roundIdOf(score);
     const round=read<Round>('rounds',roundId)??(event&&roundId===event.id?roundsForEvent({},event)[0]:undefined);
     const preset=round&&read<Preset>('presets',round.presetId+'@'+round.presetVersion);
     if(!event||!entry||entry.eventId!==event.id||entry.status!=='accepted'||!round||round.eventId!==event.id||
      round.status==='draft'||round.publication||round.legacyCaptureAmbiguous||roundPolicy(round)!=='double'||!preset||score.end>preset.ends)fail();
     if(!other||other.id!==scoreRecordKey(other)||pair.size!==2||!pair.has(other.id)||!paperCheckCurrent(score,other)||
      paperCheckCurrent(before,other)||compareEnds(score,other,preset).status!=='agreed'||score.revision!==before.revision+1||
      !same(score,{...before,revision:score.revision,paperCheck:check}))fail();
     if(!evidence||evidence.version!==check.evidenceVersion||!originalPageMatches(score,parse(evidence.body) as Evidence))fail();
     const identity=read<User>('identities',check.actorId);
     if((identity&&identity.name!==check.checkerName)||checks.has(check.id)||!approved.has(row)||
      !Number.isFinite(Date.parse(row.at))||Date.parse(check.at)>Date.parse(row.at)||
      Date.parse(check.at)<Math.max(Date.parse(before.receivedAt),Date.parse(other.receivedAt))||
      !same(approved.get(row),before))fail();
     approved.delete(row);checks.add(check.id);checkedPartners.add(other.id);
    }
   }
  }
  if(row.deleted)heads.delete(key);else heads.set(key,row);
 }
 if(approved.size)fail();
}
