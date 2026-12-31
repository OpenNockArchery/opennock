import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {User} from '../domain/types';
import {finishAdminRead} from './admin-read';
import {conflict,findJob,invalid,target,type Job} from './restore-job';
import {hash,id,now,site,type Env} from './db';
import {restoreBundle,type Bundle} from './portability';
import {restoreTarget} from './restore-target';

const kinds=['journal','audit','operations'] as const;
type Kind=typeof kinds[number];
const checksum=z.string().regex(/^[0-9a-f]{64}$/);
const begin=z.object({siteId:z.string().min(1).max(256),generation:z.number().int().positive(),
 revision:z.number().int().nonnegative(),checksum}).strict();
const part=z.object({id:z.string().uuid(),index:z.number().int().min(0).max(127),
 pages:z.array(z.object({kind:z.enum(kinds),rows:z.array(z.unknown()).min(1).max(800)}).strict()).min(1).max(3)}).strict();
const finish=z.object({id:z.string().uuid(),checksum,parts:z.number().int().min(1).max(128),
 metadata:z.object({schema:z.literal('opennock-site'),version:z.union([z.literal(1),z.literal(2),z.literal(3),z.literal(4)]),
 siteId:z.string().min(1),generation:z.number().int().positive(),revision:z.number().int().nonnegative(),
 createdAt:z.string().min(1),collections:z.record(z.string(),z.unknown()),evidenceFiles:z.array(z.unknown()),
 evidenceFileExclusions:z.array(z.unknown()).optional()}).strict()}).strict();
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
export async function startRestore(env:Env,user:User,input:unknown){
 const parsed=begin.safeParse(input);
 if(!parsed.success)invalid();
 const {siteId,generation,revision,checksum}=parsed.data;
 const guard=await restoreTarget(env,user,parsed.data);
 const scope=[siteId,generation,revision,user.id,checksum],at=now();
 const results=await env.DB.batch([
  env.DB.prepare(`DELETE FROM restore_jobs WHERE expires_at<=? OR
   (site_id=? AND actor_id=? AND receipt IS NULL AND (generation<>? OR revision<>? OR checksum<>?) AND ${guard.sql})`)
   .bind(at,siteId,user.id,generation,revision,checksum,...guard.args),
  env.DB.prepare(`INSERT OR IGNORE INTO restore_jobs(id,site_id,generation,revision,actor_id,checksum,expires_at)
   SELECT ?,?,?,?,?,?,? WHERE ${guard.sql}`).bind(id(),...scope,new Date(Date.now()+2*3600_000).toISOString(),...guard.args),
  env.DB.prepare(`SELECT id,next_part FROM restore_jobs WHERE site_id=? AND generation=? AND revision=?
   AND actor_id=? AND checksum=? AND receipt IS NULL AND ${guard.sql}`).bind(...scope,...guard.args),
 ]);
 const job=results[2].results[0] as {id:string;next_part:number}|undefined;
 if(!job)conflict();
 return {id:job.id,next:job.next_part};
}

// Keep the original property order for the archive digest. Accept only flat,
// losslessly representable SQLite fields, including the encoded JSON strings.
const layouts={
 journal:{text:['mutation_id','collection','entity_id','body','at'],nullable:[],numeric:['seq','version','deleted']},
 audit:{text:['id','kind','actor_id','at'],nullable:['entry_id','before_json','after_json','reason'],numeric:[]},
 operations:{text:['id','payload_hash','body','receipt','status','entry_id','actor_id','received_at'],nullable:[],numeric:[]}
};
const validText=(s:unknown)=>typeof s==='string'&&!/[\u0000\ud800-\udfff]/u.test(s);
function validateRow(kind:Kind,value:unknown){
 if(!value||typeof value!=='object'||Array.isArray(value))invalid();
 const row=value as Record<string,unknown>,shape=layouts[kind];
 if(shape.text.some(key=>!validText(row[key]))||
  shape.nullable.some(key=>row[key]!==null&&!validText(row[key]))||
  shape.numeric.some(key=>!Number.isSafeInteger(row[key]))||
  (kind==='journal'&&row.deleted!==0&&row.deleted!==1)||
  (row.mutation_id!==undefined&&!validText(row.mutation_id))||
  Object.keys(row).some(key=>key!=='mutation_id'&&![...shape.text,...shape.nullable,...shape.numeric].includes(key)))invalid();
 return row;
}

export async function stageRestore(env:Env,user:User,input:unknown){
 const parsed=part.safeParse(input);
 if(!parsed.success)invalid('The upload part is incomplete or too large.');
 const {id:key,index,pages}=parsed.data;
 const job=await findJob(env,user,key);
 if(job.receipt||job.next_part<index)conflict();
 const guard=await restoreTarget(env,user,target(job));
 const payloads=pages.map(({kind,rows})=>{
  for(const row of rows)validateRow(kind,row);
  const payload=JSON.stringify(rows),length=bytes(payload);
  if(length>1_500_000)invalid('A page of history exceeds 1.5 MB.',413);
  return {kind,payload,length,count:rows.length};
 });
 const length=payloads.reduce((n,p)=>n+p.length,0),count=payloads.reduce((n,p)=>n+p.count,0);
 const positions=pages.map(p=>kinds.indexOf(p.kind));
 if(positions.some((n,i)=>i>0&&n<positions[i-1]))invalid();
 if(index===job.next_part){
  if(positions[0]<job.last_kind)invalid();
  if(job.byte_count+length>90_000_000||job.row_count+count>100_000)invalid('This export has too much history.',413);
 }
 const digest=await hash(JSON.stringify(pages)),nonce=id();
 const results=await env.DB.batch([
  env.DB.prepare(`UPDATE restore_jobs SET next_part=next_part+1,page_count=page_count+?,
   row_count=row_count+?,byte_count=byte_count+?,last_kind=?,attempt=? WHERE id=? AND next_part=? AND
   receipt IS NULL AND expires_at>? AND ${guard.sql}`)
   .bind(pages.length,count,length,positions.at(-1)!,nonce,key,index,now(),...guard.args),
  ...payloads.map(({kind,payload},slot)=>env.DB.prepare(`INSERT INTO restore_pages(job_id,part,slot,kind,part_hash,payload)
   SELECT id,?,?,?,?,? FROM restore_jobs WHERE id=? AND attempt=?`).bind(index,slot,kind,digest,payload,key,nonce)),
  env.DB.prepare(`SELECT part_hash FROM restore_pages WHERE job_id=? AND part=? AND slot=0 AND ${guard.sql}`)
   .bind(key,index,...guard.args),
 ]);
 if((results.at(-1)!.results[0] as {part_hash:string}|undefined)?.part_hash!==digest)conflict();
 return {id:key,next:index+1};
}

type History=Pick<Bundle,Kind>;
async function readHistory(db:D1Database,job:Job){
 const history:History={journal:[],audit:[],operations:[]};
 const bodies=new Map<string,string>();
 let nPages=0,nRows=0,total=0,previous=0;
 for(let i=0;i<job.next_part;i++){
  const {results}=await db.prepare('SELECT slot,kind,payload FROM restore_pages WHERE job_id=? AND part=? ORDER BY slot')
   .bind(job.id,i).all<{slot:number;kind:Kind;payload:string}>();
  if(!results.length||results.length>3)conflict();
  for(const [idx,{slot,kind,payload}] of results.entries()){
   if(slot!==idx||kinds.indexOf(kind)<previous)conflict();
   previous=kinds.indexOf(kind);
   nPages++;total+=bytes(payload);
   const rows=JSON.parse(payload);
   if(!Array.isArray(rows)||!rows.length||rows.length>800)conflict();
   for(const value of rows){
    const row=validateRow(kind,value);
    // Audits often repeat complete score snapshots from the journal.
    if(kind==='journal')bodies.set(row.body as string,row.body as string);
    if(kind==='audit')for(const key of ['before_json','after_json']){
     const text=row[key];
     if(typeof text==='string')row[key]=bodies.get(text)??text;
    }
    (history[kind] as unknown[]).push(row);
    nRows++;
   }
  }
 }
 if(nPages!==job.page_count||nRows!==job.row_count||total!==job.byte_count)conflict();
 return history;
}

export async function finishRestore(env:Env,user:User,input:unknown){
 const parsed=finish.safeParse(input);
 if(!parsed.success)invalid();
 const {id,parts,checksum,metadata}=parsed.data;
 const job=await findJob(env,user,id);
 if(job.checksum!==checksum||job.next_part!==parts)conflict();
 const metadataDigest=createHash('sha256').update(JSON.stringify(metadata)).digest('hex');
 if(job.receipt){
  const state=await site(env.DB);
  if(job.site_id!==state.site_id||job.generation+1!==state.generation)conflict();
  await finishAdminRead(env,user,{siteId:state.site_id,generation:state.generation,revision:state.revision},'health');
  const saved=JSON.parse(job.receipt);
  if(saved.metadataDigest!==metadataDigest)conflict();
  return saved.result as Awaited<ReturnType<typeof restoreBundle>>;
 }
 await restoreTarget(env,user,target(job));
 const history=await readHistory(env.DB,job);
 const {evidenceFiles,evidenceFileExclusions,...header}=metadata;
 const body={...header,...history,evidenceFiles,...(evidenceFileExclusions?{evidenceFileExclusions}:{})};
 return restoreBundle(env,user,{...body,checksum},{...target(job),id,parts,checksum,metadataDigest,
  pages:job.page_count,rows:job.row_count,files:job.file_count,attempt:job.attempt});
}
