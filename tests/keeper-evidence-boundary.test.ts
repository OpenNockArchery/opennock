import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {describe,expect,it,vi} from 'vitest';
import {encodeCardRaster} from '../src/domain/card-raster';
import {evidenceDigest,type EvidenceUploadCommand} from '../src/domain/evidence-upload';
import type {Evidence,Grant,ScoreEnd,User} from '../src/domain/types';
import {filterBootstrap,rawBootstrap} from '../src/server/access';
import {get,site} from '../src/server/db';
import {evidenceRoutes} from '../src/server/evidence';
import {HOSTED_PROVIDER_ID} from '../src/server/hosted-contract';
import type {AppEnv} from '../src/server/index';
import {eventReviewFixture} from './event-review-fixture';

const png=(shade:number)=>encodeCardRaster(new Uint8ClampedArray([shade,50,90,255]),1,1);

async function prepare(){
 const f=await eventReviewFixture();
 const {db,sql,env,manager:coach,other:partner,owner,entry,round,event}=f;
 // The event fixture has a per-database statement class for reads and
 // batches. Upload reservations also issue individual prepared writes.
 const prepareStatement=db.prepare.bind(db);
 db.prepare=query=>{
  const stmt=prepareStatement(query),bind=stmt.bind.bind(stmt);
  stmt.bind=(...values)=>{
   const bound=bind(...values);
   bound.run=async<T>()=>(await db.batch<T>([bound]))[0];
   return bound;
  };
  return stmt;
 };
 const files=new Map<string,{bytes:Uint8Array;customMetadata:Record<string,string>}>();
 let onRead:(()=>void)|undefined;
 env.EVIDENCE={
  async put(key:string,bytes:Uint8Array,options:{customMetadata:Record<string,string>}){
   files.set(key,{bytes:bytes.slice(),customMetadata:options.customMetadata});
  },
  async get(key:string){
   const stored=files.get(key);
   if(!stored)return null;
   onRead?.();
   return {body:stored.bytes.slice().buffer,size:stored.bytes.length,customMetadata:stored.customMetadata};
  }
 } as unknown as R2Bucket;
 const app=new Hono<AppEnv>();
 app.use('*',async(c,next)=>{
  const reader=[owner,coach,partner].find(actor=>actor.id===c.req.header('X-Test-User'));
  if(!reader)throw Error('Expected a test actor.');
  c.set('user',reader);
  await next();
 });
 app.onError(error=>{if(error instanceof HTTPException)return error.getResponse();throw error;});
 evidenceRoutes(app);
 coach.roles=['scorer','coach'];
 sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run(JSON.stringify(coach.roles),coach.id);
 const task=(actor:User,slot:'A'|'B'):Grant=>({
  id:'grant-'+slot,eventId:event.id,roundId:round.id,policyDeclarationId:'initial',entryIds:[entry.id],
  userId:actor.id,keeperId:actor.id,keeperName:actor.name,slot,mode:slot==='A'?'digital':'paper',
  actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z',
 });
 const partial=await get<ScoreEnd>(db,1,'scores','score-A');
 await f.seed([
  {collection:'people',id:entry.archerId,before:null,body:{id:entry.archerId,name:entry.name,bowTypes:[entry.bow],fields:{},coachIds:[coach.id],guardianIds:[]}},
  {collection:'scores',id:'score-A',before:partial,body:{...partial!.body,marks:[],revision:2}},
  {collection:'grants',id:'grant-B',before:null,body:task(partner,'B')},
 ]);
 const assign=(changes:Partial<Grant>={})=>f.seed([{collection:'grants',id:'grant-A',before:null,body:{...task(coach,'A'),...changes}}]);
 const view=async(user=coach)=>filterBootstrap(await rawBootstrap(db,await site(db),user),user);
 const file=(id:string,user=coach)=>app.request('/api/evidence/'+id+'/file',{headers:{'X-Test-User':user.id}},env);
 async function planUpload(bytes:Uint8Array<ArrayBuffer>,name:string,fields:Partial<EvidenceUploadCommand>={},actor=owner){
  const command:EvidenceUploadCommand={id:crypto.randomUUID(),siteId:(await site(db)).site_id,generation:1,
   actorId:actor.id,eventId:event.id,roundId:round.id,entryId:entry.id,slot:'A',kind:'scorecard',
   name,bytes:bytes.length,hash:await evidenceDigest(bytes),...fields};
  const send=()=>{
   const form=new FormData();
   form.set('command',JSON.stringify(command));
   form.set('file',new File([bytes],name,{type:'image/png'}));
   return app.request('/api/evidence',{method:'POST',headers:{'X-Test-User':actor.id},body:form},env);
  };
  return {command,send};
 }
 async function upload(...args:Parameters<typeof planUpload>){
  const {command,send}=await planUpload(...args),response=await send();
  expect(response.status,await response.clone().text()).toBe(200);
  const {evidence}=await response.json() as {evidence:Evidence&{_version:number}};
  if(command.kind==='scorecard'&&!command.extract&&command.entryId){
   const bound=await app.request('/api/evidence/'+evidence.id,{method:'POST',headers:{'X-Test-User':owner.id,'Content-Type':'application/json'},
    body:JSON.stringify({_version:evidence._version,pages:[{page:1,status:'bound',entryId:entry.id}]})},env);
   expect(bound.status,await bound.clone().text()).toBe(200);
  }
  return evidence;
 }
 const photo=(bytes:Uint8Array<ArrayBuffer>,name:string,actor=owner)=>upload(bytes,name,{
  kind:'photo',slot:null,photoContext:{kind:'end',entryId:entry.id,end:1}
 },actor);
 const pause=(id:string,version:number)=>app.request('/api/evidence/'+id+'/pause-sharing',{
  method:'POST',headers:{'X-Test-User':owner.id,'Content-Type':'application/json'},
  body:JSON.stringify({_version:version,reason:'wrong-archer'})
 },env);
 return {...f,coach,partner,assign,view,file,planUpload,upload,photo,pause,duringRead:(run:()=>void)=>{onRead=run;}};
}

describe('independent keeper evidence',()=>{
 it.each(['scan','photo'])('withholds a partner scan and identical photo when the %s arrived first',async first=>{
  const f=await prepare(),bytes=png(12);
  const scan=()=>f.upload(bytes,'record-B.png',{slot:'B'});
  const photo=()=>f.photo(bytes,'record-B-ten.png',f.partner);
  const [card,alias]=first==='scan'?[await scan(),await photo()]:[await photo(),await scan()].reverse();
  expect((await f.file(card.id)).status).toBe(200);
  await f.assign();
  const own=await f.photo(png(23),'my-target.png',f.coach);
  const view=await f.view();
  expect(view.scores.map(score=>score.slot)).toEqual(['A']);
  expect(view.evidence.map(file=>file.id)).toEqual([own.id]);
  expect(JSON.stringify(view)).not.toContain(alias.name);
  expect(JSON.stringify(view)).not.toContain(card.hash);
  for(const id of [card.id,alias.id])expect((await f.file(id)).status).toBe(404);
  expect((await f.file(own.id)).status).toBe(200);
 });
 it('checks the source before saving a photo of a partner’s private card',async()=>{
  const f=await prepare(),bytes=png(39);
  const card=await f.upload(bytes,'original-B.png',{slot:'B'});
  await f.assign();
  const photo={slot:null,kind:'photo',photoContext:{kind:'end',entryId:f.entry.id,end:1}} as const;
  const blocked=await f.planUpload(bytes,'another-copy.png',photo,f.coach);
  expect((await blocked.send()).status).toBe(404);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM evidence_uploads WHERE command_id=?').get(blocked.command.id)).toEqual({n:0});
  expect((await f.file(card.id,f.owner)).status).toBe(200);
 });
 it('protects both the paper keeper and a separate scribe without treating keeper identity as an assignment',async()=>{
  const f=await prepare();
  const a=await f.upload(png(15),'record-A.png'),b=await f.upload(png(29),'record-B.png',{slot:'B'});
  await f.assign({mode:'paper',userId:f.owner.id});
  for(const actor of [f.coach,f.owner]){
   const view=await f.view(actor);
   expect(view.scores.some(score=>score.slot==='B')).toBe(false);
   expect(view.evidence.some(file=>file.id===b.id)).toBe(false);
   expect((await f.file(b.id,actor)).status).toBe(404);
  }
  expect((await f.file(a.id,f.owner)).status).toBe(200);
  const namedOnly=await f.view({...f.coach,roles:['scorer']});
  expect(namedOnly.entries).toEqual([]);
  expect(namedOnly.evidence).toEqual([]);
  expect(namedOnly.grants).toEqual([]);
 });
 it('limits an administrator named as the keeper to actual upload assignments',async()=>{
  const f=await prepare();
  await f.assign({mode:'paper',keeperId:f.owner.id,keeperName:f.owner.name});
  const photo={slot:null,kind:'photo',photoContext:{kind:'end',entryId:f.entry.id,end:1}} as const;
  for(const fields of [{},photo]){
   const blocked=await f.planUpload(png(16),'not-assigned.png',fields,f.owner);
   expect((await blocked.send()).status).toBe(403);
  }
  expect(f.sql.prepare('SELECT COUNT(*) n FROM evidence_uploads').get()).toEqual({n:0});
  expect((await (await f.planUpload(png(30),'assigned.png',{},f.coach)).send()).status).toBe(200);
 });
 it.each(['scan','photo'])('protects the %s upload commit and exact receipt during loss of session',async kind=>{
  const f=await prepare();
  await f.assign();
  const {command,send}=await f.planUpload(png(87),'pending.png',kind==='scan'?{}:{
   kind:'photo',slot:null,photoContext:{kind:'end',entryId:f.entry.id,end:1}
  },f.coach);
  const expiry=(value:number)=>{f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').run(value,f.coach.id);};
  const reservation=()=>f.sql.prepare('SELECT status,receipt FROM evidence_uploads WHERE command_id=?').get(command.id);
  const count=()=>f.sql.prepare("SELECT COUNT(*) n FROM aggregates WHERE collection='evidence'").get();
  f.before(async()=>expiry(0));
  const rejected=await send();
  expect(rejected.status).toBe(409);
  expect(reservation()).toEqual({status:'pending',receipt:null});
  expect(count()).toEqual({n:0});
  expiry(Date.now()+60_000);
  const received=await send();
  expect(received.status).toBe(200);
  const {receipt}=await received.json() as {receipt:{commandId:string}};
  expect(receipt.commandId).toBe(command.id);
  expect(count()).toEqual({n:1});
  f.afterRead(query=>query.includes('FROM evidence_uploads WHERE command_id='),async()=>expiry(0));
  const hidden=await send();
  expect(hidden.status).toBe(404);
  const text=await hidden.text();
  expect(text).not.toContain(command.id);
  expect(text).not.toContain(command.hash);
  expect(text).not.toContain(command.name);
  expiry(Date.now()+60_000);
  const retry=await send();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({receipt});
  expect(count()).toEqual({n:1});
 });
 it.each(['scan','photo','extract'] as const)('rechecks the reader after fetching the %s',async kind=>{
  const f=await prepare();
  await f.assign();
  const source=await f.upload(png(52),'permitted.png',kind==='extract'?{entryId:null,slot:null}:{});
  const item=kind==='scan'?source:kind==='photo'?await f.photo(png(31),'target.png',f.coach):
   await f.upload(png(33),'extract.png',{extract:{originalId:source.id,originalHash:source.hash,originalVersion:1,
    page:1,rotation:0,sourceWidth:1,sourceHeight:1,x:0,y:0,width:1,height:1}});
  expect((await f.file(item.id)).status).toBe(200);
  const before=await site(f.db);
  f.duringRead(()=>{
   if(kind==='scan')f.sql.prepare('DELETE FROM "session" WHERE userId=?').run(f.coach.id);
   if(kind==='photo')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.coach.id);
   if(kind==='extract')f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('[]',f.coach.id);
  });
  const denied=await f.file(item.id);
  expect((await site(f.db)).revision).toBe(before.revision);
  expect(denied.status).toBe(404);
  expect(denied.headers.has('Content-Disposition')).toBe(false);
  expect(await denied.text()).not.toContain(item.name);
 });
 it('rechecks a time-limited assignment even when no database rows have changed',async()=>{
  const f=await prepare(),card=await f.upload(png(72),'paper.png',{slot:'B'});
  expect((await f.file(card.id,f.partner)).status).toBe(200);
  const now=vi.spyOn(Date,'now');
  try{
   f.duringRead(()=>{now.mockReturnValue(Date.parse('2099-01-01T00:00:00.000Z'));});
   expect((await f.file(card.id,f.partner)).status).toBe(404);
  }finally{now.mockRestore();}
 });
 it('only a still-authorized administrator can read an original while sharing is paused',async()=>{
  const f=await prepare(),card=await f.upload(png(18),'paused.png');
  const current=await get<Evidence>(f.db,1,'evidence',card.id);
  expect((await f.pause(card.id,current!.version)).status).toBe(200);
  expect((await f.file(card.id)).status).toBe(404);
  expect((await f.file(card.id,f.owner)).status).toBe(200);
  f.duringRead(()=>{f.sql.prepare('UPDATE "session" SET expiresAt=0 WHERE userId=?').run(f.owner.id);});
  expect((await f.file(card.id,f.owner)).status).toBe(404);
 });
 it('honors a hosted sign-out during a download even when the local session still exists',async()=>{
  const f=await prepare(),{env,sql,coach}=f;
  await f.assign();
  const card=await f.upload(png(48),'coach.png');
  const issuer='https://id.example.test',workspace='test-workspace',siteId=(await site(f.db)).site_id;
  Object.assign(env,{APP_ORIGIN:'https://club.example.test',HOSTED_ISSUER:issuer,HOSTED_CLIENT_ID:'test-client',
   HOSTED_CLIENT_SECRET:crypto.randomUUID(),HOSTED_WORKSPACE_ID:workspace,HOSTED_WORKSPACE_NAME:'Test club',WORKSPACE_SITE_ID:siteId});
  sql.exec('UPDATE site SET initialized=1 WHERE id=1');
  sql.prepare('INSERT INTO account(id,providerId,accountId,userId,createdAt,updatedAt) VALUES(?,?,?,?,0,0)')
   .run('identity',HOSTED_PROVIDER_ID,'coach',coach.id);
  sql.prepare('INSERT INTO hosted_identities(issuer,subject,user_id,linked_at) VALUES(?,?,?,?)')
   .run(issuer,'coach',coach.id,new Date().toISOString());
  sql.prepare(`INSERT INTO hosted_enrollments(reservation_id,reservation_hash,workspace_id,site_id,generation,user_id,mutation_id,receipt,created_at)
    SELECT 'test','test',?,?,1,?,id,'{}',? FROM mutations LIMIT 1`).run(workspace,siteId,coach.id,new Date().toISOString());
  sql.prepare('UPDATE "session" SET hostedGeneration=1,hostedMembershipEpoch=0,hostedLogoutVersion=0 WHERE userId=?').run(coach.id);
  expect((await f.file(card.id)).status).toBe(200);
  f.duringRead(()=>{sql.prepare('INSERT INTO hosted_logout_fences(issuer,subject,minimum_version) VALUES(?,?,1)').run(issuer,'coach');});
  expect((await f.file(card.id)).status).toBe(404);
  expect(sql.prepare('SELECT count(*) n FROM "session" WHERE userId=?').get(coach.id)).toEqual({n:1});
 });
});
