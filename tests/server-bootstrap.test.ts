import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,expect,it} from 'vitest';
import {accountBootstrap,filterBootstrap,rawBootstrap} from '../src/server/access';
import {siteValues,site} from '../src/server/db';
import type {User} from '../src/domain/types';

const open:DatabaseSync[]=[];
afterEach(()=>{for(const db of open.splice(0))db.close();});
function fixture(beforeScores?:(sql:DatabaseSync)=>void){
  const sql=new DatabaseSync(':memory:');open.push(sql);
  for(const file of ['0001_initial.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  const statements:string[]=[],parameters=new Map<string,SQLInputValue[]>();
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){statements.push(query);}
    bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
    async first(){return sql.prepare(this.query).get(...this.values)??null;}
    async all(){
      parameters.set(this.query,this.values);
      if(this.query.includes("a.collection='scores'")&&this.query.includes('a.entry_id IN'))beforeScores?.(sql);
      return {results:sql.prepare(this.query).all(...this.values)};
    }
  }
  const db={prepare(query:string){return new Statement(query);}} as unknown as D1Database;
  const user:User={id:'synthetic-admin',email:'admin@example.test',name:'Synthetic admin',roles:['admin']};
  return {sql,db,user,statements,parameters};
}

it('returns one coherent current projection and revision without reading historical edits',async()=>{
  const {sql,db,user,statements}=fixture(),before=await site(db);
  sql.prepare('INSERT INTO aggregates(generation,collection,id,version,body) VALUES(?,?,?,?,?)').run(1,'people','archer',42,JSON.stringify({id:'archer',name:'Current name'}));
  // Historical content is deliberately not parseable as current domain state.
  sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,at) SELECT 'old-'||i,1,'people','archer',i,'historical bytes','2026-11-21' FROM n");
  sql.exec('UPDATE site SET revision=10000');
  const result=await rawBootstrap(db,before,user);
  expect(result.revision).toBe(10000);
  expect(result.people).toEqual([{id:'archer',name:'Current name',_version:42}]);
  const query=statements.at(-1)!;
  expect(query).not.toMatch(/\bjournal\b/i);
  const plan=sql.prepare(`EXPLAIN QUERY PLAN ${query}`).all('people','presets','events','rounds','entries','arrivals','groups','lanes','laneVisits','movements','grants','scores','notes','goals','cohorts','evidence',1).map(row=>row.detail).join(' ');
  expect(plan).toContain('SEARCH a USING INDEX');
});

it('retains site metadata for an empty projection and excludes deleted/other-generation records',async()=>{
  const {sql,db,user}=fixture(),state=await site(db);
  const empty=await rawBootstrap(db,state,user);
  expect(empty).toMatchObject({siteId:state.site_id,generation:1,revision:0,people:[],scores:[]});
  sql.prepare('INSERT INTO aggregates(generation,collection,id,version,body,deleted) VALUES(?,?,?,?,?,?)').run(1,'people','deleted',1,'{}',1);
  sql.prepare('INSERT INTO aggregates(generation,collection,id,version,body) VALUES(?,?,?,?,?)').run(2,'people','future',1,'{}');
  expect((await rawBootstrap(db,state,user)).people).toEqual([]);
  sql.exec('UPDATE site SET generation=2');
  await expect(rawBootstrap(db,state,user)).rejects.toThrow('generation changed');
});

it('reads one metadata-only paper index for a batch, with no historical score scan or paper-card payload',async()=>{
  const {sql,db,user,statements,parameters}=fixture(),before=await site(db);
  const insert=sql.prepare('INSERT INTO aggregates(generation,collection,id,version,entry_id,body) VALUES(1,?,?,1,?,?)');
  for(let n=0;n<80;n++){
    const id='source-'+n,hash=n.toString(16).padStart(64,'0'),entryId='entry-'+n;
    insert.run('evidence',id,entryId,JSON.stringify({id,hash,entryId,kind:'scorecard',pages:[{page:1,entryId,status:'bound'}]}));
    insert.run('paperCards','card-'+n,entryId,JSON.stringify({id:'card-'+n,entryId,captureId:'capture-'+n,note:'private card note'}));
    insert.run('paperCaptures','capture-'+n,null,JSON.stringify({id:'capture-'+n,cardId:'card-'+n,parts:[{originalHash:hash,x:500}]}));
  }
  sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,at) SELECT 'old-'||i,1,'scores','score',i,'not a paper record','2026-11-21' FROM n");
  const data=await rawBootstrap(db,before,user);
  expect(data.evidence).toHaveLength(80);
  expect(JSON.stringify(data)).not.toMatch(/paperCards|paperCaptures|private card note|capture-\d/);
  const queries=new Set(statements.filter(q=>q.includes('paperCaptures')));
  expect(queries.size).toBe(1);
  const bound=[1,1,1,...siteValues(before.revision)],query=[...queries][0],plan=sql.prepare('EXPLAIN QUERY PLAN '+query).all(...bound).map(row=>row.detail).join(' ');
  expect(plan).toContain('SEARCH j USING INDEX journal_snapshot (generation=? AND collection=? AND entity_id=?)');
  const rows=sql.prepare(query).all(...bound);
  expect(rows).toHaveLength(80);
  for(const row of rows){
    expect(Object.keys(row).sort()).toEqual(['current','generation','hash','paused','retired','subject']);
    expect(row.paused).toBe(0);
    expect(row.retired).toBe(0);
  }
  // A stopped copy adds only a one-bit veto to the internal index. Neither
  // the reason nor a recipient's identity travels with that veto.
  const hash='f'.repeat(64);
  insert.run('evidence','withdrawn','old-recipient',JSON.stringify({id:'withdrawn',entryId:'old-recipient',kind:'scorecard',hash,
    pages:[{page:1,status:'bound',entryId:'old-recipient'}],extract:{originalHash:'0'.repeat(64)},
    withdrawal:{actorId:'private-reviewer',at:'2026-11-22T10:00:00.000Z',reason:'wrong-archer',originalVersion:1}}));
  const withWithdrawal=sql.prepare(query).all(...bound);
  const stopped=withWithdrawal.find(row=>row.hash===hash);
  expect(stopped).toEqual({generation:1,hash,paused:0,retired:1,current:1,subject:null});

  // Only a pause adds one lookup for the entire batch. Its links contain
  // opaque identifiers, never the decision, actor, filenames or scores.
  sql.prepare("UPDATE aggregates SET body=json_set(body,'$.pauseSharing',json(?)) WHERE collection='evidence' AND id='source-0'")
   .run(JSON.stringify({actorId:'private-reviewer',at:'2026-11-22T10:00:00.000Z',reason:'wrong-archer',originalVersion:1}));
  statements.length=0;
  await rawBootstrap(db,before,user);
  const reads=[...new Set(statements.filter(q=>q.includes('paperCaptures')))];
  expect(reads).toHaveLength(2);
  expect(reads[0]).toBe(query);
  const paused=sql.prepare(query).all(...bound);
  expect(paused).toHaveLength(withWithdrawal.length);
  expect(paused).toEqual(expect.arrayContaining(withWithdrawal.map(row=>({...row,paused:1}))));
  const links=sql.prepare(reads[1]).all(...parameters.get(reads[1])!);
  expect(links).toHaveLength(82);
  expect(links).toContainEqual({parent:null,child:'0'.repeat(64)});
  for(const link of links)expect(Object.keys(link).sort()).toEqual(['child','parent']);
  expect(JSON.stringify(links)).not.toMatch(/private|wrong-archer|entry-|capture-|2026-|note/);
});

function seedPeople(sql:DatabaseSync){
 const add=sql.prepare('INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,body) VALUES(1,?,?,1,?,?,?)');
 for(const id of ['a','b','c','d']){
  add.run('people',id,null,null,JSON.stringify({id,name:id,coachIds:id==='a'?['coach']:[],guardianIds:id==='c'?['guardian']:[]}));
  add.run('entries',id,'event',null,JSON.stringify({id,eventId:'event',archerId:id,status:'accepted'}));
  add.run('scores',id,'event',id,JSON.stringify({id,eventId:'event',entryId:id,slot:'A',source:'digital',keeperId:'scorer',
   end:1,revision:1,marks:[],receivedAt:'2026-11-21T14:00:00Z'}));
 }
 add.run('cohorts','team',null,null,JSON.stringify({id:'team',archerIds:['b'],coachIds:['coach']}));
}

it('keeps the same scores for personal, team and guardian access without scoring grants',async()=>{
 const {sql,db,user}=fixture(),state=await site(db);
 seedPeople(sql);
 for(const [id,role,expected] of [['coach','coach',['a','b']],['guardian','participant',['c']],['unknown','coach',[]],['admin','admin',['a','b','c','d']]] as const){
  const viewer:User={...user,id,roles:[role]};
  const account=await accountBootstrap(db,state,viewer),full=await rawBootstrap(db,state,viewer);
  expect(account.scores.map(s=>s.id)).toEqual(expected);
  const actual=filterBootstrap(account,viewer);
  expect(actual.scores.map(s=>s.id)).toEqual(expected);
  expect(actual).toEqual(filterBootstrap(full,viewer));
 }
});

it.each(['revision','generation'])('discards an account read when the %s changes after checking access',async key=>{
 const {sql,db,user}=fixture(sql=>{
  sql.exec("UPDATE aggregates SET deleted=1 WHERE collection='people'");
  sql.exec('UPDATE site SET '+key+'='+key+'+1');
 });
 seedPeople(sql);
 const guardian:User={...user,id:'guardian',roles:['participant']};
 await expect(accountBootstrap(db,await site(db),guardian)).rejects.toMatchObject({status:409});
 expect((await accountBootstrap(db,await site(db),guardian)).scores).toEqual([]);
});
