import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {defaultAnalysisMetrics} from '../src/domain/analysis';
import type {Bootstrap,Grant,Person,User} from '../src/domain/types';
import type {ReviewSettings,ReviewSettingsCommand} from '../src/domain/review-settings';
import {filterBootstrap,rawBootstrap} from '../src/server/access';
import {reviewSettingsId,saveReviewSettings} from '../src/server/review-settings';
import {commit,get,list,site,type Change,type Env} from '../src/server/db';

const databases:DatabaseSync[]=[];
afterEach(()=>databases.splice(0).forEach(db=>db.close()));
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let before:(()=>Promise<void>)|undefined,loseReply=false;
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
  async all(){return {results:sql.prepare(this.query).all(...this.values)};}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
  const hook=before;before=undefined;if(hook)await hook();
  sql.exec('BEGIN');
  let result;
  try{result=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');}
  catch(error){sql.exec('ROLLBACK');throw error;}
  if(loseReply){loseReply=false;throw Error('Synthetic lost reply');}
  return result;
 }} as unknown as D1Database;
 const person=(id:string,roles:string[])=>({id,name:id+' name',email:id+'@example.test',roles}) as User;
 const owner=person('owner',['admin']),coach=person('coach',['coach']),other=person('other',['coach']),guardian=person('guardian',['participant']),keeper=person('keeper',['scorer']);
 for(const user of [owner,coach,other,guardian,keeper]){
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(user.id,user.name,user.email,0,0);
 }
 const sample=createSampleData('review-settings'),event=sample.events[0],entry=sample.entries[0],preset=sample.presets.find(p=>p.id===event.presetId&&p.version===event.presetVersion)!;
 const archer:Person={...sample.people.find(p=>p.id===entry.archerId)!,coachIds:[coach.id],guardianIds:[guardian.id]};
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await save([{collection:'people',id:archer.id,before:null,body:archer},{collection:'presets',id:preset.id+'@'+preset.version,before:null,body:preset},
  {collection:'events',id:event.id,before:null,body:event},{collection:'entries',id:entry.id,before:null,body:{...entry,groupId:null,laneId:null}}]);
 const state=await site(db),scope={eventId:event.id,roundId:event.id,entryId:entry.id};
 const command=(change:Partial<ReviewSettingsCommand>={},low=4):ReviewSettingsCommand=>({commandId:crypto.randomUUID(),siteId:state.site_id,generation:state.generation,...scope,
  presetId:preset.id,presetVersion:preset.version,expectedVersion:0,metrics:{...defaultAnalysisMetrics(preset),lowShotThreshold:low},...change});
 const raw=async(user=owner)=>rawBootstrap(db,await site(db),user);
 const read=async(user:User)=>filterBootstrap(await raw(user),user);
 const setPerson=async(change:Partial<Person>)=>{const before=(await get<Person>(db,1,'people',archer.id))!;await save([{collection:'people',id:archer.id,before,body:{...before.body,...change}}]);};
 return {sql,db,env,owner,coach,other,guardian,keeper,entry,event,preset,scope,command,raw,read,save,setPerson,
  beforeNextCommit:(hook:()=>Promise<void>)=>{before=hook;},loseReply:()=>{loseReply=true;}};
}
const low=(data:Bootstrap)=>data.reviewSettings!.map(s=>s.metrics.lowShotThreshold);

describe('round review settings on the account',()=>{
 it('keeps each version and shows only the author their current settings',async()=>{
  const f=await fixture(),first=f.command();
  expect(await saveReviewSettings(f.env,f.coach,first)).toEqual({commandId:first.commandId,revision:1});
  const second=f.command({expectedVersion:1},7);
  expect(await saveReviewSettings(f.env,f.coach,second)).toEqual({commandId:second.commandId,revision:2});
  const [stored]=await list<ReviewSettings>(f.db,1,'reviewSettings');
  expect(stored.id).toBe(await reviewSettingsId(f.coach.id,f.scope));
  expect(stored.history.map(h=>[h.version,h.id,h.actorId,h.metrics.lowShotThreshold])).toEqual([[1,first.commandId,f.coach.id,4],[2,second.commandId,f.coach.id,7]]);
  const mine=(await f.read(f.coach)).reviewSettings!;
  expect(mine).toMatchObject([{...f.scope,authorId:f.coach.id,revision:2,commandId:second.commandId,history:[]}]);
  // A guardian with the same access keeps their own copy.
  await saveReviewSettings(f.env,f.guardian,f.command({},2));
  expect(low(await f.read(f.guardian))).toEqual([2]);expect(low(await f.read(f.coach))).toEqual([7]);
  for(const user of [f.owner,f.other,f.keeper])expect((await f.read(user)).reviewSettings,user.id).toEqual([]);
  expect((await f.raw()).reviewSettings).toHaveLength(2);
 });

 it('keeps the settings and their round out of the audit an administrator can read',async()=>{
  const f=await fixture();await saveReviewSettings(f.env,f.coach,f.command());
  const rows=f.sql.prepare("SELECT kind,entry_id,before_json,after_json,reason FROM audit WHERE actor_id='coach'").all();
  expect(rows.map(row=>({...row}))).toEqual([{kind:'review-settings-saved',entry_id:null,before_json:null,after_json:null,reason:null}]);
 });

 it('refuses accounts without this archer the same way whether or not the round exists',async()=>{
  const f=await fixture(),answers:unknown[]=[];
  for(const user of [f.other,f.keeper])for(const change of [{},{entryId:'missing'},{roundId:'missing'},{eventId:'missing'}])
   answers.push(await saveReviewSettings(f.env,user,f.command(change)).catch(error=>[error.status,error.message]));
  expect(new Set(answers.map(answer=>JSON.stringify(answer)))).toEqual(new Set([JSON.stringify([403,'You can’t save settings for this round.'])]));
  expect(await list(f.db,1,'reviewSettings')).toEqual([]);
 });

 it('stops reading, saving and retrying when access to the archer ends',async()=>{
  const f=await fixture(),first=f.command();await saveReviewSettings(f.env,f.coach,first);
  f.beforeNextCommit(()=>f.setPerson({coachIds:[]}));
  await expect(saveReviewSettings(f.env,f.coach,f.command({expectedVersion:1},8))).rejects.toMatchObject({status:403});
  expect((await f.read(f.coach)).reviewSettings).toEqual([]);
  await expect(saveReviewSettings(f.env,f.coach,first)).rejects.toMatchObject({status:403});
  expect((await list<ReviewSettings>(f.db,1,'reviewSettings'))[0].revision).toBe(1);
  await f.setPerson({coachIds:[f.coach.id]});
  expect(low(await f.read(f.coach))).toEqual([4]);
 });

 it('never replaces a newer save, repeats one safely and refuses changed content',async()=>{
  const f=await fixture(),first=f.command();
  f.loseReply();
  // The first try commits without a reply. The next look finds that same save.
  expect(await saveReviewSettings(f.env,f.coach,first)).toEqual({commandId:first.commandId,revision:1});
  expect(await saveReviewSettings(f.env,f.coach,first)).toEqual({commandId:first.commandId,revision:1});
  await expect(saveReviewSettings(f.env,f.coach,{...first,metrics:{...first.metrics,lowShotThreshold:1}})).rejects.toMatchObject({status:409});
  await expect(saveReviewSettings(f.env,f.coach,f.command({},9))).rejects.toMatchObject({status:409,message:'These settings changed on another device.'});
  const second=f.command({expectedVersion:1},5);
  // Two devices race from the same version. Only one of them can win.
  f.beforeNextCommit(async()=>{await saveReviewSettings(f.env,f.coach,second);});
  await expect(saveReviewSettings(f.env,f.coach,f.command({expectedVersion:1},6))).rejects.toMatchObject({status:409});
  expect(low(await f.read(f.coach))).toEqual([5]);
  // An old retry still names its own version and changes nothing.
  expect(await saveReviewSettings(f.env,f.coach,first)).toEqual({commandId:first.commandId,revision:1});
  expect(low(await f.read(f.coach))).toEqual([5]);
 });

 it('saves through unrelated activity but not across a restore or a different format',async()=>{
  const f=await fixture();
  f.beforeNextCommit(()=>f.save([{collection:'lanes',id:'lane-x',before:null,body:{id:'lane-x',name:'X',distance:18,unit:'m',face:'40 cm'}}]));
  await saveReviewSettings(f.env,f.coach,f.command());
  for(const change of [{siteId:'another-site'},{generation:2}])await expect(saveReviewSettings(f.env,f.coach,f.command({...change,expectedVersion:1}))).rejects.toMatchObject({status:409});
  await expect(saveReviewSettings(f.env,f.coach,f.command({presetVersion:99,expectedVersion:1}))).rejects.toMatchObject({status:400});
  const metrics=defaultAnalysisMetrics({...f.preset,ends:f.preset.ends+2});
  await expect(saveReviewSettings(f.env,f.coach,f.command({metrics,expectedVersion:1}))).rejects.toMatchObject({status:400});
  await expect(saveReviewSettings(f.env,f.coach,{...f.command({expectedVersion:1}),authorId:'owner'})).rejects.toMatchObject({status:400});
  expect((await list<ReviewSettings>(f.db,1,'reviewSettings'))[0].revision).toBe(1);
 });

 it('tells an independent keeper nothing about the other record',async()=>{
  const f=await fixture();
  // This coach also keeps one of two independent records for the same archer.
  const round={id:f.event.id,eventId:f.event.id,name:'Round 1',ordinal:1,presetId:f.preset.id,presetVersion:f.preset.version,status:'open',sealedAt:'2026-12-01T00:00:00.000Z',
   policyDeclarations:[{id:'double',policy:'double',kind:'initial',effectiveAt:'2026-12-01T00:00:00.000Z',actorId:f.owner.id,scope:'whole-round'}]};
  const grant=(id:string,userId:string,slot:'A'|'B')=>({id,userId,keeperId:userId,keeperName:userId,eventId:f.event.id,roundId:f.event.id,entryIds:[f.entry.id],slot,expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}) as Grant;
  await f.save([{collection:'rounds',id:round.id,before:null,body:round},...[grant('a',f.coach.id,'A'),grant('b',f.keeper.id,'B')].map(body=>({collection:'grants',id:body.id,before:null,body}))]);
  const attempts=async()=>{
   const answer=await saveReviewSettings(f.env,f.coach,f.command({expectedVersion:(await list<ReviewSettings>(f.db,1,'reviewSettings'))[0]?.revision??0}));
   const stale=await saveReviewSettings(f.env,f.coach,f.command({expectedVersion:99})).catch(error=>[error.status,error.message]);
   return [Object.keys(answer),stale];
  };
  const before=await attempts(),own=JSON.stringify((await f.read(f.coach)).reviewSettings!.map(settings=>({id:settings.id,metrics:settings.metrics,history:settings.history})));
  const score={id:'secret-score',eventId:f.event.id,roundId:f.event.id,entryId:f.entry.id,keeperId:f.keeper.id,keeperName:'keeper',actorId:f.keeper.id,slot:'B',end:1,revision:1,lastOperationId:'op',
   marks:[{id:'m',symbol:'9'}],orderKnown:true,outOfOrder:false,source:'digital',clientAt:'2026-12-01T00:00:00.000Z',receivedAt:'2026-12-01T00:00:00.000Z'};
  await f.save([{collection:'scores',id:score.id,before:null,body:score}]);
  expect(await attempts()).toEqual(before);
  const after=await f.read(f.coach);
  expect(JSON.stringify(after.reviewSettings!.map(settings=>({id:settings.id,metrics:settings.metrics,history:settings.history})))).toBe(own);
  expect(after.scores).toEqual([]);expect(after.coachingRestrictions).toHaveLength(1);
  // The other keeper cannot see that the settings exist.
  expect(JSON.stringify(await f.read(f.keeper))).not.toContain('lowShotThreshold":4');
 });
});
