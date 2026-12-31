import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {Bootstrap,Grant,OperationReceipt,Role,ScoreOperation,User} from '../src/domain/types';
import {changeMember,type ClubMember} from '../src/server/members';
import * as authentication from '../src/server/auth';
import {site,type Env} from '../src/server/db';
import {app} from '../src/server/index';
import type {ClubRecords} from '../src/server/portability';
import {recurve,home,restoreTarget,visitingArcherFixture} from './visiting-archer-fixture';

type List={owner:boolean;members:ClubMember[]};
type Changed={member:ClubMember;endedAssignments:number};

/** The organizer set up this club. */
async function club(){
 const f=await visitingArcherFixture();
 f.sql.prepare("INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at) VALUES('setup','setup',1,'owner-initialized',?,'2026-01-01T00:00:00.000Z')").run(f.admin.id);
 const admin=f.account('second-admin','Ada Admin','admin'),third=f.account('third-admin','Theo Admin','admin'),coach=f.account('coach','Cam Coach','coach');
 const list=(who=f.admin)=>f.read<List>(who,'admin/members');
 const member=async(user:User)=>(await list()).members.find(item=>item.id===user.id)!;
 const change=async(who:User,target:User,body:{action:string;roles?:Role[]},version?:number)=>
  f.send(who,'admin/members/'+target.id,{...body,expectedVersion:version??(await member(target)).version});
 const done=async(...args:Parameters<typeof change>)=>{const reply=await change(...args),text=await reply.text();expect(reply.status,text).toBe(200);return JSON.parse(text) as Changed;};
 const refused=async(status:number,...args:Parameters<typeof change>)=>{
  const before=state(),reply=await change(...args),text=await reply.text();
  expect(reply.status,text).toBe(status);expect(state()).toEqual(before);return (JSON.parse(text) as {error:string}).error;
 };
 const state=()=>[f.sql.prepare('SELECT * FROM members ORDER BY user_id').all(),f.sql.prepare('SELECT count(*) AS n FROM audit').get(),f.sql.prepare('SELECT id FROM "session" ORDER BY id').all(),f.sql.prepare("SELECT id,version FROM aggregates WHERE collection IN ('grants','identities') ORDER BY id").all()];
 const sessions=(user:User)=>Number(f.sql.prepare('SELECT count(*) AS n FROM "session" WHERE userId=?').get(user.id)!.n);
 const audit=()=>f.sql.prepare("SELECT kind,actor_id,before_json,after_json FROM audit WHERE kind LIKE 'member-%' ORDER BY rowid").all().map(row=>({kind:row.kind,by:row.actor_id,before:JSON.parse(String(row.before_json)),after:JSON.parse(String(row.after_json))}));
 const give=async(user:User,id:string,patch:Partial<Grant>={})=>(await f.post<{item:Grant}>(f.admin,'admin/grants',{item:{id,userId:user.id,keeperId:user.id,keeperName:user.name,eventId:'winter-open',roundId:'winter-open',
  entryIds:[recurve.id],slot:'A',mode:'digital',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false,...patch}})).item;
 return {...f,admin,owner:f.admin,third,coach,list,member,change,done,refused,sessions,audit,give};
}

describe('club members',()=>{
 it('lists everyone for administrators and says who each one may change',async()=>{
  const f=await club(),mine=await f.list(),theirs=await f.list(f.admin);
  const may=(list:List)=>Object.fromEntries(list.members.map(m=>[m.id,m.canChange]));
  expect([mine.owner,theirs.owner]).toEqual([true,false]);
  expect(may(mine)).toEqual({organizer:false,keeper:true,visitor:true,stranger:true,'second-admin':true,'third-admin':true,coach:true});
  expect(may(theirs)).toEqual({organizer:false,keeper:true,visitor:true,stranger:true,'second-admin':false,'third-admin':false,coach:true});
  expect(mine.members.filter(m=>m.owner).map(m=>m.id)).toEqual(['organizer']);
  expect(theirs.members.filter(m=>m.self).map(m=>m.id)).toEqual(['second-admin']);
  for(const who of [f.keeper,f.coach,f.stranger])expect((await f.get(who,'admin/members')).status).toBe(403);
 });

 it('refuses anyone who is not an administrator',async()=>{
  const f=await club();
  for(const who of [f.keeper,f.coach,f.stranger])for(const body of [{action:'roles',roles:['admin'] as Role[]},{action:'remove'},{action:'restore'}])
   for(const target of [f.guest,who])expect(await f.refused(403,who,target,body)).toBe('An administrator is required.');
 });

 it('lets an administrator change and remove other members, but not administrators, the owner or themselves',async()=>{
  const f=await club();
  expect((await f.done(f.admin,f.stranger,{action:'roles',roles:['coach','participant']})).member).toMatchObject({roles:['coach','participant'],active:true});
  expect((await f.done(f.admin,f.stranger,{action:'remove'})).member.active).toBe(false);
  expect((await f.done(f.admin,f.stranger,{action:'restore'})).member).toMatchObject({roles:['coach','participant'],active:true});
  for(const body of [{action:'roles',roles:['scorer'] as Role[]},{action:'remove'}]){
   expect(await f.refused(403,f.admin,f.third,body)).toMatch(/Only the club owner/);
   expect(await f.refused(403,f.admin,f.owner,body)).toMatch(/club owner can’t be changed/);
   expect(await f.refused(403,f.admin,f.admin,body)).toMatch(/your own account/);
   expect(await f.refused(403,f.owner,f.owner,body)).toMatch(/your own account/);
  }
  expect(await f.refused(403,f.admin,f.keeper,{action:'roles',roles:['admin','scorer']})).toMatch(/Only the club owner/);
 });

 it('lets only the owner add, change, remove and restore an administrator',async()=>{
  const f=await club();
  expect((await f.done(f.owner,f.keeper,{action:'roles',roles:['scorer','admin']})).member.roles).toEqual(['admin','scorer']);
  await f.done(f.owner,f.third,{action:'remove'});
  expect(await f.refused(403,f.admin,f.third,{action:'restore'})).toMatch(/Only the club owner/);
  await f.done(f.owner,f.third,{action:'restore'});
  await f.done(f.owner,f.third,{action:'roles',roles:['participant']});
  await expect(changeMember(f.env,f.third,f.keeper.id,{action:'remove',expectedVersion:(await f.member(f.keeper)).version})).rejects.toMatchObject({status:403});
  // Once the owner is no longer an administrator, nobody has that authority.
  f.sql.prepare("UPDATE members SET roles='[\"coach\"]' WHERE user_id=?").run(f.owner.id);
  await expect(changeMember(f.env,f.owner,f.keeper.id,{action:'remove',expectedVersion:(await f.member(f.keeper)).version})).rejects.toMatchObject({status:409});
 });

 it('keeps past scores, names and history when a member is removed, and records who did it',async()=>{
  const f=await club();await f.enter('Open');
  await f.deliver(await f.operations(await f.assign()));
  const history=()=>[f.stored(),f.sql.prepare("SELECT * FROM operations ORDER BY id").all(),f.sql.prepare("SELECT * FROM aggregates WHERE collection='grants'").all(),f.sql.prepare("SELECT * FROM audit WHERE kind NOT LIKE 'member-%' ORDER BY rowid").all()];
  const before=history(),scores=(await f.boot()).scores;expect(scores).toHaveLength(6);
  await f.done(f.admin,f.keeper,{action:'remove'});
  expect(history()).toEqual(before);expect((await f.boot()).scores).toEqual(scores);
  expect(f.sessions(f.keeper)).toBe(0);expect(f.sessions(f.guest)).toBe(1);
  await f.done(f.admin,f.keeper,{action:'restore'});
  expect(history()).toEqual(before);
  const was={userId:'keeper',roles:['scorer']};
  expect(f.audit()).toEqual([
   {kind:'member-removed',by:'second-admin',before:{...was,active:true},after:{...was,active:false}},
   {kind:'member-restored',by:'second-admin',before:{...was,active:false},after:{...was,active:true}}]);
 });

 it('ends given scoring, lane and check-in tasks when someone stops being a scorer, and nothing sooner',async()=>{
  const f=await club();await f.enter('Open');
  const grant=await f.give(f.keeper,'first'),lanes=await f.give(f.keeper,'lanes',{entryIds:[home.id],actions:['assign-lane','check-in']}),other=await f.give(f.coach,'other',{entryIds:[home.id]});
  const [first,later]=await f.operations(grant,[recurve]);
  expect(await f.deliver([first])).toMatchObject([{status:'received'}]);
  expect((await f.done(f.owner,f.keeper,{action:'roles',roles:['scorer','coach']})).endedAssignments).toBe(0);
  const live=async()=>(await f.boot()).grants.filter(g=>!g.revoked).map(g=>g.id).sort();
  expect(await live()).toEqual([grant.id,lanes.id,other.id].sort());
  const {endedAssignments}=await f.done(f.owner,f.keeper,{action:'roles',roles:['participant']});
  expect(endedAssignments).toBe(2);expect(await live()).toEqual([other.id]);
  expect(f.audit().at(-1)!.after.endedAssignments.sort()).toEqual([grant.id,lanes.id].sort());
  // The next score is refused but kept for an organizer, and the first one stays.
  Object.assign(f.keeper,{roles:['participant']});
  expect(await f.deliver([later])).toMatchObject([{status:'rejected',reason:expect.stringContaining('retained for an official')}]);
  expect((await f.boot()).scores.map(s=>[s.entryId,s.end])).toEqual([[recurve.id,1]]);
  // Being a scorer again doesn't bring the old tasks back.
  await f.done(f.owner,f.keeper,{action:'roles',roles:['scorer']});expect(await live()).toEqual([other.id]);
 });

 it('catches a task given while the change is being saved',async()=>{
  const f=await club();await f.enter('Open');
  const {version}=await f.member(f.keeper),DB=f.env.DB,batch=DB.batch.bind(DB);
  let given=false;
  DB.batch=(async(statements:D1PreparedStatement[])=>{if(!given){given=true;await f.give(f.keeper,'late');}return batch(statements);}) as D1Database['batch'];
  expect(await changeMember(f.env,f.owner,f.keeper.id,{action:'roles',roles:['coach'],expectedVersion:version})).toMatchObject({endedAssignments:1});
  expect((await f.boot()).grants.map(g=>[g.id,g.revoked])).toEqual([['late',true]]);
 });

 it('uses a coach’s new roles straight away',async()=>{
  const f=await club(),people=async()=>(await f.boot(f.coach)).people.map(p=>p.id);
  const person=(await f.boot()).people.find(p=>p.id==='omar')!;
  await f.post(f.owner,'admin/people',{item:{...person,coachIds:[f.coach.id]}});
  expect(await people()).toEqual(['omar']);
  await f.done(f.admin,f.coach,{action:'roles',roles:['scorer']});
  Object.assign(f.coach,{roles:['scorer']});expect(await people()).toEqual([]);
 });

 it('saves one of two changes made at once and repeats a lost reply safely',async()=>{
  const f=await club(),{version}=await f.member(f.keeper);
  const results=await Promise.allSettled([changeMember(f.env,f.owner,f.keeper.id,{action:'roles',roles:['coach'],expectedVersion:version}),changeMember(f.env,f.admin,f.keeper.id,{action:'remove',expectedVersion:version})]);
  expect(results.map(r=>r.status).sort()).toEqual(['fulfilled','rejected']);
  expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{status:409,message:expect.stringContaining('Someone else changed this member')}});
  expect(f.audit()).toHaveLength(1);
  const now=await f.member(f.guest),remove={action:'remove'};
  await f.done(f.admin,f.guest,remove,now.version);
  expect((await f.done(f.admin,f.guest,remove,now.version)).member.active).toBe(false);
  expect(f.audit()).toHaveLength(2);
  // The same request from someone else, or a different one, is a conflict.
  await f.refused(409,f.owner,f.guest,remove,now.version);
  await f.refused(409,f.admin,f.guest,{action:'roles',roles:['coach']},now.version);
  await f.refused(409,f.admin,f.guest,{action:'roles',roles:['coach']});
  await f.refused(409,f.admin,f.guest,remove);
  await f.refused(409,f.admin,f.stranger,{action:'restore'});
 });

 it('refuses an old edit when two later changes put the roles back while it was being read',async()=>{
  const f=await club(),{version}=await f.member(f.keeper),DB=f.env.DB,prepare=DB.prepare.bind(DB);
  let later=false;
  // Both changes land straight after this edit reads the member.
  DB.prepare=((query:string)=>{
   const statement=prepare(query);if(later||!query.includes('AS owner_id')||!query.includes('WHERE u.id=?'))return statement;
   return {bind:(...values:unknown[])=>({first:async()=>{
    const row=await statement.bind(...values).first();later=true;
    await changeMember(f.env,f.owner,f.keeper.id,{action:'roles',roles:['coach'],expectedVersion:version});
    await changeMember(f.env,f.owner,f.keeper.id,{action:'roles',roles:['scorer'],expectedVersion:version+1});
    return row;
   }})} as unknown as D1PreparedStatement;
  }) as D1Database['prepare'];
  await expect(changeMember(f.env,f.admin,f.keeper.id,{action:'roles',roles:['participant'],expectedVersion:version})).rejects.toMatchObject({status:409,message:expect.stringContaining('Someone else changed this member')});
  expect(later).toBe(true);
  expect(await f.member(f.keeper)).toMatchObject({roles:['scorer'],version:version+2});expect(f.audit()).toHaveLength(2);
 });

 it('doesn’t report an old change as saved once a later one has replaced it',async()=>{
  const f=await club(),conflict=/Someone else changed this member/,{version}=await f.member(f.keeper);
  const remove={action:'remove'},restore={action:'restore'},coach={action:'roles',roles:['coach'] as Role[]};
  await f.done(f.admin,f.keeper,remove,version);await f.done(f.admin,f.keeper,restore,version+1);
  expect(await f.refused(409,f.admin,f.keeper,remove,version)).toMatch(conflict);
  await f.done(f.admin,f.keeper,restore,version+1);
  await f.done(f.admin,f.keeper,remove);
  expect(await f.refused(409,f.admin,f.keeper,restore,version+1)).toMatch(conflict);
  await f.done(f.admin,f.keeper,restore);
  const before=(await f.member(f.keeper)).version;
  await f.done(f.admin,f.keeper,coach,before);await f.done(f.admin,f.keeper,coach,before);
  await f.done(f.admin,f.keeper,{action:'roles',roles:['scorer']});
  expect(await f.refused(409,f.admin,f.keeper,coach,before)).toMatch(conflict);
 });

 it('refuses incomplete, unknown and unchanged requests',async()=>{
  const f=await club(),{version}=await f.member(f.keeper);
  for(const body of [{},{action:'delete'},{action:'roles'},{action:'roles',roles:[]},{action:'roles',roles:['owner']},{action:'roles',roles:['coach','coach']},{action:'remove',roles:['coach']},{action:'roles',roles:['scorer']}])
   expect((await f.send(f.owner,'admin/members/keeper',{...body,expectedVersion:version})).status,JSON.stringify(body)).toBe(400);
  expect((await f.send(f.owner,'admin/members/keeper',{action:'remove'})).status).toBe(400);
  expect((await f.send(f.owner,'admin/members/nobody',{action:'remove',expectedVersion:0})).status).toBe(404);
  expect(f.audit()).toEqual([]);
 });

 it('cancels unused invitations from an administrator who is removed or steps down',async()=>{
  const f=await club(),invite=(who:User,name:string)=>f.post(who,'admin/invites',{name,email:name+'@club.test',roles:['admin']});
  const waiting=async()=>(await f.read<{invitations:{name:string}[]}>(f.owner,'admin/invites')).invitations.map(i=>i.name).sort();
  await invite(f.admin,'one');await invite(f.third,'two');await invite(f.owner,'three');
  await f.done(f.owner,f.admin,{action:'remove'});expect(await waiting()).toEqual(['three','two']);
  await f.done(f.owner,f.third,{action:'roles',roles:['scorer']});expect(await waiting()).toEqual(['three']);
 });

 it('refuses an invitation from an admin whose access ended after the request was let in',async()=>{
  const f=await club(),body={name:'Late',email:'late@club.test',roles:['admin']};
  const invites=()=>f.sql.prepare('SELECT id,name FROM invites ORDER BY name').all();
  await f.post(f.owner,'admin/invites',{...body,name:'Kept'});
  const kept=invites(),cancel=(who:User)=>f.send(who,'admin/invites/'+String(kept[0]!.id)+'/revoke',{});
  // The fixture still hands each route the account as it was when the request arrived.
  const refused=async(who:User)=>{
   const reply=await f.send(who,'admin/invites',body);
   expect(reply.status).toBe(403);expect(await reply.json()).toMatchObject({error:'An administrator is required.'});
   expect((await cancel(who)).status).toBe(409);expect(invites()).toEqual(kept);
  };
  await f.done(f.owner,f.admin,{action:'remove'});await refused(f.admin);
  await f.done(f.owner,f.third,{action:'roles',roles:['scorer']});await refused(f.third);
  const session=f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?');
  session.run('2020-01-01T00:00:00.000Z',f.owner.id);await refused(f.owner);
  session.run('2099-01-01T00:00:00.000Z',f.owner.id);
  expect((await cancel(f.owner)).status).toBe(200);expect(invites()).toEqual([]);
 });

 it('exports and imports a club whose members changed, with every score, scorer and change intact',async()=>{
  const f=await club();await f.enter('Open');const grant=await f.assign();await f.deliver(await f.operations(grant));
  // Exports put history in time order, so give each change its own millisecond.
  for(const [who,change] of [[f.owner,{action:'roles',roles:['coach'] as Role[]}],[f.admin,{action:'remove'}],[f.admin,{action:'restore'}],[f.admin,{action:'remove'}]] as const){
   await f.done(who,f.keeper,change as {action:string;roles?:Role[]});await new Promise(resolve=>setTimeout(resolve,2));
  }
  const call=async<T>(env:Env,as:User,path:string,body?:object)=>{
   vi.mocked(authentication.currentUser).mockImplementation(async()=>as);
   const reply=await app.request('/api/'+path,body?{method:'POST',headers:{Origin:env.APP_ORIGIN!,'Content-Type':'application/json'},body:JSON.stringify(body)}:{},env),text=await reply.text();
   expect(reply.status,path+' '+text.slice(0,300)).toBe(200);return JSON.parse(text) as T;
  };
  const kept=async(env:Env)=>{
   const {generation}=await site(env.DB),all=async(sql:string):Promise<Record<string,unknown>[]>=>(await env.DB.prepare(sql).bind(generation).all<Record<string,unknown>>()).results;
   return {
    scores:(await all("SELECT id,version,entry_id,keeper_id AS keeper,body FROM aggregates WHERE generation=? AND collection='scores' ORDER BY id")).map(({keeper,...row})=>({...row,keeper,body:JSON.parse(String(row.body)) as unknown})),
    sent:await all('SELECT id,actor_id,entry_id,status,body,receipt,received_at FROM operations WHERE generation=? ORDER BY id'),
    history:await all("SELECT kind,actor_id,at,before_json,after_json,reason FROM audit WHERE generation=? AND kind LIKE 'member-%' ORDER BY rowid"),
   };
  };
  const before=await kept(f.env);
  const {ticket,records}=await call<{ticket:string;records:ClubRecords}>(f.env,f.owner,'export/start',{});
  expect([records.version,records.evidenceFiles]).toEqual([4,[]]);
  await call(f.env,f.owner,'export/finish',{ticket});

  const {env,admin}=await restoreTarget(),{site_id:siteId,generation,revision}=await site(env.DB);
  const {journal,audit,operations,checksum,...metadata}=JSON.parse(JSON.stringify(records)) as ClubRecords;
  const {id}=await call<{id:string}>(env,admin,'restore/start',{siteId,generation,revision,checksum});
  await call(env,admin,'restore/stage',{id,index:0,pages:[{kind:'journal',rows:journal},{kind:'audit',rows:audit},{kind:'operations',rows:operations}]});
  await call(env,admin,'restore/finish',{id,checksum,parts:1,metadata});

  const after=await kept(env);
  expect(after).toEqual(before);
  expect(after.scores).toHaveLength(6);expect(new Set(after.scores.map(score=>score.keeper))).toEqual(new Set(['keeper']));
  expect(new Set(after.sent.map(row=>row.actor_id))).toEqual(new Set(['keeper']));
  const was=(roles:Role[],active:boolean)=>({userId:'keeper',roles,active});
  expect(after.history.map(row=>[row.kind,row.actor_id,JSON.parse(String(row.before_json)),JSON.parse(String(row.after_json))])).toEqual([
   ['member-roles-changed','organizer',was(['scorer'],true),{...was(['coach'],true),endedAssignments:[grant.id]}],
   ['member-removed','second-admin',was(['coach'],true),was(['coach'],false)],
   ['member-restored','second-admin',was(['coach'],false),was(['coach'],true)],
   ['member-removed','second-admin',was(['coach'],true),was(['coach'],false)]]);
  // The history comes across. The old accounts don't.
  expect((await call<List>(env,admin,'admin/members')).members.map(member=>member.id)).toEqual([admin.id]);
 });
});

describe('a removed member’s sign-in',()=>{
 const open:Miniflare[]=[],origin='http://localhost:8787',password='Synthetic-password-1!';
 afterEach(async()=>{await Promise.all(open.splice(0).map(mf=>mf.dispose()));});
 async function worker(){
  const root=fileURLToPath(new URL('../',import.meta.url));
  const bundled=await build({entryPoints:['src/server/index.ts'],absWorkingDir:root,bundle:true,write:false,format:'esm',platform:'neutral',mainFields:['module','main'],conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],r2Buckets:['EVIDENCE'],
   bindings:{APP_ENV:'local',APP_ORIGIN:origin,BETTER_AUTH_SECRET:'synthetic-members-secret'.repeat(2)}}));
  open.push(mf);
  const db=await mf.getD1Database('DB'),folder=new URL('../migrations/',import.meta.url);
  for(const file of readdirSync(folder).filter(name=>name.endsWith('.sql')).sort())
   await db.batch(unstable_splitSqlQuery(readFileSync(new URL(file,folder),'utf8').replace(/^--.*$/gm,'')).map(statement=>db.prepare(statement)));
  const call=async(path:string,cookie='',body?:unknown)=>{
   await db.prepare('DELETE FROM auth_admission').run();
   return mf.dispatchFetch(origin+'/api/'+path,{method:body===undefined?'GET':'POST',headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  };
  const ok=async<T>(...args:Parameters<typeof call>)=>{const reply=await call(...args),text=await reply.text();expect(reply.status,args[0]+' '+text.slice(0,300)).toBe(200);return JSON.parse(text) as T;};
  const cookies=(reply:Awaited<ReturnType<typeof call>>)=>reply.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  const owner=cookies(await call('setup','',{name:'Olive Owner',email:'owner@example.test',password}));
  const invite=async(as=owner)=>(await ok<{token:string}>('admin/invites',as,{name:'Mia Member',email:'mia@example.test',roles:['scorer']})).token;
  return {db,call,ok,cookies,owner,invite};
 }

 it('leaves no account behind when the invitation is cancelled while it is being accepted',async()=>{
  const {db,call,ok,cookies,owner,invite}=await worker();
  const rows=async()=>Object.fromEntries(await Promise.all(['user','account','session','members','invites'].map(async table=>[table,(await db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all()).results])));
  const mia=async()=>[await db.prepare("SELECT count(*) AS n FROM \"user\" WHERE email='mia@example.test'").first('n'),await db.prepare('SELECT count(*) AS n FROM account').first('n'),await db.prepare('SELECT count(*) AS n FROM members').first('n')];
  const before=await rows();
  // Removing the admin who sent it does this. Here it lands after the new login is made and before the membership.
  const cancelWhileJoining=()=>db.prepare('CREATE TRIGGER cancel_while_joining AFTER INSERT ON "session" BEGIN DELETE FROM invites WHERE claimed_by IS NULL; END').run();
  const first=await invite();await cancelWhileJoining();
  const cancelled=await call('invites/accept','',{token:first,password});
  expect(cancelled.status).toBe(400);expect(await cancelled.json()).toMatchObject({error:'This invitation was cancelled.'});
  expect(cancelled.headers.getSetCookie()).toEqual([]);expect(await rows()).toEqual(before);

  // If the clean-up can't finish, none of it happens: the login is left whole, as before.
  await db.prepare("CREATE TRIGGER stop_clean_up BEFORE DELETE ON \"user\" BEGIN SELECT RAISE(ABORT,'stopped'); END").run();
  const stopped=await call('invites/accept','',{token:await invite(),password});
  expect(stopped.status).toBeGreaterThanOrEqual(500);expect(stopped.headers.getSetCookie()).toEqual([]);
  expect(await mia()).toEqual([1,2,1]);
  expect((await call('login','',{email:'mia@example.test',password})).status).toBe(403);
  await db.batch(['DROP TRIGGER stop_clean_up','DROP TRIGGER cancel_while_joining','DELETE FROM "user" WHERE email=\'mia@example.test\''].map(sql=>db.prepare(sql)));

  const joined=await call('invites/accept','',{token:await invite(),password});expect(joined.status).toBe(200);
  const {user}=await ok<{user:User}>('session',cookies(joined));expect(user).toMatchObject({email:'mia@example.test',roles:['scorer']});
  expect((await ok<List>('admin/members',owner)).members.map(member=>member.email).sort()).toEqual(['mia@example.test','owner@example.test']);
 },60_000);

 it('never lets someone who was removed turn on an authenticator for their old login',async()=>{
  const {db,call,ok,cookies,owner,invite}=await worker();
  const joined=await call('invites/accept','',{token:await invite(),password}),{user}=await joined.json() as {user:User};
  const change=async(action:string)=>ok<Changed>('admin/members/'+user.id,owner,{action,expectedVersion:(await ok<List>('admin/members',owner)).members.find(m=>m.id===user.id)!.version});
  const direct=async()=>cookies(await call('auth/sign-in/email','',{email:'mia@example.test',password}));
  const enable=(cookie:string)=>call('auth/two-factor/enable',cookie,{password,method:'totp',issuer:'Open Nock'});
  await change('remove');
  const refused=await enable(await direct());expect(refused.status).toBe(403);
  expect(await db.prepare('SELECT count(*) AS n FROM "twoFactor"').first('n')).toBe(0);
  await change('restore');
  expect((await call('login','',{email:'mia@example.test',password})).status).toBe(200);
  expect((await enable(await direct())).status).toBe(200);
 },60_000);

 it('stops at once on every device, keeps a waiting score sendable, and works again after restoring',async()=>{
  const {db,call,ok,cookies,owner,invite}=await worker();
  const joined=await call('invites/accept','',{token:await invite(),password}),phone=cookies(joined),{user}=await joined.json() as {user:User};
  const signIn=()=>call('login','',{email:'mia@example.test',password}),tablet=cookies(await signIn());
  const item=async<T>(collection:string,value:object)=>(await ok<{item:T}>('admin/'+collection,owner,{item:value})).item;
  const {defaultPreset}=await import('../src/domain/seed');
  await item('presets',{...defaultPreset,id:'two',ends:2,arrowsPerEnd:2,openingEnds:1,closingEnds:1});
  await item('events',{id:'event',name:'Evening',date:'2026-12-12',timezone:'UTC',status:'active',presetId:'two',presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  await item('people',{id:'sam',name:'Sam Reed',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
  await item('entries',{id:'entry',eventId:'event',archerId:'sam',name:'Sam Reed',archerNumber:'1',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,unit:'m',face:'40 cm',status:'accepted',shootingOrder:false});
  const grant=await item<Grant>('grants',{id:'grant',userId:user.id,keeperId:user.id,keeperName:'Mia Member',eventId:'event',roundId:'event',entryIds:['entry'],slot:'A',mode:'digital',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'});
  const data=await ok<Bootstrap>('bootstrap',phone);
  const waiting:ScoreOperation={id:crypto.randomUUID(),siteId:data.siteId,generation:data.generation,deviceId:'phone',grantId:grant.id,eventId:'event',roundId:'event',entryId:'entry',keeperId:user.id,slot:'A',end:1,baseRevision:0,predecessorId:null,
   marks:['10','9'].map(symbol=>({id:crypto.randomUUID(),symbol})),source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),policyDeclarationId:grant.policyDeclarationId,laneVisitId:data.laneVisits.find(v=>v.entryId==='entry')?.id};
  const change=async(action:string)=>ok<Changed>('admin/members/'+user.id,owner,{action,expectedVersion:(await ok<List>('admin/members',owner)).members.find(m=>m.id===user.id)!.version});
  const link=await ok<{url:string}>('admin/password-resets',owner,{userId:user.id});

  await change('remove');
  for(const cookie of [phone,tablet]){
   expect((await call('bootstrap',cookie)).status).toBe(401);
   expect((await call('operations',cookie,{operations:[waiting]})).status).toBe(401);
  }
  expect((await signIn()).status).toBe(403);
  expect((await call('password-reset','',{token:new URL(link.url).hash.slice('#reset='.length),password:'Synthetic-password-2!'})).status).toBe(400);
  // The refused score left nothing behind that could be mistaken for a receipt.
  expect(await db.prepare('SELECT count(*) AS n FROM operations').first('n')).toBe(0);

  await change('restore');
  expect((await call('bootstrap',phone)).status).toBe(401);
  expect(await db.prepare('SELECT count(*) AS n FROM "session" WHERE userId=?').bind(user.id).first('n')).toBe(0);
  const back=await signIn();expect(back.status).toBe(200);
  expect((await ok<{receipts:OperationReceipt[]}>('operations',cookies(back),{operations:[waiting]})).receipts).toMatchObject([{status:'received'}]);
 },60_000);
});
