import {createHash} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {EXTEND_MAX,accessEnd,dayEnd,endsBefore,nextDay,type HoldAccess} from '../src/domain/event-hold';
import type {EventAction} from '../src/domain/event-management';
import type {Event,Grant,GrantAction,Round,User} from '../src/domain/types';
import {get,hash,site} from '../src/server/db';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';
import {clubId,compound,eventId,home,recurve,restoreTarget,visitingArcherFixture} from './visiting-archer-fixture';

const base='event-management/'+eventId,path=base+'/operations/hold';
const hours=(count:number)=>new Date(Date.now()+count*3600_000).toISOString();
const newDate=hours(14*24).slice(0,10),dayEnds=newDate+'T23:59:59.000Z',until=nextDay(newDate)+'T23:59:59.000Z',soon=hours(2);
type Journey=Awaited<ReturnType<typeof visitingArcherFixture>>;
const eventRow=async(f:Journey)=>(await get<Event>(f.env.DB,f.generation,'events',eventId))!;
const grantRow=async(f:Journey,id:string)=>(await get<Grant>(f.env.DB,f.generation,'grants',id))!;
const preview=(f:Journey,user=f.admin,date=newDate)=>f.read<HoldAccess>(user,path+'/access?date='+date);
const offered=(access:HoldAccess)=>({until:access.until,assignments:access.assignments.filter(row=>row.status==='extend').map(({id,version})=>({id,expectedVersion:version}))});
async function command(f:Journey,input:object){
 return {commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'event-hold',input:{expectedVersion:(await eventRow(f)).version,...input}};
}
type Reply={result:{hold:{state:string}|null;date:string;version:number;extended?:number}};
const postpone=async(f:Journey,extendAccess?:object,user:User=f.admin)=>f.post<Reply>(user,path,await command(f,{action:'postpone',newDate,...(extendAccess?{extendAccess}:{})}));
async function assign(f:Journey,id:string,user:User,entryIds:string[],changes:Partial<Grant>={}){
 return (await f.post<{item:Grant&{_version:number}}>(f.admin,'admin/grants',{item:{id,userId:user.id,keeperId:user.id,keeperName:user.name,eventId,roundId:eventId,entryIds,slot:'A',mode:'digital',actions:['score'],expiresAt:soon,revoked:false,...changes}})).item;
}
/** Time passes for one assignment. Its history still shows when it ended. */
function expire(f:Journey,id:string){
 for(const [table,key] of [['aggregates','id'],['journal','entity_id']])f.sql.prepare(`UPDATE ${table} SET body=json_set(body,'$.expiresAt',?) WHERE collection='grants' AND ${key}=?`).run(hours(-1),id);
}
const configuration=async(f:Journey,allowSelfScoring:boolean)=>f.post(f.admin,'event-management/configuration',{id:eventId,commandId:crypto.randomUUID(),expectedVersion:(await eventRow(f)).version,expectedGeneration:f.generation,reason:'Self-scoring',
 definition:{name:'Winter open',date:(await eventRow(f)).body.date,timezone:'UTC',presetId:'two-ends',presetVersion:1,recordPolicy:'single',allowSelfScoring},host:{kind:'club',clubId,clubVersion:1,name:'Harbor Archers'},registrationOpen:true,guestRequests:true});
const organizer=async(f:Journey,id:string,actions:EventAction[])=>{
 const user=f.account(id,'Robin '+id,'scorer');
 await f.post(f.admin,'event-management/authority',{id:'authority-'+id,commandId:crypto.randomUUID(),expectedVersion:0,expectedGeneration:f.generation,reason:'Helper',definition:{eventId,userId:id,actions,revoked:false,expiresAt:null}});
 return user;
};
async function secondRound(f:Journey){
 const round={id:'afternoon',eventId,name:'Afternoon',presetId:'two-ends',presetVersion:1,recordPolicy:'double',expectedVersion:0,reason:'Second round'};
 const send=async(kind:string,input:object)=>f.post<{result:{round:{version:number}}}>(f.admin,base+'/operations/preparation',{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind,input});
 const {eventId:_event,...input}=round,saved=await send('round-save',input);
 await send('round-open',{roundId:'afternoon',expectedVersion:saved.result.round.version,reason:'Open'});
 return send;
}

describe('the end of a day where the event is held',()=>{
 it.each([
  ['2026-12-12','UTC','2026-12-12T23:59:59.000Z'],
  ['2026-12-12','America/Los_Angeles','2026-12-13T07:59:59.000Z'],
  ['2026-12-12','Asia/Kathmandu','2026-12-12T18:14:59.000Z'],
  ['2026-12-12','Pacific/Kiritimati','2026-12-12T09:59:59.000Z'],
  ['2026-12-12','Etc/GMT+12','2026-12-13T11:59:59.000Z'],
  // Days that change their clocks, once at midnight itself.
  ['2026-03-08','America/New_York','2026-03-09T03:59:59.000Z'],
  ['2026-11-01','America/New_York','2026-11-02T04:59:59.000Z'],
  ['2024-10-26','Asia/Beirut','2024-10-26T21:59:59.000Z'],
  ['2024-09-07','America/Santiago','2024-09-08T03:59:59.000Z'],
 ])('%s in %s',(date,zone,expected)=>{expect(dayEnd(date,zone)).toBe(expected);});
 it.each([
  ['2026-12-31','UTC','2027-01-01T23:59:59.000Z'],['2026-02-28','Etc/GMT+12','2026-03-02T11:59:59.000Z'],['2026-12-12','Pacific/Kiritimati','2026-12-13T09:59:59.000Z'],
  // The clocks change on the day after, then on the day itself.
  ['2026-03-07','America/New_York','2026-03-09T03:59:59.000Z'],['2026-10-31','America/New_York','2026-11-02T04:59:59.000Z'],['2026-11-01','America/New_York','2026-11-03T04:59:59.000Z'],
 ])('keeps extended access through the day after %s in %s',(date,zone,expected)=>{expect(accessEnd(date,zone)).toBe(expected);});
 it('counts 23:59 as the whole day',()=>{
  expect(endsBefore('2026-12-12T23:59:00.000Z','2026-12-12T23:59:59.000Z')).toBe(false);
  expect(endsBefore('2026-12-12T23:58:59.000Z','2026-12-12T23:59:59.000Z')).toBe(true);
 });
});

describe('who would lose access on the new day',()=>{
 it('lists only assignments that end too early and still matter',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const [ending,later,gone,removed,second]=['ending','later','gone','removed','second'].map(id=>f.account(id,'Scorer '+id,'scorer'));
  await assign(f,'g-ending',ending,[recurve.id]);
  // This one covers the event day, so it is not listed even though it ends before the extra day does.
  await assign(f,'g-later',later,[compound.id],{expiresAt:newDate+'T23:59:00.000Z'});
  const row=await assign(f,'g-removed',removed,[home.id]);await f.post(f.admin,'admin/grants',{item:{...row,revoked:true}});
  await assign(f,'g-gone',gone,[home.id]);expire(f,'g-gone');
  expect((await preview(f)).assignments.map(item=>[item.id,item.name,item.round,item.archers,item.status])).toEqual([
   ['g-ending','Scorer ending','Round 1',1,'extend'],['g-gone','Scorer gone','Round 1',1,'ended']]);
  await assign(f,'g-desk',ending,[home.id],{actions:['check-in','assign-lane']});expect((await preview(f)).assignments.find(item=>item.id==='g-desk')?.actions).toEqual(['check-in','assign-lane']);
  await f.post(f.admin,'admin/grants',{item:{...(await grantRow(f,'g-desk')).body,_version:(await grantRow(f,'g-desk')).version,revoked:true}});
  // Someone else has the ended card now. That newer assignment is the one that matters.
  await assign(f,'g-second',second,[home.id]);
  const access=await preview(f);
  expect(access).toMatchObject({eventId,date:newDate,timezone:'UTC',dayEnds,until,ending:2,canExtend:true});
  expect(access.assignments.map(item=>[item.id,item.status])).toEqual([['g-ending','extend'],['g-second','extend']]);
  // A day that is already over needs nothing.
  expect((await preview(f,f.admin,hours(-48).slice(0,10))).ending).toBe(0);
  expect((await f.get(f.admin,path+'/access?date=2027-02-30')).status).toBe(400);
  expect((await f.get(f.admin,path+'/access')).status).toBe(400);
 });
 it('covers every round, and leaves out a closed one',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');const send=await secondRound(f),other=f.account('other','Lee Second','scorer');
  await assign(f,'morning',f.keeper,[recurve.id]);
  await assign(f,'afternoon-a',f.keeper,[recurve.id],{roundId:'afternoon'});await assign(f,'afternoon-b',other,[recurve.id],{roundId:'afternoon',slot:'B'});
  const access=await preview(f);
  expect(access.assignments.map(item=>[item.id,item.round])).toEqual([['afternoon-b','Afternoon'],['afternoon-a','Afternoon'],['morning','Round 1']]);
  expect((await postpone(f,offered(access))).result.extended).toBe(3);
  for(const id of ['morning','afternoon-a','afternoon-b'])expect((await grantRow(f,id)).body.expiresAt).toBe(until);
  const rounds=(await f.boot()).rounds as (Round&{_version:number})[];
  await send('round-close',{roundId:'afternoon',expectedVersion:rounds.find(round=>round.id==='afternoon')!._version,reason:'Finished'});
  const later=hours(30*24).slice(0,10);
  expect((await preview(f,f.admin,later)).assignments.map(item=>item.id)).toEqual(['morning']);
 });
 it('will not extend a card whose scorer turns out to have kept the other one, even if that access was removed',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await secondRound(f);const scribe=f.account('scribe','Pat Scribe','scorer');
  const paper=await assign(f,'paper-b',scribe,[recurve.id],{roundId:'afternoon',slot:'B',mode:'paper',keeperId:'omar'});
  await f.post(f.admin,'admin/grants',{item:{...paper,revoked:true}});await assign(f,'digital-a',f.keeper,[recurve.id],{roundId:'afternoon'});
  expect((await preview(f)).assignments.map(item=>[item.id,item.status])).toEqual([['digital-a','extend']]);
  f.sql.prepare('INSERT INTO archer_profiles(generation,user_id,code,person_id) VALUES(?,?,?,?)').run(f.generation,f.keeper.id,'A3C5','omar');
  expect((await preview(f)).assignments.map(item=>[item.id,item.status])).toEqual([['digital-a','review']]);
 });
 it('includes a visiting archer who scores their own card, under the same rules',async()=>{
  const f=await visitingArcherFixture();await configuration(f,true);
  for(const card of [recurve,compound]){
   const ref={hostRef:{id:eventId,version:2}},request=f.registration(card,f.nora,'requested',''),accept=f.registration(card,f.nora,'accepted','Open',1);
   await f.post(f.guest,'event-management/registration',{...request,definition:{...request.definition,...ref},newPerson:{...f.nora,bowTypes:[card.bow]}});
   await f.post(f.admin,'event-management/registration',{...accept,definition:{...accept.definition,...ref}});
  }
  await assign(f,'own',f.guest,[recurve.id],{selfScoring:true});await assign(f,'own-compound',f.guest,[compound.id],{selfScoring:true});
  const access=await preview(f);
  expect(access.assignments.map(item=>[item.id,item.selfScoring,item.status])).toEqual([['own',true,'extend'],['own-compound',true,'extend']]);
  // The guest's account is no longer linked to this archer. Nothing keeps that access going.
  const profile=f.sql.prepare('SELECT * FROM archer_profiles WHERE person_id=?').get(f.nora.id) as Record<string,string|number>;
  f.sql.prepare('DELETE FROM archer_profiles WHERE person_id=?').run(f.nora.id);
  expect((await preview(f)).assignments.map(item=>item.status)).toEqual(['review','review']);
  const refused=await f.send(f.admin,path,await command(f,{action:'postpone',newDate,extendAccess:offered(access)}));
  expect(refused.status).toBe(409);expect((await eventRow(f)).body).not.toHaveProperty('hold');
  f.sql.prepare(`INSERT INTO archer_profiles(${Object.keys(profile).join(',')}) VALUES(${Object.keys(profile).map(()=>'?').join(',')})`).run(...Object.values(profile));
  expect((await postpone(f,offered(access))).result.extended).toBe(2);
  expect((await grantRow(f,'own')).body).toMatchObject({selfScoring:true,entryIds:[recurve.id],actions:['score'],userId:f.guest.id,expiresAt:until,revoked:false});
  expect((await f.boot(f.guest)).grants.map(grant=>grant.expiresAt)).toEqual([until,until]);
 });
 it('checks a whole tournament in a few reads',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await assign(f,'g-0',f.keeper,[recurve.id]);
  const row=f.sql.prepare("SELECT * FROM aggregates WHERE collection='grants' AND id='g-0'").get() as Record<string,string|number|null>,body=JSON.parse(row.body as string);
  for(let i=1;i<EXTEND_MAX;i++){
   const user=f.account('many-'+i,'Scorer '+i,'scorer'),next={...body,id:'g-'+i,userId:user.id,keeperId:user.id,keeperName:user.name,actions:['check-in']},values={...row,id:next.id,version:1,keeper_id:user.id,body:JSON.stringify(next)};
   f.sql.prepare(`INSERT INTO aggregates(${Object.keys(values).join(',')}) VALUES(${Object.keys(values).map(()=>'?').join(',')})`).run(...Object.values(values));
  }
  const prepare=vi.spyOn(f.env.DB,'prepare'),access=await preview(f);
  expect(access.assignments).toHaveLength(EXTEND_MAX);expect(prepare.mock.calls.length).toBeLessThan(40);prepare.mockRestore();
  expect((await postpone(f,offered(access))).result.extended).toBe(EXTEND_MAX);
 });
});

describe('keeping scorers’ access when an event is postponed',()=>{
 it('changes nothing unless it is asked to',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await assign(f,'g',f.keeper,[recurve.id]);
  const before=await grantRow(f,'g');
  expect((await postpone(f)).result).toEqual({hold:{state:'postponed',newDate},date:newDate,version:2});
  expect(await grantRow(f,'g')).toEqual(before);
  // It can still be put right afterwards, without choosing another date.
  expect((await postpone(f,offered(await preview(f)))).result).toMatchObject({version:3,extended:1});
  expect((await grantRow(f,'g')).body).toEqual({...before.body,expiresAt:until});
 });
 it('moves only the end of each listed assignment, together with the event, and says who did it',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  await assign(f,'g',f.keeper,[recurve.id,home.id]);const before=await grantRow(f,'g'),changes=f.sql.prepare('SELECT COUNT(*) AS n FROM mutations');
  const {n}=changes.get() as {n:number};
  expect((await postpone(f,offered(await preview(f)))).result).toEqual({hold:{state:'postponed',newDate},date:newDate,version:2,extended:1});
  expect((changes.get() as {n:number}).n).toBe(n+1);
  expect(await grantRow(f,'g')).toMatchObject({version:before.version+1,body:{...before.body,expiresAt:until}});
  const audit=f.sql.prepare("SELECT actor_id,before_json,after_json FROM audit WHERE kind='event-hold-changed'").all() as {actor_id:string;before_json:string;after_json:string}[];
  expect(audit).toHaveLength(1);expect(audit[0].actor_id).toBe(f.admin.id);
  expect(JSON.parse(audit[0].before_json).extended).toEqual([{id:'g',expiresAt:soon}]);expect(JSON.parse(audit[0].after_json).extended).toEqual([{id:'g',expiresAt:until}]);
  // Lifting, cancelling and restoring leave the assignment as the organizer set it.
  const kept=await grantRow(f,'g');
  for(const input of [{action:'resume'},{action:'cancel',reason:'Flood'},{action:'restore',reason:'Dry'}]){await f.post(f.admin,path,await command(f,input));expect(await grantRow(f,'g')).toEqual(kept);}
 });
 it('gives the same answer to a retry, and applies it once',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await assign(f,'g',f.keeper,[recurve.id],{actions:['score','correct']});
  const sent=await command(f,{action:'postpone',newDate,extendAccess:offered(await preview(f))}),first=await f.post<Reply>(f.admin,path,sent),saved=await grantRow(f,'g');
  expect(await f.post(f.admin,path,sent)).toEqual(first);expect(await grantRow(f,'g')).toEqual(saved);
  // It still answers after someone removes that access, and does not bring it back.
  await f.post(f.admin,'admin/grants',{item:{...saved.body,_version:saved.version,revoked:true}});
  expect((await f.post<Reply>(f.admin,path,sent)).result).toEqual(first.result);expect((await grantRow(f,'g')).body.revoked).toBe(true);
 });
 it('saves neither part when an assignment changed, ended or was removed after the review',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const extra=f.account('extra','Extra Scorer','scorer');await assign(f,'g',f.keeper,[recurve.id]);await assign(f,'h',extra,[compound.id]);
  const refused=async(extendAccess:object,status=409)=>{
   const reply=await f.send(f.admin,path,await command(f,{action:'postpone',newDate,extendAccess}));expect(reply.status).toBe(status);
   expect((await eventRow(f)).body).not.toHaveProperty('hold');expect((await eventRow(f)).body.date).not.toBe(newDate);return reply.text();
  };
  const first=offered(await preview(f)),g=await grantRow(f,'g');
  await refused({...first,until:dayEnds});await refused({...first,until:nextDay(newDate)+'T22:59:59.000Z'});await refused({...first,until:hours(24*365)});
  await refused({until,assignments:[{id:'missing',expectedVersion:1}]});
  await refused({until,assignments:[...first.assignments,first.assignments[0]]},400);await refused({until,assignments:[]},400);
  expect((await f.send(f.admin,path,await command(f,{action:'postpone',extendAccess:first}))).status).toBe(400);
  expect((await f.send(f.admin,path,await command(f,{action:'pause',extendAccess:first}))).status).toBe(400);
  await f.post(f.admin,'admin/grants',{item:{...g.body,_version:g.version,entryIds:[recurve.id,home.id]}});
  expect(await refused(first)).toContain('Nothing was saved');
  const second=offered(await preview(f)),now=await grantRow(f,'g');
  await f.post(f.admin,'admin/grants',{item:{...now.body,_version:now.version,revoked:true}});await refused(second);
  await refused({until,assignments:[{id:'g',expectedVersion:now.version+1}]});
  const third=offered(await preview(f));expect(third.assignments.map(row=>row.id)).toEqual(['h']);
  expire(f,'h');await refused(third);
  expect((await grantRow(f,'h')).version).toBe(1);
 });
 it('checks again at the moment of saving',async()=>{
  // The account is switched off, the assignment runs out, or another organizer saves first, just before the transaction.
  const races:[string,(f:Journey)=>void][]=[
   ['account',f=>{f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.keeper.id);}],
   ['expiry',f=>{expire(f,'g');}],
   ['another organizer',f=>{f.sql.prepare("UPDATE aggregates SET version=version+1,body=json_set(body,'$.revoked',json('true')) WHERE collection='grants' AND id='g'").run();}],
  ];
  for(const [name,race] of races){
   const f=await visitingArcherFixture();await f.enter('Open');await assign(f,'g',f.keeper,[recurve.id],name==='expiry'?{expiresAt:new Date(Date.now()+1500).toISOString()}:{});
   const sent=await command(f,{action:'postpone',newDate,extendAccess:offered(await preview(f))}),batch=f.env.DB.batch.bind(f.env.DB);
   vi.spyOn(f.env.DB,'batch').mockImplementationOnce(async statements=>{if(name==='expiry')await new Promise(done=>setTimeout(done,1600));else race(f);return batch(statements);});
   const reply=await f.send(f.admin,path,sent);
   expect(reply.status,name).toBe(409);expect((await eventRow(f)).body,name).not.toHaveProperty('hold');expect((await grantRow(f,'g')).body.expiresAt,name).not.toBe(until);
  }
 });
 it('needs permission to make assignments, and names nobody without it',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await assign(f,'g',f.keeper,[recurve.id]);await assign(f,'c',f.account('fixer','Fix Scorer','scorer'),[compound.id],{actions:['correct'] as GrantAction[]});
  const editor=await organizer(f,'editor',['configure']),helper=await organizer(f,'helper',['configure','assign-tasks']),lead=await organizer(f,'lead',['configure','assign-tasks','correct']);
  const access=await preview(f,editor);
  expect(access).toMatchObject({ending:2,canExtend:false,assignments:[]});expect(JSON.stringify(access)).not.toContain(f.keeper.name);
  const full=await preview(f,lead);expect(full.assignments.map(item=>[item.id,item.status])).toEqual([['c','extend'],['g','extend']]);
  expect((await preview(f,helper)).assignments.map(item=>[item.id,item.status])).toEqual([['c','corrections'],['g','extend']]);
  expect((await f.get(f.keeper,path+'/access?date='+newDate)).status).toBe(403);
  for(const user of [editor,helper])expect((await f.send(user,path,await command(f,{action:'postpone',newDate,extendAccess:offered(full)}))).status).toBe(403);
  expect((await eventRow(f)).body).not.toHaveProperty('hold');
  expect((await postpone(f,undefined,editor)).result).not.toHaveProperty('extended');
  expect((await postpone(f,offered(await preview(f,lead)),lead)).result.extended).toBe(2);
 });
 it('takes scores kept on an offline phone while access lasts, and refuses them once it has ended',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const kept=await assign(f,'keeper-grant',f.keeper,[recurve.id,compound.id,home.id]),queued=await f.operations(kept);
  await f.deliver(queued.slice(0,1));await postpone(f,offered(await preview(f)));
  // The phone still has the old end on it. Its work names the assignment, so the longer one accepts it once.
  expect((await f.deliver(queued.slice(0,5))).map(row=>row.status)).toEqual(['duplicate','received','received','received','received']);
  expect((await f.boot(f.keeper)).scores).toHaveLength(5);
  expire(f,'keeper-grant');
  const late=await f.send(f.keeper,'operations',{operations:queued.slice(5)}),text=await late.text();
  expect(late.status!==200||!text.includes('"status":"received"')).toBe(true);expect((await f.boot()).scores).toHaveLength(5);
  // Access that has ended is never brought back, only replaced.
  expect((await preview(f,f.admin,hours(40*24).slice(0,10))).assignments).toMatchObject([{id:'keeper-grant',status:'ended'}]);
 });
});

describe('a phone that reconnects the morning after',()=>{
 afterEach(()=>{vi.useRealTimers();});
 /** Moves the server's clock and the database's own clock together. */
 function travel(f:Journey,at:string){
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(at);
  f.sql.function('julianday',{varargs:true},(value:unknown)=>{const time=value==='now'?Date.now():Date.parse(String(value));return Number.isFinite(time)?time/86_400_000+2440587.5:null;});
  f.sql.prepare('UPDATE "session" SET expiresAt=?').run(new Date(Date.parse(at)+3600_000).toISOString());
 }
 it.each([[true,'accepted'],[false,'refused']])('extended: %s, arrows from the event day are %s',async extended=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const kept=await assign(f,'keeper-grant',f.keeper,[recurve.id,compound.id,home.id]);
  const shot=(await f.operations(kept)).map(row=>({...row,clientAt:newDate+'T15:00:00.000Z'}));
  await postpone(f,extended?offered(await preview(f)):undefined);
  travel(f,nextDay(newDate)+'T08:30:00.000Z');
  const reply=await f.send(f.keeper,'operations',{operations:shot}),text=await reply.text(),scores=(await f.boot()).scores;
  if(extended){
   expect(JSON.parse(text).receipts.map((row:{status:string})=>row.status)).toEqual(shot.map(()=>'received'));
   expect(scores).toHaveLength(6);expect(new Set(scores.map(score=>score.clientAt))).toEqual(new Set([newDate+'T15:00:00.000Z']));
   // The extra day is the last one.
   travel(f,nextDay(nextDay(newDate))+'T00:00:01.000Z');expect((await grantRow(f,'keeper-grant')).body.expiresAt<new Date().toISOString()).toBe(true);
  }else{expect(text).not.toContain('"received"');expect(scores).toEqual([]);}
 });
});

describe('restoring a workspace after access was kept',()=>{
 it('keeps the history through two restores, with every assignment ended',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await assign(f,'g',f.keeper,[recurve.id]);await postpone(f,offered(await preview(f)));
  await f.post(f.admin,path,await command(f,{action:'resume'}));
  const first=await restoreTarget(),second=await restoreTarget();
  await restoreBundle(first.env,first.admin,structuredClone(await exportBundle(f.env,f.admin)));
  await restoreBundle(second.env,second.admin,structuredClone(await exportBundle(first.env,first.admin)));
  const {generation}=await site(second.env.DB);
  expect((await get<Grant>(second.env.DB,generation,'grants','g'))!.body).toMatchObject({expiresAt:until,revoked:true});
  expect((await get<Event>(second.env.DB,generation,'events',eventId))!.body.date).toBe(newDate);
 });
 it('refuses an extension its history does not explain',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await assign(f,'g',f.keeper,[recurve.id],{actions:['check-in']});await assign(f,'h',f.account('extra','Extra Scorer','scorer'),[compound.id]);
  const access=offered(await preview(f));await postpone(f,{...access,assignments:access.assignments.filter(row=>row.id==='g')});
  const bundle=await exportBundle(f.env,f.admin),sorted=(value:unknown)=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a<b?-1:1)):item);
  const edit=(row:{body:string},change:(body:any)=>void)=>{const body=JSON.parse(row.body);change(body);row.body=JSON.stringify(body);};
  const decision=(copy:Bundle)=>copy.audit.find(row=>row.kind==='event-hold-changed')!,rows=(copy:Bundle,id:string)=>copy.journal.filter(row=>row.collection==='grants'&&row.entity_id===id);
  const moved=(copy:Bundle,change:(body:any)=>void)=>{edit(rows(copy,'g').at(-1)!,change);for(const grant of copy.collections.grants)if((grant as Grant).id==='g')change(grant);};
  const sent=(copy:Bundle)=>copy.journal.find(row=>row.collection==='_commits'&&row.mutation_id===decision(copy).mutation_id&&row.body.includes('eventOperation'))!;
  const resend=(copy:Bundle,change:(submitted:any,operation:any)=>void)=>edit(sent(copy),({eventOperation})=>{change(eventOperation.submitted,eventOperation);eventOperation.requestHash=createHash('sha256').update(sorted(eventOperation.submitted)).digest('hex');});
  const forgeries:Record<string,(copy:Bundle)=>void>={
   'more archers':copy=>moved(copy,grant=>{grant.entryIds.push(home.id);}),
   'another end':copy=>moved(copy,grant=>{grant.expiresAt='2099-01-01T00:00:00.000Z';}),
   'an end nobody could mean':copy=>{const far='2099-01-01T00:00:00.000Z';moved(copy,grant=>{grant.expiresAt=far;});resend(copy,value=>{value.input.extendAccess.until=far;});
    const row=decision(copy),after=JSON.parse(row.after_json!);after.extended[0].expiresAt=far;row.after_json=JSON.stringify(after);},
   'an end on the event day itself':copy=>{moved(copy,grant=>{grant.expiresAt=dayEnds;});resend(copy,value=>{value.input.extendAccess.until=dayEnds;});
    const row=decision(copy),after=JSON.parse(row.after_json!);after.extended[0].expiresAt=dayEnds;row.after_json=JSON.stringify(after);},
   'an assignment that had been removed':copy=>edit(rows(copy,'g')[0],grant=>{grant.revoked=true;}),
   'an assignment that had ended':copy=>edit(rows(copy,'g')[0],grant=>{grant.expiresAt='2026-01-01T00:00:00.000Z';}),
   'an unlisted assignment':copy=>{rows(copy,'h')[0].mutation_id=decision(copy).mutation_id!;},
   'a request without the change':copy=>resend(copy,value=>{value.input.extendAccess.assignments.push({id:'h',expectedVersion:1});}),
   'a change without the request':copy=>resend(copy,value=>{delete value.input.extendAccess;}),
   'a decision that leaves it out':copy=>{const row=decision(copy),after=JSON.parse(row.after_json!);delete after.extended;row.after_json=JSON.stringify(after);},
   'permission that was not needed':copy=>resend(copy,(_value,operation)=>{operation.required=['configure'];}),
   'another count':copy=>edit(sent(copy),body=>{body.eventOperation.result.extended=2;}),
  };
  const answers=await Promise.all(Object.entries(forgeries).map(async([name,change])=>{
   const copy=structuredClone(bundle),target=await restoreTarget();change(copy);
   const {checksum:_checksum,...body}=copy;copy.checksum=await hash(JSON.stringify(body));
   return [name,await restoreBundle(target.env,target.admin,copy).then(()=>'restored',error=>error.message)];
  }));
  expect(answers.filter(([,answer])=>answer==='restored')).toEqual([]);
  expect(answers.filter(([,answer])=>answer!=='A paused, postponed or cancelled event does not match its retained history.')).toEqual([]);
 });
});
