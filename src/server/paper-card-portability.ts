import {HTTPException} from 'hono/http-exception';
import {canonicalPaperJSON,paperCardSchema,paperCaptureSchema,paperCardReceiptSchema,applyPaperCardCommand,type PaperCard,type PaperCapture,type PaperCardReceipt} from '../domain/paper-card';
import type {Evidence,ScoreEnd} from '../domain/types';
import {changesSource,paperOrigin,paperPageKey,partKey,protectsScoredPage,scoringCard} from '../domain/paper-card-scores';
import {roundIdOf} from '../domain/types';
import {hash} from './db';

interface Row {seq:number;mutation_id:string;collection:string;entity_id:string;version:number;body:string;deleted:number;at:string}
interface Audit {mutation_id?:string;kind:string;actor_id:string;at:string;entry_id:string|null;before_json:string|null;after_json:string|null;reason:string|null}
const fail=(message='Paper-card history or its original command evidence is inconsistent.'):never=>{throw new HTTPException(400,{message});};
const same=(a:unknown,b:unknown)=>canonicalPaperJSON(a)===canonicalPaperJSON(b);
function json(text:string|null):any{try{return text===null?null:JSON.parse(text);}catch{return fail('Paper-card history contains invalid JSON.');}}

type EvidenceVersion={value:Evidence;version:number;row:Row};
type CardVersion={value:PaperCard;version:number;row:Row};
type CaptureVersion={value:PaperCapture;row:Row};

/** Validate the logical card graph at each journal boundary. A valid current
 * head is insufficient: old source pieces, replacement links and commands
 * must be recoverable before a restore is allowed to write any bytes. */
export async function validatePaperCardHistory(rows:readonly Row[],audit:readonly Audit[]):Promise<void>{
 const cards=new Map<string,CardVersion>(),captures=new Map<string,CaptureVersion>(),receipts=new Map<string,{value:PaperCardReceipt;row:Row}>();
 const cardRowsByMutation=new Map<string,Row[]>(),captureRowsByMutation=new Map<string,Row[]>(),receiptRowsByMutation=new Map<string,Row[]>(),groups=new Map<string,Row[]>();
 const auditsByMutation=new Map<string,Audit[]>();
 const append=<T>(map:Map<string,T[]>,key:string,value:T)=>{const list=map.get(key)??[];list.push(value);map.set(key,list);};
 for(const item of audit){if(!item.mutation_id)continue;append(auditsByMutation,item.mutation_id,item);}
 for(const row of rows){
  append(groups,row.mutation_id,row);
  let parsed:unknown;try{parsed=JSON.parse(row.body);}catch{fail('Paper-card history contains invalid JSON.');}
  if(row.collection==='evidence')continue;
  if(row.collection==='paperCards'){const result=paperCardSchema.safeParse(parsed);if(!result.success||row.deleted||result.data.id!==row.entity_id||result.data.revision!==row.version)fail('A paper-card revision has an invalid schema or identity.');append(cardRowsByMutation,row.mutation_id,row);}
  else if(row.collection==='paperCaptures'){const result=paperCaptureSchema.safeParse(parsed);if(!result.success||row.deleted||row.version!==1||result.data.id!==row.entity_id)fail('Paper captures are immutable and cannot be deleted or repeated.');append(captureRowsByMutation,row.mutation_id,row);}
  else if(row.collection==='paperCardChanges'){
   const result=paperCardReceiptSchema.safeParse(parsed);
   const value=result.success?result.data:fail('A paper-card command receipt is invalid or repeated.');
   if(row.deleted||row.version!==1||value.id!==row.entity_id||receipts.has(value.id))fail('A paper-card command receipt is invalid or repeated.');
   receipts.set(value.id,{value,row});
   append(receiptRowsByMutation,row.mutation_id,row);
  }
 }
 // Replay grouped mutations in first-journal appearance order. Evidence and
 // duplicate targets are resolved against heads strictly before the command.
 const mutations=[...groups.keys()];
 const evidenceBefore=new Map<string,EvidenceVersion>(),evidenceHistory=new Map<string,Map<number,EvidenceVersion>>(),cardHistory=new Map<string,Map<number,CardVersion>>(),duplicateTargets=new Set<string>();
 const scoredSources=new Map<string,ScoreEnd[]>(),cardSources=new Map<string,Set<string>>();
 const capturesByPage=new Map<string,PaperCapture[]>(),scorePages=new Map<string,string>();
 const rememberEvidence=(row:Row)=>{
  const history=evidenceHistory.get(row.entity_id)??new Map<number,EvidenceVersion>();
  if(!row.deleted){const saved={value:JSON.parse(row.body) as Evidence,version:row.version,row};history.set(row.version,saved);evidenceHistory.set(row.entity_id,history);evidenceBefore.set(row.entity_id,saved);}
  else evidenceBefore.delete(row.entity_id);
 };
 const rememberSources=(group:Row[])=>{
  for(const row of group)if(row.collection==='evidence')rememberEvidence(row);
  for(const row of group)if(row.collection==='scores'&&!row.deleted){
   const score=JSON.parse(row.body) as ScoreEnd;
   if(score.source!=='paper'||!score.evidenceId||!score.evidencePage)continue;
   const ref=JSON.stringify([score.evidenceId,score.evidencePage]);
   if(scorePages.get(score.id)===ref)continue;
   const file=evidenceBefore.get(score.evidenceId)?.value??fail('A scored paper source is missing.');
   const page=paperOrigin(file,score.evidencePage),key=paperPageKey(score.eventId,roundIdOf(score),page.hash,page.page);
   const parts=capturesByPage.get(key)??[],relevant=new Map<string,PaperCard>();
   for(const part of parts)relevant.set(part.cardId,cards.get(part.cardId)!.value);
   try{scoringCard(score,file,score.evidencePage,relevant.values(),parts);}
   catch{fail('A scored paper source does not match the current original and keeper.');}
   append(scoredSources,key,score);scorePages.set(score.id,ref);
  }
 };
 for(const mutation of mutations){
  const group=groups.get(mutation)!,cardRows=cardRowsByMutation.get(mutation)??[],captureRows=captureRowsByMutation.get(mutation)??[],receiptRows=receiptRowsByMutation.get(mutation)??[];
  const cardChanges=group.filter(row=>row.collection==='paperCards'),capturesChanged=group.filter(row=>row.collection==='paperCaptures'),receiptsChanged=group.filter(row=>row.collection==='paperCardChanges');
  if(!cardChanges.length&&!capturesChanged.length&&!receiptsChanged.length){rememberSources(group);continue;}
  if(group.some(row=>!['paperCards','paperCaptures','paperCardChanges','_commits'].includes(row.collection)))fail('A paper-card command contains unrelated changes.');
  if(cardRows.length!==1||captureRows.length>1||receiptRows.length!==1)fail('Each paper-card command must atomically write one card revision, one receipt and at most one capture.');
  const cardRow=cardRows[0]!,card=paperCardSchema.parse(JSON.parse(cardRow.body)),receipt=paperCardReceiptSchema.parse(JSON.parse(receiptRows[0]!.body)),captureRow=captureRows[0],capture=captureRow?paperCaptureSchema.parse(JSON.parse(captureRow.body)):undefined;
  if(cardRow.mutation_id!==receiptRows[0]!.mutation_id||captureRow&&captureRow.mutation_id!==cardRow.mutation_id||captureRow&&(captureRow.at!==cardRow.at||captureRow.at!==receiptRows[0]!.at)||receipt.id!==receipt.submitted.commandId||receipt.requestHash!==await hash(canonicalPaperJSON(receipt.submitted)))fail();
  if(receiptRows[0]!.entity_id!==receipt.id||receipt.siteId!==receipt.submitted.siteId||receipt.generation!==receipt.submitted.generation)fail();
  if(receipt.card.id!==card.id||!same(receipt.card,card)||!!receipt.capture!==!!capture||capture&&(!same(receipt.capture,capture)||capture.id!==card.captureId))fail('The command receipt does not match its card and capture rows.');
  const previous=cards.get(card.id)?.value??null,previousVersion=cards.get(card.id)?.version??0;
  if(cardRow.version!==previousVersion+1||card.revision!==cardRow.version||receipt.submitted.cardId!==card.id||receipt.submitted.expectedRevision!==previousVersion)fail('A paper-card revision is missing or out of order.');
  const target=receipt.submitted.kind==='duplicate'?cards.get(receipt.submitted.targetCardId)?.value:undefined;
  if(receipt.submitted.kind==='duplicate'&&(!target||target.revision!==receipt.submitted.targetRevision))fail('A duplicate needs the current original card.');
  if(previous&&changesSource(previous,card)){
   if(duplicateTargets.has(card.id))fail('A duplicate source cannot be discarded or reassigned.');
   const targetCapture=target&&captures.get(target.captureId)?.value;
   for(const key of cardSources.get(card.id)??[]){
    if(scoredSources.get(key)?.some(score=>protectsScoredPage(previous,card,score,key,target,targetCapture)))
     fail('A scored paper source cannot be discarded or reassociated without a correction.');
   }
  }
  const expected=(()=>{try{return applyPaperCardCommand(receipt.submitted,previous,receipt.actorId,receipt.at,target);}catch{return fail('The paper-card transition is invalid.');}})();
  if(!same(expected.card,card)||!same(expected.capture??null,capture??null))fail('The paper-card transition does not match its original command.');
  if(previous&&(card.actorId!==previous.actorId||card.createdAt!==previous.createdAt||card.eventId!==previous.eventId||card.roundId!==previous.roundId))fail('A paper-card identity or original creator was rewritten.');
  if(capture){
   if(captures.has(capture.id)||capture.cardId!==card.id||capture.eventId!==card.eventId||capture.roundId!==card.roundId||capture.actorId!==receipt.actorId||capture.createdAt!==receipt.at)fail('A capture identity or scope is invalid.');
   if(capture.replacesCaptureId!==undefined&&capture.replacesCaptureId!==previous?.captureId)fail('A replacement must link to the prior capture of the same card.');
   if(capture.replacesCaptureId!==undefined&&!captures.has(capture.replacesCaptureId))fail('A replacement references a missing or future capture.');
   for(const part of capture.parts){
    const source=evidenceBefore.get(part.originalId);
    const sourceValue=source?source.value:fail('A capture piece references missing, future or unrelated source evidence.'),sourceVersion=source?source.version:fail('A capture piece references missing, future or unrelated source evidence.');
    if(sourceVersion!==part.originalVersion||sourceValue.hash!==part.originalHash||sourceValue.kind!=='scorecard'||sourceValue.extract||sourceValue.deletion||sourceValue.eventId!==card.eventId||roundIdOf(sourceValue)!==card.roundId||part.page>sourceValue.pageCount)fail('A capture piece references missing, future or unrelated source evidence.');
    const page=sourceValue.pages.find(value=>value.page===part.page);
    if(!page||!['pending','bound','split'].includes(page.status)||sourceValue.slot!==null&&sourceValue.slot!==card.slot||sourceValue.entryId!==null&&sourceValue.entryId!==card.entryId||page.entryId!==undefined&&page.entryId!==card.entryId)fail('A capture piece is outside its source page or card binding.');
   }
   captures.set(capture.id,{value:capture,row:captureRow!});
   const sources=cardSources.get(card.id)??new Set<string>();
   for(const key of new Set(capture.parts.map(part=>partKey(card,part)))){
    sources.add(key);append(capturesByPage,key,capture);
   }
   cardSources.set(card.id,sources);
  }
  const currentCaptureValue=captures.get(card.captureId)?.value??fail('A paper card references a missing or unrelated capture.');
  if(currentCaptureValue.cardId!==card.id||currentCaptureValue.eventId!==card.eventId||currentCaptureValue.roundId!==card.roundId)fail('A paper card references a missing or unrelated capture.');
  // Association changes never reinterpret a captured region. Its exact source
  // version must remain compatible with the card's event, round, entry, slot.
  for(const part of currentCaptureValue.parts){
   const sourceValue=evidenceHistory.get(part.originalId)?.get(part.originalVersion)?.value??fail('A paper-card capture no longer matches its historical source scope.');
   if(sourceValue.kind!=='scorecard'||sourceValue.extract||sourceValue.eventId!==card.eventId||roundIdOf(sourceValue)!==card.roundId||sourceValue.hash!==part.originalHash||sourceValue.slot!==null&&sourceValue.slot!==card.slot||sourceValue.entryId!==null&&sourceValue.entryId!==card.entryId)fail('A paper-card capture no longer matches its historical source scope.');
   const page=sourceValue.pages.find(value=>value.page===part.page);
   if(!page||!['pending','bound','split'].includes(page.status)||page.entryId!==undefined&&page.entryId!==card.entryId)fail('A paper-card association conflicts with its captured page.');
  }
  const restoring=previous?.status==='excluded'&&receipt.submitted.kind==='review'&&card.status!=='excluded';
  if(receipt.submitted.kind==='associate'||restoring)for(const part of currentCaptureValue.parts){
   const current=evidenceBefore.get(part.originalId)?.value??fail('A paper-card association conflicts with the current source binding.');
   if(current.kind!=='scorecard'||current.extract||current.deletion||current.eventId!==card.eventId||roundIdOf(current)!==card.roundId||current.hash!==part.originalHash||current.slot!==null&&current.slot!==card.slot||current.entryId!==null&&current.entryId!==card.entryId)fail('A paper-card association conflicts with the current source binding.');
   const page=current.pages.find(value=>value.page===part.page);
   if(!page||!['pending','bound','split'].includes(page.status)||page.entryId!==undefined&&page.entryId!==card.entryId)fail('A paper-card association conflicts with the current source page.');
  }
  if(card.status==='duplicate'){
   const duplicate=card.duplicateOf!,targetVersion=cardHistory.get(duplicate.cardId)?.get(duplicate.revision);
   if(!targetVersion||targetVersion.value.eventId!==card.eventId||targetVersion.value.roundId!==card.roundId||targetVersion.value.status==='duplicate'||targetVersion.value.status==='excluded')fail('A duplicate card references a missing, future or incompatible card.');
  }
  const mutationAudits=auditsByMutation.get(mutation)??[],before=previous,after={commandId:receipt.id,card,...(capture?{capture}:{})};
  const expectedReason=receipt.submitted.note;
  const matching=mutationAudits.filter(item=>item.kind===`paper-card-${receipt.submitted.kind}`&&item.actor_id===receipt.actorId&&item.entry_id===card.entryId&&same(json(item.before_json),before)&&same(json(item.after_json),after)&&(!expectedReason||item.reason===expectedReason));
  if(matching.length!==1||mutationAudits.filter(item=>item.kind.startsWith('paper-card-')).length!==1||receipt.at!==card.updatedAt||receipt.actorId!==card.updatedBy||receiptRows[0]!.at!==cardRow.at||cardRow.at!==matching[0]!.at||!matching[0]!.reason||expectedReason!==undefined&&matching[0]!.reason!==expectedReason)fail('The paper-card transition is missing its attributed audit.');
  const saved={value:card,version:cardRow.version,row:cardRow};cards.set(card.id,saved);const history=cardHistory.get(card.id)??new Map<number,CardVersion>();history.set(cardRow.version,saved);cardHistory.set(card.id,history);if(card.duplicateOf)duplicateTargets.add(card.duplicateOf.cardId);
 }
 const paperMutations=new Set(mutations.filter(mutation=>(cardRowsByMutation.get(mutation)?.length??0)>0));
 // Score comparisons are validated separately against both score histories in validatePaperCheckHistory.
 for(const item of audit)if(item.kind!=='paper-card-check'&&item.kind.startsWith('paper-card-')&&(!item.mutation_id||!paperMutations.has(item.mutation_id)))fail('A paper-card audit has no matching portable command.');
}
