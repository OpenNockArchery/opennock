import type {Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {ticketPattern} from '../domain/archer-codes';
import {archerProfile,limitSearch} from './archer-profiles';
import {hash,site} from './db';
import type {AppEnv} from './index';
import {readJson} from './request';

const scope={actor:z.string().min(1),siteId:z.string().min(1),generation:z.number().int().positive()};
const purpose=z.enum(['practice','roster']);
const ticket=z.string().min(1).max(96);
const controls=z.discriminatedUnion('action',[
 z.object({...scope,action:z.literal('create'),purpose}).strict(),
 z.object({...scope,action:z.literal('join'),token:ticket,purpose}).strict(),
 z.object({...scope,action:z.literal('peek'),token:ticket}).strict(),
 z.object({...scope,action:z.literal('list'),token:ticket}).strict(),
 z.object({...scope,action:z.literal('close'),token:ticket}).strict()
]);
const alphabet='ACDEFHJKMNRT3479';
const makeToken=()=>Array.from(crypto.getRandomValues(new Uint8Array(32)),byte=>alphabet[byte%16]).join('').match(/.{4}/g)!.join('-');
const digestOf=(token:string)=>hash('opennock-shoot-v1:'+token);
const active=`EXISTS(SELECT 1 FROM members m JOIN site s ON s.id=1
 WHERE m.user_id=? AND m.active=1 AND s.site_id=? AND s.generation=?)`;
const open=`q.digest=? AND q.expires>? AND q.site_id=? AND q.generation=? AND ${active}
 AND EXISTS(SELECT 1 FROM members host WHERE host.user_id=q.host_id AND host.active=1)`;

export async function purgeShootJoins(db:D1Database){
 await db.prepare('DELETE FROM shoot_join_sessions WHERE expires<=?').bind(Date.now()).run();
}

export async function shootJoin(c:Context<AppEnv>){
 const parsed=controls.safeParse(await readJson(c.req.raw,1024));
 if(!parsed.success)throw new HTTPException(400,{message:'Check the shoot code.'});
 const input=parsed.data,user=c.get('user'),db=c.env.DB,state=await site(db);
 if(input.actor!==user.id||input.siteId!==state.site_id||input.generation!==state.generation)
  throw new HTTPException(403,{message:'Sign in again.'});
 const guard=[user.id,state.site_id,state.generation] as const;
 const unavailable=async():Promise<never>=>{
  await purgeShootJoins(db);
  throw new HTTPException(404,{message:'Ask the scorer for a new shoot code.'});
 };
 await limitSearch(db,user);
 if(input.action==='create'){
  const token=makeToken(),digest=await digestOf(token),expires=Date.now()+10*60_000;
  // Replacing the host's session also deletes its waiting list, in one batch.
  const result=await db.batch([
   db.prepare('DELETE FROM shoot_join_sessions WHERE expires<=?').bind(Date.now()),
   db.prepare(`DELETE FROM shoot_join_sessions WHERE host_id=? AND site_id=? AND generation=? AND ${active}`).bind(...guard,...guard),
   db.prepare(`INSERT INTO shoot_join_sessions(digest,host_id,site_id,generation,purpose,expires)
    SELECT ?,?,?,?,?,? WHERE ${active} RETURNING expires`).bind(digest,...guard,input.purpose,expires,...guard)
  ]);
  if(!result[2].results.length)return unavailable();
  return c.json({token,expires});
 }
 const token=input.token.toUpperCase().replace(/[\s-]/g,'').match(/.{1,4}/g)?.join('-');
 if(!token||!ticketPattern.test(token))return unavailable();
 const digest=await digestOf(token);
 const valid=()=>[digest,Date.now(),state.site_id,state.generation,...guard] as const;
 if(input.action==='close'){
  const closed=await db.prepare(`DELETE FROM shoot_join_sessions
   WHERE digest=? AND expires>? AND host_id=? AND site_id=? AND generation=? AND ${active} RETURNING expires`)
   .bind(digest,Date.now(),...guard,...guard).first();
  if(!closed)return unavailable();
  return c.json({closed:true});
 }
 if(input.action==='list'){
  // One snapshot distinguishes an empty queue from a closed or unauthorized one.
  const rows=await db.prepare(`SELECT u.name,p.code FROM shoot_join_sessions q
   LEFT JOIN shoot_join_requests r ON r.digest=q.digest AND r.archer_id IS NOT NULL
   LEFT JOIN members m ON m.user_id=r.archer_id AND m.active=1
   LEFT JOIN "user" u ON u.id=m.user_id
   LEFT JOIN archer_profiles p ON p.user_id=m.user_id AND p.generation=q.generation
   WHERE ${open} AND q.host_id=? ORDER BY r.joined,r.rowid LIMIT 100`)
   .bind(...valid(),user.id).all<{name:string|null;code:string|null}>();
  if(!rows.results.length)return unavailable();
  return c.json({archers:rows.results.filter(r=>r.name!==null&&r.code!==null)});
 }
 // A preview is tied to the exact code and account, without revealing who
 // scanned it to the scorer. Nothing appears on the list until confirmation.
 const binding=await hash('opennock-shoot-preview-v1:'+token+':'+user.id);
 if(input.action==='peek'){
  const args=[...valid(),user.id];
  const [,hosts]=await db.batch<{host:string;expires:number;purpose:'practice'|'roster'}>([
   db.prepare(`INSERT OR IGNORE INTO shoot_join_requests(digest,binding)
    SELECT q.digest,? FROM shoot_join_sessions q WHERE ${open} AND q.host_id<>?`).bind(binding,...args),
   db.prepare(`SELECT u.name AS host,q.expires,q.purpose FROM shoot_join_sessions q JOIN "user" u ON u.id=q.host_id
    WHERE ${open} AND q.host_id<>?`).bind(...args)
  ]);
  if(!hosts.results.length)return unavailable();
  return c.json(hosts.results[0]);
 }
 const eligible=`SELECT 1 FROM shoot_join_sessions q JOIN shoot_join_requests r ON q.digest=r.digest
  WHERE ${open} AND q.host_id<>? AND r.binding=? AND q.purpose=?`;
 if(!await db.prepare(eligible).bind(...valid(),user.id,binding,input.purpose).first())return unavailable();
 await archerProfile(c.env,user,{action:'me',actor:user.id,siteId:state.site_id,generation:state.generation});
 // Recheck the ticket at the write, including replacement or closure while
 // loading the profile. A retried join retains the original queue position.
 const joined=await db.prepare(`UPDATE shoot_join_requests SET archer_id=?,joined=coalesce(joined,?)
  WHERE digest=? AND binding=? AND EXISTS(${eligible})
  AND (archer_id=? OR (SELECT count(*) FROM shoot_join_requests WHERE digest=? AND archer_id IS NOT NULL)<100)
  RETURNING joined`).bind(user.id,Date.now(),digest,binding,...valid(),user.id,binding,input.purpose,user.id,digest).first();
 if(!joined){
  if(await db.prepare(eligible).bind(...valid(),user.id,binding,input.purpose).first())throw new HTTPException(409,{message:'This practice is full.'});
  return unavailable();
 }
 return c.json({joined:true});
}
