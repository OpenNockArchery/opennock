import {HTTPException} from 'hono/http-exception';
import type {PaperCard,PaperCapture} from '../domain/paper-card';
import {PAPER_CHECK_AUDIT_BYTES} from '../domain/paper-check';
import {originalPageMatches} from '../domain/paper-order';
import {changePaperSource,distinctPaperPages,paperChangeLink,paperReopening,paperSourceChangeSchema} from '../domain/paper-source-change';
import {canonicalPublicationJSON} from '../domain/publications';
import {roundsForEvent} from '../domain/rounds';
import {roundIdOf,scoreRecordKey,type Entry,type Event,type Evidence,type Grant,type Preset,type Round,type ScoreEnd} from '../domain/types';
import {schemas} from './validation';
import type {Bundle} from './portability';

type Row=Bundle['journal'][number];
type Audit=Bundle['audit'][number];
type Origin=Pick<Bundle,'siteId'|'generation'>;
const kind='paper-source-change';
const same=(a:unknown,b:unknown)=>canonicalPublicationJSON(a)===canonicalPublicationJSON(b);
function fail():never{throw new HTTPException(400,{message:'A paper score source change does not match the original pages, score history or audit.'});}
function parse(value:string|null){try{return value===null?null:JSON.parse(value);}catch{return fail();}}

/** The only legal page reassignment is a proven scan change. This also catches
 * an archive with both the source-change audit and its commit marker stripped. */
export function validateScoreSources(bundle:Pick<Bundle,'journal'|'operations'>,approved:ReadonlySet<string>,reassignments:ReadonlySet<string>=new Set()){
 const latest=new Map<string,ScoreEnd>(),evidence=new Map<string,Evidence>();
 const commands=new Map(bundle.operations.map(op=>[op.id,op]));
 for(const row of bundle.journal){
  if(row.collection==='evidence')evidence.set(row.entity_id,parse(row.body));
  if(row.collection!=='scores')continue;
  const score=parse(row.body) as ScoreEnd,previous=latest.get(row.entity_id);
  if(row.deleted){
   if(!reassignments.has(row.mutation_id)||!previous||previous.source!=='paper')fail();
   latest.delete(row.entity_id);
   continue;
  }
  if(previous&&!approved.has(row.mutation_id)&&(previous.source!==score.source||previous.evidenceId!==score.evidenceId||
   previous.evidencePage!==score.evidencePage||previous.source==='paper'&&(previous.eventId!==score.eventId||
   roundIdOf(previous)!==roundIdOf(score)||previous.entryId!==score.entryId||previous.keeperId!==score.keeperId||
   previous.slot!==score.slot||previous.end!==score.end)))fail();
  if(score.source==='paper'&&(!score.evidenceId||!originalPageMatches(score,evidence.get(score.evidenceId))))fail();
  // A transfer has one validated operation for the entire original. Every
  // subsequent transcription must still name its own correct entry and scan.
  if(!reassignments.has(row.mutation_id)&&score.lastOperationId!==previous?.lastOperationId){
   const op=commands.get(score.lastOperationId),command=op&&parse(op.body);
   if(command?.kind!=='correction'&&command&&(score.source==='paper'||command.source==='paper')&&
     (command.source!==score.source||command.evidenceId!==score.evidenceId||command.evidencePage!==score.evidencePage||
      command.eventId!==score.eventId||roundIdOf(command)!==roundIdOf(score)||command.entryId!==score.entryId||
      command.slot!==score.slot||command.keeperId!==score.keeperId||command.end!==score.end))fail();
  }
  latest.set(row.entity_id,score);
 }
}

/** Reconstruct the heads immediately before each change. Later replacement
 * scans, page reviews and restore-time storage moves must not rewrite them. */
export function validatePaperSourceChanges(bundle:Pick<Bundle,'journal'|'audit'|'operations'>&Origin):ReadonlySet<string>{
 const origins=new Map<string,Origin>(),audits=new Map<string,Audit>(),blocks=new Map<string,Row[]>();
 let origin:Origin=bundle;
 for(let i=bundle.journal.length-1;i>=0;i--){
  const row=bundle.journal[i];if(row.collection!=='_commits')continue;
  const marker=parse(row.body);
  if(marker?.kind==='site-restored')origin={siteId:marker.sourceSiteId,generation:marker.sourceGeneration};
  if(marker?.kind!==kind)continue;
  if(origins.has(row.mutation_id))fail();
  origins.set(row.mutation_id,origin);blocks.set(row.mutation_id,[]);
 }
 for(const audit of bundle.audit){
  const id=audit.mutation_id;
  if(id&&origins.has(id)){
   if(audit.kind!==kind||audits.has(id))fail();
   audits.set(id,audit);
  }else if(audit.kind===kind)fail();
 }
 if(!blocks.size)return new Set();
 for(const op of bundle.operations)if(op.mutation_id&&origins.has(op.mutation_id))fail();
 for(const row of bundle.journal)blocks.get(row.mutation_id)?.push(row);

 const heads=new Map<string,Row>(),cards=new Map<string,PaperCard>(),captures=new Map<string,PaperCapture>();
 const approved=new Set<string>(),commands=new Set<string>();
 const seenPages=new Set<string>(),legacy=new Map<string,{at:string;signatures:Set<string>}>();
 const signature=(event:Event)=>JSON.stringify([event.presetId,event.presetVersion,event.recordPolicy]);
 const pageKey=(score:ScoreEnd,hash:string,page:number,slot:string)=>
  JSON.stringify([score.eventId,roundIdOf(score),score.entryId,hash,page,slot]);
 const head=(collection:string,id:string)=>heads.get(collection+'\0'+id);
 function read<T>(collection:string,id:string):T|undefined{
  const row=head(collection,id);return row?parse(row.body) as T:undefined;
 }
 function verify(rows:Row[],audit:Audit,site:Origin){
  const marker=rows.at(-1)!;
  if(typeof audit.before_json!=='string'||typeof audit.after_json!=='string'||
   new TextEncoder().encode('['+audit.before_json+','+audit.after_json+']').byteLength>PAPER_CHECK_AUDIT_BYTES)fail();
  if(marker.collection!=='_commits'||marker.version!==1||marker.entity_id!==marker.mutation_id.split(':').at(-1)||
   !same(parse(marker.body),{kind,actorId:audit.actor_id})||!Number.isFinite(Date.parse(audit.at))||
   rows.some((row,i)=>row.deleted!==0||row.at!==audit.at||row.seq!==marker.seq-rows.length+1+i))fail();
  const after=parse(audit.after_json),input=paperSourceChangeSchema.safeParse(after?.request);
  if(!input.success)fail();
  const request=input.data,{from,to}=request;
  if(commands.has(request.id)||request.siteId!==site.siteId||request.generation!==site.generation||
   request.actorId!==audit.actor_id||request.reason!==audit.reason)fail();
  commands.add(request.id);
  const original=read<Evidence>('evidence',from.evidenceId),replacement=read<Evidence>('evidence',to.evidenceId);
  if(!original||!replacement||head('evidence',original.id)?.version!==from.version||head('evidence',replacement.id)?.version!==to.version||
   !distinctPaperPages(original,from.page,replacement,to.page))fail();
  const before=request.scores.map(ref=>{
   const score=read<ScoreEnd>('scores',ref.id);
   if(!score||score.revision!==ref.revision||score.revision>=Number.MAX_SAFE_INTEGER||scoreRecordKey(score)!==ref.id||score.conflict||score.contextReview||
    score.evidencePage!==from.page||!originalPageMatches(score,original))fail();
   return score;
  });
  const first=before[0],entry=read<Entry>('entries',first.entryId),event=read<Event>('events',first.eventId);
  if(!entry||entry.id!==audit.entry_id||entry.status!=='accepted'||!event||entry.eventId!==event.id||
   !schemas.entries.safeParse(entry).success||!schemas.events.safeParse(event).success)fail();
  if(seenPages.has(pageKey(first,replacement.extract?.originalHash??replacement.hash,replacement.extract?.page??to.page,
    first.slot==='A'?'B':'A')))fail();
  const roundId=roundIdOf(first);
  let round=read<Round>('rounds',roundId);
  if(!round&&roundId===event.id){
   const prepared=legacy.get(event.id);
   if(prepared?prepared.signatures.size>1:event.status==='draft')fail();
   round=roundsForEvent({},event)[0];
   if(prepared)round.sealedAt=prepared.at;
  }
  const preset=round&&read<Preset>('presets',round.presetId+'@'+round.presetVersion);
  if(!round||round.eventId!==event.id||round.status==='draft'||round.legacyCaptureAmbiguous||!preset||!schemas.presets.safeParse(preset).success)fail();
  if(request.reopen!==paperReopening(event,round))fail();
  let index=0;
  function expectRow(collection:string,id:string,value:unknown){
   const row=rows[index++];
   if(!row||row.collection!==collection||row.entity_id!==id||row.version!==(head(collection,id)?.version??0)+1||
    !same(parse(row.body),value))fail();
  }
  const scores=before.map((score,i)=>{
   if(score.entryId!==entry.id||score.keeperId!==first.keeperId||score.end>preset.ends||i&&score.end<=before[i-1].end)fail();
   const edited=changePaperSource(score,to);
   if(!originalPageMatches(edited,replacement))fail();
   expectRow('scores',score.id,edited);
   return edited;
  });
  let link;
  try{link=paperChangeLink(first,original,replacement,to.page,cards.values(),captures.values());}catch{fail();}
  if(!same(parse(audit.before_json),before)||!same(after,{request,scores,link}))fail();
  if(round.status==='closed'||round.publication)expectRow('rounds',round.id,{...round,status:'open',publication:undefined,closedAt:undefined});
  if(event.status==='published'||event.status==='closed')expectRow('events',event.id,{...event,status:'review',publication:undefined});
  if(index!==rows.length-1)fail();
 }
 for(const row of bundle.journal){
  const id=row.mutation_id,block=blocks.get(id);
  if(block&&block[0]===row){
   const audit=audits.get(id);if(!audit)fail();
   verify(block,audit,origins.get(id)!);
   approved.add(id);
  }
  if(row.collection==='scores'){
   const score=parse(row.body) as ScoreEnd;
   if(score.source==='paper'&&score.evidenceId&&score.evidencePage){
    const file=read<Evidence>('evidence',score.evidenceId);
    if(file){
     seenPages.add(pageKey(score,file.hash,score.evidencePage,score.slot));
     if(file.extract)seenPages.add(pageKey(score,file.extract.originalHash,file.extract.page,score.slot));
    }
   }
  }
  if(row.collection==='paperCards')cards.set(row.entity_id,parse(row.body));
  if(row.collection==='paperCaptures')captures.set(row.entity_id,parse(row.body));
  if(row.collection==='grants'){
   const grant=parse(row.body) as Grant;
   if(!legacy.has(grant.eventId)&&(!grant.actions||Array.isArray(grant.actions)&&grant.actions.includes('score'))){
    const event=read<Event>('events',grant.eventId);
    legacy.set(grant.eventId,{at:row.at,signatures:new Set(event?[signature(event)]:[])});
   }
  }
  if(row.collection==='events')legacy.get(row.entity_id)?.signatures.add(signature(parse(row.body)));
  const key=row.collection+'\0'+row.entity_id;
  if(row.deleted)heads.delete(key);else heads.set(key,row);
 }
 return approved;
}
