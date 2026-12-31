import {describe,it,expect} from 'vitest';
import {canonicalPaperJSON,applyPaperCardCommand,type PaperCard,type PaperCapture,type PaperCardCommand,type PaperCardReceipt} from '../src/domain/paper-card';
import type {Evidence} from '../src/domain/types';
import {hash} from '../src/server/db';
import {validatePaperCardHistory} from '../src/server/paper-card-portability';

type Row={seq:number;mutation_id:string;collection:string;entity_id:string;version:number;body:string;deleted:number;at:string};
type Audit={mutation_id:string;kind:string;actor_id:string;at:string;entry_id:string|null;before_json:string|null;after_json:string|null;reason:string|null};
const at=(second:number)=>`2026-11-24T10:00:${String(second).padStart(2,'0')}.000Z`;
const actor='paper-operator',siteId='practice-site',generation=1,eventId='event',roundId='round',entryId='entry';
const sourceHash='a'.repeat(64),uuid=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const source:Evidence={id:'source',name:'mixed.pdf',mimeType:'application/pdf',bytes:1000,hash:sourceHash,eventId,roundId,entryId:null,slot:null,kind:'scorecard',pageCount:1,pages:[{page:1,status:'pending'}],createdAt:at(0),expiresAt:null,hold:false,keep:false,jobStatus:'review',actorId:actor};
const part={originalId:source.id,originalHash:sourceHash,originalVersion:1,page:1,rotation:0 as const,sourceWidth:100,sourceHeight:100,x:0,y:0,width:50,height:80};
const row=(seq:number,mutation_id:string,collection:string,value:unknown,version=1,when=at(seq),deleted=0):Row=>({seq,mutation_id,collection,entity_id:(value as {id:string}).id,version,body:JSON.stringify(value),deleted,at:when});

async function fixture(){
 const rows:Row[]=[row(1,'source-mutation','evidence',source)],audit:Audit[]=[];let seq=2,commandNo=1;
 const send=async(command:PaperCardCommand,before:PaperCard|null,target?:PaperCard)=>{
  const when=at(seq),mutation=`mutation-${seq}`,derived=applyPaperCardCommand(command,before,actor,when,target),capture=derived.capture;
  const receipt:PaperCardReceipt={id:command.commandId,siteId,generation,actorId:actor,requestHash:await hash(canonicalPaperJSON(command)),submitted:command,card:derived.card,...(capture?{capture}:{}),at:when};
  const result={seq,mutation,card:derived.card,capture,receipt,before};
  if(capture)rows.push(row(seq++,mutation,'paperCaptures',capture,1,when));
  rows.push(row(seq++,mutation,'paperCards',derived.card,derived.card.revision,when));
  rows.push(row(seq++,mutation,'paperCardChanges',receipt,1,when));
  const reason=command.note??`Paper card ${command.kind}.`;
  audit.push({mutation_id:mutation,kind:`paper-card-${command.kind}`,actor_id:actor,at:when,entry_id:derived.card.entryId,before_json:before?JSON.stringify(before):null,after_json:JSON.stringify({commandId:command.commandId,card:derived.card,...(capture?{capture}:{})}),reason});
  commandNo++;return result;
 };
 const create=async(id:string,captureId:string)=>{
  const command:PaperCardCommand={kind:'create',commandId:uuid(commandNo),siteId,generation,cardId:id,expectedRevision:0,eventId,roundId,entryId,slot:'A',keeperId:null,captureId,parts:[part],status:'pending'};
  return send(command,null);
 };
 const first=await create('card-1','capture-1');
 const replaceCommand:PaperCardCommand={kind:'replace',commandId:uuid(commandNo),siteId,generation,cardId:'card-1',expectedRevision:1,captureId:'capture-2',parts:[{...part,x:10}],status:'readable',note:'Rephotographed the card.'};
 const replaced=await send(replaceCommand,first.card);
 const second=await create('card-2','capture-3');
 const third=await create('card-3','capture-4');
 const duplicate:PaperCardCommand={kind:'duplicate',commandId:uuid(commandNo),siteId,generation,cardId:'card-3',expectedRevision:1,targetCardId:'card-1',targetRevision:2};
 const duped=await send(duplicate,third.card,replaced.card);
 return {rows,audit,first,replaced,second,third,duped,send};
}

describe('paper-card portability history',()=>{
 it('accepts attributed creation, replacement and duplicate history with retained source versions',async()=>{
  const f=await fixture();await expect(validatePaperCardHistory(f.rows,f.audit)).resolves.toBeUndefined();
  expect(f.replaced.capture?.replacesCaptureId).toBe(f.first.capture?.id);
  expect(f.duped.card.duplicateOf).toEqual({cardId:'card-1',revision:2});
  expect(f.rows.filter(value=>value.collection==='paperCaptures').map(value=>value.entity_id)).toEqual(['capture-1','capture-2','capture-3','capture-4']);
 });
 it('rejects a forged request hash, card revision gap, missing source version, and missing or rewritten audit',async()=>{
  const f=await fixture();
  const tampered=structuredClone(f.rows),receiptRow=tampered.find(value=>value.collection==='paperCardChanges')!,forgedReceipt=JSON.parse(receiptRow.body);forgedReceipt.requestHash='0'.repeat(64);receiptRow.body=JSON.stringify(forgedReceipt);
  await expect(validatePaperCardHistory(tampered,f.audit)).rejects.toThrow();
  await expect(validatePaperCardHistory(f.rows.filter(value=>!(value.collection==='paperCards'&&value.entity_id==='card-1'&&value.version===1)),f.audit)).rejects.toThrow();
  const badSource=structuredClone(f.rows),captureRow=badSource.find(value=>value.collection==='paperCaptures')!;const altered=JSON.parse(captureRow.body) as PaperCapture;altered.parts[0]!.originalVersion=9;captureRow.body=JSON.stringify(altered);
  await expect(validatePaperCardHistory(badSource,f.audit)).rejects.toThrow();
  await expect(validatePaperCardHistory(f.rows,f.audit.slice(1))).rejects.toThrow();
  const badAudit=structuredClone(f.audit);badAudit[0]!.actor_id='someone-else';await expect(validatePaperCardHistory(f.rows,badAudit)).rejects.toThrow();
  const wrongTime=structuredClone(f.audit);wrongTime[0]!.at=at(999);await expect(validatePaperCardHistory(f.rows,wrongTime)).rejects.toThrow(/audit/i);
 });
 it('accepts association after the source page is bound in a later evidence version',async()=>{
  const rows:Row[]=[row(1,'source-mutation','evidence',source)],audit:Audit[]=[];
  const create:PaperCardCommand={kind:'create',commandId:uuid(101),siteId,generation,cardId:'later-bound-card',expectedRevision:0,eventId,roundId,entryId:null,slot:null,keeperId:null,captureId:'later-bound-capture',parts:[part],status:'pending'};
  const firstAt=at(2),created=applyPaperCardCommand(create,null,actor,firstAt),firstReceipt:PaperCardReceipt={id:create.commandId,siteId,generation,actorId:actor,requestHash:await hash(canonicalPaperJSON(create)),submitted:create,card:created.card,capture:created.capture!,at:firstAt};
  rows.push(row(2,'create-card','paperCaptures',created.capture!,1,firstAt),row(3,'create-card','paperCards',created.card,1,firstAt),row(4,'create-card','paperCardChanges',firstReceipt,1,firstAt));
  audit.push({mutation_id:'create-card',kind:'paper-card-create',actor_id:actor,at:firstAt,entry_id:null,before_json:null,after_json:JSON.stringify({commandId:create.commandId,...created}),reason:'Paper card created.'});
  const boundSource={...source,version:2,entryId,pages:[{page:1,status:'bound' as const,entryId}]};rows.push(row(5,'bind-source','evidence',boundSource,2,at(5)));
  const associate:PaperCardCommand={kind:'associate',commandId:uuid(102),siteId,generation,cardId:create.cardId,expectedRevision:1,entryId,slot:'A',keeperId:null};
  const associationAt=at(6),associated=applyPaperCardCommand(associate,created.card,actor,associationAt),associationReceipt:PaperCardReceipt={id:associate.commandId,siteId,generation,actorId:actor,requestHash:await hash(canonicalPaperJSON(associate)),submitted:associate,card:associated.card,at:associationAt};
  rows.push(row(6,'associate-card','paperCards',associated.card,2,associationAt),row(7,'associate-card','paperCardChanges',associationReceipt,1,associationAt));
  audit.push({mutation_id:'associate-card',kind:'paper-card-associate',actor_id:actor,at:associationAt,entry_id:entryId,before_json:JSON.stringify(created.card),after_json:JSON.stringify({commandId:associate.commandId,...associated}),reason:'Paper card associated.'});
  await expect(validatePaperCardHistory(rows,audit)).resolves.toBeUndefined();
 });
 it('rejects orphan/future captures and records bound to a different entry',async()=>{
  const f=await fixture(),orphan=[...f.rows,row(999,'orphan-mutation','paperCaptures',{...f.first.capture!,id:'orphan-capture'})];
  await expect(validatePaperCardHistory(orphan,f.audit)).rejects.toThrow();
  const cross=structuredClone(f.rows),firstCapture=cross.find(value=>value.collection==='paperCaptures')!,body=JSON.parse(firstCapture.body);body.eventId='other-event';firstCapture.body=JSON.stringify(body);
  await expect(validatePaperCardHistory(cross,f.audit)).rejects.toThrow();
  const future=structuredClone(f.rows),capture=future.find(value=>value.collection==='paperCaptures')!,futureBody=JSON.parse(capture.body);futureBody.parts[0].originalId='later-source';futureBody.parts[0].originalHash='b'.repeat(64);capture.body=JSON.stringify(futureBody);
  future.push(row(1000,'later-source-mutation','evidence',{...source,id:'later-source',hash:'b'.repeat(64)}));
  await expect(validatePaperCardHistory(future,f.audit)).rejects.toThrow();
  const wrongBinding=structuredClone(f.rows),sourceRow=wrongBinding.find(value=>value.collection==='evidence')!,sourceValue=JSON.parse(sourceRow.body) as Evidence;
  sourceValue.entryId='other-entry';sourceValue.pages=[{page:1,status:'bound',entryId:'other-entry'}];sourceRow.body=JSON.stringify(sourceValue);
  await expect(validatePaperCardHistory(wrongBinding,f.audit)).rejects.toThrow(/source|binding|scope/i);
 });
 it('allows several duplicates of one source, but rejects stale targets and converting a referenced card',async()=>{
  const f=await fixture();
  const secondDuplicate:PaperCardCommand={kind:'duplicate',commandId:uuid(90),siteId,generation,cardId:'card-2',expectedRevision:1,targetCardId:'card-1',targetRevision:2};
  await f.send(secondDuplicate,f.second.card,f.replaced.card);
  await expect(validatePaperCardHistory(f.rows,f.audit)).resolves.toBeUndefined();

  const referenced=await fixture();
  const convertReferenced:PaperCardCommand={kind:'duplicate',commandId:uuid(92),siteId,generation,cardId:'card-1',expectedRevision:2,targetCardId:'card-2',targetRevision:1};
  await referenced.send(convertReferenced,referenced.replaced.card,referenced.second.card);
  await expect(validatePaperCardHistory(referenced.rows,referenced.audit)).rejects.toThrow(/duplicate source/i);

  const stale=await fixture(),duplicateRow=stale.rows.find(value=>value.collection==='paperCardChanges'&&JSON.parse(value.body).submitted.kind==='duplicate')!,receipt=JSON.parse(duplicateRow.body) as PaperCardReceipt;
  const staleCommand={...receipt.submitted,commandId:uuid(91),targetRevision:1} as PaperCardCommand;
  const staleResult=applyPaperCardCommand(staleCommand,stale.third.card,actor,receipt.at,stale.first.card);
  receipt.id=staleCommand.commandId;receipt.submitted=staleCommand;receipt.requestHash=await hash(canonicalPaperJSON(staleCommand));receipt.card=staleResult.card;
  duplicateRow.entity_id=receipt.id;duplicateRow.body=JSON.stringify(receipt);
  const cardRow=stale.rows.find(value=>value.collection==='paperCards'&&value.entity_id==='card-3'&&value.version===2)!;cardRow.body=JSON.stringify(staleResult.card);
  const auditRow=stale.audit.find(value=>value.mutation_id===duplicateRow.mutation_id)!;auditRow.after_json=JSON.stringify({commandId:receipt.id,card:staleResult.card});
  await expect(validatePaperCardHistory(stale.rows,stale.audit)).rejects.toThrow(/duplicate/i);
 });
 it.each([false,true])('rejects reassociation after the original or its extract was scored (extract=%s)',async(extracted)=>{
  const f=await fixture();
  if(extracted)f.rows.push(row(900,'extract-mutation','evidence',{...source,id:'extract',hash:'b'.repeat(64),entryId,slot:'A',pages:[{page:1,status:'bound',entryId}],extract:part}));
  f.rows.push(row(901,'score-mutation','scores',{id:'score',eventId,roundId,entryId,keeperId:'keeper',keeperName:'Keeper',slot:'A',end:1,marks:[],revision:1,lastOperationId:'operation',orderKnown:false,outOfOrder:false,source:'paper',actorId:actor,clientAt:at(0),receivedAt:at(0),evidenceId:extracted?'extract':source.id,evidencePage:1}));
  await f.send({kind:'associate',commandId:uuid(92),siteId,generation,cardId:f.second.card.id,expectedRevision:1,entryId,slot:'A',keeperId:'different-keeper'},f.second.card);
  f.rows.forEach((row,index)=>row.seq=index+1);
  await expect(validatePaperCardHistory(f.rows,f.audit)).rejects.toThrow(/scored paper source/i);
 });
 it('protects a duplicate target from exclusion or a silent change of the recorded scorer',async()=>{
  for(const update of [{kind:'review',status:'excluded'},{kind:'associate',entryId,slot:'A',keeperId:'other'}] as const){
   const f=await fixture();
   await f.send({commandId:uuid(93),cardId:f.replaced.card.id,siteId,generation,expectedRevision:2,...update},f.replaced.card);
   await expect(validatePaperCardHistory(f.rows,f.audit)).rejects.toThrow(/duplicate source/i);
  }
 });
 it.each(['duplicate','excluded'] as const)('rejects a score that used a separate %s card, including an alias or crop',async decision=>{
  const f=await fixture(),newSource={...source,id:'other-photo',hash:'f'.repeat(64)};
  f.rows.push(row(800,'photo','evidence',newSource));
  const piece={...part,originalId:newSource.id,originalHash:newSource.hash};
  const candidate=await f.send({kind:'create',commandId:uuid(101),cardId:'separate',expectedRevision:0,siteId,generation,eventId,roundId,entryId,
    slot:'A',keeperId:null,captureId:'separate-capture',parts:[piece],status:'readable'},null);
  const base={commandId:uuid(102),siteId,generation,expectedRevision:1,cardId:candidate.card.id};
  if(decision==='excluded')await f.send({...base,kind:'review',status:'excluded'},candidate.card);
  else await f.send({...base,kind:'duplicate',targetCardId:f.replaced.card.id,targetRevision:2},candidate.card,f.replaced.card);
  const alias={...newSource,id:'same-file'},crop={...newSource,id:'cropped',hash:'b'.repeat(64),extract:piece};
  f.rows.push(row(801,'alias','evidence',alias),row(802,'extract','evidence',crop));
  await validatePaperCardHistory(f.rows,f.audit);
  for(const file of [newSource,alias,crop]){
   const score={id:'paper-score',eventId,roundId,entryId,keeperId:'keeper',slot:'A',source:'paper',evidenceId:file.id,evidencePage:1};
   const rows=[...f.rows,row(803,'score','scores',score)];
   await expect(validatePaperCardHistory(rows,f.audit),file.id).rejects.toThrow(/scored paper source/i);
   await validatePaperCardHistory([...f.rows,row(804,'different-entry','scores',{...score,entryId:'other'})],f.audit);
  }
 });
 it('rejects exclusion after recording a score from a byte-identical upload',async()=>{
  const f=await fixture(),alias={...source,id:'alias'};
  f.rows.push(row(800,'alias','evidence',alias),row(801,'score','scores',{id:'score',eventId,roundId,entryId,slot:'A',keeperId:'keeper',
   source:'paper',evidenceId:alias.id,evidencePage:1}));
  await validatePaperCardHistory(f.rows,f.audit);
  await f.send({kind:'review',status:'excluded',commandId:uuid(95),siteId,generation,cardId:f.second.card.id,expectedRevision:1},f.second.card);
  await expect(validatePaperCardHistory(f.rows,f.audit)).rejects.toThrow(/scored paper source/i);
 });
 it('does not revive an excluded card after the page has become unavailable',async()=>{
  const f=await fixture(),base={kind:'review',siteId,generation,cardId:f.second.card.id} as const;
  const excluded=await f.send({...base,status:'excluded',commandId:uuid(97),expectedRevision:1},f.second.card);
  f.rows.push(row(900,'excluded-page','evidence',{...source,pages:[{page:1,status:'excluded'}]},2));
  await f.send({...base,status:'readable',commandId:uuid(98),expectedRevision:2},excluded.card);
  await expect(validatePaperCardHistory(f.rows,f.audit)).rejects.toThrow(/current source page/i);
 });
});
