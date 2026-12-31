import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {serializeSignedCookie} from 'better-call';
import {encodeCardRaster} from '../src/domain/card-raster';
import {createSampleData} from '../src/domain/seed';
import {roundIdOf} from '../src/domain/types';
import type {Evidence,Grant,ScoreOperation,User} from '../src/domain/types';
import {commit,get,hash,now,site,type Env} from '../src/server/db';
import {app} from '../src/server/index';
import {receive} from '../src/server/operations';
import type {ClubRecords} from '../src/server/portability';
import {uploadFile} from '../src/server/restore-files';
import {finishRestore,stageRestore,startRestore} from '../src/server/staged-restore';
import {aggregateKey} from '../src/server/validation';

const databases:DatabaseSync[]=[];
export function closeClubs(){for(const db of databases.splice(0))db.close();}
export const origin='https://club.example.test';

export class MemoryR2 {
 objects=new Map<string,Uint8Array>();
 reads:string[]=[];
 puts:string[]=[];
 beforeRead?:()=>void;
 afterPut?:()=>void;
 async put(key:string,value:ArrayBuffer|Uint8Array,options?:{sha256?:string}){
  const bytes=new Uint8Array(value instanceof Uint8Array?value:new Uint8Array(value)).slice();
  if(options?.sha256&&await hash(bytes.buffer)!==options.sha256)throw Error('R2 checksum mismatch');
  this.puts.push(key);this.objects.set(key,bytes);
  this.afterPut?.();
  return {};
 }
 async get(key:string){
  this.reads.push(key);this.beforeRead?.();
  const value=this.objects.get(key);
  return value?{size:value.byteLength,body:new Blob([value as BlobPart]).stream(),arrayBuffer:async()=>value.slice().buffer}:null;
 }
 async head(key:string){const value=this.objects.get(key);return value?{size:value.byteLength}:null;}
 async delete(keys:string|string[]){for(const key of [keys].flat())this.objects.delete(key);}
 // Two at a time, so paging is always exercised.
 async list({prefix='',cursor}:{prefix?:string;cursor?:string}={}){
  const keys=[...this.objects.keys()].filter(key=>key.startsWith(prefix)).sort(),from=Number(cursor??0),page=keys.slice(from,from+2);
  return {objects:page.map(key=>({key,size:this.objects.get(key)!.byteLength})),truncated:from+2<keys.length,cursor:String(from+2)};
 }
}

export async function club(name:string){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 const migrations=new URL('../migrations/',import.meta.url);
 for(const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort())sql.exec(readFileSync(new URL(file,migrations),'utf8'));
 class Statement {
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){
   if(values.length>100)throw Error('D1 parameter limit exceeded');
   return new Statement(this.query,values);
  }
  async first(column?:string){const row=sql.prepare(this.query).get(...this.values);return (column?row?.[column]:row)??null;}
  execute(){
   const results=sql.prepare(this.query).all(...this.values);
   return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};
  }
  async run(){return this.execute();}
  async all(){return this.execute();}
 }
 const hooks:{beforeActivation?:()=>void;afterActivation?:()=>void}={};
 const db={prepare:(query:string)=>new Statement(query),async exec(query:string){sql.exec(query);return {count:1,duration:0};},
  async batch(statements:Statement[]){
   const activates=statements.some(s=>/UPDATE\s+site\s+SET\s+generation\b/i.test(s.query));
   if(activates)hooks.beforeActivation?.();
   sql.exec('BEGIN');
   let results;
   try{results=statements.map(s=>s.execute());sql.exec('COMMIT');}catch(error){sql.exec('ROLLBACK');throw error;}
   if(activates)hooks.afterActivation?.();
   return results;
  }} as unknown as D1Database;
 const r2=new MemoryR2(),secret='synthetic-club-secret'.repeat(3);
 const env:Env={DB:db,EVIDENCE:r2 as unknown as R2Bucket,BETTER_AUTH_SECRET:secret,APP_ENV:'local',APP_ORIGIN:origin};
 async function member(id:string,roles:User['roles']){
  const user:User={id,name:'Synthetic '+id,email:id+'@example.test',roles};
  sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(id,user.name,user.email,Date.now(),Date.now());
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(id,JSON.stringify(roles));
  sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)')
   .run(id+'-session',Date.now()+86_400_000,id+'-token',Date.now(),Date.now(),id);
  Object.defineProperty(user,'sessionId',{value:id+'-session'});
  const cookie=(await serializeSignedCookie('__Secure-better-auth.session_token',id+'-token',secret,{httpOnly:true,secure:true,path:'/'})).split(';')[0]!;
  return {user,cookie};
 }
 const {user,cookie}=await member(name+'-owner',['admin']);
 sql.exec('UPDATE site SET initialized=1 WHERE id=1');
 await commit(db,await site(db),user,[{collection:'identities',id:user.id,before:null,body:user}],{kind:'owner-initialized'});
 const request=(path:string,init:RequestInit={},as=cookie)=>{
  const headers=new Headers({Cookie:as,Origin:origin});
  new Headers(init.headers).forEach((value,name)=>headers.set(name,value));
  return app.fetch(new Request(origin+path,{...init,headers}),env);
 };
 const post=(path:string,body:unknown,as=cookie)=>request(path,{method:'POST',body:JSON.stringify(body),headers:{'Content-Type':'application/json'}},as);
 // Everything the club shows. Uploads in progress live in other tables.
 const live=()=>Object.fromEntries(['site','mutations','aggregates','journal','audit','operations']
  .map(table=>[table,sql.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()]));
 const lastExport=async()=>(await site(db)).last_export_at;
 /** Start each request with a full minute of allowed work. */
 const refill=()=>sql.exec('DELETE FROM rate_limits');
 return {sql,db,r2,env,user,cookie,member,request,post,live,hooks,lastExport,refill};
}
export type Club=Awaited<ReturnType<typeof club>>;

const pixel=new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPdwAAAAASUVORK5CYII=','base64'));
/** A club with a scanned page of two cards, one cut-out card, and a corrected end. */
export async function sourceClub(name='source'){
 const source=await club(name),{db,r2,env,user}=source,state=await site(db),sample=createSampleData(state.site_id);
 await commit(db,state,user,Object.entries(sample).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),before:null,body}))),{kind:'sample-created'});
 const event=sample.events[0]!,entry=sample.entries[0]!;
 const add=async(id:string,collection:string,body:unknown,audit?:Parameters<typeof commit>[4])=>{
  if(!await commit(db,await site(db),user,[{collection,id,before:null,body}],audit))throw Error('The fixture was not saved.');
 };
 const grant:Grant={id:'source-grant',userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
 await add(grant.id,'grants',grant);
 const first:ScoreOperation={id:'score-one',siteId:state.site_id,generation:state.generation,deviceId:'test-device',grantId:grant.id,eventId:event.id,entryId:entry.id,
  keeperId:user.id,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:[{id:'m1',symbol:'9'},{id:'m2',symbol:'9'},{id:'m3',symbol:'10'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:now()};
 const edit={...first,id:'score-two',baseRevision:1,predecessorId:first.id,marks:first.marks.map((m,i)=>({...m,symbol:i===0?'8':m.symbol}))};
 for(const operation of [first,edit])if((await receive(env,user,operation)).status!=='received')throw Error('The fixture score was not received.');
 /** Another end arrives, as it would while people are shooting. */
 const score=async(end:number)=>{
  const id='late-'+end,result=await receive(env,user,{...first,id,end,marks:first.marks.map(mark=>({...mark,id:id+mark.id}))});
  if(result.status!=='received')throw Error('The late score was not received.');
 };
 /** Give the owner a record to keep in a round that has two. */
 const keepHidden=async(changes:Partial<Grant>={})=>{
  await add('double','rounds',{id:'double',eventId:event.id,name:'Two scorers',ordinal:2,presetId:event.presetId,presetVersion:event.presetVersion,status:'open',
   policyDeclarations:[{id:'two-records',policy:'double',kind:'initial',effectiveAt:now(),actorId:user.id,scope:'whole-round'}]});
  await add('hidden','grants',{...grant,id:'hidden',roundId:'double',slot:'B',...changes});
 };
 /** What photo cleanup saves before it deletes a photo's bytes. */
 const change=async(id:string,changes:Partial<Evidence>)=>{
  const before=(await get<Evidence>(db,1,'evidence',id))!;
  if(!await commit(db,await site(db),user,[{collection:'evidence',id,before,body:{...before.body,...changes}}]))throw Error('The fixture was not changed.');
 };
 const kept=async(id:string,bytes:Uint8Array,changes:Partial<Evidence>={},audit?:Parameters<typeof commit>[4])=>{
  const body:Evidence&{objectKey:string}={id,name:id+'.png',mimeType:'image/png',bytes:bytes.byteLength,hash:await hash(bytes.slice().buffer),eventId:event.id,entryId:null,slot:'A',kind:'scorecard',
   pageCount:1,pages:[{page:1,status:'pending'}],createdAt:now(),expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:user.id,objectKey:`${state.site_id}/1/${id}`,...changes};
  await r2.put(body.objectKey,bytes);
  await add(id,'evidence',body,audit);
  return body;
 };
 const page=await kept('page',pixel);
 const raster=encodeCardRaster(new Uint8ClampedArray([190,170,150,255]),1,1);
 const extract={originalId:page.id,originalHash:page.hash,originalVersion:(await get(db,1,'evidence',page.id))!.version,page:1,rotation:0 as const,sourceWidth:2,sourceHeight:2,x:0,y:0,width:1,height:1};
 await kept('cut-out',raster,{entryId:entry.id,extract,pages:[{page:1,status:'bound',entryId:entry.id}]},{kind:'card-extract-created',entryId:entry.id,
  after:{id:'cut-out',eventId:event.id,roundId:roundIdOf({eventId:event.id} as Evidence),hash:await hash(raster.slice().buffer),pageCount:1,sourceId:extract.originalId,sourceHash:extract.originalHash,
   sourceVersion:extract.originalVersion,page:1,rotation:0,sourceWidth:2,sourceHeight:2,region:[0,0,1,1]}});
 return {...source,event,entry,grant,kept,add,score,keepHidden,change};
}

/** Download every file through the same routes the browser uses. */
export async function exportClub(source:Club){
 source.refill();
 const started=await source.post('/api/export/start',{});
 if(started.status!==200)throw Error(`Export start failed (${started.status}): ${await started.text()}`);
 const {ticket,records}=await started.json() as {ticket:string;records:ClubRecords};
 const read=(id:string)=>source.request(`/api/export/file?ticket=${ticket}&id=${encodeURIComponent(id)}`);
 const contents=new Map<string,Uint8Array>();
 for(const {id} of records.evidenceFiles)contents.set(id,new Uint8Array(await (await read(id)).arrayBuffer()));
 const finish=()=>source.post('/api/export/finish',{ticket});
 return {ticket,records,contents,read,finish};
}

/** Sign changed records, as someone editing their own export would. */
export async function sign(records:ClubRecords):Promise<ClubRecords>{
 const {checksum:_,...body}=records;
 return {...body,checksum:await hash(JSON.stringify(body))};
}

export function uploadRequest(bytes:Uint8Array){return new Request(origin,{method:'POST',body:bytes.slice() as BodyInit});}
export async function importer(target:Club,records:ClubRecords,contents:Map<string,Uint8Array>,user=target.user){
 const {env,db}=target,{site_id:siteId,generation,revision}=await site(db);
 const {journal,audit,operations,checksum,...metadata}=records;
 const {id,next}=await startRestore(env,user,{siteId,generation,revision,checksum});
 const stage=async()=>{if(!next)await stageRestore(env,user,{id,index:0,pages:[{kind:'journal',rows:journal},{kind:'audit',rows:audit},{kind:'operations',rows:operations}]});};
 const describe=(fileId:string)=>{
  const file=records.evidenceFiles.find(item=>item.id===fileId)!,extract=(records.collections.evidence as Evidence[]).find(item=>item.id===fileId)?.extract;
  return {job:id,id:file.id,hash:file.hash,bytes:String(file.bytes),type:file.mimeType,...(extract?{width:String(extract.width),height:String(extract.height)}:{})} as Record<string,string>;
 };
 const send=(fileId:string,changes:Record<string,string>={},bytes=contents.get(fileId)!)=>{
  target.refill();
  return uploadFile(env,user,{...describe(fileId),...changes},uploadRequest(bytes));
 };
 const sendAll=async()=>{for(const file of records.evidenceFiles)await send(file.id);};
 const finish=(changes:Record<string,unknown>={})=>finishRestore(env,user,{id,checksum,parts:1,metadata,...changes});
 const key=(fileId:string)=>`${siteId}/${generation+1}/${id}/${fileId}`;
 return {id,stage,describe,send,sendAll,finish,key,metadata};
}
export async function importClub(target:Club,records:ClubRecords,contents:Map<string,Uint8Array>){
 const job=await importer(target,records,contents);
 await job.stage();await job.sendAll();
 return {job,result:await job.finish()};
}
