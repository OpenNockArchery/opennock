import {describe,expect,it,vi} from 'vitest';
import type {Bootstrap,User} from '../src/domain/types';
import * as authentication from '../src/server/auth';
import {accountBootstrap,rawBootstrap} from '../src/server/access';
import * as cards from '../src/server/card-copies';
import {site as current,stillCurrent} from '../src/server/db';
import {compound,home,recurve,savesArriving,visitingArcherFixture} from './visiting-archer-fixture';

type Fixture=Awaited<ReturnType<typeof visitingArcherFixture>>;
/** Save something else during each of the next reads that match. */
function busy(f:Fixture,times:number,matches:(query:string)=>boolean){
 const prepare=f.env.DB.prepare.bind(f.env.DB);let left=times,reads=0;
 vi.spyOn(f.env.DB,'prepare').mockImplementation(query=>{
  const statement=prepare(query);
  if(matches(query)){reads++;if(left-->0)f.sql.exec('UPDATE site SET revision=revision+1');}
  return statement;
 });
 return ()=>reads;
}
// The last check of every event read, and the account lookup a refresh makes after collecting its records.
const site=(query:string)=>query.startsWith('SELECT site_id,generation,revision,CASE WHEN'),access=(query:string)=>query.includes('"session"')||query.includes('event_authority');

it('reads again when something is saved during a refresh',async()=>{
 const f=await visitingArcherFixture(),reads=busy(f,1,access);
 const response=await f.get(f.admin,'bootstrap');expect(response.status).toBe(200);
 const now=f.sql.prepare('SELECT revision FROM site').get() as {revision:number};
 expect((await response.json() as Bootstrap).revision).toBe(now.revision);expect(reads()).toBeGreaterThan(1);
});

it('gives up after five tries',async()=>{
 const f=await visitingArcherFixture(),reads=busy(f,99,query=>site(query));
 const response=await f.get(f.admin,'event-management/winter-open/overview');
 expect(response.status).toBe(409);expect(reads()).toBe(5);
});

it('uses the account as it is now, not as it was when the read began',async()=>{
 const f=await visitingArcherFixture(),demoted:User={...f.admin,roles:['participant']};let asked=0;
 vi.mocked(authentication.currentUser).mockImplementation(async()=>asked++?demoted:f.admin);
 busy(f,1,site);
 const response=await f.get(f.admin,'event-management/winter-open/overview');
 expect(asked).toBeGreaterThan(1);expect(response.status).toBe(403);
});

it('stops when the account signs out during the read',async()=>{
 const f=await visitingArcherFixture();let asked=0;
 vi.mocked(authentication.currentUser).mockImplementation(async()=>asked++?null:f.admin);
 const reads=busy(f,1,site);
 expect((await f.get(f.admin,'event-management/winter-open/overview')).status).toBe(409);expect(reads()).toBe(1);
});

describe('while a round is being scored',()=>{
 /** Store a save all at once, as it would land in the middle of a read. */
 const land=(f:Fixture,collection:string,id:string,kind='score-marks',change=(_body:Record<string,unknown>)=>{})=>{
  const row=f.sql.prepare('SELECT version,body FROM aggregates WHERE collection=? AND id=?').get(collection,id) as {version:number;body:string};
  const body=JSON.parse(row.body) as Record<string,unknown>,mutation=crypto.randomUUID();change(body);
  const add=f.sql.prepare('INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,at) VALUES(?,?,?,?,?,?,?)');
  f.sql.prepare('UPDATE aggregates SET version=version+1,body=? WHERE collection=? AND id=?').run(JSON.stringify(body),collection,id);
  add.run(mutation,f.generation,collection,id,row.version+1,JSON.stringify(body),at);
  add.run(mutation,f.generation,'_commits',mutation,1,JSON.stringify({actorId:f.keeper.id,kind}),at);
  f.sql.exec('UPDATE site SET revision=(SELECT MAX(seq) FROM journal)');
 };
 const at='2026-12-12T10:00:00.000Z',revision=(f:Fixture)=>(f.sql.prepare('SELECT revision FROM site').get() as {revision:number}).revision;
 /** A scored round. The keeper is assigned everyone except Omar. */
 async function scored(){
  const f=await visitingArcherFixture();await f.enter('Open');
  const operations=await f.operations(await f.assign());await f.deliver(operations.slice(0,-1));
  f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.entryIds',json(?)) WHERE collection='grants'").run(JSON.stringify([recurve.id,compound.id]));
  const score=(entryId:string)=>(f.sql.prepare("SELECT id FROM aggregates WHERE collection='scores' AND entry_id=? ORDER BY id LIMIT 1").get(entryId) as {id:string}).id;
  return {...f,last:operations.at(-1)!,others:score(home.id),own:score(recurve.id)};
 }
 it.each([['admin','others'],['keeper','others'],['guest','own']] as const)('loads the %s’s page the first time when an arrow they don’t score lands',async(who,entry)=>{
  const f=await scored(),landed=f[entry],during=savesArriving(f),load=()=>f.get(f[who],'bootstrap'),{statements:plain}=await during(load);
  for(let step=0;step<plain;step++){
   const before=revision(f),{reply,statements}=await during(load,step,()=>land(f,'scores',landed)),view=await reply.json() as Bootstrap;
   expect(reply.status,'before statement '+step).toBe(200);expect(statements,'before statement '+step).toBe(plain);
   // The newest score shown and the reported revision always belong together. A device orders replies by it.
   const shown=view.scores.find(score=>score.id===landed) as {_version?:number}|undefined,stored=f.sql.prepare("SELECT version FROM aggregates WHERE id=?").get(landed) as {version:number};
   expect(!!shown).toBe(who!=='keeper');
   expect([before,revision(f)]).toContain(view.revision);
   if(shown)expect(view.revision).toBe(shown._version===stored.version?revision(f):before);
  }
 });
 it('starts again when anything else lands, or an arrow for an archer this person scores',async()=>{
  const f=await scored(),during=savesArriving(f),load=()=>f.get(f.keeper,'bootstrap'),{statements:plain}=await during(load);
  for(const [name,change] of Object.entries({
   'their archer':()=>land(f,'scores',f.own),correction:()=>land(f,'scores',f.others,'score-correction'),
   'a grant called an arrow':()=>land(f,'grants','keeper-grant'),grant:()=>land(f,'grants','keeper-grant','grant-changed'),
   'no history':()=>f.sql.exec('UPDATE site SET revision=revision+1'),
  })){
   const {reply,statements}=await during(load,3,change);
   expect(reply.status,name).toBe(200);expect(statements,name).toBeGreaterThan(plain);
  }
 });
 it('never shows a partner’s end that stopped being complete during the load',async()=>{
  const f=await scored(),copy=(collection:string,id:string,to:string,change:(body:Record<string,unknown>)=>void)=>{
   const row=f.sql.prepare('SELECT * FROM aggregates WHERE collection=? AND id=?').get(collection,id) as Record<string,string|number>,body=JSON.parse(String(row.body));body.id=to;change(body);
   f.sql.prepare('INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted) VALUES(?,?,?,1,?,?,?,?,0)').run(f.generation,collection,to,row.event_id,row.entry_id,'partner',JSON.stringify(body));
  };
  f.sql.exec("UPDATE aggregates SET body=json_set(body,'$.policyDeclarations[0].policy','double') WHERE collection='rounds'");
  copy('grants','keeper-grant','partner-grant',body=>Object.assign(body,{userId:'partner',keeperId:'partner',keeperName:'Partner',slot:'B'}));
  copy('scores',f.own,'partner-end',body=>Object.assign(body,{keeperId:'partner',keeperName:'Partner',actorId:'partner',slot:'B',lastOperationId:'partner-operation'}));
  const sees=async(reply:Response)=>(await reply.json() as Bootstrap).scores.some(score=>score.id==='partner-end'),during=savesArriving(f),load=()=>f.get(f.keeper,'bootstrap');
  const mark=(symbol:string)=>()=>land(f,'scores','partner-end','score-marks',body=>{(body.marks as {symbol:string}[])[0].symbol=symbol;});
  const {reply,statements:plain}=await during(load);expect(await sees(reply)).toBe(true);
  const late:number[]=[];
  for(let step=0;step<plain;step++){
   mark('9')();const result=await during(load,step,mark('?'));
   expect(result.reply.status).toBe(200);if(await sees(result.reply))late.push(step);
   expect(await sees(await load())).toBe(false);
  }
  // Only the request log is written after the final check, when the reply is already decided.
  expect(late).toEqual([plain-2,plain-1]);
 });
 it('starts again when a scoring assignment runs out during the load',async()=>{
  const f=await scored(),during=savesArriving(f),load=()=>f.get(f.keeper,'bootstrap'),begin=Date.now(),late:number[]=[];
  f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.expiresAt',?) WHERE collection='grants'").run(new Date(begin+60_000).toISOString());
  vi.useFakeTimers({toFake:['Date'],now:begin});
  try{
   const {reply,statements:plain}=await during(load);expect((await reply.json() as Bootstrap).scores.length).toBeGreaterThan(0);
   for(let step=0;step<plain;step++){
    vi.setSystemTime(begin);const result=await during(load,step,()=>vi.setSystemTime(begin+120_000));
    expect(result.reply.status).toBe(200);if((await result.reply.json() as Bootstrap).scores.length)late.push(step);
   }
   expect(late).toEqual([plain-2,plain-1]);
   // Shared cards are listed after the scores were chosen.
   vi.setSystemTime(begin);
   const list=vi.spyOn(cards,'finishCardListing').mockImplementationOnce(async()=>{vi.setSystemTime(begin+120_000);});
   const reply2=await load();expect(reply2.status).toBe(200);expect((await reply2.json() as Bootstrap).scores).toEqual([]);expect(list).toHaveBeenCalledTimes(2);
  }finally{vi.useRealTimers();}
 });
 it('lets arrows land only during a page load, not in the reads that saves, coaching and downloads use',async()=>{
  const f=await scored(),during=savesArriving(f),body=JSON.stringify({id:'scan',eventId:'winter-open',entryId:recurve.id,kind:'scorecard',slot:'A',hash:'0'.repeat(64),pageCount:1,pages:[{page:1,entryId:recurve.id,status:'bound'}]});
  f.sql.prepare("INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,body,deleted) VALUES(?,'evidence','scan',2,'winter-open',?,?,0)").run(f.generation,recurve.id,body);
  for(const [read,allowed] of [[rawBootstrap,false],[accountBootstrap,true]] as const){
   const state=await current(f.env.DB),load=()=>read(f.env.DB,state,f.admin).then(()=>true,()=>false),{reply,statements}=await during(load);
   expect(reply).toBe(true);expect(statements).toBeGreaterThan(1);
   for(let step=1;step<statements;step++)expect((await during(load,step,()=>land(f,'scores',f.others))).reply,read.name+' statement '+step).toBe(allowed);
  }
 });
 it('tells a real arrow from every other save',async()=>{
  const f=await scored(),now=async()=>{const state=await current(f.env.DB);return {siteId:state.site_id,generation:state.generation,revision:state.revision};};
  f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.entryIds',json(?)) WHERE collection='grants'").run(JSON.stringify([recurve.id,compound.id,home.id]));
  const before=await now();await f.deliver([f.last]);
  expect((await now()).revision).toBeGreaterThan(before.revision);
  expect(await stillCurrent(f.env.DB,before,[])).toBe(true);expect(await stillCurrent(f.env.DB,before,[recurve.id])).toBe(true);
  expect(await stillCurrent(f.env.DB,before,[recurve.id,home.id])).toBe(false);
  expect(await stillCurrent(f.env.DB,{...before,siteId:'another'},[])).toBe(false);expect(await stillCurrent(f.env.DB,{...before,generation:before.generation+1},[])).toBe(false);
  await f.post(f.admin,'admin/people',{item:{id:'lee',name:'Lee',bowTypes:[],fields:{},coachIds:[],guardianIds:[]}});
  expect(await stillCurrent(f.env.DB,before,[])).toBe(false);
 });
});
