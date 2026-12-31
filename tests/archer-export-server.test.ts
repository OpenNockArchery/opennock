import {afterEach,describe,expect,it,vi} from 'vitest';
import {archerChoicesSchema,archerExportSchema,type ArcherExport} from '../src/domain/archer-export';
import {encodeCardRaster} from '../src/domain/card-raster';
import {evidenceDigest} from '../src/domain/evidence-upload';
import type {Evidence,Event,Grant,Person,Role,ScoreEnd,User} from '../src/domain/types';
import * as authentication from '../src/server/auth';
import {get,site,type Env} from '../src/server/db';
import {app} from '../src/server/index';
import {exportBundle,restoreBundle} from '../src/server/portability';
import {eventReviewFixture} from './event-review-fixture';
import {compound,eventId,guestName,home,memberName,recurve,restoreTarget,visitingArcherFixture} from './visiting-archer-fixture';

afterEach(()=>vi.restoreAllMocks());
type Fixture=Awaited<ReturnType<typeof visitingArcherFixture>>;
type SQL=Fixture['sql'];
const path=(person?:string)=>'archer-export'+(person===undefined?'':'?archer='+encodeURIComponent(person));
/** Work limits have their own tests, so each download here starts fresh. */
const ask=(f:Fixture,user:User,person?:string)=>{f.sql.exec('DELETE FROM rate_limits');return f.get(user,path(person));};
async function save(f:Fixture,user:User,person?:string){
 const response=await ask(f,user,person),text=await response.text();
 expect(response.status,text.slice(0,300)).toBe(200);
 return archerExportSchema.parse(JSON.parse(text));
}
const choices=async(f:Fixture,user:User)=>archerChoicesSchema.parse(await f.read(user,'archer-export/archers')).archers;
/** Run something just before one of the server's reads. */
function during(env:Env,match:string,run:()=>void){
 const prepare=env.DB.prepare.bind(env.DB);let done=false;
 vi.spyOn(env.DB,'prepare').mockImplementation(query=>{if(!done&&query.includes(match)){done=true;run();}return prepare(query);});
 return ()=>done;
}
const practiceRead='FROM personal_practice_cards c WHERE';
const setRoles=(sql:SQL,user:User,...roles:Role[])=>{user.roles=roles;sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run(JSON.stringify(roles),user.id);};
const quick=<T=unknown,>(f:Fixture,user:User,body:object)=>f.post<T>(user,'quick-practice',{siteId:f.siteId,generation:f.generation,actor:user.id,...body});
type Row={name:string;code:string;self?:true;values:string[]};
function session(rows:Row[],finished:boolean,created=Date.now()-60_000){
 return {id:crypto.randomUUID(),created,ends:1,perEnd:3,distance:18,unit:'m',finished,guests:rows.map(({name,code,self})=>({name,code,...(self?{self}:{})})),
  changes:rows.flatMap(({code,values})=>values.map((_,i)=>({id:crypto.randomUUID(),at:created+i+1,code,end:1,values:values.slice(0,i+1),kind:'enter'})))};
}
async function shoot(){
 const f=await visitingArcherFixture();
 await f.enter('Open');await f.deliver(await f.operations(await f.assign()));
 return f;
}
async function publish(f:Fixture){
 const event=(await f.boot()).events[0] as Event&{_version:number};
 await f.post(f.admin,'event-management/'+eventId+'/operations/audience',{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'audience-settings',input:{expectedVersion:event._version,reason:'Share results',
  participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'names',venueIdentity:'names',
  settings:{spectatorSharing:false,venueSharing:false,participantPublished:true,spectatorPublished:false,venuePublished:false,pageSize:8,dwellSeconds:10,reducedMotion:false}}});
 await f.post(f.admin,'publish',{eventId,roundId:eventId});
}

describe('an archer’s own download',()=>{
 it('has both bows, every end as entered, the official place and nobody else',async()=>{
  const f=await shoot(),before=await save(f,f.guest);
  expect(before.archer).toMatchObject({self:true,name:guestName,ref:{site:f.siteId,id:f.nora.id}});
  expect(before.results.map(row=>[row.ref.id,row.ref.round,row.bow,row.distance,row.total,row.status,row.official]).sort()).toEqual([
   [compound.id,eventId,'Compound',18,37,'unofficial',null],[recurve.id,eventId,'Recurve',18,30,'unofficial',null]]);
  const ends=before.results.find(row=>row.ref.id===recurve.id)!.ends;
  expect(ends.map(end=>[end.end,end.arrows,end.total,end.order,end.scorekeeper])).toEqual([[1,['8','9'],17,'unknown','other'],[2,['7','6'],13,'unknown','other']]);
  expect(JSON.stringify(before)).not.toContain('Sam Keeper');
  for(const end of ends)expect(end.ref).toMatchObject({site:f.siteId,version:1});

  await publish(f);
  const after=await save(f,f.guest),result=(id:string)=>after.results.find(row=>row.ref.id===id)!;
  // All three cards share one division: 37, 30 and the other archer's 14.
  expect(result(compound.id)).toMatchObject({status:'official',official:{total:37,place:1,tied:false,of:3}});
  expect(result(recurve.id)).toMatchObject({status:'official',official:{total:30,place:2,tied:false,of:3}});
  for(const row of after.results){
   const earlier=before.results.find(old=>old.ref.id===row.ref.id)!;
   expect(row.ref.version).toBeGreaterThan(earlier.ref.version);
   expect(row.ends).toEqual(earlier.ends);
  }
  const file=JSON.stringify(after);
  for(const secret of [memberName,home.id,'omar','@club.test','token','organizer','Organizer','objectKey','email'])expect(file,secret).not.toContain(secret);
  expect(f.logs.join('\n')).not.toContain(guestName);
 });

 it('keeps X, 10, M and a blank arrow apart, and says the round isn’t finished',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const operations=await f.operations(await f.assign(),[recurve]);
  operations[0].marks=[{id:'x',symbol:'X'},{id:'ten',symbol:'10'}];operations[1].marks=[{id:'miss',symbol:'M'}];
  expect((await f.deliver(operations)).map(row=>row.status)).toEqual(['received','received']);
  const result=(await save(f,f.guest)).results.find(row=>row.ref.id===recurve.id)!;
  expect(result.ends.map(end=>[end.arrows,end.total,end.complete])).toEqual([[['X','10'],20,true],[['M',''],0,false]]);
  expect(result).toMatchObject({status:'incomplete',total:20,official:null});
  expect((await save(f,f.guest)).results.find(row=>row.ref.id===compound.id)).toMatchObject({status:'incomplete',total:null,ends:[]});
 });

 it('has no total for an end or round where no arrow can be read',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const [first,second]=await f.operations(await f.assign(),[recurve]);
  const total=async()=>{const row=(await save(f,f.guest)).results.find(row=>row.ref.id===recurve.id)!;return [row.total,row.ends.map(end=>end.total)];};
  first.marks=[{id:'a',symbol:'?'},{id:'b',symbol:'?'}];
  expect((await f.deliver([first])).map(row=>row.status)).toEqual(['received']);
  expect(await total()).toEqual([null,[null]]);
  second.marks=[{id:'miss',symbol:'M'},{id:'c',symbol:'?'}];
  expect((await f.deliver([second])).map(row=>row.status)).toEqual(['received']);
  expect(await total()).toEqual([0,[null,0]]);
 });

 it('shows a cancelled event as cancelled, without who cancelled it or why',async()=>{
  const f=await shoot(),event=(await f.boot()).events[0] as Event&{_version:number};
  await f.post(f.admin,'event-management/'+eventId+'/operations/hold',{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'event-hold',
   input:{action:'cancel',expectedVersion:event._version,reason:'Private staff reason',note:'The range flooded.'}});
  const file=await save(f,f.guest);
  expect(file.events).toEqual([{ref:{site:f.siteId,id:eventId,version:event._version+1},name:'Winter open',date:'2026-12-12',timezone:'UTC',hold:{state:'cancelled',note:'The range flooded.'}}]);
  expect(file.results).toHaveLength(2);
  expect(JSON.stringify(file)).not.toContain('Private staff reason');
 });

 it('refuses coaches, scorers, administrators and members who aren’t linked to the archer',async()=>{
  const f=await shoot(),coach=f.account('coach','Casey Coach','coach');
  const nora=(await f.boot()).people.find(row=>row.id===f.nora.id)!;
  await f.post(f.admin,'admin/people',{item:{...nora,coachIds:[coach.id]}});
  expect((await f.boot(coach)).scores.length).toBeGreaterThan(0);
  for(const user of [coach,f.keeper,f.admin,f.stranger]){
   expect((await ask(f,user,f.nora.id)).status,user.id).toBe(403);
   // Refused before any work is counted against them.
   expect(f.sql.prepare('SELECT COUNT(*) AS n FROM rate_limits').get()).toEqual({n:0});
   expect(await choices(f,user)).toEqual([{person:null,name:user.name}]);
   // Their own file is theirs alone, whatever else their role lets them open.
   const own=await save(f,user);
   expect([own.archer.name,own.archer.ref,own.results,own.events,own.notes,own.goals]).toEqual([user.name,null,[],[],[],[]]);
   expect(JSON.stringify(own)).not.toContain(guestName);
  }
  expect((await ask(f,f.guest,'omar')).status).toBe(403);
  expect((await ask(f,f.guest,'nobody')).status).toBe(403);
 });

 it('gives an administrator who shoots only their own record',async()=>{
  const f=await shoot(),omar=(await f.boot()).people.find(row=>row.id==='omar')!;
  await f.post(f.admin,'admin/people',{item:{...omar,guardianIds:[f.admin.id]}});
  const file=await save(f,f.admin,'omar');
  expect(file.results.map(row=>[row.ref.id,row.total])).toEqual([[home.id,14]]);
  expect(file.archer.clubs).toMatchObject([{name:'Harbor Archers'}]);
  for(const secret of [guestName,recurve.id,compound.id,f.nora.id])expect(JSON.stringify(file)).not.toContain(secret);
 });

 it('leaves out a coach’s private notes, and keeps the archer’s own notes and goals',async()=>{
  const f=await shoot(),coach=f.account('coach','Casey Coach','coach');
  const nora=(await f.boot()).people.find(row=>row.id===f.nora.id)!;
  await f.post(f.admin,'admin/people',{item:{...nora,coachIds:[coach.id]}});
  const note=(text:string)=>{const commandId=crypto.randomUUID();return {id:'note-'+commandId,commandId,expectedVersion:0,entryId:recurve.id,eventId,roundId:eventId,end:1,kind:'observation',text};};
  await f.post(coach,'notes',note('Coach thinks the elbow drops.'));
  await f.post(f.guest,'notes',note('My anchor felt steady.'));
  await f.post(coach,'goals',{id:'goal-one',commandId:crypto.randomUUID(),expectedVersion:0,archerId:f.nora.id,type:'process',target:3,startsOn:'2026-12-01',due:'2026-12-31',text:'Steady release',activitySource:'declared',unit:'routines'});
  const file=await save(f,f.guest);
  expect(file.notes.map(row=>[row.text,row.entry,row.round,row.end,row.ref.version])).toEqual([['My anchor felt steady.',recurve.id,eventId,1,1]]);
  expect(file.goals).toMatchObject([{ref:{site:f.siteId,id:'goal-one'},text:'Steady release',target:3,unit:'routines'}]);
  for(const secret of ['elbow','Casey',coach.id])expect(JSON.stringify(file)).not.toContain(secret);
 });

 it('reads again if something is saved, and stops if the person signs out or their membership ends while the file is made',async()=>{
  const busy=await shoot(),saved=during(busy.env,practiceRead,()=>busy.sql.exec('UPDATE site SET revision=revision+1'));
  expect((await ask(busy,busy.guest)).status).toBe(200);expect(saved()).toBe(true);vi.restoreAllMocks();
  const cases:[(f:Fixture)=>void,number][]=[
   [f=>f.sql.exec("DELETE FROM session WHERE userId='visitor'"),401],
   [f=>f.sql.exec("UPDATE members SET active=0 WHERE user_id='visitor'"),401],
  ];
  for(const [change,status] of cases){
   const f=await shoot(),ran=during(f.env,practiceRead,()=>change(f)),response=await ask(f,f.guest);
   expect(ran()).toBe(true);
   expect(response.status).toBe(status);expect(await response.text()).not.toContain(guestName);
   vi.restoreAllMocks();
  }
 });

 it('needs a signed-in account and leaves room for other archers',async()=>{
  const f=await shoot();
  const nobody=async(route:string)=>{vi.mocked(authentication.currentUser).mockResolvedValueOnce(null);return (await app.request('/api/'+route,{},f.env)).status;};
  expect(await nobody(path())).toBe(401);expect(await nobody('archer-export/archers')).toBe(401);
  f.sql.exec('DELETE FROM rate_limits');
  const used=()=>f.sql.prepare("SELECT key,count FROM rate_limits WHERE key LIKE 'optional-work:%' ORDER BY key").all();
  expect((await f.get(f.guest,path())).status).toBe(200);
  // Sixty archers fit in a minute. A club export would only leave room for twelve.
  expect(used()).toEqual([{key:'optional-work:v1:actor:visitor',count:2},{key:'optional-work:v1:workspace',count:2}]);
  f.sql.exec("UPDATE rate_limits SET count=119 WHERE key='optional-work:v1:workspace'");
  const busy=await f.get(f.guest,path());
  expect(busy.status).toBe(429);
  const wait=Number(busy.headers.get('Retry-After'));
  expect(wait).toBeGreaterThanOrEqual(1);expect(wait).toBeLessThanOrEqual(60);
 });
});

describe('a guardian’s download',()=>{
 async function family(){
  const f=await visitingArcherFixture(),parent=f.account('parent','Pat Hale','participant');
  const children=[{id:'june',name:'June Private Hale'},{id:'theo',name:'Theo Private Hale'}];
  for(const child of children)await f.post(f.admin,'admin/people',{item:{...child,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[parent.id]} satisfies Person});
  const cards=children.map((child,i)=>({id:child.id+'-recurve',bow:'Recurve',ends:i?[['5','4'],['3','2']]:[['10','10'],['9','8']]}));
  for(const [i,child] of children.entries())await f.post(f.admin,'event-management/registration',{id:'registration-'+child.id,commandId:crypto.randomUUID(),expectedVersion:0,expectedGeneration:f.generation,reason:'Family entry',
   definition:{eventId,entryId:cards[i].id,personId:child.id,bow:'Recurve',state:'accepted',hostRef:{id:eventId,version:1},representation:{kind:'independent'},representationSource:{kind:'declared'},decisionReason:null,
    setup:{name:child.name,archerNumber:String(21+i),division:'Open',distance:18,unit:'m',face:'40 cm',shootingOrder:false}}});
  const {item}=await f.post<{item:Grant}>(f.admin,'admin/grants',{item:{id:'family-keeper',userId:f.keeper.id,keeperId:f.keeper.id,keeperName:f.keeper.name,eventId,roundId:eventId,
   entryIds:cards.map(card=>card.id),slot:'A',mode:'digital',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}});
  await f.deliver(await f.operations(item,cards));
  /** A scorer hands the guardian one child's card. */
  async function redeem(person:string,name:string,value:string){
   const practice=session([{name,code:'A3C4',values:[value]},{name:'Unrelated Teammate',code:'C4A3',values:['1']}],true);
   await quick(f,f.keeper,{action:'save',practice});
   const {token}=await quick<{token:string}>(f,f.keeper,{action:'share',id:practice.id,guest:'A3C4'});
   await quick(f,parent,{action:'redeem',token,person});
  }
  await redeem('june','June Private Hale','7');await redeem('theo','Theo Private Hale','6');
  return {...f,parent};
 }
 it('makes one file for each child, with nothing about the other',async()=>{
  const f=await family();
  expect(await choices(f,f.parent)).toEqual([{person:null,name:'Pat Hale'},{person:'june',name:'June Private Hale'},{person:'theo',name:'Theo Private Hale'}]);
  const june=await save(f,f.parent,'june'),theo=await save(f,f.parent,'theo'),own=await save(f,f.parent);
  expect([june,theo].map(file=>[file.archer.name,file.archer.self,file.results.map(row=>row.total),file.practice.map(row=>row.ends)])).toEqual([
   ['June Private Hale',false,[37],[[['7']]]],['Theo Private Hale',false,[14],[[['6']]]]]);
  expect(JSON.stringify(june)).not.toMatch(/theo/i);expect(JSON.stringify(theo)).not.toMatch(/june/i);
  expect([own.results,own.practice,own.archer.ref]).toEqual([[],[],null]);
  for(const file of [june,theo])expect(JSON.stringify(file)).not.toMatch(/Unrelated Teammate|C4A3|A3C4|keeper-|Harbor/);
 });
 it('ends when the link to that child is removed, even part way through',async()=>{
  const f=await family(),june=(await f.boot()).people.find(row=>row.id==='june')!;
  const ran=during(f.env,practiceRead,()=>{
   f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.guardianIds',json('[]')) WHERE collection='people' AND id='june'").run();
   f.sql.exec('UPDATE site SET revision=revision+1');
  });
  expect((await ask(f,f.parent,'june')).status).toBe(403);expect(ran()).toBe(true);
  f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='people' AND id='june'").run(JSON.stringify({...june,guardianIds:[]}));
  expect((await ask(f,f.parent,'june')).status).toBe(403);
  expect((await choices(f,f.parent)).map(row=>row.person)).toEqual([null,'theo']);
  expect((await save(f,f.parent,'theo')).results).toHaveLength(1);
  expect(JSON.stringify(await save(f,f.parent))).not.toContain('June');
 });
});

describe('private practice in the download',()=>{
 const me=(values:string[]):Row=>({name:'Kit Finch',code:'A3C4',self:true,values});
 const friend:Row={name:'Hidden Friend',code:'H4K7',values:['1','2','3']};
 it('has only the archer’s own row, and the same reference before and after finishing',async()=>{
  const f=await visitingArcherFixture(),open=session([friend,me(['X','10','M'])],false),unmarked=session([friend,{...me(['9']),self:undefined}],false);
  await quick(f,f.stranger,{action:'save',practice:open});await quick(f,f.stranger,{action:'save',practice:unmarked});
  const before=await save(f,f.stranger);
  expect(before.practice).toMatchObject([{unofficial:true,finished:false,name:'Kit Finch',ends:[['X','10','M']],total:20,arrows:3,distance:18,unit:'m',arrowsPerEnd:3}]);
  expect(before.practiceLeftOut).toBe(1);
  await quick(f,f.stranger,{action:'save',practice:{...open,finished:true}});
  const after=await save(f,f.stranger);
  expect(after.practice).toMatchObject([{finished:true,ends:[['X','10','M']]}]);
  expect(after.practice[0].ref).toMatchObject({site:f.siteId,id:before.practice[0].ref.id});
  expect(after.practice[0].ref.version).toBeGreaterThanOrEqual(before.practice[0].ref.version);
  for(const file of [before,after])expect(JSON.stringify(file)).not.toMatch(/Hidden Friend|H4K7|A3C4/);
  // The scorer's practice is private from everyone else, administrators included.
  expect((await save(f,f.admin)).practice).toEqual([]);
 });
 it('has every saved card, not just the first page',async()=>{
  const f=await visitingArcherFixture(),start=Date.now()-40*60_000;
  for(let i=0;i<31;i++)await quick(f,f.stranger,{action:'save',practice:session([me([String(i%10+1)]),friend],true,start+i*60_000)});
  const {practice}=await save(f,f.stranger);
  expect(practice.map(row=>row.ends[0][0])).toEqual(Array.from({length:31},(_,i)=>String(i%10+1)));
  expect(new Set(practice.map(row=>row.ref.id)).size).toBe(31);
 });
});

describe('where the records came from',()=>{
 it('lists earlier site IDs, newest first, after two imports',async()=>{
  const f=await shoot(),first=await restoreTarget(),second=await restoreTarget();
  expect((await save(f,f.guest)).site).toEqual({id:f.siteId,previousIds:[]});
  await restoreBundle(first.env,first.admin,structuredClone(await exportBundle(f.env,f.admin)));
  await restoreBundle(second.env,second.admin,structuredClone(await exportBundle(first.env,first.admin)));
  const middle=(await site(first.env.DB)).site_id,last=(await site(second.env.DB)).site_id;
  expect(new Set([f.siteId,middle,last]).size).toBe(3);
  vi.mocked(authentication.currentUser).mockImplementation(async()=>second.admin);
  const response=await app.request('/api/'+path(),{},second.env);
  expect(response.status).toBe(200);
  const text=await response.text(),file:ArcherExport=archerExportSchema.parse(JSON.parse(text));
  expect(file.site).toEqual({id:last,previousIds:[middle,f.siteId]});
  expect(text).not.toMatch(/checksum|actorId|sourceRevision|sourceSequenceMap/);
 });
});

describe('two scorers and shared scorecards',()=>{
 async function setup(){
  const f=await eventReviewFixture();f.sql.exec('UPDATE site SET initialized=1');
  setRoles(f.sql,f.manager,'participant');
  const person:Person={id:f.entry.archerId,name:'Archer',guardianIds:[f.manager.id],coachIds:[],bowTypes:[],fields:{}};
  await f.seed([{collection:'people',id:person.id,body:person,before:null}]);
  const put=async(collection:string,body:{id:string})=>f.seed([{collection,id:body.id,before:await get(f.db,1,collection,body.id),body}]);
  // This fixture's batches only report changes. Give reads their rows too.
  const batch=f.db.batch.bind(f.db);
  type Statement={query:string;all:()=>Promise<D1Result>};
  vi.spyOn(f.db,'batch').mockImplementation((async(rows:Statement[])=>rows.every(row=>/^\s*SELECT/.test(row.query))?Promise.all(rows.map(row=>row.all())):batch(rows as unknown as D1PreparedStatement[])) as unknown as D1Database['batch']);
  const env={...f.env,APP_ORIGIN:'https://app.test'};
  vi.spyOn(authentication,'currentUser').mockImplementation(async()=>f.manager);vi.spyOn(console,'info').mockImplementation(()=>{});
  const read=async()=>{
   f.sql.exec('DELETE FROM rate_limits');
   const response=await app.request('/api/'+path(person.id),{},env),text=await response.text();
   expect(response.status,text.slice(0,300)).toBe(200);
   return archerExportSchema.parse(JSON.parse(text));
  };
  return {...f,put,read};
 }
 it.each(['their account','their archer profile'])('never shows or hints at the other scorer’s record when the keeper is named by %s',async named=>{
  const f=await setup(),profile=named!=='their account';
  // An official enters the card this person keeps on paper.
  const keeping:Partial<Grant>=profile?{keeperId:'own-profile',userId:f.owner.id,mode:'paper'}:{};
  if(profile)f.sql.prepare('INSERT INTO archer_profiles(generation,user_id,code,person_id) VALUES(1,?,?,?)').run(f.manager.id,'ABCDEF','own-profile');
  vi.spyOn(authentication,'currentUser').mockImplementation(async()=>
   Object.defineProperty((await authentication.userFromId(f.db,f.manager.id))!,'sessionId',{value:(f.manager as User&{sessionId:string}).sessionId}));
  expect((await f.read()).results[0].ends.map(end=>end.record)).toEqual(['A','B']);
  // Now this person also keeps record A, and hasn't finished it.
  const grant:Grant={id:'task',eventId:f.event.id,roundId:f.round.id,entryIds:[f.entry.id],userId:f.manager.id,keeperId:f.manager.id,keeperName:f.manager.name,slot:'A',actions:['score'],expiresAt:'2099-01-01T00:00:00Z',revoked:false,...keeping};
  await f.put('grants',grant);
  const mine:ScoreEnd={...f.score('A'),keeperId:grant.keeperId,marks:[{id:'arrow-A',symbol:''}],revision:2};
  await f.put('scores',mine);
  const files:ArcherExport[]=[];
  for(const symbol of ['3','X','']){
   const other=f.score('B');
   await f.put('scores',{...other,revision:files.length+2,marks:[{id:'arrow-B',symbol}]} as ScoreEnd);
   files.push(await f.read());
  }
  for(const file of files){
   expect(file.results).toMatchObject([{status:'incomplete',total:null,official:null,ends:[{record:'A',arrows:['']}]}]);
   expect(file.results[0].ends).toHaveLength(1);
   expect(JSON.stringify(file)).not.toMatch(/score-B|Another helper/);
   expect({...file,savedAt:''}).toEqual({...files[0],savedAt:''});
  }
  // Finishing first doesn't reveal whether the other scorer has started.
  await f.put('scores',{...mine,marks:[{id:'arrow-A',symbol:'9'}],revision:3} as ScoreEnd);
  const waiting=await f.read();
  expect(waiting.results).toMatchObject([{status:'awaiting-check',total:null,official:null,ends:[{record:'A',arrows:['9'],total:9}]}]);
  await f.put('scores',{...f.score('B'),revision:9,lastOperationId:'later',marks:[]} as ScoreEnd);
  expect({...await f.read(),savedAt:''}).toEqual({...waiting,savedAt:''});
 });
 it('lists only the archer’s own copy, and drops it once it is withdrawn',async()=>{
  const f=await setup(),digest=evidenceDigest,png=encodeCardRaster(new Uint8ClampedArray([3,56,92,255]),1,1),source=new TextEncoder().encode('combined page');
  type Stored=Evidence&{objectKey:string};
  const original:Stored={id:'combined-source',objectKey:'private/original',name:'Batch.pdf',mimeType:'application/pdf',bytes:source.length,hash:await digest(source),eventId:f.event.id,roundId:f.round.id,
   entryId:null,slot:null,kind:'scorecard',pageCount:2,pages:[{page:1,status:'excluded'},{page:2,status:'pending'}],createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:false,jobStatus:'review',actorId:f.owner.id};
  const copy:Stored={...original,id:'own-copy',objectKey:'private/own',name:'Copy.png',mimeType:'image/png',entryId:f.entry.id,slot:'A',bytes:png.length,hash:await digest(png),jobStatus:'complete',pageCount:1,
   pages:[{page:1,status:'bound',entryId:f.entry.id}],extract:{originalId:original.id,originalHash:original.hash,originalVersion:1,page:2,rotation:0,sourceWidth:2,sourceHeight:1,x:0,y:0,width:1,height:1}};
  const second={...f.entry,id:'second',archerId:'second-person',archerNumber:'2'},otherPng=encodeCardRaster(new Uint8ClampedArray([9,56,92,255]),1,1);
  const other:Stored={...copy,id:'other-copy',objectKey:'private/other',entryId:second.id,bytes:otherPng.length,hash:await digest(otherPng),pages:[{page:1,status:'bound',entryId:second.id}],extract:{...copy.extract!,x:1}};
  // An administrator can see both cards in the app. The file still has one.
  await f.put('people',{id:'second-person',name:'Second Archer',guardianIds:[],coachIds:[],bowTypes:[],fields:{}} as Person);
  await f.put('entries',second);
  for(const file of [original,copy,other])await f.put('evidence',file);
  setRoles(f.sql,f.manager,'participant','admin');
  const file=await f.read();
  expect(file.scorecards).toEqual([{ref:{site:file.site.id,id:'own-copy',version:1},event:'north',round:'north',entry:'entry',record:'A',pages:[{id:'own-copy',page:2}],set:null,files:[]}]);
  expect(JSON.stringify(file)).not.toMatch(/private\/|combined-source|other-copy|Batch|Second Archer/);
  await f.put('evidence',{...copy,withdrawal:{actorId:f.owner.id,at:new Date().toISOString(),originalVersion:1,reason:'wrong-area'}} as Stored);
  expect((await f.read()).scorecards).toEqual([]);
 });
});
