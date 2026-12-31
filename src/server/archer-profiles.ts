import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {accountCode,visibility,type ArcherMatch,type Visibility} from '../domain/archer-codes';
import {bowChoices} from '../domain/bows';
import type {User} from '../domain/types';
import type {AppEnv} from './index';
import {hash,site,type Env,type Site} from './db';
import {readJson} from './request';
import {limitAccount} from './account-limits';

const alphabet='ACDEFHJKMNRT3479';
const random=(n:number)=>Array.from(crypto.getRandomValues(new Uint8Array(n)),v=>alphabet[v%16]).join('');
const scope={actor:z.string().min(1),siteId:z.string().min(1),generation:z.number().int().positive()};
const controls=z.discriminatedUnion('action',[
 z.object({...scope,action:z.literal('me')}).strict(),
 z.object({...scope,action:z.literal('visibility'),visibility}).strict(),
 z.object({...scope,action:z.literal('issue'),kind:z.enum(['ARCHER','CLUB']),bow:z.enum(bowChoices).optional()}).strict(),
 z.object({...scope,action:z.literal('cancel'),kind:z.enum(['ARCHER','CLUB'])}).strict(),
 z.object({...scope,action:z.literal('search'),query:z.string().trim().min(2).max(226)}).strict(),
 z.object({...scope,action:z.literal('scan'),token:z.string().min(1).max(96)}).strict(),
]);
export function archerDigest(kind:'ARCHER'|'CLUB',token:string){
 return hash('opennock-'+kind+'-v1:'+token.toUpperCase().replace(/[\s-]/g,''));
}
export function unavailable():never{throw new HTTPException(404,{message:'Code unavailable. Ask the archer for a new one.'});}
type DB=D1Database;
export async function limitSearch(db:DB,user:User){
 await limitAccount(db,'archer-lookup:'+user.id,40,'Wait a minute before searching again.');
}
const active=`EXISTS(SELECT 1 FROM members m JOIN site s ON s.id=1 WHERE m.active=1 AND m.user_id=? AND s.generation=? AND s.site_id=?)`;
const guard=(s:Site,user:User)=>[user.id,s.generation,s.site_id] as const;
export async function ensureArcherProfile(db:DB,s:Site,user:User){
 const find=()=>db.prepare('SELECT code FROM archer_profiles WHERE generation=? AND user_id=? AND '+active).bind(s.generation,user.id,...guard(s,user)).first();
 if(await find())return;
 for(let attempt=0;attempt<12;attempt++){
  let code=random(6);while(!accountCode.safeParse(code).success)code=random(6);
  await db.prepare(`INSERT OR IGNORE INTO archer_profiles(generation,user_id,code,person_id)
   SELECT ?,?,?,? WHERE ${active}`).bind(s.generation,user.id,code,crypto.randomUUID(),...guard(s,user)).run();
  if(await find())return;
 }
 throw new HTTPException(409,{message:'Reopen your profile.'});
}
// Use the archer's own active membership. A coaching role, an email match or
// management of a child's profile does not make two accounts clubmates.
const currentClubs=`WITH live AS (
 SELECT DISTINCT p.user_id AS member,c.id AS club,json_extract(c.body,'$.name') AS clubName
 FROM archer_profiles p JOIN aggregates a ON a.generation=p.generation AND a.collection='clubMemberships' AND a.deleted=0
   AND json_extract(a.body,'$.personId')=p.person_id
 JOIN aggregates person ON person.generation=a.generation AND person.collection='people' AND person.id=p.person_id AND person.deleted=0
 JOIN aggregates c ON c.generation=p.generation AND c.collection='clubs' AND c.deleted=0 AND json_extract(c.body,'$.active')=1
   AND c.id=json_extract(a.body,'$.clubId')
 JOIN json_each(a.body,'$.periods') d
 WHERE p.generation=? AND EXISTS(SELECT 1 FROM json_each(person.body,'$.guardianIds') WHERE value=p.user_id)
   AND json_extract(d.value,'$.joinedOn')<=date('now') AND (json_extract(d.value,'$.leftOn') IS NULL OR json_extract(d.value,'$.leftOn')>date('now'))
)`;
type Row={code:string;name:string;visibility:Visibility;clubs:string};
const searchKey=(text:string)=>text.trim().replace(/\s+/g,' ').normalize('NFC').toLowerCase();
const project=(row:Row):ArcherMatch=>({
 code:row.code,name:row.visibility==='public'?row.name.trim().split(/\s+/)[0]:row.name,
 clubs:JSON.parse(row.clubs) as string[],
});
export async function archerProfile(env:Env,user:User,input:unknown){
 const result=controls.safeParse(input);
 if(!result.success)throw new HTTPException(400,{message:'Check the archer details.'});
 const v=result.data,s=await site(env.DB),db=env.DB;
 if(v.generation!==s.generation||v.siteId!==s.site_id||v.actor!==user.id)throw new HTTPException(403,{message:'Sign in again.'});
 if(v.action!=='me')await limitSearch(db,user);
 await ensureArcherProfile(db,s,user);
 if(v.action==='search'){
  const [query,code]=splitSearch(v.query);
  if(!code&&query.length<2)return {matches:[]};
  // SQLite lower() is ASCII-only. Compare exactly the fields we can disclose,
  // so a public surname can never affect a match, even after a nonbreaking space.
  const key=searchKey(query),matches:ArcherMatch[]=[];
  const candidates=db.prepare(currentClubs+`,
   shared AS (SELECT member,clubName FROM live WHERE club IN (SELECT club FROM live WHERE member=?))
   SELECT p.code,u.name,p.visibility,
    CASE WHEN p.visibility='public' THEN (SELECT json_group_array(clubName) FROM live WHERE member=p.user_id)
         WHEN p.visibility='club' THEN (SELECT json_group_array(clubName) FROM shared WHERE member=p.user_id) ELSE '[]' END AS clubs
   FROM archer_profiles p JOIN members m ON m.user_id=p.user_id AND m.active=1 JOIN "user" u ON u.id=p.user_id
   WHERE p.generation=? AND p.user_id<>? AND ${active} AND (?='' OR p.code=?) AND p.code>?
    AND ((p.visibility='private' AND p.code=? AND ?<>'')
     OR (p.visibility='club' AND EXISTS(SELECT 1 FROM shared WHERE member=p.user_id))
     OR p.visibility='public')
   ORDER BY p.code LIMIT 100`);
  let after='';
  while(matches.length<12){
   const rows=await candidates.bind(s.generation,user.id,s.generation,user.id,...guard(s,user),code,code,after,code,key).all<Row>();
   for(const row of rows.results){
    const match=project(row),name=searchKey(match.name);
    const found=row.visibility==='private'?name===key:name.startsWith(key)||row.visibility==='public'&&match.clubs.some(c=>searchKey(c).startsWith(key));
    if(found)matches.push(match);
    if(matches.length===12)break;
   }
   if(rows.results.length<100)break;
   after=rows.results.at(-1)!.code;
  }
  return {matches};
 }
 if(v.action==='scan'){
  const digest=await archerDigest('ARCHER',v.token);
  const row=await db.prepare(`DELETE FROM archer_tickets WHERE generation=? AND digest=? AND kind='ARCHER' AND expires>? AND user_id<>?
    AND ${active} AND user_id IN (SELECT user_id FROM members WHERE active=1) RETURNING user_id`)
   .bind(s.generation,digest,Date.now(),user.id,...guard(s,user)).first<{user_id:string}>();
  if(!row)return unavailable();
  const match=await db.prepare(`SELECT p.code,u.name,p.visibility,'[]' AS clubs FROM archer_profiles p JOIN "user" u ON u.id=p.user_id JOIN members m ON m.user_id=u.id AND m.active=1
    WHERE p.generation=? AND p.user_id=? AND ${active}`).bind(s.generation,row.user_id,...guard(s,user)).first<Row>();
  if(!match)return unavailable();
  return {matches:[project(match)]};
 }
 if(v.action==='cancel'){
  await db.prepare('DELETE FROM archer_tickets WHERE generation=? AND user_id=? AND kind=?').bind(s.generation,user.id,v.kind).run();
  return {cancelled:true};
 }
 if(v.action==='issue'){
  if(v.kind==='CLUB'&&!v.bow)throw new HTTPException(400,{message:'Choose a bow.'});
  const raw=random(32),expires=Date.now()+10*60*1000,digest=await archerDigest(v.kind,raw);
  const writes=await db.batch([
   db.prepare('DELETE FROM archer_tickets WHERE expires<=?').bind(Date.now()),
   db.prepare(`INSERT INTO archer_tickets(generation,user_id,kind,digest,expires,bow) SELECT ?,?,?,?,?,? WHERE ${active}
    ON CONFLICT(generation,user_id,kind) DO UPDATE SET digest=excluded.digest,expires=excluded.expires,bow=excluded.bow RETURNING expires`)
    .bind(s.generation,user.id,v.kind,digest,expires,v.bow??null,...guard(s,user))
  ]);
  if(!writes[1].results.length)return unavailable();
  return {token:raw.match(/.{4}/g)!.join('-'),expires};
 }
 if(v.action==='visibility'){
  await db.batch([db.prepare('UPDATE archer_profiles SET visibility=? WHERE generation=? AND user_id=? AND '+active)
   .bind(v.visibility,s.generation,user.id,...guard(s,user)),
   db.prepare('DELETE FROM archer_tickets WHERE generation=? AND user_id=? AND kind=\'ARCHER\'').bind(s.generation,user.id)]);
 }
 const me=await db.prepare(currentClubs+` SELECT p.code,p.visibility,(SELECT json_group_array(clubName) FROM live WHERE member=p.user_id) AS clubs
   FROM archer_profiles p WHERE p.generation=? AND p.user_id=? AND ${active}`).bind(s.generation,s.generation,user.id,...guard(s,user)).first<Row>();
 if(!me)return unavailable();
 return {code:me.code,visibility:me.visibility,clubs:JSON.parse(me.clubs) as string[]};
}
function splitSearch(value:string){
 const match=value.match(/^(?:(.+?)\s+)?#?([ACDEFHJKMNRT3479]{6})$/i);
 if(match&&accountCode.safeParse(match[2].toUpperCase()).success)return [match[1]?.trim()??'',match[2].toUpperCase()];
 return [value,''];
}
export function archerRoutes(app:Hono<AppEnv>){
 app.post('/api/archer-profile',async c=>c.json(await archerProfile(c.env,c.get('user'),await readJson(c.req.raw,4096))));
}
