import {HTTPException} from 'hono/http-exception';
import type {Entry} from '../domain/types';

interface HistoryRow {mutation_id:string;collection:string;entity_id:string;deleted:number;body:string}
interface AuditRow {mutation_id?:string;kind:string;actor_id:string;entry_id:string|null;before_json:string|null;after_json:string|null;reason:string|null}
const fail=():never=>{throw new HTTPException(400,{message:'A division added after acceptance does not match its retained history.'});};
const json=(value:unknown):string=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const parsed=(value:string|null):any=>{try{return value===null?null:JSON.parse(value);}catch{return fail();}};
const kinds=['division-added','division-corrected'];

/** An added division fills one blank by an attributed change that touches nothing else. Until something
 * else names a division, later attributed corrections may replace it, each with its own decision. */
export function validateEntryDivisionHistory(journal:readonly HistoryRow[],audit:readonly AuditRow[]):void{
 const entries=new Map<string,Entry>(),filled=new Set<string>(),matched=new Set<AuditRow>();
 const decisions=audit.filter(row=>kinds.includes(row.kind));
 const attributed=(kind:string,row:HistoryRow,previous:Entry,entry:Entry)=>{
  const found=decisions.filter(item=>item.kind===kind&&item.entry_id===entry.id&&item.mutation_id===row.mutation_id),[decision]=found;
  if(found.length!==1||!decision.actor_id||!decision.reason?.trim()||parsed(decision.before_json)?.division!==previous.division||
   parsed(decision.after_json)?.division!==entry.division||parsed(decision.after_json)?.eventId!==entry.eventId)fail();
  const {divisionAdded:_flag,division:_division,...rest}=entry,{divisionAdded:_earlier,division:_before,...original}=previous;
  if(json(rest)!==json(original))fail();
  matched.add(decision);
 };
 for(const row of journal){
  if(row.collection!=='entries')continue;
  const entry=parsed(row.body) as Entry,previous=entries.get(row.entity_id);
  if(row.deleted){entries.delete(row.entity_id);filled.delete(row.entity_id);continue;}
  if(previous?.divisionAdded){
   if(entry.divisionAdded!==true||typeof entry.division!=='string'||!entry.division.trim())return fail();
   if(entry.division!==previous.division){
    if(!filled.has(row.entity_id))fail();
    attributed('division-corrected',row,previous,entry);
   }
  }else if(entry.divisionAdded!==undefined){
   if(entry.divisionAdded!==true||!previous||typeof entry.division!=='string'||!entry.division.trim()||previous.division.trim()&&previous.division!==entry.division)return fail();
   attributed('division-added',row,previous,entry);
   if(!previous.division.trim())filled.add(row.entity_id);
  }
  entries.set(row.entity_id,entry);
 }
 if(decisions.length!==matched.size)fail();
}
