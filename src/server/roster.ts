import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {SignJWT,jwtVerify} from 'jose';
import type {AppEnv} from './index';
import type {Person,User} from '../domain/types';
import {rosterSource,validateRosterRows,rosterPerson,sameRosterPerson,summarizeRoster,type RosterDecision,type RosterInputRow,type RosterPreview,type RosterSummary} from '../domain/roster';
import {commit,get,hash,id,site,type Aggregate,type Env,type Site} from './db';
import {readJson} from './request';
type RosterEnv=Pick<Env,'DB'|'BETTER_AUTH_SECRET'>;
interface PersonMutation {id:string;version:number;body:Person}
interface Plan {state:Site;source:string;fingerprint:string;planHash:string;summary:RosterSummary;mutations:PersonMutation[]}
interface ImportReceipt {id:string;actorId:string;fingerprint:string;result:RosterSummary}
const stable=(value:unknown):string=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
function deny(message:string,status:400|403|409=400):never{throw new HTTPException(status,{message});}
function requireAdmin(user:User){if(!user.roles.includes('admin'))deny('Administrator access is required.',403);}
function parseInput(value:unknown):{source:string;rows:RosterInputRow[];approval?:string}{
  if(!value||typeof value!=='object'||Array.isArray(value))deny('Expected a roster import object.');
  const input=value as Record<string,unknown>;
  try{const source=rosterSource(input.source);validateRosterRows(input.rows);return {source,rows:input.rows as RosterInputRow[],approval:typeof input.approval==='string'?input.approval:undefined};}
  catch(error){return deny(error instanceof Error?error.message:'Invalid roster import.');}
}
async function peopleSnapshot(db:D1Database){
  const initial=await site(db);
  const result=await db.prepare(`SELECT s.site_id,s.generation,s.revision,a.id,a.version,a.body,a.deleted FROM site s
    LEFT JOIN aggregates a ON a.generation=s.generation AND a.collection='people'
    WHERE s.id=1 AND s.generation=? ORDER BY a.id`).bind(initial.generation)
    .all<{site_id:string;generation:number;revision:number;id:string|null;version:number|null;body:string|null;deleted:number|null}>();
  const current=result.results[0];if(!current)deny('The site changed. Prepare a new roster review.',409);
  const state={...initial,site_id:current.site_id,generation:current.generation,revision:current.revision};
  const people=result.results.filter(row=>row.id&&row.body).map(row=>({generation:state.generation,collection:'people',id:row.id!,version:row.version!,body:JSON.parse(row.body!) as Person,deleted:row.deleted??0}));
  return {state,people};
}
export async function planRoster(env:RosterEnv,value:unknown):Promise<Plan>{
  const input=parseInput(value),{state,people}=await peopleSnapshot(env.DB),validated=validateRosterRows(input.rows);
  const existing=new Map<string,Aggregate<Person>[]>();
  for(const person of people){if(person.body.source?.trim()===input.source&&person.body.externalId?.trim()){const key=person.body.externalId.trim();existing.set(key,[...(existing.get(key)??[]),person]);}}
  const mutations:PersonMutation[]=[],byRow=new Map(validated.rows.map(row=>[row.row,row]));
  const decisions:RosterDecision[]=await Promise.all(validated.decisions.map(async decision=>{
    if(decision.action==='rejected')return decision;
    const row=byRow.get(decision.row)!,matches=existing.get(row.externalId)??[];
    if(matches.length>1)return {...decision,action:'rejected' as const,reasons:['This source and stable ID already identify multiple people. Resolve those identities before importing.']};
    if(matches[0]?.deleted)return {...decision,action:'rejected' as const,reasons:['This source and stable ID belong to an archived person. Restore that person explicitly before importing.']};
    const before=matches[0],personId=before?.id??`import:${(await hash(`${input.source}\u0000${row.externalId}`)).slice(0,40)}`;
    if(!before&&people.some(person=>person.id===personId))return {...decision,action:'rejected' as const,reasons:['The generated identity is already in use by another person. Ask an administrator to resolve it.']};
    const body=rosterPerson(row,input.source,personId,before?.body);
    const action=before?(sameRosterPerson(before.body,body)?'unchanged':'updated'):'created';
    if(action!=='unchanged')mutations.push({id:personId,version:(before?.version??0)+1,body});
    return {...decision,action,personId,expectedVersion:before?.version??0};
  }));
  mutations.sort((a,b)=>a.id.localeCompare(b.id));
  const summary=summarizeRoster(decisions),fingerprint=await hash(stable({source:input.source,rows:input.rows})),planHash=await hash(stable({summary,mutations}));
  return {state,source:input.source,fingerprint,planHash,summary,mutations};
}
export async function previewRoster(env:RosterEnv,user:User,input:unknown):Promise<RosterPreview>{
  requireAdmin(user);const plan=await planRoster(env,input),expires=Math.floor(Date.now()/1000)+15*60;
  const approval=await new SignJWT({generation:plan.state.generation,siteId:plan.state.site_id,fingerprint:plan.fingerprint,planHash:plan.planHash})
    .setProtectedHeader({alg:'HS256'}).setIssuer('opennock-roster').setSubject(user.id).setJti(id()).setIssuedAt().setExpirationTime(expires)
    .sign(new TextEncoder().encode(env.BETTER_AUTH_SECRET));
  return {...plan.summary,approval,expiresAt:new Date(expires*1000).toISOString()};
}
export async function commitRoster(env:RosterEnv,user:User,value:unknown):Promise<RosterSummary>{
  requireAdmin(user);const input=parseInput(value);
  if(!input.approval)deny('Review the server preview before importing.');
  let claims:Awaited<ReturnType<typeof jwtVerify>>['payload'];
  try{claims=(await jwtVerify(input.approval,new TextEncoder().encode(env.BETTER_AUTH_SECRET),{issuer:'opennock-roster',algorithms:['HS256']})).payload;}
  catch{return deny('The roster review expired or is invalid. Prepare a new review.',409);}
  const fingerprint=await hash(stable({source:input.source,rows:input.rows}));
  if(claims.sub!==user.id||typeof claims.jti!=='string'||claims.fingerprint!==fingerprint)deny('This review belongs to different input or another administrator.',403);
  for(let attempt=0;attempt<3;attempt++){
    const current=await site(env.DB);
    if(current.site_id!==claims.siteId||current.generation!==claims.generation)deny('The site generation changed. Prepare a new review.',409);
    const previous=await get<ImportReceipt>(env.DB,current.generation,'rosterImports',claims.jti);
    if(previous){
      if(previous.body.actorId!==user.id||previous.body.fingerprint!==fingerprint)deny('This import receipt belongs to another request.',403);
      return previous.body.result;
    }
    const plan=await planRoster(env,input);
    const raced=await get<ImportReceipt>(env.DB,current.generation,'rosterImports',claims.jti);
    if(raced){
      if(raced.body.actorId!==user.id||raced.body.fingerprint!==fingerprint)deny('This import receipt belongs to another request.',403);
      return raced.body.result;
    }
    if(plan.state.generation!==current.generation||plan.planHash!==claims.planHash)deny('The affected roster changed after review. Prepare a new review before importing.',409);
    const receipt:ImportReceipt={id:claims.jti,actorId:user.id,fingerprint,result:plan.summary};
    const rows=JSON.stringify(plan.mutations);
    const saved=await commit(env.DB,plan.state,user,[{collection:'rosterImports',id:claims.jti,before:null,body:receipt}],
      {kind:'roster-import',reason:plan.source,after:{created:plan.summary.created,updated:plan.summary.updated,unchanged:plan.summary.unchanged,rejected:plan.summary.rejected.length,personIds:plan.mutations.map(person=>person.id)}},[],marker=>plan.mutations.length?[
        env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted)
          SELECT ?,'people',json_extract(value,'$.id'),json_extract(value,'$.version'),NULL,NULL,NULL,json_extract(value,'$.body'),0
          FROM json_each(?) WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)
          ON CONFLICT(generation,collection,id) DO UPDATE SET version=excluded.version,body=excluded.body,deleted=0`)
          .bind(plan.state.generation,rows,marker),
        env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at)
          SELECT ?,?,'people',json_extract(value,'$.id'),json_extract(value,'$.version'),json_extract(value,'$.body'),0,?
          FROM json_each(?) WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`)
          .bind(marker,plan.state.generation,new Date().toISOString(),rows,marker),
      ]:[],plan.state.revision);
    if(saved)return plan.summary;
  }
  deny('Other work changed the site during import. Retry this reviewed import; no partial roster was committed.',409);
}
export function rosterRoutes(app:Hono<AppEnv>){
  app.post('/api/admin/import/preview',async c=>{requireAdmin(c.get('user'));return c.json(await previewRoster(c.env,c.get('user'),await readJson(c.req.raw)));});
  app.post('/api/admin/import',async c=>{requireAdmin(c.get('user'));return c.json(await commitRoster(c.env,c.get('user'),await readJson(c.req.raw)));});
}
