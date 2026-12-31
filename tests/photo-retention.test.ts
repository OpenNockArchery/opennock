import {afterEach,describe,expect,it,vi} from 'vitest';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createSampleData} from '../src/domain/seed';
import {photoRetention,PHOTO_RETENTION_MS} from '../src/domain/photo-retention';
import {commit,get,hash,site,type Change,type Env} from '../src/server/db';
import {runPhotoRetention,scheduledPhotoRetention,PHOTO_BATCH_SIZE} from '../src/server/photo-retention';
import {rawBootstrap} from '../src/server/access';
import {changeRound} from '../src/server/rounds';
import type {Evidence,Round,ScoreEnd,User} from '../src/domain/types';

const databases:DatabaseSync[]=[];
afterEach(()=>{vi.useRealTimers();for(const db of databases.splice(0))db.close();});
async function fixture(){
 vi.useFakeTimers({toFake:['Date']});vi.setSystemTime('2026-10-01T10:00:00.000Z');
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const name of ['0001_initial.sql','0002_operation_journal.sql','0015_photo_retention.sql','0016_quick_practice.sql','0018_shoot_join.sql','0020_staged_restore.sql','0024_club_archives.sql'])sql.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>)|undefined,loseReply=false;
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('Too many D1 parameters');return new Statement(this.query,values);}
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
  async all(){return {results:sql.prepare(this.query).all(...this.values)};}
  async run(){return {success:true,meta:{changes:Number(sql.prepare(this.query).run(...this.values).changes)}};}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const action=beforeBatch;beforeBatch=undefined;await action?.();sql.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.run());sql.exec('COMMIT');if(loseReply){loseReply=false;throw Error('Unknown commit outcome');}return results;}catch(error){if(sql.isTransaction)sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 const user:User={id:'owner',name:'Synthetic owner',email:'owner@example.test',roles:['admin']};sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 const state=await site(db),sample=createSampleData('retention'),event={...sample.events[0],status:'active' as const},preset={...sample.presets[0],ends:2,arrowsPerEnd:1},entry=sample.entries[0];
 const round:Round={id:event.id,eventId:event.id,name:'Practice',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',policyDeclarations:[{id:'policy',policy:'single',kind:'initial',effectiveAt:new Date().toISOString(),actorId:user.id,scope:'whole-round'}]};
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),user,changes)).toBe(true);
 await save([{collection:'events',id:event.id,before:null,body:event},{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},{collection:'rounds',id:round.id,before:null,body:round},{collection:'entries',id:entry.id,before:null,body:entry}]);
 const bytes=new Uint8Array([1,2,3]),objects=new Map<string,Uint8Array>();let deleteFailure:'before'|'after'|undefined,deleteCalls=0;
 const env:Env={DB:db,BETTER_AUTH_SECRET:'synthetic-secret'.repeat(3),EVIDENCE:{async put(key:string,value:Uint8Array){objects.set(key,value);},async delete(key:string){deleteCalls++;if(deleteFailure==='before'){deleteFailure=undefined;throw Error('Unavailable R2');}objects.delete(key);if(deleteFailure==='after'){deleteFailure=undefined;throw Error('Unknown R2 reply');}},async head(key:string){return objects.has(key)?{size:objects.get(key)!.length}:null;},async get(key:string){const value=objects.get(key);return value?{body:value,arrayBuffer:async()=>value.slice().buffer}:null;}} as unknown as R2Bucket};
 const add=async(id='photo',patch:Partial<Evidence>={})=>{
  const photo:Evidence&{objectKey:string}={id,name:'Target.jpg',mimeType:'image/jpeg',bytes:bytes.length,hash:await hash(bytes.buffer),eventId:event.id,roundId:round.id,entryId:entry.id,slot:null,kind:'photo',pageCount:1,pages:[{page:1,status:'bound',entryId:entry.id}],createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:user.id,photoContext:{kind:'end',entryId:entry.id,end:1},...patch,objectKey:`${state.site_id}/1/${id}`};objects.set(photo.objectKey,bytes);await save([{collection:'evidence',id,before:null,body:photo}]);return photo;
 };
 const close=async()=>{const before=await get<Round>(db,1,'rounds',round.id);await changeRound(env,user,round.id,'close',{expectedVersion:before!.version});};
 const edit=async(id:string,patch:Partial<Evidence>)=>{const before=await get<Evidence>(db,1,'evidence',id);await save([{collection:'evidence',id,before,body:{...before!.body,...patch}}]);};
 const data=async()=>rawBootstrap(db,await site(db),user);
 const score=(patch:Partial<ScoreEnd>={}):ScoreEnd=>({id:'score-a',eventId:event.id,roundId:round.id,entryId:entry.id,keeperId:'keeper-a',keeperName:'Keeper A',slot:'A',end:1,marks:[{id:'arrow',symbol:'9'}],revision:1,lastOperationId:'op',orderKnown:false,outOfOrder:false,source:'digital',actorId:user.id,clientAt:new Date().toISOString(),receivedAt:new Date().toISOString(),...patch});
 return {sql,db,env,user,event,entry,round,save,add,close,edit,data,score,objects,deleteCalls:()=>deleteCalls,setDeleteFailure:(value:'before'|'after')=>{deleteFailure=value;},beforeNextBatch:(action:()=>Promise<void>)=>{beforeBatch=action;},loseNextReply:()=>{loseReply=true;}};
}

describe('photo expiry from closed scoring sessions',()=>{
 it('rotates bounded workspace partitions using each workspace own database and bucket',async()=>{
  const fixtures=[];for(let i=0;i<9;i++){const f=await fixture();await f.add();await f.close();fixtures.push(f);}
  vi.setSystemTime('2026-11-01T10:00:00.000Z');
  const env={...fixtures[0].env,APP_ENV:'local'} as Env&Record<string,unknown>,workspaces=[];
  for(const [i,f] of fixtures.entries()){
   env[`DB_${i}`]=f.db;env[`R2_${i}`]=f.env.EVIDENCE;env[`SECRET_${i}`]=`synthetic-workspace-${i}-secret`.repeat(3);
   workspaces.push({origin:`http://workspace-${i}.test`,siteId:(await site(f.db)).site_id,dbBinding:`DB_${i}`,evidenceBinding:`R2_${i}`,authSecretBinding:`SECRET_${i}`});
  }
  env.WORKSPACE_MANIFEST=JSON.stringify({version:1,workspaces});const log=vi.spyOn(console,'info').mockImplementation(()=>{});
  try{
   await scheduledPhotoRetention({scheduledTime:60000},env);
   expect(fixtures.map(f=>f.deleteCalls())).toEqual([0,0,0,0,0,0,0,0,1]);
   await scheduledPhotoRetention({scheduledTime:120000},env);
   expect(fixtures.map(f=>f.deleteCalls())).toEqual([1,1,1,1,1,1,1,1,1]);
   expect(log.mock.calls.every(([line])=>!String(line).includes('Target.jpg')&&!String(line).includes('objectKey'))).toBe(true);
  }finally{log.mockRestore();}
 });
 it('uses the durable close timestamp, never upload or seal time, and deletes only after thirty days',async()=>{
  const f=await fixture(),photo=await f.add();expect(photoRetention(photo,await f.data()).expiresAt).toBeNull();
  vi.setSystemTime('2026-10-03T11:00:00.000Z');await f.close();
  const round=await get<Round>(f.db,1,'rounds',f.round.id);expect(round!.body.closedAt).toBe('2026-10-03T11:00:00.000Z');
  expect(photoRetention(photo,await f.data()).expiresAt).toBe('2026-11-02T11:00:00.000Z');
  vi.setSystemTime(Date.parse(round!.body.closedAt!)+PHOTO_RETENTION_MS-1);expect((await runPhotoRetention(f.env)).checked).toBe(0);
  vi.setSystemTime(Date.now()+1);expect(await runPhotoRetention(f.env)).toMatchObject({checked:1,deleted:1,errors:0});expect(f.objects.size).toBe(0);
  const retained=(await get<Evidence>(f.db,1,'evidence',photo.id))!.body;expect(retained.deletion?.deletedAt).toBe(new Date().toISOString());expect(retained.photoContext).toEqual(photo.photoContext);
  expect(f.sql.prepare("SELECT kind FROM audit WHERE kind LIKE 'photo-%' ORDER BY rowid").all()).toEqual([{kind:'photo-expiry-requested'},{kind:'photo-expired'}]);
  expect((await runPhotoRetention(f.env)).checked).toBe(0);expect(f.deleteCalls()).toBe(1);
 });
 it('starts a fresh window after reopen and reclose, including generic publication closures',async()=>{
  const f=await fixture(),photo=await f.add();await f.close();vi.setSystemTime('2026-10-30T10:00:00.000Z');
  const before=await get<Round>(f.db,1,'rounds',f.round.id);await changeRound(f.env,f.user,f.round.id,'open',{expectedVersion:before!.version,reason:'Review'});
  expect((await get<Round>(f.db,1,'rounds',f.round.id))!.body.closedAt).toBeUndefined();expect(photoRetention(photo,await f.data()).expiresAt).toBeNull();
  vi.setSystemTime('2026-11-03T10:00:00.000Z');const open=await get<Round>(f.db,1,'rounds',f.round.id);await f.save([{collection:'rounds',id:f.round.id,before:open,body:{...open!.body,status:'closed',closedAt:'2000-01-01T00:00:00.000Z'}}]);
  expect(photoRetention(photo,await f.data()).expiresAt).toBe('2026-12-03T10:00:00.000Z');expect((await runPhotoRetention(f.env)).checked).toBe(0);
 });
 it('retains scorecards, kept photos, manual holds, pending reviews and legacy photos without context',async()=>{
  const f=await fixture();await f.add('card',{kind:'scorecard'});await f.add('keep',{keep:true});await f.add('hold',{hold:true});await f.add('review',{jobStatus:'review'});await f.add('legacy',{photoContext:undefined});await f.close();vi.setSystemTime('2026-11-01T10:00:00.000Z');
  expect(await runPhotoRetention(f.env)).toMatchObject({checked:4,held:4,deleted:0,errors:0});expect(f.objects.size).toBe(5);
 });
 it('automatically holds related score disagreements and context reviews, but not unrelated ends',async()=>{
  const f=await fixture(),photo=await f.add(),a=f.score(),b=f.score({id:'score-b',keeperId:'keeper-b',slot:'B',marks:[{id:'b',symbol:'8'}]});
  await f.save([a,b].map(score=>({collection:'scores',id:score.id,before:null,body:score})));await f.close();vi.setSystemTime('2026-11-01T10:00:00.000Z');expect((await runPhotoRetention(f.env)).held).toBe(1);
  const before=await get(f.db,1,'scores',b.id);await f.save([{collection:'scores',id:b.id,before,body:{...b,marks:a.marks}}]);
  const beforeA=await get(f.db,1,'scores',a.id);await f.save([{collection:'scores',id:a.id,before:beforeA,body:{...a,contextReview:{expectedVisitId:null,reason:'Review setup'}}}]);expect((await runPhotoRetention(f.env)).held).toBe(1);
  const changed=await get(f.db,1,'scores',a.id);await f.save([{collection:'scores',id:a.id,before:changed,body:a},{collection:'scores',id:'unrelated',before:null,body:f.score({id:'unrelated',end:2,conflict:true})}]);
  expect((await runPhotoRetention(f.env)).deleted).toBe(1);expect(f.objects.has(photo.objectKey)).toBe(false);
 });
 it('a visit photo stops at its successor and ignores later unrelated disputes',async()=>{
  const f=await fixture(),visit={id:'visit-one',eventId:f.event.id,roundId:f.round.id,entryId:f.entry.id,groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',at:new Date().toISOString(),actorId:f.user.id,sequence:1,kind:'visit'};
  await f.save([{collection:'laneVisits',id:visit.id,before:null,body:visit},{collection:'laneVisits',id:'visit-two',before:null,body:{...visit,id:'visit-two',sequence:2,previousVisitId:visit.id,firstEnd:2}},{collection:'scores',id:'later-review',before:null,body:f.score({id:'later-review',end:2,conflict:true})}]);
  await f.add('visit-photo',{photoContext:{kind:'visit',visitId:visit.id}});await f.close();vi.setSystemTime('2026-11-01T10:00:00.000Z');
  expect(await runPhotoRetention(f.env)).toMatchObject({deleted:1,held:0,errors:0});
 });
 it('a concurrent keep decision or score review wins before the deletion claim',async()=>{
  const f=await fixture();await f.add();await f.close();vi.setSystemTime('2026-11-01T10:00:00.000Z');
  f.beforeNextBatch(()=>f.edit('photo',{keep:true}));expect((await runPhotoRetention(f.env)).pending).toBe(1);expect(f.deleteCalls()).toBe(0);
  await f.edit('photo',{keep:false});f.beforeNextBatch(()=>f.save([{collection:'scores',id:'conflict',before:null,body:f.score({id:'conflict',conflict:true})}]));
  expect((await runPhotoRetention(f.env)).pending).toBe(1);expect((await runPhotoRetention(f.env)).held).toBe(1);expect(f.objects.size).toBe(1);
 });
 for(const failure of ['before','after'] as const)it(`retries an R2 ${failure}-delete failure without reviving bytes or duplicating deletion history`,async()=>{
  const f=await fixture();await f.add();await f.close();vi.setSystemTime('2026-11-01T10:00:00.000Z');f.setDeleteFailure(failure);
  expect((await runPhotoRetention(f.env)).errors).toBe(1);expect((await get<Evidence>(f.db,1,'evidence','photo'))!.body.deletion?.deletedAt).toBeUndefined();
  await expect(f.edit('photo',{keep:true})).rejects.toThrow('Photo deletion cannot be reversed');
  expect((await runPhotoRetention(f.env)).deleted).toBe(1);expect(f.objects.size).toBe(0);expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='photo-expiry-requested'").get()!.n).toBe(1);
 });
 it('recovers a lost D1 claim reply and caps each pass while held rows cannot starve later photos',async()=>{
  const f=await fixture();for(let i=0;i<PHOTO_BATCH_SIZE+2;i++)await f.add(`photo-${i}`,{keep:i<PHOTO_BATCH_SIZE});await f.close();vi.setSystemTime('2026-11-01T10:00:00.000Z');
  expect(await runPhotoRetention(f.env)).toMatchObject({checked:PHOTO_BATCH_SIZE,held:PHOTO_BATCH_SIZE});f.loseNextReply();expect(await runPhotoRetention(f.env)).toMatchObject({checked:2,errors:1,deleted:1});
  expect(await runPhotoRetention(f.env)).toMatchObject({checked:PHOTO_BATCH_SIZE,held:PHOTO_BATCH_SIZE});expect((await runPhotoRetention(f.env)).deleted).toBe(1);expect(f.objects.size).toBe(PHOTO_BATCH_SIZE);
 });
});
