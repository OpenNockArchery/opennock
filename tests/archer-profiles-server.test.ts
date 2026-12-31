import {describe,expect,it,vi} from 'vitest';
import type {MyProfile} from '../src/domain/archer-codes';
import type {User} from '../src/domain/types';
import {clubId,guestName,visitingArcherFixture} from './visiting-archer-fixture';

// The real routes and migrations. All accounts are synthetic.
type Reply={token:string;expires:number;matches:{name:string;code:string;clubs:string[]}[]};
const harbor='Harbor Archers';
async function workspace(){
 const f=await visitingArcherFixture(),scope=(user:User)=>({actor:user.id,siteId:f.siteId,generation:f.generation});
 const raw=(user:User,body:object)=>f.send(user,'archer-profile',{...scope(user),...body});
 const run=<T=Reply,>(user:User,body:object)=>f.post<T>(user,'archer-profile',{...scope(user),...body});
 const me=(user:User)=>run<MyProfile>(user,{action:'me'});
 const search=async(user:User,query:string)=>(await run(user,{action:'search',query})).matches;
 const show=(user:User,visibility:string)=>run<MyProfile>(user,{action:'visibility',visibility});
 const issue=async(user:User,kind:'ARCHER'|'CLUB',bow='Recurve')=>(await run(user,{action:'issue',kind,...(kind==='CLUB'?{bow}:{})})).token;
 const scan=(user:User,token:string)=>raw(user,{action:'scan',token});
 const roster=(by:User,body:object,club=clubId)=>f.send(by,'clubs/'+club+'/archer',{...scope(by),...body});
 const preview=(token:string,club=clubId,by=f.admin)=>roster(by,{token,confirm:false},club);
 const confirm=(token:string,code:string,club=clubId,by=f.admin)=>roster(by,{token,confirm:true,code},club);
 const join=async(user:User,club=clubId,bow='Recurve')=>{
  const token=await issue(user,'CLUB',bow),{code}=await me(user),reply=await confirm(token,code,club);
  expect(reply.status,await reply.clone().text()).toBe(200);
 };
 const people=(account:User)=>f.sql.prepare(`SELECT id,version,body FROM aggregates WHERE collection='people'
   AND EXISTS(SELECT 1 FROM json_each(body,'$.guardianIds') WHERE value=?)`).all(account.id)
  .map(row=>JSON.parse(String(row.body)) as {id:string;name:string;bowTypes:string[];guardianIds:string[]});
 const memberships=()=>Number(f.sql.prepare("SELECT count(*) AS n FROM aggregates WHERE collection='clubMemberships' AND deleted=0").get()!.n);
 const periods=(account:User,joinedOn:string,leftOn:string|null)=>f.sql.prepare(`UPDATE aggregates SET body=json_set(body,'$.periods[0].joinedOn',?,'$.periods[0].leftOn',json(?))
   WHERE collection='clubMemberships' AND json_extract(body,'$.personId')=?`).run(joinedOn,JSON.stringify(leftOn),people(account)[0].id);
 return {...f,scope,raw,run,me,search,show,issue,scan,roster,preview,confirm,join,people,memberships,periods};
}

describe('finding an archer',()=>{
 it('matches a private archer only on the exact full name with the code',async()=>{
  const w=await workspace(),{code,visibility,clubs}=await w.me(w.guest);
  expect({visibility,clubs}).toEqual({visibility:'private',clubs:[]});
  expect(code).toMatch(/^[ACDEFHJKMNRT3479]{6}$/);
  expect((await w.me(w.guest)).code).toBe(code);
  for(const query of ['Nora',guestName,code,'#'+code,'Nora #'+code,'Nora Private #'+code,'Private Lake #'+code,guestName+'s #'+code])
   expect(await w.search(w.admin,query),query).toEqual([]);
  const found=[{name:guestName,code,clubs:[]}];
  for(const query of [guestName+' #'+code,guestName+' '+code,'  nora   PRIVATE lake #'+code.toLowerCase()+' '])
   expect(await w.search(w.admin,query),query).toEqual(found);
  // Nobody finds their own profile.
  expect(await w.search(w.guest,guestName+' #'+code)).toEqual([]);
 });

 it('shows a club profile to current clubmates only, with the shared clubs',async()=>{
  const w=await workspace();
  await w.show(w.guest,'club');
  const {code}=await w.me(w.guest);
  // Running the club is not membership of it.
  expect(await w.search(w.admin,code)).toEqual([]);
  await w.join(w.guest);
  expect(await w.search(w.stranger,code)).toEqual([]);
  await w.join(w.stranger);
  const found=[{name:guestName,code,clubs:[harbor]}];
  for(const query of ['Nora','nora priv',code])expect(await w.search(w.stranger,query),query).toEqual(found);
  expect(await w.search(w.stranger,'Harbor')).toEqual([]);
  expect(await w.search(w.admin,code)).toEqual([]);
  // A club the searcher does not share stays undisclosed.
  await w.post(w.admin,'clubs',{id:'east',commandId:crypto.randomUUID(),expectedVersion:0,expectedGeneration:w.generation,definition:{name:'East Archery',active:true},reason:'Second club'});
  await w.join(w.guest,'east');
  expect(await w.search(w.stranger,code)).toEqual(found);
  expect((await w.me(w.guest)).clubs.sort()).toEqual(['East Archery',harbor]);
  // A membership that ended, or has not started, no longer makes clubmates.
  for(const account of [w.guest,w.stranger]){
   for(const [joinedOn,leftOn] of [['2020-01-01','2020-02-01'],['2099-01-01',null]] as const){
    w.periods(account,joinedOn,leftOn);
    expect(await w.search(w.stranger,'Nora'),account.id+' '+joinedOn).toEqual([]);
   }
   w.periods(account,'2020-01-01',null);
   expect(await w.search(w.stranger,'Nora')).toEqual(found);
  }
 });

 it('shows a public profile by first name and never matches its surname',async()=>{
  const w=await workspace();
  expect((await w.show(w.guest,'public')).visibility).toBe('public');
  const {code}=await w.me(w.guest),found=[{name:'Nora',code,clubs:[]}];
  for(const query of [code,'Nora','no'])expect(await w.search(w.admin,query),query).toEqual(found);
  for(const query of ['Lake','Private Lake','Nora P',guestName,'Nora P #'+code,guestName+' #'+code])expect(await w.search(w.admin,query),query).toEqual([]);
  await w.join(w.guest);
  expect(await w.search(w.admin,'harbor')).toEqual([{name:'Nora',code,clubs:[harbor]}]);
  await w.show(w.guest,'private');
  for(const query of [code,'Nora','Harbor'])expect(await w.search(w.admin,query),query).toEqual([]);
 });

 it('reads accents however they are typed and treats a non-breaking space as a space',async()=>{
  const w=await workspace(),eva=w.account('eva','Éva\u00a0Ellis','participant'),{code}=await w.me(eva);
  const full=[{name:'Éva\u00a0Ellis',code,clubs:[]}];
  for(const query of ['e\u0301va ellis #'+code,'ÉVA ELLIS #'+code])expect(await w.search(w.admin,query),query).toEqual(full);
  for(const query of ['éva #'+code,'eva ellis #'+code])expect(await w.search(w.admin,query),query).toEqual([]);
  await w.show(eva,'public');
  for(const query of ['éva','E\u0301va'])expect(await w.search(w.admin,query),query).toEqual([{name:'Éva',code,clubs:[]}]);
  for(const query of ['Éva\u00a0E','Éva E','Ellis'])expect(await w.search(w.admin,query),query).toEqual([]);
 });

 it('limits lookups for one account in each minute',async()=>{
  const w=await workspace(),now=Date.now();
  vi.spyOn(Date,'now').mockReturnValue(now);
  const token=await w.issue(w.guest,'CLUB');
  for(let n=0;n<40;n++)await w.search(w.admin,'Nobody');
  expect((await w.raw(w.admin,{action:'search',query:'Nobody'})).status).toBe(429);
  expect((await w.scan(w.admin,token)).status).toBe(429);
  expect((await w.preview(token)).status).toBe(429);
  // Reading your own profile and other accounts are not held up.
  await w.me(w.admin);await w.search(w.stranger,'Nobody');
  vi.spyOn(Date,'now').mockReturnValue(now+60_000);
  await w.search(w.admin,'Nobody');
 });

 it('refuses a stale generation, another site or another actor',async()=>{
  const w=await workspace(),token=await w.issue(w.guest,'CLUB');
  for(const stale of [{generation:w.generation+1},{siteId:'another-site'},{actor:w.stranger.id}]){
   const label=JSON.stringify(stale);
   expect((await w.raw(w.admin,{action:'me',...stale})).status,label).toBe(403);
   expect((await w.raw(w.admin,{action:'search',query:'Nora',...stale})).status,label).toBe(403);
   expect((await w.roster(w.admin,{token,confirm:false,...stale})).status,label).toBe(403);
  }
  expect(w.memberships()).toBe(1);
  expect((await w.preview(token)).status).toBe(200);
 });
});

describe('archer and club codes',()=>{
 it('previews without adding, adds once and refuses the used code',async()=>{
  const w=await workspace(),token=await w.issue(w.guest,'CLUB'),{code}=await w.me(w.guest);
  const reply=await w.preview(token);
  expect(reply.status).toBe(200);expect(await reply.json()).toEqual({name:guestName,code});
  expect(w.memberships()).toBe(1);expect(w.people(w.guest)).toEqual([]);expect((await w.me(w.guest)).clubs).toEqual([]);
  // Approving needs the code that was shown.
  expect((await w.confirm(token,code==='AAAAA3'?'AAAAA4':'AAAAA3')).status).toBe(404);
  expect(w.memberships()).toBe(1);
  const added=await w.confirm(token,code);
  expect(added.status).toBe(200);expect(await added.json()).toEqual({added:true});
  expect((await w.confirm(token,code)).status).toBe(404);expect((await w.preview(token)).status).toBe(404);
  expect(w.memberships()).toBe(2);expect((await w.me(w.guest)).clubs).toEqual([harbor]);
  expect(w.people(w.guest)).toMatchObject([{name:guestName,bowTypes:['Recurve'],guardianIds:[w.guest.id]}]);
  // Another code cannot add the same person to the same club again.
  const again=await w.issue(w.guest,'CLUB','Compound');
  expect((await w.preview(again)).status).toBe(409);expect((await w.confirm(again,code)).status).toBe(409);
  expect(w.memberships()).toBe(2);
 });

 it('refuses cancelled, replaced and expired codes',async()=>{
  const w=await workspace(),{code}=await w.me(w.guest);
  const expire=()=>w.sql.prepare('UPDATE archer_tickets SET expires=?').run(Date.now()-1);
  for(const kind of ['CLUB','ARCHER'] as const){
   const use=async(token:string)=>kind==='CLUB'?[(await w.preview(token)).status,(await w.confirm(token,code)).status]:[(await w.scan(w.admin,token)).status];
   const refused=kind==='CLUB'?[404,404]:[404];
   const cancelled=await w.issue(w.guest,kind);
   await w.run(w.guest,{action:'cancel',kind});
   expect(await use(cancelled),kind+' cancelled').toEqual(refused);
   const replaced=await w.issue(w.guest,kind);
   await w.issue(w.guest,kind);
   expect(await use(replaced),kind+' replaced').toEqual(refused);
   const expired=await w.issue(w.guest,kind);
   expire();
   expect(await use(expired),kind+' expired').toEqual(refused);
  }
  expect(w.memberships()).toBe(1);
 });

 it('keeps the two kinds of code apart and uses a scanned code once',async()=>{
  const w=await workspace(),{code}=await w.me(w.guest),before=Date.now();
  const issued=await w.run(w.guest,{action:'issue',kind:'ARCHER'}),profile=issued.token;
  expect(issued.expires-before).toBeGreaterThanOrEqual(600_000);expect(issued.expires-Date.now()).toBeLessThanOrEqual(600_000);
  const club=await w.issue(w.guest,'CLUB');
  expect(JSON.stringify(w.sql.prepare('SELECT * FROM archer_tickets').all())).not.toContain(profile.replace(/-/g,''));
  expect((await w.preview(profile)).status).toBe(404);expect((await w.confirm(profile,code)).status).toBe(404);
  expect((await w.scan(w.admin,club)).status).toBe(404);
  expect(w.memberships()).toBe(1);
  expect((await w.scan(w.guest,profile)).status).toBe(404);
  const scanned=await w.scan(w.admin,profile.toLowerCase());
  expect(scanned.status).toBe(200);expect(await scanned.json()).toEqual({matches:[{name:guestName,code,clubs:[]}]});
  expect((await w.scan(w.admin,profile)).status).toBe(404);
  // Neither refusal spent the club code.
  expect((await w.confirm(club,code)).status).toBe(200);
  expect((await w.raw(w.guest,{action:'issue',kind:'CLUB'})).status).toBe(400);
 });

 it('cancels the archer code, not the club code, when visibility changes',async()=>{
  const w=await workspace(),profile=await w.issue(w.guest,'ARCHER'),club=await w.issue(w.guest,'CLUB');
  await w.show(w.guest,'club');
  expect((await w.scan(w.admin,profile)).status).toBe(404);
  expect((await w.preview(club)).status).toBe(200);
 });

 it('joins a second club as the same person and adds the bow',async()=>{
  const w=await workspace();
  await w.join(w.guest);
  const [first]=w.people(w.guest);
  await w.post(w.admin,'clubs',{id:'east',commandId:crypto.randomUUID(),expectedVersion:0,expectedGeneration:w.generation,definition:{name:'East Archery',active:true},reason:'Second club'});
  await w.join(w.guest,'east','Compound');
  expect(w.people(w.guest)).toMatchObject([{id:first.id,name:guestName,bowTypes:['Recurve','Compound'],guardianIds:[w.guest.id]}]);
  expect(w.memberships()).toBe(3);
  expect((await w.me(w.guest)).clubs.sort()).toEqual(['East Archery',harbor]);
 });

 it('refuses an account without roster authority',async()=>{
  const w=await workspace(),token=await w.issue(w.guest,'CLUB'),{code}=await w.me(w.guest);
  const grant=(actions:string[],expectedVersion:number)=>w.post(w.admin,'clubs/'+clubId+'/access',{id:'keeper-access',commandId:crypto.randomUUID(),expectedVersion,expectedGeneration:w.generation,reason:'Fixture',
   definition:{clubId,userId:w.keeper.id,actions,revoked:false,expiresAt:null}});
  const refused=async(by:User)=>{
   expect((await w.preview(token,clubId,by)).status,by.id).toBe(403);
   expect((await w.confirm(token,code,clubId,by)).status,by.id).toBe(403);
  };
  for(const by of [w.keeper,w.stranger,w.guest])await refused(by);
  await grant(['metadata'],0);
  await refused(w.keeper);
  expect(w.memberships()).toBe(1);
  // The same code still works once the account may manage the roster.
  await grant(['metadata','roster'],1);
  expect((await w.confirm(token,code,clubId,w.keeper)).status).toBe(200);
  expect(w.memberships()).toBe(2);
 });
});
