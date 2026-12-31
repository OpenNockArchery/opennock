import {HTTPException} from 'hono/http-exception';
import {canonicalOrderJSON,orderSchemas,orderPreferenceKey,orderScopeKey,type OrderPreference,type OrderRecord,type OrderSettingsReceipt} from '../domain/shooting-order';
import type {Entry,Grant,ScoreEnd} from '../domain/types';
import {grantAllows,roundIdOf} from '../domain/types';
import {hash} from './db';

interface Row {seq:number;mutation_id:string;collection:string;entity_id:string;version:number;body:string;deleted:number;at:string}
function fail():never{throw new HTTPException(400,{message:'Shooting-order history or its original command evidence is inconsistent.'});}
const equal=(a:unknown,b:unknown)=>canonicalOrderJSON(a)===canonicalOrderJSON(b);
/** Runs over the bounded export journal, including old declarations rather than only current defaults. */
export async function validateShootingOrderHistory(rows:readonly Row[]):Promise<void>{
 const versions=new Map<string,{row:Row;value:any}>(),latest=new Map<string,{row:Row;value:any}>(),owners=new Map<string,string>();
 const changes:{row:Row;value:OrderSettingsReceipt}[]=[],records:{row:Row;value:OrderRecord}[]=[];
 const histories=new Map<string,{row:Row;value:Entry|Grant}[]>(),grantsByScope=new Map<string,Set<string>>();
 for(const row of rows){
  if(row.collection==='entries'||row.collection==='grants'){
   const key=row.collection+':'+row.entity_id,history=histories.get(key)??[];
   const value=JSON.parse(row.body);history.push({row,value});histories.set(key,history);
   if(row.collection==='grants')for(const entryId of (value as Grant).entryIds){
    const scope=orderScopeKey({eventId:value.eventId,roundId:roundIdOf(value),entryId,keeperId:value.keeperId,slot:value.slot,source:value.mode??'digital'}),ids=grantsByScope.get(scope)??new Set<string>();
    ids.add(value.id);grantsByScope.set(scope,ids);
   }
  }
  if(!(row.collection in orderSchemas))continue;
  const schema=orderSchemas[row.collection as keyof typeof orderSchemas],parsed=schema.safeParse(JSON.parse(row.body));
  if(!parsed.success||row.deleted||parsed.data.id!==row.entity_id)fail();
  const value=parsed.data,key=row.collection+':'+value.id,prior=latest.get(key);
  if(row.version!==(prior?.row.version??0)+1)fail();
  if(row.collection==='orderPreferences'){
   const preference=value as OrderPreference,scope='preference:'+orderPreferenceKey(preference);
   if(!prior&&preference.id!==`order-preference:${await hash(orderPreferenceKey(preference))}`)fail();
   if(preference.revision!==row.version||Date.parse(preference.at)>Date.parse(row.at)||prior&&orderPreferenceKey(prior.value)!==orderPreferenceKey(preference))fail();
   if(owners.has(scope)&&owners.get(scope)!==value.id)fail();owners.set(scope,value.id);
  }else if(row.collection==='orderRecords'){
   const record=value as OrderRecord,scope='record:'+orderScopeKey(record);
   if(!prior&&record.id!==`order-record:${await hash(orderScopeKey(record))}`)fail();
   if(record.revision!==row.version||Date.parse(record.history.at(-1)!.at)>Date.parse(row.at)||prior&&(orderScopeKey(prior.value)!==orderScopeKey(record)||!equal(prior.value.history,record.history.slice(0,-1))))fail();
   if(owners.has(scope)&&owners.get(scope)!==value.id)fail();owners.set(scope,value.id);records.push({row,value:record});
  }else{
   if(prior||row.version!==1||Date.parse((value as OrderSettingsReceipt).at)>Date.parse(row.at))fail();
   changes.push({row,value:value as OrderSettingsReceipt});
  }
  versions.set(key+'@'+row.version,{row,value});latest.set(key,{row,value});
 }
 const at=<T>(collection:'entries'|'grants',id:string,row:Row):T|undefined=>{
  const eligible=histories.get(collection+':'+id)?.filter(item=>item.row.seq<=row.seq||item.row.mutation_id===row.mutation_id);
  const found=eligible?.at(-1);return found&&!found.row.deleted?found.value as T:undefined;
 };
 for(const {row,value:record} of records){
  const entry=at<Entry>('entries',record.entryId,row);if(!entry||entry.eventId!==record.eventId)fail();
  const original=versions.get('orderRecords:'+record.id+'@1');if(!original)fail();
  const hasAssignment=[...(grantsByScope.get(orderScopeKey(record))??[])].some(id=>{
   const grant=at<Grant>('grants',id,original.row);
   return grant&&!grant.revoked&&grantAllows(grant,'score')&&grant.entryIds.includes(record.entryId)&&
    orderScopeKey({eventId:grant.eventId,roundId:roundIdOf(grant),entryId:record.entryId,keeperId:grant.keeperId,slot:grant.slot,source:grant.mode??'digital'})===orderScopeKey(record);
  });
  if(!hasAssignment)fail();
  const initial=record.history[0];
  if(initial.preference){
   const stored=versions.get('orderPreferences:'+initial.preference.id+'@'+initial.preference.revision),preference=stored?.value as OrderPreference|undefined;
   if(!stored||stored.row.seq>=row.seq&&stored.row.mutation_id!==row.mutation_id||!preference||preference.keeperId!==record.keeperId||preference.archerId!==entry.archerId||preference.enabled!==initial.enabled||initial.preference.enabled!==initial.enabled)fail();
  }
  const last=record.history.at(-1)!;
  if(last.kind==='change'){
   const receipt=versions.get('orderChanges:'+last.commandId+'@1');
   if(!receipt||receipt.row.mutation_id!==row.mutation_id||!equal(receipt.value.record,record))fail();
  }
 }
 for(const {row,value:receipt} of changes){
  if(await hash(canonicalOrderJSON(receipt.submitted))!==receipt.requestHash)fail();
  const grant=at<Grant>('grants',receipt.submitted.grantId,row),entry=at<Entry>('entries',receipt.submitted.entryId,row);
  if(!grant||!entry||grant.userId!==receipt.actorId||grant.revoked||!grantAllows(grant,'score')||!grant.entryIds.includes(entry.id)||entry.eventId!==grant.eventId||!Number.isFinite(Date.parse(grant.expiresAt))||Date.parse(grant.expiresAt)<=Date.parse(receipt.at)||(grant.mode??'digital')==='digital'&&grant.keeperId!==receipt.actorId)fail();
  if(receipt.preference){
   const preference=receipt.preference,stored=versions.get('orderPreferences:'+preference.id+'@'+preference.revision);
   if((grant.mode??'digital')!=='digital'||grant.keeperId!==receipt.actorId||preference.keeperId!==grant.keeperId||preference.archerId!==entry.archerId||!stored||stored.row.mutation_id!==row.mutation_id||!equal(stored.value,preference))fail();
  }
  if(receipt.record){
   const record=receipt.record,stored=versions.get('orderRecords:'+record.id+'@'+record.revision);
   if(record.eventId!==grant.eventId||record.roundId!==roundIdOf(grant)||record.entryId!==entry.id||record.keeperId!==grant.keeperId||record.slot!==grant.slot||record.source!==(grant.mode??'digital')||!stored||stored.row.mutation_id!==row.mutation_id||!equal(stored.value,record))fail();
  }
 }
 for(const {row,value} of versions.values())if(row.collection==='orderPreferences'){
  const preference=value as OrderPreference,receipt=versions.get('orderChanges:'+preference.commandId+'@1');
  if(!receipt||receipt.row.mutation_id!==row.mutation_id||!equal(receipt.value.preference,preference))fail();
 }
}

/** A captured reference must point to a declaration already retained when the
 * score was received. A later append never changes the original reference. */
export function validateScoreOrderHistory(rows:readonly Row[],audit:readonly {mutation_id?:string;kind:string;entry_id:string|null;before_json:string|null;after_json:string|null;reason:string|null}[],operations:readonly {id:string;mutation_id?:string;body:string;status:string}[],reassignments:ReadonlySet<string>=new Set()):void{
 const records=new Map<string,OrderRecord>(),scores=new Map<string,ScoreEnd>();
 const operationsByMutation=new Map<string,{id:string;body:string;status:string}>();
 for(const item of operations)if(item.mutation_id)operationsByMutation.set(JSON.stringify([item.mutation_id,item.id]),item);
 const corrections=new Map<string,typeof audit>();
 for(const item of audit)if(item.mutation_id&&item.kind==='score-correction')corrections.set(item.mutation_id,[...(corrections.get(item.mutation_id)??[]),item]);
 for(const row of rows){
  if(row.collection==='orderRecords'){
   if(row.deleted)fail();
   records.set(row.entity_id,JSON.parse(row.body) as OrderRecord);
   continue;
  }
  if(row.collection!=='scores')continue;
  const score=JSON.parse(row.body) as ScoreEnd,prior=scores.get(row.entity_id),ref=score.orderDeclaration;
  if(prior&&!equal(prior.orderDeclaration??null,ref??null))fail();
  if(row.deleted){
   if(!reassignments.has(row.mutation_id)||!prior||prior.source!=='paper'||ref)fail();
   scores.delete(row.entity_id);
   continue;
  }
  if(ref){
   const record=records.get(ref.recordId),declaration=record?.history.find(item=>item.id===ref.declarationId);
   if(score.source!=='digital'||!record||!declaration||record.id!==ref.recordId||orderScopeKey(record)!==orderScopeKey({eventId:score.eventId,roundId:roundIdOf(score),entryId:score.entryId,keeperId:score.keeperId,slot:score.slot,source:score.source})||declaration.firstEnd>score.end)fail();
   if(!prior&&score.orderKnown!==declaration.enabled)fail();
   if(!prior||score.lastOperationId!==prior.lastOperationId){
    const operation=operationsByMutation.get(JSON.stringify([row.mutation_id,score.lastOperationId]));
    if(!operation||operation.status!=='received')fail();
    let captured:any;try{captured=JSON.parse(operation.body);}catch{fail();}
    if(captured.kind!=='correction'&&(!equal(captured.orderDeclaration??null,ref)||captured.orderKnown!==score.orderKnown))fail();
    if(captured.kind==='correction'&&!((corrections.get(row.mutation_id)??[]).some(item=>item.reason?.trim()&&item.entry_id===score.entryId)))fail();
   }
  }
  if(ref&&prior&&prior.orderKnown!==score.orderKnown){
   const matches=(corrections.get(row.mutation_id)??[]).filter(item=>{
    if(!item.reason?.trim()||item.entry_id!==score.entryId)return false;
    try{return equal(JSON.parse(item.before_json??'null'),prior)&&equal(JSON.parse(item.after_json??'null'),score);}catch{return false;}
   });
   if(matches.length!==1)fail();
  }
  scores.set(row.entity_id,score);
 }
}
