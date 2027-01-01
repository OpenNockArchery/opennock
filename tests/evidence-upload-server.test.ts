import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {PDFDocument} from 'pdf-lib';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {evidenceDigest,type EvidenceUploadCommand} from '../src/domain/evidence-upload';
import {encodeCardRaster} from '../src/domain/card-raster';
import {uploadRequestHash} from '../src/server/evidence-uploads';
import type {Entry,Event,Evidence,Grant,LaneVisit,Round,User} from '../src/domain/types';
import type {AppEnv} from '../src/server/index';
import {evidenceRoutes} from '../src/server/evidence';
import {canReviewEvidence,filterBootstrap,rawBootstrap} from '../src/server/access';
import {commit,get,site,type Change,type Env} from '../src/server/db';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});

async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const migration of ['0001_initial.sql','0002_operation_journal.sql','0014_evidence_uploads.sql'])sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
 let loseNextBatchReply=false;
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  async first<T=Record<string,unknown>>(){return sql.prepare(this.query).get(...this.values) as T??null;}
  async all<T=Record<string,unknown>>(){return {success:true,results:sql.prepare(this.query).all(...this.values) as T[]};}
  async run(){const result=sql.prepare(this.query).run(...this.values);return {meta:{changes:Number(result.changes)}};}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){sql.exec('BEGIN');try{const results=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');if(loseNextBatchReply&&statements.some(statement=>statement.query.includes("UPDATE evidence_uploads SET status='received'"))){loseNextBatchReply=false;throw Error('lost D1 commit reply');}return results;}catch(error){if(sql.isTransaction)sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},keeper:User={id:'keeper',name:'Keeper',email:'keeper@example.test',roles:['scorer']},reader:User={id:'reader',name:'Reader',email:'reader@example.test',roles:['scorer']};
 for(const user of [owner,keeper,reader])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 const sample=createSampleData('evidence-upload'),event:Event={...sample.events[0],status:'active'},entry=sample.entries[0];
 const preset={...sample.presets[0],ends:1,arrowsPerEnd:1},round:Round={id:event.id,eventId:event.id,name:'Round 1',ordinal:1,presetId:preset.id,presetVersion:1,status:'open',sealedAt:'2026-11-21T09:00:00.000Z',policyDeclarations:[{id:'policy',policy:'single',kind:'initial',effectiveAt:'2026-11-21T09:00:00.000Z',actorId:owner.id,scope:'whole-round'}]};
 const objects=new Map<string,{bytes:Uint8Array;metadata:Record<string,string>}>();let putFailure:'before'|'after'|null=null;
 const env:Env={DB:db,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3),EVIDENCE:{async put(key:string,bytes:Uint8Array,_options:{customMetadata:Record<string,string>}){if(putFailure==='before'){putFailure=null;throw Error('transient put failure');}objects.set(key,{bytes:bytes.slice(),metadata:_options.customMetadata});if(putFailure==='after'){putFailure=null;throw Error('lost R2 put response');}},async delete(key:string){objects.delete(key);},async get(key:string){const value=objects.get(key);return value?{body:value.bytes.buffer.slice(value.bytes.byteOffset,value.bytes.byteOffset+value.bytes.byteLength),size:value.bytes.length,customMetadata:value.metadata}:null;}} as unknown as R2Bucket};
 const save=async(changes:Change[])=>{if(!await commit(db,await site(db),owner,changes))throw Error('Fixture commit failed.');};
 const grant:Grant={id:'upload-grant',eventId:event.id,roundId:round.id,policyDeclarationId:'policy',userId:keeper.id,keeperId:keeper.id,keeperName:keeper.name,entryIds:[entry.id],slot:'A',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
 await save([{collection:'events',id:event.id,before:null,body:event},{collection:'entries',id:entry.id,before:null,body:entry},{collection:'people',id:entry.archerId,before:null,body:sample.people[0]},{collection:'lanes',id:sample.lanes[0].id,before:null,body:sample.lanes[0]},{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},{collection:'rounds',id:round.id,before:null,body:round},{collection:'grants',id:grant.id,before:null,body:grant}]);
 const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{const actor=c.req.header('X-Test-Actor');c.set('user',actor===keeper.id?keeper:actor===reader.id?reader:owner);await next();});app.onError(error=>{if(error instanceof HTTPException)return error.getResponse();throw error;});evidenceRoutes(app);
 const document=await PDFDocument.create();document.addPage([200,200]);const bytes=new Uint8Array(await document.save());
 const command=async(overrides:Partial<EvidenceUploadCommand>={}):Promise<EvidenceUploadCommand>=>{
  const {evidenceDigest}=await import('../src/domain/evidence-upload');
  return {id:'upload-command-1',siteId:(await site(db)).site_id,generation:(await site(db)).generation,actorId:owner.id,eventId:event.id,roundId:round.id,entryId:entry.id,slot:'A',kind:'scorecard',name:'card.pdf',bytes:bytes.length,hash:await evidenceDigest(bytes),...overrides};
 };
 const upload=async(cmd:EvidenceUploadCommand,body=bytes,user=owner,name='card.pdf')=>{const form=new FormData();form.set('command',JSON.stringify(cmd));form.set('file',new File([body],name,{type:name.endsWith('.png')?'image/png':'application/pdf'}));return app.request('/api/evidence',{method:'POST',headers:{'X-Test-Actor':user.id},body:form},env);};
 const post=(path:string,body:unknown,user=owner)=>app.request(path,{method:'POST',headers:{'Content-Type':'application/json','X-Test-Actor':user.id},body:JSON.stringify(body)},env);
 return {sql,db,env,owner,keeper,reader,event,entry,round,bytes,objects,app,command,upload,post,save,setPutFailure:(value:'before'|'after'|null)=>{putFailure=value;},loseNextBatchReply:()=>{loseNextBatchReply=true;}};
}

async function groupPhotoFixture(){
 const f=await fixture(),sample=createSampleData('evidence-upload'),group=sample.groups[0];
 const entries=sample.entries.slice(0,3),[first,second,third]=entries;
 const assignments:LaneVisit[]=entries.slice(0,2).map((entry,i)=>({
  id:'prepared-'+i,kind:'assignment',eventId:f.event.id,roundId:f.round.id,entryId:entry.id,groupId:group.id,laneId:null,
  firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',at:'2026-11-21T09:00:00.000Z',actorId:f.owner.id,
 }));
 const grant=(user:User,entryIds:string[]):Grant=>({id:user.id+'-group-task',eventId:f.event.id,roundId:f.round.id,
  userId:user.id,keeperId:user.id,keeperName:user.name,entryIds,slot:'B',policyDeclarationId:'policy',
  expiresAt:'2099-01-01T00:00:00.000Z',actions:['score'],revoked:false});
 const save=<T extends {id:string}>(collection:string,body:T)=>({collection,id:body.id,body,before:null});
 await f.save([
  ...sample.people.slice(1,3).map(body=>save('people',body)),...entries.slice(1).map(body=>save('entries',body)),
  save('groups',{...group,laneId:null,entryIds:[first.id,second.id]}),
  ...assignments.map(body=>save('laneVisits',body)),
  save('grants',grant(f.owner,[first.id])),save('grants',grant(f.reader,[first.id,third.id])),
 ]);
 const secondGrant=grant(f.keeper,[second.id]);
 const allowSecond=()=>f.save([save('grants',secondGrant)]);
 const move=()=>f.save([
  save('laneVisits',{...assignments[1],id:'leaving',kind:'visit',groupId:null,previousVisitId:assignments[1].id,sequence:1}),
  save('laneVisits',{...assignments[1],id:'joining',kind:'visit',entryId:third.id,sequence:1}),
 ]);
 const png=encodeCardRaster(new Uint8ClampedArray([40,60,70,255]),1,1);
 const photoContext={kind:'group' as const,groupId:group.id,end:1,assignmentIds:assignments.map(a=>a.id)};
 const command=await f.command({id:'group-image',actorId:f.keeper.id,entryId:null,slot:null,kind:'photo',
  name:'group.png',bytes:png.length,hash:await evidenceDigest(png),photoContext});
 const upload=(changes:Partial<EvidenceUploadCommand>={},user=f.keeper)=>f.upload({...command,actorId:user.id,...changes},png,user,command.name);
 const file=(id:string,user:User)=>f.app.request('/api/evidence/'+id+'/file',{headers:{'X-Test-Actor':user.id}},f.env);
 const visible=async(user:User)=>filterBootstrap(await rawBootstrap(f.db,await site(f.db),user),user).evidence;
 return {...f,upload,file,visible,allowSecond,secondGrant,move,photoContext,group,png};
}

describe('group photos',()=>{
 it('requires every subject, including for a scoring admin, and refuses single-card or forged associations',async()=>{
  const f=await groupPhotoFixture(),ref=f.photoContext;
  for(const user of [f.keeper,f.reader,f.owner])expect((await f.upload({},user)).status).toBe(403);
  await f.allowSecond();
  for(const change of [
   {entryId:f.entry.id},{slot:'A'},{kind:'scorecard'},{photoContext:{...ref,groupId:'different'}},
   {photoContext:{...ref,end:2}},{photoContext:{...ref,assignmentIds:['prepared-0','prepared-0']}},
   {photoContext:{...ref,assignmentIds:['prepared-0','unknown']}},{photoContext:{...ref,assignmentIds:['prepared-0']}},
  ] satisfies Partial<EvidenceUploadCommand>[])expect((await f.upload(change)).status).toBe(400);
  expect(f.sql.prepare('SELECT count(*) n FROM evidence_uploads').get()).toEqual({n:0});
  expect(f.objects.size).toBe(0);
 });
 it('keeps an exact receipt after a same-end move without admitting stale pending commands or transferring access',async()=>{
  const f=await groupPhotoFixture();await f.allowSecond();
  f.setPutFailure('after');expect((await f.upload({id:'pending'})).status).toBe(503);
  f.loseNextBatchReply();
  const saved=await f.upload();expect(saved.status,await saved.clone().text()).toBe(200);
  const {evidence,receipt}=await saved.json() as {evidence:Evidence;receipt:unknown};
  expect(evidence).toMatchObject({kind:'photo',entryId:null,slot:null,pages:[],photoContext:f.photoContext});
  await f.move();
  const retry=await f.upload();expect(retry.status).toBe(200);expect(await retry.json()).toMatchObject({receipt});
  const changed={...f.photoContext,assignmentIds:['prepared-0','joining']};
  expect((await f.upload({photoContext:changed})).status).toBe(409);
  expect((await f.upload({id:'current',photoContext:changed})).status).toBe(403);
  for(const id of ['pending','stale'])expect((await f.upload({id})).status).toBe(400);
  expect(f.sql.prepare("SELECT count(*) n FROM aggregates WHERE collection='evidence'").get()).toEqual({n:1});
  expect(f.sql.prepare("SELECT count(*) n FROM evidence_uploads WHERE status='received'").get()).toEqual({n:1});
  expect(await f.visible(f.keeper)).toMatchObject([{id:evidence.id,photoContext:f.photoContext}]);
  const file=await f.file(evidence.id,f.keeper);expect(file.status).toBe(200);expect(new Uint8Array(await file.arrayBuffer())).toEqual(f.png);
  for(const user of [f.reader,f.owner]){
   expect(await f.visible(user)).toEqual([]);
   expect((await f.file(evidence.id,user)).status).toBe(404);
   expect((await f.post('/api/evidence/'+evidence.id,{_version:1,hold:true},user)).status).toBe(403);
  }
  expect((await f.post('/api/evidence/'+evidence.id,{_version:1,entryId:f.entry.id},f.keeper)).status).toBe(409);
  const read=f.env.EVIDENCE.get.bind(f.env.EVIDENCE);
  vi.spyOn(f.env.EVIDENCE,'get').mockImplementationOnce(async key=>{
   const bytes=await read(key);
   f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.keeper.id);
   return bytes;
  });
  expect((await f.file(evidence.id,f.keeper)).status).toBe(404);
  expect((await f.upload()).status).toBe(404);
  f.sql.prepare('UPDATE members SET active=1 WHERE user_id=?').run(f.keeper.id);
  const task=await get<Grant>(f.db,1,'grants',f.secondGrant.id);
  await f.save([{collection:'grants',id:f.secondGrant.id,before:task,body:{...f.secondGrant,revoked:true}}]);
  expect((await f.upload()).status).toBe(403);
  expect((await f.file(evidence.id,f.keeper)).status).toBe(404);
  expect(await f.visible(f.keeper)).toEqual([]);
 });
 it.each(['another update','group move'])('checks the group again after an upload races with %s',async change=>{
  const f=await groupPhotoFixture();await f.allowSecond();
  vi.spyOn(f.env.EVIDENCE,'get').mockImplementationOnce(async()=>{
   if(change==='group move')await f.move();
   else await f.save([{collection:'lanes',id:'extra',before:null,body:{...createSampleData().lanes[0],id:'extra'}}]);
   return null;
  });
  expect((await f.upload()).status).toBe(change==='group move'?409:503);
  expect(await f.visible(f.keeper)).toEqual([]);
  expect((await f.upload()).status).toBe(change==='group move'?400:200);
  expect(f.objects.size).toBe(1);
  expect(await f.visible(f.keeper)).toHaveLength(change==='group move'?0:1);
 });
 it.each(['group first','individual first'])('blocks identical bytes with another audience or as a scorecard, %s',async order=>{
  const f=await groupPhotoFixture();await f.allowSecond();
  const single=()=>f.upload({id:'single',entryId:f.entry.id,photoContext:{kind:'end',entryId:f.entry.id,end:1}},f.reader);
  const card=()=>f.upload({id:'paper',kind:'scorecard',entryId:f.entry.id,slot:'B',photoContext:undefined},f.reader);
  async function unavailable(response:Response){
   expect(response.status).toBe(404);
   expect(await response.text()).toBe('This scan or photo isn’t available.');
  }
  if(order==='group first'){
   expect((await f.upload()).status).toBe(200);
   await unavailable(await single());await unavailable(await card());
   const ref=f.photoContext;
   expect((await f.upload({id:'same-people',photoContext:{...ref,assignmentIds:[...ref.assignmentIds].reverse()}})).status).toBe(200);
   await f.move();
   await unavailable(await f.upload({id:'other-people',photoContext:{...ref,assignmentIds:['prepared-0','joining']}},f.reader));
  }else{
   expect((await single()).status).toBe(200);
   await unavailable(await f.upload());
   expect((await card()).status).toBe(200);
  }
  expect(f.objects.size).toBe(2);
 });
});

describe('recoverable evidence uploads',()=>{
 it('persists the same evidence identity for parallel exact retries and receives one committed attachment',async()=>{
  const f=await fixture(),cmd=await f.command(),responses=await Promise.all([f.upload(cmd),f.upload(cmd)]);
  expect(responses.map(r=>r.status).sort((a,b)=>a-b)).toEqual([200,503]);
  const successful=[...responses.filter(r=>r.status===200),await f.upload(cmd)];expect(successful[1].status).toBe(200);
  const payloads=await Promise.all(successful.map(r=>r.json() as Promise<{evidence:{id:string};receipt:{evidenceId:string;commandId:string}}>));
  expect(payloads[0].evidence.id).toBe(payloads[1].evidence.id);expect(payloads[0].receipt).toMatchObject({evidenceId:payloads[0].evidence.id,commandId:cmd.id});
  expect(f.objects.size).toBe(1);expect(f.sql.prepare('SELECT status FROM evidence_uploads').get()).toEqual({status:'received'});
 });
 it('takes the isolate slot before reading a second body and releases it after the first settles',async()=>{
  const f=await fixture(),cmd=await f.command(),form=new FormData();form.set('command',JSON.stringify(cmd));form.set('file',new File([f.bytes],'card.pdf',{type:'application/pdf'}));
  const template=new Request('http://local/api/evidence',{method:'POST',body:form}),contentType=template.headers.get('Content-Type')!,raw=new Uint8Array(await template.arrayBuffer());
  let begin!:()=>void,continueRead!:()=>void;const started=new Promise<void>(resolve=>{begin=resolve;}),gate=new Promise<void>(resolve=>{continueRead=resolve;});
  const firstBody=new ReadableStream<Uint8Array>({async pull(controller){begin();await gate;controller.enqueue(raw);controller.close();}},{highWaterMark:0});
  const first=f.app.fetch(new Request('http://local/api/evidence',{method:'POST',headers:{'Content-Type':contentType},body:firstBody,duplex:'half'} as RequestInit&{duplex:'half'}),f.env);
  await started;
  let secondConsumed=false;const secondBody=new ReadableStream<Uint8Array>({pull(){secondConsumed=true;}},{highWaterMark:0});
  const second=await f.app.fetch(new Request('http://local/api/evidence',{method:'POST',headers:{'Content-Type':contentType},body:secondBody,duplex:'half'} as RequestInit&{duplex:'half'}),f.env);
  expect(second.status).toBe(503);expect(secondConsumed).toBe(false);
  expect(f.sql.prepare('SELECT count(*) AS count FROM evidence_uploads').get()).toEqual({count:0});
  continueRead();expect((await first).status).toBe(200);expect((await f.upload(cmd)).status).toBe(200);expect(f.objects.size).toBe(1);
 });
 it('refuses an account without an assignment before its body, and frees the slot when a sender stalls',async()=>{
  const f=await fixture();let pulls=0,cancelled=0;
  const send=(user:User)=>f.app.fetch(new Request('http://local/api/evidence',{method:'POST',headers:{'Content-Type':'multipart/form-data; boundary=x','X-Test-Actor':user.id},duplex:'half',
   body:new ReadableStream({pull(){pulls++;return new Promise(()=>{});},cancel(){cancelled++;}},{highWaterMark:0})} as RequestInit&{duplex:'half'}),f.env);
  expect((await send(f.reader)).status).toBe(403);expect(pulls).toBe(0);
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  try{
   const stalled=send(f.owner);await vi.waitFor(()=>expect(pulls).toBe(1),{interval:1});
   expect((await f.upload(await f.command())).status).toBe(503);
   await vi.advanceTimersByTimeAsync(10_000);expect((await stalled).status).toBe(503);expect(cancelled).toBe(1);
  }finally{vi.useRealTimers();}
  expect((await f.upload(await f.command())).status).toBe(200);
 });

 it('stops new uploads at the daily limit but still confirms an earlier one',async()=>{
  const f=await fixture(),command=await f.command();expect((await f.upload(command)).status).toBe(200);
  f.sql.prepare("UPDATE rate_limits SET count=2000000 WHERE key='evidence-day:owner'").run();
  expect((await f.upload(await f.command({id:'upload-command-2'}))).status).toBe(429);expect((await f.upload(command)).status).toBe(200);
 });

 it('recovers an R2 put whose reply was lost without replacing its object or losing the exact retry',async()=>{
  const f=await fixture(),cmd=await f.command();f.setPutFailure('after');
  expect((await f.upload(cmd)).status).toBe(503);expect(f.objects.size).toBe(1);
  const recovered=await f.upload(cmd);expect(recovered.status).toBe(200);expect(f.objects.size).toBe(1);
 });
 it('recovers a committed D1 receipt after the HTTP reply is lost',async()=>{
  const f=await fixture(),cmd=await f.command();f.loseNextBatchReply();const first=await f.upload(cmd);expect(first.status).toBe(200);
  const before=f.objects.size,replay=await f.upload(cmd);expect(replay.status).toBe(200);expect(f.objects.size).toBe(before);
  expect(await replay.json()).toMatchObject({receipt:{commandId:cmd.id}});
 });
 it('blocks a digital keeper from reading, reviewing or uploading the opposite paper original through a legacy grant',async()=>{
  const f=await fixture();
  const paper:Grant={id:'paper',eventId:f.event.id,roundId:f.round.id,policyDeclarationId:'policy',userId:f.keeper.id,
   keeperId:f.reader.id,keeperName:f.reader.name,slot:'B',mode:'paper',entryIds:[f.entry.id],actions:['score','correct'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
  await f.save([{collection:'grants',id:paper.id,before:null,body:paper}]);
  const uploaded=await f.upload(await f.command({slot:'B'}));
  const {evidence}=await uploaded.json() as {evidence:{id:string}};
  const path='/api/evidence/'+evidence.id,body={_version:1,entryId:f.entry.id,slot:'B',pages:[{page:1,status:'bound',entryId:f.entry.id}]};
  expect((await f.post(path,body)).status).toBe(200);
  const read=(actor:string)=>f.app.request(path+'/file',{headers:{'X-Test-Actor':actor}},f.env);
  expect((await read(f.owner.id)).status).toBe(200);
  expect((await read(f.keeper.id)).status).toBe(404);
  expect((await f.post(path,{...body,_version:2},f.keeper)).status).toBe(403);
  const other=await f.command({id:'upload-other',actorId:f.keeper.id,slot:'B'});
  expect((await f.upload(other,f.bytes,f.keeper)).status).toBe(403);
  expect(f.objects.size).toBe(1);
  expect((await f.upload({...other,id:'upload-own',slot:'A'},f.bytes,f.keeper)).status).toBe(200);
 });
 it('keeps the file archer consistent with every bound page and accepts a shared PDF for two archers',async()=>{
  const f=await fixture(),sample=createSampleData('evidence-upload'),other=sample.entries[1],person=sample.people.find(p=>p.id===other.archerId)!;
  await f.save([{collection:'people',id:person.id,before:null,body:person},{collection:'entries',id:other.id,before:null,body:other}]);
  const document=await PDFDocument.create(),entries=[f.entry,other];
  for(const entry of entries)document.addPage([300,200]).drawText(entry.name,{x:20,y:140});
  const bytes=new Uint8Array(await document.save()),cmd=await f.command({bytes:bytes.length,hash:await evidenceDigest(bytes)});
  const uploaded=await f.upload(cmd,bytes);expect(uploaded.status).toBe(200);
  const {evidence}=await uploaded.json() as {evidence:Evidence};
  expect(evidence).toMatchObject({entryId:f.entry.id,pageCount:2});
  const path='/api/evidence/'+evidence.id,pages=entries.map((entry,i)=>({page:i+1,status:'bound',entryId:entry.id}));
  const reject=async(patch:object)=>{
   const changes=()=>f.sql.prepare('SELECT total_changes() AS writes').get(),before=changes();
   expect((await f.post(path,patch)).status).toBe(409);
   expect(changes()).toEqual(before);
  };
  await reject({_version:1,pages});
  await reject({_version:1,entryId:other.id,pages});
  const shared=await f.post(path,{_version:1,entryId:null,pages});
  expect(shared.status).toBe(200);
  expect(await shared.json()).toMatchObject({evidence:{_version:2,entryId:null,pages,jobStatus:'complete'}});
  for(const entry of entries)await reject({_version:2,entryId:entry.id});
  expect(await get<Evidence>(f.db,cmd.generation,'evidence',evidence.id)).toMatchObject({version:2,body:{entryId:null,pages,hash:cmd.hash}});
  expect(new Uint8Array(await (await f.app.request(path+'/file',{},f.env)).arrayBuffer())).toEqual(bytes);
 });
 it('does not disclose an exact replay after its evidence is reassociated outside the uploader scope',async()=>{
  const f=await fixture(),cmd=await f.command({actorId:f.keeper.id}),uploaded=await f.upload(cmd,f.bytes,f.keeper);expect(uploaded.status).toBe(200);
  const {evidence}=await uploaded.json() as {evidence:{id:string}};
  const moved:Entry={...f.entry,id:'other-entry',archerNumber:'other-entry'};
  await f.save([{collection:'entries',id:moved.id,before:null,body:moved}]);
  const reviewed=await f.post('/api/evidence/'+evidence.id,{_version:1,entryId:moved.id,slot:'A',pages:[{page:1,status:'bound',entryId:moved.id}]});expect(reviewed.status).toBe(200);
  expect((await f.upload(cmd,f.bytes,f.keeper)).status).toBe(404);
 });
 it('rejects changed declarations or bytes under the same command id and leaves reservation intact',async()=>{
  const f=await fixture(),cmd=await f.command();expect((await f.upload(cmd)).status).toBe(200);
  expect((await f.upload({...cmd,name:'changed.pdf'})).status).toBe(409);
  const altered=f.bytes.slice();altered[altered.length-1]^=1;
  expect((await f.upload(cmd,altered)).status).toBe(409);
  expect(f.sql.prepare('SELECT count(*) AS count FROM evidence_uploads').get()).toEqual({count:1});
 });
 it('requires current assignment and never deletes bytes on a pending retry failure',async()=>{
  const f=await fixture(),cmd=await f.command();f.setPutFailure('before');expect((await f.upload(cmd)).status).toBe(503);
  expect(f.objects.size).toBe(0);expect(f.sql.prepare('SELECT status FROM evidence_uploads').get()).toEqual({status:'pending'});
  expect((await f.upload({...cmd,actorId:'other'})).status).toBe(403);
  expect(f.sql.prepare('SELECT status FROM evidence_uploads').get()).toEqual({status:'pending'});
 });
 it('stores a scoped flattened extract while withholding its shared original from the recipient',async()=>{
  const f=await fixture(),target:Entry={...f.entry,id:'extract-target',archerNumber:'extract-target'},grant:Grant={id:'extract-reader-grant',eventId:f.event.id,roundId:f.round.id,policyDeclarationId:'policy',userId:f.reader.id,keeperId:f.reader.id,keeperName:f.reader.name,entryIds:[target.id],slot:'A',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
  await f.save([{collection:'entries',id:target.id,before:null,body:target},{collection:'grants',id:grant.id,before:null,body:grant}]);
  const sourceId='shared-original',sourceKey=`${(await site(f.db)).site_id}/1/${sourceId}`,sourceHash=await evidenceDigest(f.bytes),source:Evidence&{objectKey:string}={id:sourceId,name:'combined-cards.pdf',mimeType:'application/pdf',bytes:f.bytes.length,hash:sourceHash,eventId:f.event.id,roundId:f.round.id,entryId:null,slot:null,kind:'scorecard',pageCount:1,pages:[{page:1,status:'pending'}],createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:false,jobStatus:'review',actorId:f.owner.id,objectKey:sourceKey};
  await f.env.EVIDENCE.put(sourceKey,f.bytes,{httpMetadata:{contentType:source.mimeType},customMetadata:{sha256:sourceHash,commandId:'source'}});await f.save([{collection:'evidence',id:sourceId,before:null,body:source}]);
  const raster=encodeCardRaster(new Uint8ClampedArray([240,220,200,255]),1,1),extract={originalId:sourceId,originalHash:sourceHash,originalVersion:1,page:1,rotation:0 as const,sourceWidth:1,sourceHeight:1,x:0,y:0,width:1,height:1};
  const command=await f.command({id:'card-extract',actorId:f.owner.id,entryId:target.id,slot:'A',name:'extract.png',bytes:raster.length,hash:await evidenceDigest(raster),extract});
  const denied=await f.upload({...command,actorId:f.reader.id},raster,f.reader,'extract.png');expect(denied.status).toBe(403);
  const received=await f.upload(command,raster,f.owner,'extract.png');expect(received.status,await received.clone().text()).toBe(200);
  const result=await received.json() as {evidence:Evidence&{_version:number}};expect(result.evidence).toMatchObject({name:'Card extract.png',mimeType:'image/png',kind:'scorecard',entryId:target.id,slot:'A',pageCount:1,pages:[{page:1,status:'bound',entryId:target.id}],extract});
  const otherCopy=await f.command({id:'same-source-other-copy',actorId:f.owner.id,entryId:target.id,slot:'B',name:'extract.png',bytes:raster.length,hash:await evidenceDigest(raster),extract});expect((await f.upload(otherCopy,raster,f.owner,'extract.png')).status).toBe(400);
  const hidden=await f.app.request(`/api/evidence/${source.id}/file`,{headers:{'X-Test-Actor':f.reader.id}},f.env);expect(hidden.status).toBe(404);
  const allowed=await f.app.request(`/api/evidence/${result.evidence.id}/file`,{headers:{'X-Test-Actor':f.reader.id}},f.env);expect(allowed.status).toBe(200);expect(new Uint8Array(await allowed.arrayBuffer())).toEqual(raster);expect(allowed.headers.get('Cache-Control')).toBe('private, no-store');
  const moved=await f.post(`/api/evidence/${result.evidence.id}`,{_version:result.evidence._version,entryId:f.entry.id,slot:'B',pages:[{page:1,status:'bound',entryId:f.entry.id}]});expect(moved.status).toBe(409);
 });
 it('retains separate copies after binding a shared sheet and keeps its bytes out of every alias',async()=>{
  const f=await fixture(),other={...f.entry,id:'other',archerId:'other-archer',archerNumber:'other'};
  const grant:Grant={id:'second-grant',eventId:f.event.id,roundId:f.round.id,policyDeclarationId:'policy',userId:f.reader.id,keeperId:f.reader.id,keeperName:f.reader.name,entryIds:[other.id],slot:'A',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  await f.save([{collection:'entries',id:other.id,before:null,body:other},{collection:'grants',id:grant.id,before:null,body:grant}]);
  const read=(id:string,user:User)=>f.app.request('/api/evidence/'+id+'/file',{headers:{'X-Test-Actor':user.id}},f.env);
  async function upload(id:string,bytes:Uint8Array,params:Partial<EvidenceUploadCommand>){
   const command=await f.command({id,name:'sheet.png',bytes:bytes.length,hash:await evidenceDigest(bytes),...params});
   const response=await f.upload(command,new Uint8Array(bytes),f.owner,'sheet.png');
   expect(response.status,await response.clone().text()).toBe(200);
   return (await response.json() as {evidence:Evidence}).evidence;
  }
  const pixels=[230,20,20,255,20,20,230,255],sheet=encodeCardRaster(new Uint8ClampedArray(pixels),2,1);
  const source=await upload('sheet',sheet,{entryId:null});
  const alias=await upload('another-id',sheet,{});
  const photo=await upload('photo-alias',sheet,{kind:'photo',slot:null,photoContext:{kind:'end',entryId:f.entry.id,end:1}});
  const binding={_version:1,entryId:f.entry.id,pages:[{page:1,status:'bound',entryId:f.entry.id}]};
  expect((await f.post('/api/evidence/'+alias.id,binding)).status).toBe(200);
  const part={originalId:source.id,originalHash:source.hash,originalVersion:1,page:1,rotation:0 as const,sourceWidth:2,sourceHeight:1,x:0,y:0,width:1,height:1};
  const red=encodeCardRaster(new Uint8ClampedArray(pixels.slice(0,4)),1,1),blue=encodeCardRaster(new Uint8ClampedArray(pixels.slice(4)),1,1);
  const first=await upload('first-copy',red,{extract:part});
  // The first extract is enough to withdraw previously readable aliases.
  for(const item of [alias,photo])expect((await read(item.id,f.keeper)).status).toBe(404);
  const second=await upload('second-copy',blue,{entryId:other.id,extract:{...part,x:1}});
  expect((await f.post('/api/evidence/'+source.id,binding)).status).toBe(200);
  // A retained full-page "copy" with a different label still has the same
  // bytes as the combined sheet. It cannot become a permitted download.
  const whole={...first,id:'entire-sheet',hash:source.hash,bytes:sheet.length,objectKey:'private/whole',extract:{...part,width:2}};
  await f.env.EVIDENCE.put(whole.objectKey,sheet,{customMetadata:{sha256:whole.hash,commandId:'whole'}});
  await f.save([{collection:'evidence',id:whole.id,before:null,body:whole}]);
  const data=await rawBootstrap(f.db,await site(f.db),f.owner);
  for(const [user,copy,bytes,otherCopy] of [[f.keeper,first,red,second],[f.reader,second,blue,first]] as const){
   const visible=filterBootstrap({...data,user},user).evidence;
   expect(visible.map(item=>item.id)).toEqual([copy.id]);
   expect(visible[0].extract).toMatchObject({originalId:source.id,originalHash:source.hash,page:1});
   const file=await read(copy.id,user);
   expect(file.status).toBe(200);expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
   for(const item of [source,alias,photo,whole,otherCopy]){
    expect((await read(item.id,user)).status).toBe(404);
    expect(canReviewEvidence(user,item,data)).toBe(false);
    expect((await f.post('/api/evidence/'+item.id,binding,user)).status).toBe(403);
   }
  }
  expect(new Uint8Array(await (await read(source.id,f.owner)).arrayBuffer())).toEqual(sheet);
 });
 it('requires two committed entries from this exact page before an administrator can mark its cards separated',async()=>{
  const f=await fixture(),document=await PDFDocument.create();document.addPage([200,200]);document.addPage([200,200]);
  const bytes=new Uint8Array(await document.save()),digest=await evidenceDigest(bytes);
  const other={...f.entry,id:'second',archerId:'second-archer'},third={...f.entry,id:'third',archerId:'third-archer'};
  await f.save([other,third].map(body=>({collection:'entries',id:body.id,before:null,body})));
  async function original(id:string){
   const command=await f.command({id,entryId:null,hash:digest,bytes:bytes.length});
   const response=await f.upload(command,bytes);expect(response.status).toBe(200);
   return (await response.json() as {evidence:Evidence}).evidence;
  }
  const sheet=await original('sheet'),alias=await original('duplicate-sheet');
  const split={_version:1,entryId:null,pages:[{page:1,status:'split'},{page:2,status:'pending'}]};
  const review=(patch:object={},user=f.owner)=>f.post('/api/evidence/'+sheet.id,{...split,...patch},user);
  async function crop(index:number,entryId:string,page=1,originalId=sheet.id,originalVersion=1){
   const body=encodeCardRaster(new Uint8ClampedArray([index,20,30,255]),1,1);
   const command=await f.command({id:'copy-'+index,entryId,name:'copy.png',bytes:body.length,hash:await evidenceDigest(body),
    extract:{originalId,originalHash:digest,originalVersion,page,rotation:0,sourceWidth:10,sourceHeight:1,x:index,y:0,width:1,height:1}});
   const upload=()=>f.upload(command,body,f.owner,'copy.png'),response=await upload();
   expect(response.status,await response.clone().text()).toBe(200);
   return {upload,receipt:await response.json()};
  }
  expect((await review()).status).toBe(409);
  const first=await crop(1,f.entry.id);
  const second=await crop(2,f.entry.id);const pageTwo=await crop(3,other.id,2);await crop(4,other.id,1,alias.id);
  expect((await review()).status).toBe(409);
  const thirdCopy=await crop(5,other.id);
  expect((await review({},f.keeper)).status).toBe(403);
  expect((await review({entryId:f.entry.id})).status).toBe(409);
  expect((await review({pages:[{page:1,status:'split',entryId:f.entry.id},split.pages[1]]})).status).toBe(409);
  expect((await review({slot:'B'})).status).toBe(409);
  // Two archers are necessary but insufficient. The review must also
  // identify every approved area of this page on this particular upload.
  const copyId=(saved:{receipt:unknown})=>(saved.receipt as {evidence:Evidence}).evidence.id;
  const copyIds=[first,second,thirdCopy].map(copyId).sort();
  const page=(ids:string[])=>({...split.pages[0],areas:{count:ids.length,copyIds:ids}});
  const checked=(ids:string[])=>({pages:[page(ids),split.pages[1]]});
  expect((await review()).status).toBe(409);
  expect((await review(checked([copyId(first),copyId(thirdCopy)].sort()))).status).toBe(409);
  expect((await review(checked([copyId(first),copyId(thirdCopy),copyId(pageTwo)].sort()))).status).toBe(409);
  expect((await review(checked([...copyIds,copyIds[0]]))).status).toBe(400);
  const saved=await review(checked(copyIds));expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({evidence:{_version:2,entryId:null,pages:split.pages,slot:'A',jobStatus:'review'}});
  expect((await review()).status).toBe(409);
  expect((await review({_version:2,entryId:f.entry.id,pages:[{page:1,status:'bound',entryId:f.entry.id},split.pages[1]]})).status).toBe(409);
  const fourth=await crop(6,third.id,1,sheet.id,2);
  expect((await review({_version:2,...checked(copyIds)})).status).toBe(409);
  expect(await (await first.upload()).json()).toEqual(first.receipt);
  const complete=await review({_version:2,pages:[{...page([...copyIds,copyId(fourth)].sort()),note:'All copied'},{page:2,status:'excluded'}]});
  expect(complete.status).toBe(200);
  expect(await complete.json()).toMatchObject({evidence:{_version:3,jobStatus:'complete',entryId:null,pages:[{status:'split'},{status:'excluded'}]}});
  const {evidence:copy}=pageTwo.receipt as {evidence:Evidence};
  const retained=await f.app.request('/api/evidence/'+copy.id+'/file',{headers:{'X-Test-Actor':f.owner.id}},f.env);
  expect(retained.status).toBe(200);
  expect(await evidenceDigest(new Uint8Array(await retained.arrayBuffer()))).toBe(copy.hash);
  const audit=f.sql.prepare("SELECT actor_id,entry_id,after_json FROM audit WHERE kind='evidence-reviewed' ORDER BY rowid").all();
  expect(audit).toHaveLength(2);expect(audit[0]).toMatchObject({actor_id:f.owner.id,entry_id:null});
  expect(JSON.parse(String(audit[0].after_json)).pages).toEqual(checked(copyIds).pages);
  expect(f.sql.prepare("SELECT count(*) AS n FROM aggregates WHERE collection IN ('scores','paperCards','paperCaptures')").get()).toEqual({n:0});
 });
 it('confirms an authorized keeper’s exact crop retry without reopening its source',async()=>{
  const f=await fixture(),source=await f.upload(await f.command({actorId:f.keeper.id}),f.bytes,f.keeper);
  const {evidence}=await source.json() as {evidence:Evidence};
  expect((await f.post('/api/evidence/'+evidence.id,{_version:1,pages:[{page:1,status:'bound',entryId:f.entry.id}]},f.keeper)).status).toBe(200);
  const raster=encodeCardRaster(new Uint8ClampedArray([10,50,90,255]),1,1);
  const command=await f.command({id:'keeper-copy',actorId:f.keeper.id,name:'extract.png',bytes:raster.length,hash:await evidenceDigest(raster),
   extract:{originalId:evidence.id,originalHash:evidence.hash,originalVersion:2,page:1,rotation:0,sourceWidth:2,sourceHeight:1,x:0,y:0,width:1,height:1}});
  f.loseNextBatchReply();
  const first=await f.upload(command,raster,f.keeper,'extract.png'),replay=await f.upload(command,raster,f.keeper,'extract.png');
  expect(first.status).toBe(200);expect(replay.status).toBe(200);
  expect(await first.json()).toEqual(await replay.json());
  expect((await f.upload({...command,id:'new-copy'},raster,f.keeper,'extract.png')).status).toBe(403);
  expect(f.objects.size).toBe(2);
 });
 it('keeps an exact extract retry after a committed reply loss and rejects forged source identity',async()=>{
  const f=await fixture(),sourceId='source-card',sourceKey=`${(await site(f.db)).site_id}/1/${sourceId}`,sourceHash=await evidenceDigest(f.bytes),source:Evidence&{objectKey:string}={id:sourceId,name:'card.pdf',mimeType:'application/pdf',bytes:f.bytes.length,hash:sourceHash,eventId:f.event.id,roundId:f.round.id,entryId:f.entry.id,slot:'A',kind:'scorecard',pageCount:1,pages:[{page:1,status:'bound',entryId:f.entry.id}],createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:f.owner.id,objectKey:sourceKey};
  await f.env.EVIDENCE.put(sourceKey,f.bytes,{httpMetadata:{contentType:source.mimeType},customMetadata:{sha256:sourceHash,commandId:'source'}});await f.save([{collection:'evidence',id:sourceId,before:null,body:source}]);
  const raster=encodeCardRaster(new Uint8ClampedArray([1,2,3,255]),1,1),extract={originalId:sourceId,originalHash:sourceHash,originalVersion:1,page:1,rotation:0 as const,sourceWidth:1,sourceHeight:1,x:0,y:0,width:1,height:1};
  const command=await f.command({id:'extract-retry',actorId:f.owner.id,name:'extract.png',bytes:raster.length,hash:await evidenceDigest(raster),extract});
  const forged=await f.upload({...command,extract:{...extract,originalHash:'0'.repeat(64)}},raster,f.owner,'extract.png');expect(forged.status).toBe(403);
  f.loseNextBatchReply();const first=await f.upload(command,raster,f.owner,'extract.png');expect(first.status).toBe(200);
  const sourceReview=await f.post(`/api/evidence/${source.id}`,{_version:1,entryId:f.entry.id,slot:'A',pages:[{page:1,status:'bound',entryId:f.entry.id,note:'Reviewed source page.'}]});expect(sourceReview.status).toBe(200);
  const before=f.objects.size,replay=await f.upload(command,raster,f.owner,'extract.png');expect(replay.status).toBe(200);expect(f.objects.size).toBe(before);
 });
 it('requires a real photo context, image bytes and authority for every shared-target entry',async()=>{
  const f=await fixture(),png=new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
 const noContext=await f.command({kind:'photo',slot:null,name:'target.png',bytes:png.length,hash:await evidenceDigest(png)});expect((await f.upload(noContext,png,f.owner,'target.png')).status).toBe(400);
  const pdfPhoto=await f.command({id:'pdf-photo',kind:'photo',slot:null,photoContext:{kind:'end',entryId:f.entry.id,end:1}});expect((await f.upload(pdfPhoto,f.bytes,f.owner,'card.pdf')).status).toBe(400);
  const second:Entry={...f.entry,id:'entry-two',archerNumber:'2'};
  const visitOne:LaneVisit={id:'visit-one',eventId:f.event.id,roundId:f.round.id,entryId:f.entry.id,groupId:'group-one',laneId:f.entry.laneId,firstEnd:1,lastEnd:1,distance:18,unit:'m',face:'40 cm',at:'2026-11-21T09:00:00.000Z',actorId:f.owner.id};
  const visitTwo:LaneVisit={...visitOne,id:'visit-two',entryId:second.id};
  await f.save([{collection:'entries',id:second.id,before:null,body:second},{collection:'laneVisits',id:visitOne.id,before:null,body:visitOne},{collection:'laneVisits',id:visitTwo.id,before:null,body:visitTwo}]);
  const shared=await f.command({id:'shared-photo',actorId:f.keeper.id,entryId:null,slot:null,kind:'photo',name:'shared-target.png',bytes:png.length,hash:await evidenceDigest(png),photoContext:{kind:'target',laneId:f.entry.laneId!,end:1,visitIds:[visitOne.id,visitTwo.id]}});
  const rejected=await f.upload(shared,png,f.keeper,'shared-target.png');expect(rejected.status,await rejected.clone().text()).toBe(403);
  const secondGrant:Grant={id:'upload-grant-two',eventId:f.event.id,roundId:f.round.id,policyDeclarationId:'policy',userId:f.keeper.id,keeperId:'keeper-two',keeperName:'Keeper two',entryIds:[second.id],slot:'B',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
  await f.save([{collection:'grants',id:secondGrant.id,before:null,body:secondGrant}]);
  const received=await f.upload(shared,png,f.keeper,'shared-target.png');expect(received.status).toBe(200);
  const body=await received.json() as {evidence:Evidence};expect(body.evidence).toMatchObject({kind:'photo',entryId:null,slot:null,photoContext:shared.photoContext,pageCount:0,pages:[],jobStatus:'complete'});
 });
 it('allows an exact retry of a previously received contextless photo command, but not a new one',async()=>{
  const f=await fixture(),cmd=await f.command({kind:'photo'}),evidenceId='legacy-photo',objectKey=`${cmd.siteId}/${cmd.generation}/${evidenceId}`,at='2026-11-21T09:00:00.000Z';
  const {bytes,event,round,entry,env}=f,evidence:Evidence&{objectKey:string}={id:evidenceId,name:'card.pdf',mimeType:'application/pdf',bytes:bytes.length,hash:cmd.hash,eventId:event.id,roundId:round.id,entryId:entry.id,slot:'A',kind:'photo',pageCount:1,pages:[{page:1,status:'bound',entryId:entry.id}],createdAt:at,expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:cmd.actorId,objectKey};
  await f.save([{collection:'evidence',id:evidenceId,before:null,body:evidence}]);
  await env.EVIDENCE.put(objectKey,bytes,{httpMetadata:{contentType:'application/pdf'},customMetadata:{sha256:cmd.hash,commandId:cmd.id}});
  const receipt=JSON.stringify({commandId:cmd.id,siteId:cmd.siteId,generation:cmd.generation,actorId:cmd.actorId,evidenceId,hash:cmd.hash,bytes:cmd.bytes});
  f.sql.prepare('INSERT INTO evidence_uploads(command_id,site_id,generation,actor_id,request_hash,evidence_id,object_key,evidence_body,status,receipt,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(cmd.id,cmd.siteId,cmd.generation,cmd.actorId,await uploadRequestHash(cmd),evidenceId,objectKey,JSON.stringify(evidence),'received',receipt,at);
  const replay=await f.upload(cmd);expect(replay.status).toBe(200);expect(await replay.json()).toMatchObject({receipt:{commandId:cmd.id,evidenceId},evidence:{id:evidenceId}});
 });
});

async function multipleParts(){
 const f=await fixture(),sessionId='organizer-session';
 f.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(f.owner.id,f.owner.name,f.owner.email,1,1);
 f.sql.prepare('INSERT INTO "session"(id,userId,token,createdAt,updatedAt,expiresAt) VALUES(?,?,?,?,?,?)')
    .run(sessionId,f.owner.id,crypto.randomUUID(),1,1,Date.now()+3600_000);
 Object.assign(f.owner,{sessionId});
 const source=await f.upload(await f.command({entryId:null}));
 expect(source.status).toBe(200);
 const {evidence}=await source.json() as {evidence:Evidence};
 const at=new Date().toISOString(),card={id:'handwritten-card',captureId:'scan',entryId:f.entry.id,slot:'A',eventId:f.event.id,roundId:f.round.id,revision:1,
  actorId:f.owner.id,updatedBy:f.owner.id,createdAt:at,updatedAt:at,status:'readable',keeperId:null};
 const parts=[2,0].map(x=>({originalId:evidence.id,originalHash:evidence.hash,originalVersion:1,page:1,rotation:0 as const,sourceWidth:3,sourceHeight:1,x,y:0,width:1,height:1}));
 const capture={id:card.captureId,cardId:card.id,eventId:f.event.id,roundId:f.round.id,parts,actorId:f.owner.id,createdAt:at};
 await f.save([{collection:'paperCards',id:card.id,before:null,body:card},{collection:'paperCaptures',id:capture.id,before:null,body:capture}]);
 const share=async(number:number,id:string,update:Partial<EvidenceUploadCommand>={},user=f.owner)=>{
  const png=encodeCardRaster(new Uint8ClampedArray([number,129,29,255]),1,1);
  const command=await f.command({id,actorId:user.id,bytes:png.length,hash:await evidenceDigest(png),name:'part.png',extract:parts[number-1],
    cardPart:{cardId:card.id,revision:1,captureId:card.captureId,number,total:2},...update});
  return f.upload(command,png,user,'part.png');
 };
 return {...f,share,card,capture,parts,sessionId};
}
describe('sharing one selected part of a card',()=>{
 it('issues each area only once in any order and returns the same receipt after a lost reply',async()=>{
  const f=await multipleParts();
  f.loseNextBatchReply();
  const issued=await f.share(2,'send-second');
  expect(issued.status).toBe(200);
  const receipt=await issued.json();
  expect(receipt).toMatchObject({evidence:{cardPart:{cardId:f.card.id,number:2,total:2},extract:f.parts[1]}});
  expect(await (await f.share(2,'send-second')).json()).toEqual(receipt);
  expect((await f.share(2,'other-command')).status).toBe(409);
  expect((await f.share(1,'first')).status).toBe(200);
  expect(f.sql.prepare("SELECT count(*) AS total FROM audit WHERE kind='card-extract-created'").get()).toEqual({total:2});
  expect(f.sql.prepare("SELECT count(*) AS total FROM aggregates WHERE collection='scores'").get()).toEqual({total:0});
 });
 it('rejects mismatched scope, area, order, stale card and invalid part counts before persisting any cropped image',async()=>{
  const f=await multipleParts();
  const valid={cardId:f.card.id,revision:1,captureId:f.capture.id,number:1,total:2};
  expect((await f.share(1,'wrong-record',{slot:'B'})).status).toBe(403);
  expect((await f.share(1,'stale-source',{extract:{...f.parts[0],originalVersion:2}})).status).toBe(403);
  for(const patch of [{extract:f.parts[1]},{extract:{...f.parts[0],rotation:180 as const}},
    {extract:{...f.parts[0],x:1}},
    ...[{revision:2},{number:2},{captureId:'other'},{cardId:'one-more'},{total:3}].map(change=>({cardPart:{...valid,...change}}))]){
    expect((await f.share(1,crypto.randomUUID(),patch)).status).toBe(409);
  }
  expect((await f.share(1,'bad-count',{cardPart:{...valid,number:3}})).status).toBe(400);
  expect((await f.share(1,'no-crop',{extract:undefined})).status).toBe(400);
  expect(f.objects.size).toBe(1);
 });
 it('rejects a keeper and an expired session even when the selected area matches',async()=>{
  const f=await multipleParts();
  expect((await f.share(1,'scorer',{},f.keeper)).status).toBe(403);
  f.sql.prepare('UPDATE "session" SET expiresAt=0 WHERE id=?').run(f.sessionId);
  expect((await f.share(1,'expired')).status).toBe(403);
  expect(f.objects.size).toBe(1);
  expect(f.sql.prepare("SELECT count(*) AS total FROM aggregates WHERE collection='evidence'").get()).toEqual({total:1});
 });
});

describe('stopping a private release',()=>{
 async function shared(){
  const f=await multipleParts(),issued=await f.share(1,'issued');
  expect(issued.status).toBe(200);
  const {evidence:copy}=await issued.json() as {evidence:Evidence};
  const path='/api/evidence/'+copy.id+'/withdraw-copy';
  const decision={_version:1,originalVersion:1,reason:'wrong-archer'};
  return {...f,copy,path,decision};
 }
 it('rejects a scorer, stale versions, unknown reasons, original files and an expired organizer session',async()=>{
  const f=await shared();
  expect((await f.post(f.path,f.decision,f.keeper)).status).toBe(403);
  for(const patch of [{_version:2},{originalVersion:2}])expect((await f.post(f.path,{...f.decision,...patch})).status).toBe(409);
  for(const patch of [{reason:'other'},{actorId:f.owner.id},{entryId:f.entry.id}])expect((await f.post(f.path,{...f.decision,...patch})).status).toBe(400);
  expect((await f.post('/api/evidence/'+f.parts[0].originalId+'/withdraw-copy',f.decision)).status).toBe(404);
  f.sql.prepare('UPDATE "session" SET expiresAt=0 WHERE id=?').run(f.sessionId);
  expect((await f.post(f.path,f.decision)).status).toBe(403);
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM audit WHERE kind='card-copy-withdrawn'").get()).toEqual({n:0});
 });
 it('keeps one receipt and history, rejects queued copies and allows a fresh review of the same part',async()=>{
  const f=await shared(),before=await rawBootstrap(f.db,await site(f.db),f.owner);
  const first=await f.post(f.path,f.decision);
  expect(first.status).toBe(200);
  const decision=await first.json();
  expect(decision).toMatchObject({evidence:{_version:2,id:f.copy.id,withdrawal:{actorId:f.owner.id,reason:'wrong-archer',originalVersion:1}}});
  expect(await (await f.post(f.path,f.decision)).json()).toEqual(decision);
  expect((await f.post(f.path,{...f.decision,reason:'duplicate'})).status).toBe(409);
  const after=await rawBootstrap(f.db,await site(f.db),f.owner);
  expect(after.evidence.find(e=>e.id===f.parts[0].originalId)).toEqual({...before.evidence.find(e=>e.id===f.parts[0].originalId),_version:2});
  expect(after.scores).toEqual(before.scores);
  expect((await f.share(1,'queued-before-stop')).status).toBe(403);
  expect((await f.post('/api/evidence/'+f.copy.id,{_version:2,hold:false})).status).toBe(404);
  const decisionRow=f.sql.prepare("SELECT * FROM audit WHERE kind='card-copy-withdrawn'").get()!;
  expect(decisionRow).toMatchObject({actor_id:f.owner.id,reason:'wrong-archer'});
  expect(JSON.parse(String(decisionRow.after_json)).withdrawal.at).toBe(decisionRow.at);
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM audit WHERE kind='card-copy-withdrawn'").get()).toEqual({n:1});
  const replacement=await f.share(1,'reviewed-again',{extract:{...f.parts[0],originalVersion:2}});
  expect(replacement.status,await replacement.clone().text()).toBe(200);
  const current=(await replacement.json() as {evidence:Evidence}).evidence;
  expect(current.hash).toBe(f.copy.hash);
  expect(current.id).not.toBe(f.copy.id);
  expect(current.withdrawal).toBeUndefined();
  expect(f.objects.size).toBe(3);
 });
 it('rejects an overlapping selection even when the page is turned or rescaled',async()=>{
  const f=await shared(),before=f.objects.size;
  const area={...f.parts[0],rotation:90 as const,sourceWidth:2,sourceHeight:6,x:0,y:4};
  expect((await f.share(2,'overlap',{extract:area,cardPart:undefined})).status).toBe(409);
  expect(f.objects.size).toBe(before);
 });
});
