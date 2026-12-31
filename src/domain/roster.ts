import type {Person} from './types';
export const ROSTER_LIMITS={fileBytes:5_000_000,expandedBytes:20_000_000,rows:1000,columns:50,sheets:20,cellChars:1000} as const;
export interface RosterInputRow {row:number;externalId:unknown;name:unknown;bowTypes?:unknown;fields?:unknown;issues?:string[]}
export interface RosterRow {row:number;externalId:string;name:string;bowTypes?:string[];fields:Record<string,string>}
export type RosterAction='created'|'updated'|'unchanged'|'rejected';
export interface RosterDecision {row:number;externalId:string;name:string;action:RosterAction;reasons:string[];personId?:string;expectedVersion?:number}
export interface RosterSummary {created:number;updated:number;unchanged:number;rejected:{row:number;reason:string}[];rows:RosterDecision[]}
export interface RosterPreview extends RosterSummary {approval:string;expiresAt:string}
const control=/[\u0000-\u001f\u007f]/;
export function rosterSource(value:unknown):string {
  if(typeof value!=='string'||!value.trim()||value.trim().length>100||control.test(value))throw Error('Source must contain 1–100 plain text characters.');
  return value.trim();
}
export function validateRosterRows(input:unknown):{rows:RosterRow[];decisions:RosterDecision[]} {
  if(!Array.isArray(input)||!input.length||input.length>ROSTER_LIMITS.rows)throw Error(`Choose between 1 and ${ROSTER_LIMITS.rows} roster rows.`);
  const rows:RosterRow[]=[],decisions:RosterDecision[]=[];
  const ids=new Map<string,number>(),lineNumbers=new Map<number,number>();
  for(let i=0;i<input.length;i++){const raw=input[i];if(raw&&typeof raw.externalId==='string'){const key=raw.externalId.trim();if(key)ids.set(key,(ids.get(key)??0)+1);}const row=raw&&Number.isInteger(raw.row)&&raw.row>0?raw.row:i+2;lineNumbers.set(row,(lineNumbers.get(row)??0)+1);}
  for(let i=0;i<input.length;i++){
    const raw=input[i] as RosterInputRow|null,row=raw&&Number.isInteger(raw.row)&&raw.row>0?raw.row:i+2;
    const externalId=typeof raw?.externalId==='string'?raw.externalId.trim():'',name=typeof raw?.name==='string'?raw.name.trim():'';
    const reasons:string[]=[];
    if(!raw||typeof raw!=='object')reasons.push('This row is not a valid record.');
    if((lineNumbers.get(row)??0)>1)reasons.push('Source row number is duplicated.');
    if(raw?.row!==undefined&&(!Number.isInteger(raw.row)||raw.row<1||raw.row>1001))reasons.push('Source row number must be between 1 and 1,001.');
    if(!externalId)reasons.push('A stable text ID is required.');
    else if(externalId.length>200||control.test(externalId))reasons.push('The ID must contain at most 200 plain text characters.');
    if((ids.get(externalId)??0)>1)reasons.push('This ID appears more than once, so each of its rows is left out.');
    if(!name||name.length>200||control.test(name))reasons.push('Name must contain 1–200 plain text characters.');
    let bowTypes:string[]|undefined;
    if(raw?.bowTypes!==undefined){
      if(!Array.isArray(raw.bowTypes)||raw.bowTypes.length>20||raw.bowTypes.some(v=>typeof v!=='string'||!v.trim()||v.trim().length>100||control.test(v)))reasons.push('Bow types must be a list of up to 20 names.');
      else bowTypes=[...new Set((raw.bowTypes as string[]).map(v=>v.trim()))];
    }
    const fields:Record<string,string>=Object.create(null);
    if(raw?.fields!==undefined){
      if(!raw.fields||typeof raw.fields!=='object'||Array.isArray(raw.fields)||Object.keys(raw.fields).length>ROSTER_LIMITS.columns)reasons.push('Additional fields must contain at most 50 text columns.');
      else for(const [key,value]of Object.entries(raw.fields)){
        if(!key.trim()||key.length>100||control.test(key)||['__proto__','constructor','prototype'].includes(key)||typeof value!=='string'||value.length>ROSTER_LIMITS.cellChars)reasons.push('A column name or value is invalid or too long.');
        else fields[key]=value;
      }
    }
    if(raw?.issues!==undefined){
      if(!Array.isArray(raw.issues)||raw.issues.length>20||raw.issues.some(v=>typeof v!=='string'||v.length>300))reasons.push('The row review details are invalid.');
      else reasons.push(...raw.issues);
    }
    const decision:RosterDecision={row,externalId,name,action:reasons.length?'rejected':'created',reasons:[...new Set(reasons)]};decisions.push(decision);
    if(!reasons.length)rows.push({row,externalId,name,bowTypes,fields});
  }
  return {rows,decisions};
}
export function rosterPerson(row:RosterRow,source:string,id:string,before?:Person):Person {
  return {...before,id,name:row.name,externalId:row.externalId,source,bowTypes:row.bowTypes??before?.bowTypes??[],fields:{...before?.fields,...row.fields},coachIds:before?.coachIds??[],guardianIds:before?.guardianIds??[]};
}
export function sameRosterPerson(a:Person,b:Person):boolean {
  const stable=(value:unknown):string=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
  return stable(a)===stable(b);
}
export function summarizeRoster(rows:RosterDecision[]):RosterSummary {
  return {created:rows.filter(r=>r.action==='created').length,updated:rows.filter(r=>r.action==='updated').length,unchanged:rows.filter(r=>r.action==='unchanged').length,rejected:rows.filter(r=>r.action==='rejected').map(r=>({row:r.row,reason:r.reasons.join(' ')})),rows};
}
