import {MAX_ARROWS_PER_END,type Bootstrap,type Preset} from '../domain/types';
import {defaultPreset} from '../domain/seed';
import {validatePreset} from '../domain/scoring';
import {canonicalEventValue} from './event-commands';

export interface PracticeFormatInput {ends:number;arrowsPerEnd:number;distance:number;unit:'m'|'yd';face?:string;recordPolicy:'single'|'double'}
export interface PracticeFormatDraft {siteId:string;generation:number;id:string;item:Preset;attempted:boolean}
export interface PracticeFormatTransport {read:()=>Promise<unknown>;post:(body:{item:Preset})=>Promise<unknown>;save:(draft:PracticeFormatDraft)=>Promise<void>;clear:()=>Promise<void>}
function assert(ok:unknown,message:string):asserts ok {if(!ok)throw Error(message);}
export function buildPracticeFormatDraft(input:PracticeFormatInput,data:Pick<Bootstrap,'siteId'|'generation'>):PracticeFormatDraft {
 assert(Number.isSafeInteger(input.ends)&&input.ends>=1&&input.ends<=1000&&Number.isSafeInteger(input.arrowsPerEnd)&&input.arrowsPerEnd>=1&&input.arrowsPerEnd<=MAX_ARROWS_PER_END,'Choose a supported number of ends and arrows.');
 assert(Number.isFinite(input.distance)&&input.distance>0&&input.distance<=1000&&['m','yd'].includes(input.unit),'Enter a positive shooting distance.');
 const face=input.face?.trim()||'Not specified';
 assert(face.length<=200&&!!face,'Enter a target face of at most 200 characters.');
 const id=crypto.randomUUID(),item:Preset={...defaultPreset,id,name:`Practice · ${input.ends} ends × ${input.arrowsPerEnd} arrows · ${input.distance} ${input.unit}`,version:1,ends:input.ends,arrowsPerEnd:input.arrowsPerEnd,distance:input.distance,unit:input.unit,face,recordPolicy:input.recordPolicy,marks:defaultPreset.marks.map(mark=>({...mark})),openingEnds:Math.min(2,input.ends),closingEnds:Math.min(2,input.ends)};
 assert(item.name.length<=200&&validatePreset(item).length===0,'This format could not be prepared.');
 return {siteId:data.siteId,generation:data.generation,id,item,attempted:false};
}
export function currentPracticeFormat(input:unknown,draft:PracticeFormatDraft):'absent'|'exact' {
 const data=input as Partial<Bootstrap>;
 assert(data?.siteId===draft.siteId&&data.generation===draft.generation&&Array.isArray(data.presets),'Current formats could not be verified. The saved format draft is retained.');
 const rows=data.presets.filter(row=>row.id===draft.id);
 assert(rows.every(row=>{const {_version,...body}=row as Preset&{_version?:number};return body.version===draft.item.version&&canonicalEventValue(body)===canonicalEventValue(draft.item);}), 'This format identity now holds different rules. The saved draft is retained.');
 return rows.length?'exact':'absent';
}
/** Reconcile before any retry because the generic preset endpoint has no command replay. */
export async function runPracticeFormatDraft(original:PracticeFormatDraft,io:PracticeFormatTransport):Promise<Preset> {
 let draft=original;assert(draft.id===draft.item.id,'The saved format identity changed.');
 await io.save(draft);
 if(currentPracticeFormat(await io.read(),draft)==='exact'){await io.clear();return draft.item;}
 draft={...draft,attempted:true};await io.save(draft);
 try{await io.post({item:draft.item});}catch(error){
  try{if(currentPracticeFormat(await io.read(),draft)==='exact'){await io.clear();return draft.item;}}catch{/* Keep the exact draft and original error. */}
  throw error;
 }
 assert(currentPracticeFormat(await io.read(),draft)==='exact','The new format has no verified current rules. The saved draft is retained.');
 await io.clear();return draft.item;
}
