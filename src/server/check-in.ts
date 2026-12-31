import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Arrival,Entry,Event,Grant,User} from '../domain/types';
import {actionGrants,arrivalKey,checkedEquipment,equipmentProblems} from '../domain/checkin';
import {commit,earlierSave,get,list,now,site,type Env,type Guard} from './db';
import {readJson} from './request';
import {settled,settledSave} from './settled-read';
const key=z.string().min(1).max(200),version=z.number().int().nonnegative();
const arrivalInput=z.object({eventId:key,archerId:key,arrived:z.boolean(),notes:z.string().max(2000),expectedVersion:version}).strict();
const equipmentInput=z.object({entryId:key,expectedVersion:version,bow:z.string().trim().min(1).max(200),arrowsBrought:z.number().int().min(0).max(1000),ready:z.boolean(),checks:z.record(z.string().min(1).max(200),z.boolean()).refine(value=>Object.keys(value).length<=50),notes:z.string().max(2000)}).strict();
function deny(message:string,status:400|403|404|409=400):never{throw new HTTPException(status,{message});}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const parsed=schema.safeParse(input);if(!parsed.success)deny('Some check-in fields have an invalid format.');return parsed.data;}
const body=(request:Request)=>readJson(request,20000);
const sameChecks=(a:Record<string,boolean>,b:Record<string,boolean>)=>Object.keys(a).length===Object.keys(b).length&&Object.entries(a).every(([id,value])=>b[id]===value);
function permission(user:User,entry:Entry,grants:Grant[]):Guard[]{
  if(user.roles.includes('admin'))return [];
  const grant=actionGrants(user,entry,grants,'check-in')[0] as (Grant&{_version:number})|undefined;
  if(!grant)deny('An explicit check-in assignment is required for this entry.',403);
  return [{collection:'grants',id:grant.id,version:grant._version}];
}
export async function saveArrival(env:Env,user:User,input:unknown){
  const values=parse(arrivalInput,input),state=await site(env.DB),event=await get<Event>(env.DB,state.generation,'events',values.eventId);
  if(!event)deny('Event not found.',404);
  const entries=(await list<Entry>(env.DB,state.generation,'entries')).filter(e=>e.eventId===values.eventId&&e.archerId===values.archerId);
  const grants=await list<Grant>(env.DB,state.generation,'grants');
  const entry=entries.find(e=>user.roles.includes('admin')||actionGrants(user,e,grants,'check-in').length);
  if(!entry)deny('An explicit check-in assignment is required for this archer in this event.',403);
  const guards=permission(user,entry,grants),key=arrivalKey(values.eventId,values.archerId),before=await get<Arrival>(env.DB,state.generation,'arrivals',key);
  const replay=()=>earlierSave<Arrival>(env.DB,state,user,'arrival-checked',{collection:'arrivals',id:key,expectedVersion:values.expectedVersion},
    saved=>saved.arrived===values.arrived&&saved.notes===values.notes);
  if((before?.version??0)!==values.expectedVersion)return {arrival:await replay()??deny('Arrival changed. Refresh before saving.',409)};
  const arrival:Arrival={id:key,eventId:values.eventId,archerId:values.archerId,arrived:values.arrived,notes:values.notes,actorId:user.id,at:now()};
  guards.push({collection:'events',id:event.id,version:event.version},{collection:'entries',id:entry.id,version:(entry as Entry&{_version:number})._version});
  if(!await commit(env.DB,state,user,[{collection:'arrivals',id:key,before,body:arrival}],{kind:'arrival-checked',before:before?.body,after:arrival},guards))return {arrival:await replay()??deny('Arrival or assignment changed. Refresh before saving.',409)};
  return {arrival:{...arrival,_version:(before?.version??0)+1}};
}
export async function saveEquipment(env:Env,user:User,input:unknown){
  const values=parse(equipmentInput,input),state=await site(env.DB),before=await get<Entry>(env.DB,state.generation,'entries',values.entryId);
  if(!before)deny('Entry not found.',404);
  const event=await get<Event>(env.DB,state.generation,'events',before.body.eventId);if(!event)deny('Event not found.',404);
  const grants=await list<Grant>(env.DB,state.generation,'grants'),guards=permission(user,before.body,grants);
  const replay=()=>earlierSave<Entry>(env.DB,state,user,'equipment-checked',{collection:'entries',id:before.id,expectedVersion:values.expectedVersion},({checkIn:saved})=>!!saved&&
    saved.bow===values.bow&&saved.arrowsBrought===values.arrowsBrought&&saved.ready===values.ready&&saved.notes===values.notes&&sameChecks(saved.checks??{},values.checks));
  if(before.version!==values.expectedVersion)return {entry:await replay()??deny('Entry changed. Refresh before saving this equipment check.',409)};
  const problems=equipmentProblems(before.body,event.body,values);if(problems.length)deny(problems.join(' '));
  const entry:Entry={...before.body,checkIn:checkedEquipment(before.body,event.body,values,user.id,now())};
  guards.push({collection:'events',id:event.id,version:event.version});
  if(!await commit(env.DB,state,user,[{collection:'entries',id:entry.id,before,body:entry}],{kind:'equipment-checked',entryId:entry.id,before:before.body.checkIn,after:entry.checkIn},guards))return {entry:await replay()??deny('Equipment or assignment changed. Refresh before saving.',409)};
  return {entry:{...entry,_version:before.version+1}};
}
/** Names for the checks this person can already open. An assignment covers
 * its own entries only, and no other account details are returned. */
export async function readCheckers(env:Env,user:User,eventId:string){
  const state=await site(env.DB),event=await get<Event>(env.DB,state.generation,'events',eventId);
  const read=async<T>(collection:string)=>(await env.DB.prepare('SELECT body FROM aggregates WHERE generation=? AND collection=? AND event_id=? AND deleted=0')
    .bind(state.generation,collection,eventId).all<{body:string}>()).results.map(row=>JSON.parse(row.body) as T);
  const admin=user.roles.includes('admin'),grants=admin?[]:await read<Grant>('grants');
  const entries=event?(await read<Entry>('entries')).filter(entry=>admin||
    actionGrants(user,entry,grants,'check-in').length>0||actionGrants(user,entry,grants,'assign-lane').length>0):[];
  // An unknown event and an event without an assignment look the same.
  if(!event||!admin&&!entries.length)deny('A check-in assignment is required for this event.',403);
  const archers=new Set(entries.map(entry=>entry.archerId));
  const ids=new Set((await read<Arrival>('arrivals')).filter(row=>archers.has(row.archerId)).map(row=>row.actorId));
  for(const entry of entries)if(entry.checkIn)ids.add(entry.checkIn.actorId);
  const checkers=ids.size?(await env.DB.prepare('SELECT id,name FROM "user" WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id')
    .bind(JSON.stringify([...ids])).all<{id:string;name:string}>()).results.map(({id,name})=>({id,name})):[];
  return {eventId,checkers};
}
export function checkInRoutes(app:Hono<AppEnv>){
  app.get('/api/check-in/checkers',settled(async c=>{
    c.header('Cache-Control','private, no-store');
    const {eventId}=parse(z.object({eventId:key}).strict(),c.req.query());
    return c.json(await readCheckers(c.env,c.get('user'),eventId));
  }));
  app.post('/api/arrivals',settledSave(async c=>c.json(await saveArrival(c.env,c.get('user'),await body(c.req.raw)))));
  app.post('/api/check-in',settledSave(async c=>c.json(await saveEquipment(c.env,c.get('user'),await body(c.req.raw)))));
}
