import {accountCode} from '../domain/archer-codes';
import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {limitAccount} from './account-limits';
import {cardFor,checkEdits,extendsPractice,ownScorecard,practiceLifetime,practiceSchema,type Practice,type SavedPractice,type PracticeLibrary} from '../domain/quick-practice';
import {hash,site,type Env,type Site} from './db';
import type {AppEnv} from './index';
import {readJson} from './request';
import type {User} from '../domain/types';

const scope={siteId:z.string().min(1).max(200),generation:z.number().int().positive(),actor:z.string().min(1).max(200)};
const target={id:z.uuid(),guest:z.string().length(4).or(accountCode)};
const commandSchema=z.discriminatedUnion('action',[
 z.object({...scope,action:z.literal('save'),practice:practiceSchema}).strict(),
 z.object({...scope,action:z.literal('library'),offset:z.number().int().min(0)}).strict(),
 z.object({...scope,action:z.literal('read'),id:z.uuid()}).strict(),
 z.object({...scope,action:z.literal('share'),...target}).strict(),
 z.object({...scope,action:z.literal('revoke'),...target}).strict(),
 z.object({...scope,action:z.literal('redeem'),token:z.string().min(1).max(128),person:z.string().min(1).max(200).nullable()}).strict(),
]);
type Session={generation:number;owner:string;id:string;expires:number;version:number;finished:number;body:string};
type DB=D1Database;
const linkedError='This code is unavailable. Check the code and workspace, or ask the scorer for a new one.';
function fail(message:string,status:400|403|404|409|410|413|429=400):never{throw new HTTPException(status,{message});}
const unavailable=()=>fail(linkedError,404);
const changed=()=>fail('This practice changed on another device. Your local scores have been kept.',409);
const active='EXISTS(SELECT 1 FROM site JOIN members ON members.user_id=? AND members.active=1 WHERE site.id=1 AND site.generation=? AND site.site_id=?)';
const guard=(s:Site,u:User)=>[u.id,s.generation,s.site_id] as const;
const byteLength=(text:string)=>new TextEncoder().encode(text).byteLength;
const claimed='EXISTS(SELECT 1 FROM personal_practice_cards WHERE generation=? AND owner=? AND practice=? AND guest=?)';

async function session(db:DB,s:Site,u:User,id:string){
 return db.prepare('SELECT * FROM quick_practices WHERE generation=? AND owner=? AND id=? AND '+active)
  .bind(s.generation,u.id,id,...guard(s,u)).first<Session>();
}
export const practiceQuota={practices:500,bytes:50_000_000};
const full=()=>fail('Your online practice storage is full. This practice is still saved on this device.',413);
// Only this account's rows are measured, and octet_length() reads no body.
const roomForPractice=`(SELECT COUNT(*)<? AND COALESCE(SUM(octet_length(body)),0)+?<=? FROM quick_practices WHERE generation=? AND owner=? AND id<>?)`;
const practiceRoom=(s:Site,u:User,id:string,bytes:number)=>[practiceQuota.practices,bytes,practiceQuota.bytes,s.generation,u.id,id] as const;
const roomForCard=`(SELECT COALESCE(SUM(octet_length(card)),0)+?<=? FROM personal_practice_cards WHERE generation=? AND recipient=?)`;
const cardRoom=(s:Site,u:User,card:string)=>[byteLength(card),practiceQuota.bytes,s.generation,u.id] as const;
const roomForOwnCard=`(${claimed} OR ${roomForCard})`;
const hasRoom=async(db:DB,condition:string,values:readonly (string|number)[])=>!!await db.prepare('SELECT 1 WHERE '+condition).bind(...values).first();
async function save(db:DB,s:Site,u:User,p:Practice){
 const now=Date.now(),body=JSON.stringify(p);
 if(p.created>now+300000||!checkEdits(p))fail('Check the practice time and arrow sequence.');
 const bytes=byteLength(body),mine=ownScorecard(p),card=JSON.stringify(mine);
 if(bytes>1800000)fail('This practice is too large. Keep the device copy.',413);
 // The practice and its own card share one condition, so they are kept together or not at all.
 const cardValues=mine?[s.generation,u.id,p.id,mine.guest.code,...cardRoom(s,u,card)]:[];
 const fits=roomForPractice+(mine?' AND '+roomForOwnCard:''),room=[...practiceRoom(s,u,p.id,bytes),...cardValues];
 const prior=await session(db,s,u,p.id);
 // Reopening a session never restarts its 60-day clock.
 const expires=prior?.expires??Math.min(p.created,now)+practiceLifetime;
 if(expires<=now)fail('The temporary practice has expired.',410);
 let mutation:D1PreparedStatement|undefined;
 if(!prior){
  mutation=db.prepare(`INSERT INTO quick_practices(generation,owner,id,expires,updated,version,finished,body)
    SELECT ?,?,?,?,?,1,?,? WHERE ${active} AND ${fits}
    ON CONFLICT(generation,owner,id) DO NOTHING RETURNING version`)
   .bind(s.generation,u.id,p.id,expires,now,Number(p.finished),body,...guard(s,u),...room);
 }else if(prior.body!==body){
  if(prior.finished||!extendsPractice(p,JSON.parse(prior.body)))changed();
  mutation=db.prepare(`UPDATE quick_practices SET updated=?,version=version+1,finished=?,body=?
   WHERE generation=? AND owner=? AND id=? AND version=? AND finished=0 AND expires>? AND ${active} AND ${fits} RETURNING version`)
   .bind(now,Number(p.finished),body,s.generation,u.id,p.id,prior.version,now,...guard(s,u),...room);
 }
 const refused=async():Promise<never>=>await hasRoom(db,fits,room)?changed():full();
 if(mine){
  // Keep only the self-selected card, and only for the actor. A roster ID is
  // inert metadata. It cannot direct a write to another account or profile.
  // D1 batches are atomic. Check the exact committed body in case a different
  // device finished first. A lost reply may replay but never create two cards.
  const reference=[s.generation,u.id,p.id,mine.guest.code] as const;
  const keep=db.prepare(`INSERT INTO personal_practice_cards(generation,owner,practice,guest,recipient,person,claimed,id,card)
   SELECT generation,owner,id,?,owner,NULL,?,?,? FROM quick_practices
   WHERE generation=? AND owner=? AND id=? AND finished=1 AND expires>? AND body=? AND ${active} AND ${roomForOwnCard}
   ON CONFLICT(generation,owner,practice,guest) DO NOTHING`)
   .bind(mine.guest.code,now,crypto.randomUUID(),card,s.generation,u.id,p.id,now,body,...guard(s,u),...cardValues);
  const verify=db.prepare(`SELECT id FROM personal_practice_cards
    WHERE generation=? AND owner=? AND practice=? AND guest=? AND recipient=? AND person IS NULL AND card=? AND ${active}`)
   .bind(...reference,u.id,card,...guard(s,u));
  const results=await db.batch([...(mutation?[mutation]:[]),keep,verify]);
  if(mutation&&!results[0]?.results.length||!results.at(-1)?.results.length)await refused();
 }else if(mutation&&!await mutation.first())await refused();
 return {id:p.id,actor:u.id,generation:s.generation,siteId:s.site_id,expires,head:p.changes.at(-1)?.id??null,
  count:p.changes.length,finished:p.finished,...(mine?{ownCode:mine.guest.code}:{})};
}
async function library(db:DB,s:Site,u:User,offset:number):Promise<PracticeLibrary>{
 const limit=25;
 const [sessions,cards]=await db.batch<Record<string,unknown>>([
  db.prepare(`SELECT id,expires,version,finished,json_extract(body,'$.copyOf') AS copy,json_extract(body,'$.created') AS created,
   json_array_length(body,'$.guests') AS count,json_extract(body,'$.guests[0].name') AS first
   FROM quick_practices WHERE generation=? AND owner=? AND expires>? AND ${active} ORDER BY updated DESC,id LIMIT ? OFFSET ?`)
   .bind(s.generation,u.id,Date.now(),...guard(s,u),limit+1,offset),
  db.prepare(`SELECT id,claimed,person,card FROM personal_practice_cards c WHERE generation=? AND recipient=? AND ${active}
   AND (c.person IS NULL OR EXISTS(SELECT 1 FROM aggregates a,json_each(a.body,'$.guardianIds') g WHERE a.generation=c.generation AND a.collection='people' AND a.id=c.person AND a.deleted=0 AND g.value=c.recipient))
   ORDER BY claimed DESC,id LIMIT ? OFFSET ?`).bind(s.generation,u.id,...guard(s,u),limit+1,offset)
 ]);
 return {
  practices:sessions.results.slice(0,limit).map(r=>({id:String(r.id),copy:!!r.copy,created:Number(r.created),count:Number(r.count),first:String(r.first),expires:Number(r.expires),finished:!!r.finished,version:Number(r.version)})),
  cards:cards.results.slice(0,limit).map(r=>({id:String(r.id),claimed:Number(r.claimed),person:typeof r.person==='string'?r.person:null,card:JSON.parse(String(r.card))})),
  more:sessions.results.length>limit||cards.results.length>limit,moreCards:cards.results.length>limit,
 };
}
async function read(db:DB,s:Site,u:User,id:string):Promise<SavedPractice>{
 const prior=await session(db,s,u,id);
 if(!prior||prior.expires<=Date.now())fail('This practice is unavailable or expired.',404);
 const args=[s.generation,u.id,id] as const;
 const links=await db.prepare(`SELECT guest,'issued' AS status FROM quick_links WHERE generation=? AND owner=? AND practice=?
  UNION ALL SELECT guest,'linked' FROM personal_practice_cards WHERE generation=? AND owner=? AND practice=?`)
  .bind(...args,...args).all<{guest:string;status:'issued'|'linked'}>();
 const status:SavedPractice['links']={};
 for(const row of links.results)if(status[row.guest]!=='linked')status[row.guest]=row.status;
 return {practice:JSON.parse(prior.body),expires:prior.expires,version:prior.version,links:status};
}
const alphabet='ACDEFHJKMNRT3479';
const tokenDigest=(token:string)=>hash('quick-card-v1:'+token);
async function issue(db:DB,s:Site,u:User,id:string,guest:string){
 const prior=await session(db,s,u,id);
 if(!prior||!prior.finished||prior.expires<=Date.now()||!(JSON.parse(prior.body) as Practice).guests.some(g=>g.code===guest&&!g.self))unavailable();
 // The short label never authorizes a read. Only a digest of the separate,
 // 128-bit single-use secret is retained. Re-issuing replaces it atomically.
 const token=Array.from(crypto.getRandomValues(new Uint8Array(32)),v=>alphabet[v%16]).join('');
 const args=[s.generation,u.id,id,guest] as const;
 const ok=await db.prepare(`INSERT INTO quick_links(generation,owner,practice,guest,digest)
  SELECT ?,?,?,?,? WHERE ${active} AND NOT ${claimed}
  AND EXISTS(SELECT 1 FROM quick_practices WHERE generation=? AND owner=? AND id=? AND finished=1 AND expires>?)
  ON CONFLICT(generation,owner,practice,guest) DO UPDATE SET digest=excluded.digest RETURNING guest`)
  .bind(...args,await tokenDigest(token),...guard(s,u),...args,s.generation,u.id,id,Date.now()).first();
 if(!ok)fail('This card is already linked or unavailable.',409);
 return {token:token.match(/.{4}/g)!.join('-'),guest,id,expires:prior!.expires};
}
async function claim(db:DB,s:Site,u:User,person:string|null,source:{token:string}){
 const digest=await tokenDigest(source.token.toUpperCase().replace(/[\s-]/g,''));
 const found=await db.prepare(`SELECT p.*,l.guest FROM quick_links l JOIN quick_practices p
  ON p.generation=l.generation AND p.owner=l.owner AND p.id=l.practice
  WHERE l.digest=? AND l.generation=? AND p.expires>? AND p.finished=1 AND ${active}`)
  .bind(digest,s.generation,Date.now(),...guard(s,u)).first<Session&{guest:string}>();
 if(!found||!found.finished||found.expires<=Date.now())return unavailable();
 const guest=found.guest;
 const practice:Practice=JSON.parse(found.body);
 if(!practice.guests.some(g=>g.code===guest&&!g.self))return unavailable();
 const card=cardFor(practice,guest),ref=[s.generation,found.owner,found.id,guest] as const;
 const id=crypto.randomUUID(),now=Date.now();
 const room=cardRoom(s,u,JSON.stringify(card));
 // Consent is always the recipient's signed-in action. Nobody, including an
 // administrator, can push a card into an unrelated person's account. Check the
 // live profile relationship and the live invitation in the insert itself.
 const inserted=await db.prepare(`INSERT INTO personal_practice_cards(generation,owner,practice,guest,recipient,person,claimed,id,card)
   SELECT ?,?,?,?,?,?,?,?,? WHERE ${active}
   AND EXISTS(SELECT 1 FROM quick_practices p JOIN members m ON p.owner=m.user_id AND m.active=1 WHERE p.generation=? AND p.owner=? AND p.id=? AND p.finished=1 AND p.expires>?)
   AND EXISTS(SELECT 1 FROM quick_links WHERE generation=? AND owner=? AND practice=? AND guest=? AND digest=?)
   AND (? IS NULL OR EXISTS(SELECT 1 FROM aggregates a,json_each(a.body,'$.guardianIds') g WHERE a.generation=? AND a.collection='people' AND a.id=? AND a.deleted=0 AND g.value=?))
   AND ${roomForCard}
   ON CONFLICT(generation,owner,practice,guest) DO NOTHING RETURNING id`)
  .bind(...ref,u.id,person,now,id,JSON.stringify(card),...guard(s,u),s.generation,found.owner,found.id,now,
    ...ref,digest,person,s.generation,person,u.id,...room).first();
 if(!inserted)return await hasRoom(db,roomForCard,room)?unavailable():fail('Your online practice storage is full.',413);
 return {id,card,claimed:now,person};
}
export async function privatePractice(env:Env,user:User,input:unknown){
 const parsed=commandSchema.safeParse(input);
 if(!parsed.success)fail('Check the practice details.');
 const command=parsed.data,s=await site(env.DB);
 if(user.id!==command.actor||s.site_id!==command.siteId||s.generation!==command.generation)fail('Reopen this workspace before continuing.',403);
 const links=['share','revoke','redeem'].includes(command.action);
 await limitAccount(env.DB,(links?'quick-links:':'quick-scores:')+user.id,links?30:300);
 switch(command.action){
  case 'save':return save(env.DB,s,user,command.practice);
  case 'library':return library(env.DB,s,user,command.offset);
  case 'read':return read(env.DB,s,user,command.id);
  case 'share':return issue(env.DB,s,user,command.id,command.guest);
  case 'redeem':return claim(env.DB,s,user,command.person,command);
  case 'revoke':{
   const args=[s.generation,user.id,command.id,command.guest] as const;
   const revoked=await env.DB.prepare(`DELETE FROM quick_links WHERE generation=? AND owner=? AND practice=? AND guest=? AND ${active}
    AND NOT ${claimed} RETURNING guest`).bind(...args,...guard(s,user),...args).first();
   if(!revoked)fail('This code was already used or is unavailable.',409);
   return {revoked:true};
  }
 }
}
export async function purgePractices(db:DB,now=Date.now()){
 await db.prepare('DELETE FROM quick_practices WHERE rowid IN (SELECT rowid FROM quick_practices WHERE expires<=? ORDER BY expires LIMIT 50)').bind(now).run();
}
export function privatePracticeRoutes(app:Hono<AppEnv>){
 app.post('/api/quick-practice',async c=>c.json(await privatePractice(c.env,c.get('user'),await readJson(c.req.raw))));
}
