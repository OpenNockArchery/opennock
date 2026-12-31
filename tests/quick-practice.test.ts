import {afterEach,describe,expect,it,vi} from 'vitest';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {practiceQuota,privatePractice,purgePractices} from '../src/server/quick-practice';
import {site,type Env} from '../src/server/db';
import {cardFor,changeEnd,createPractice,practiceSchema,privateShooting,practiceLifetime,sumArrows,type CardReceipt,type PracticeLibrary,type SavedPractice} from '../src/domain/quick-practice';
import type {User} from '../src/domain/types';

const opened:DatabaseSync[]=[];
afterEach(()=>{vi.useRealTimers();for(const db of opened.splice(0))db.close();});
const format={ends:2,perEnd:3,unit:'yd' as const,distance:null};
async function fixture(){
 vi.useFakeTimers({toFake:['Date']});vi.setSystemTime('2026-12-01T12:00:00Z');
 const sql=new DatabaseSync(':memory:');opened.push(sql);
 for(const name of ['0001_initial','0016_quick_practice'])sql.exec(readFileSync(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
 class Statement{
  constructor(readonly q:string,readonly args:SQLInputValue[]=[]){}
  bind(...args:SQLInputValue[]){return new Statement(this.q,args);}
  async first(){return sql.prepare(this.q).get(...this.args)??null;}
  async all(){return {results:sql.prepare(this.q).all(...this.args)};}
  async run(){return sql.prepare(this.q).run(...this.args);}
 }
 const db={prepare:(q:string)=>new Statement(q),async batch(ss:Statement[]){
  sql.exec('BEGIN');try{const result=await Promise.all(ss.map(s=>s.all()));sql.exec('COMMIT');return result;}
  catch(err){sql.exec('ROLLBACK');throw err;}
 }} as unknown as D1Database;
 const env={DB:db} as Env,scope=await site(db);
 const join=(id:string)=>{
  const u:User={id,name:id,email:id+'@local.test',roles:id==='admin'?['admin']:['scorer']};
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(id,JSON.stringify(u.roles));
  return <T=unknown>(action:string,args:object={})=>privatePractice(env,u,{actor:id,siteId:scope.site_id,generation:scope.generation,action,...args}) as Promise<T>;
 };
 const owner=join('scorer'),p=createPractice(['Sam','Sam','Private name'],format);
 const [a,b]=p.guests.map(g=>({id:p.id,guest:g.code}));
 const arrow=(action:Parameters<typeof changeEnd>[3])=>p.changes.push(changeEnd(p,a.guest,1,action));
 const save=()=>owner('save',{practice:p});
 const finish=async()=>{arrow({value:'X'});p.finished=true;await save();};
 const share=async()=> (await owner<{token:string}>('share',a)).token;
 return {db,sql,join,p,owner,a,b,arrow,save,finish,share};
}
describe('private quick practice',()=>{
 it('gives identical names separate, readable labels and keeps entered order through edits and undo',async()=>{
  const all=createPractice(Array(100).fill('Alex'),format).guests;
  expect(new Set(all.map(g=>g.code)).size).toBe(100);
  for(const g of all)expect(g.code).toMatch(/^(?=.*[ACDEFHJKMNPRTWXY])(?=.*[3479])[ACDEFHJKMNPRTWXY3479]{4}$/);
  const {p,a,b,arrow,save,owner,sql}=await fixture();
  arrow({value:'M'});arrow({value:'X'});arrow({value:'8'});await save();
  arrow({index:0,value:'9'});arrow({remove:1});arrow({undo:true});await save();await save();
  const saved=await owner<SavedPractice>('read',{id:p.id});
  expect(saved.version).toBe(2);
  const card=cardFor(saved.practice,a.guest);expect(card.round).toEqual([['9','X','8'],[]]);expect(sumArrows(card.round.flat())).toBe(27);
  expect(cardFor(saved.practice,b.guest).round).toEqual([[],[]]);
  expect(sql.prepare('SELECT * FROM aggregates').all()).toEqual([]);
  expect(sql.prepare('SELECT * FROM journal').all()).toEqual([]);
 });
 it('binds uploads to the same account, site and generation and never overwrites a divergent or finished score',async()=>{
  const {p,owner,join,a,arrow,save}=await fixture();
  const admin=join('admin');arrow({value:'M'});await save();
  await expect(owner('share',a)).rejects.toMatchObject({status:404});
  for(const patch of [{generation:2},{siteId:'elsewhere'},{actor:'admin'}])await expect(owner('save',{practice:p,...patch})).rejects.toMatchObject({status:403});
  await expect(admin('read',{id:p.id})).rejects.toMatchObject({status:404});
  expect(await admin('library',{offset:0})).toMatchObject({cards:[],practices:[]});
  const other=structuredClone(p);other.changes[0].values=['3'];
  await expect(owner('save',{practice:other})).rejects.toMatchObject({status:409});
  other.changes[0].values=['1','2'];
  await expect(owner('save',{practice:other})).rejects.toMatchObject({status:400});
  p.finished=true;await save();p.finished=false;
  await expect(save()).rejects.toMatchObject({status:409});
 });
 it('rejects labels, replaced or revoked codes and duplicate claims, even in a race',async()=>{
  const {finish,join,owner,share,sql,a,p}=await fixture();await finish();
  const revoked=await share();await owner('revoke',a);
  const old=await share(),token=await share();
  const person=join('later-account'),second=join('second-account');
  const claim=(token:string)=>person<CardReceipt>('redeem',{token,person:null});
  for(const invalid of [revoked,old,a.guest])await expect(claim(invalid)).rejects.toMatchObject({status:404});
  const digest=sql.prepare('SELECT digest FROM quick_links').get()!.digest;
  expect(digest===token||digest===token.replaceAll('-','')).toBe(false);
  const results=await Promise.allSettled([claim(token.toLowerCase()),second<CardReceipt>('redeem',{token,person:null})]);
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  const row=results.find(r=>r.status==='fulfilled')!.value;
  expect(row.card).toEqual(cardFor(p,a.guest));expect(JSON.stringify(row)).not.toContain('Private name');
  expect(sql.prepare('SELECT * FROM quick_links').all()).toEqual([]);
  await expect(claim(token)).rejects.toMatchObject({status:404});
  await expect(share()).rejects.toMatchObject({status:409});
  await expect(owner('keep',{...a,person:null})).rejects.toMatchObject({status:400});
 });
 it('only lets recipients choose their own account or managed archer and checks that relationship again on read',async()=>{
  const {finish,join,owner,share,sql,b}=await fixture();await finish();
  const token=await share(),recipient=join('parent');
  sql.prepare("INSERT INTO aggregates(generation,collection,id,version,body) VALUES(1,'people','child',1,?)").run(JSON.stringify({guardianIds:['parent']}));
  await expect(owner('redeem',{token,person:'child'})).rejects.toMatchObject({status:404});
  await expect(recipient('redeem',{token,person:'other'})).rejects.toMatchObject({status:404});
  await recipient('redeem',{token,person:'child'});
  await expect(owner('keep',{...b,person:null})).rejects.toMatchObject({status:400});
  await owner('redeem',{token:(await owner<{token:string}>('share',b)).token,person:null});
  expect((await recipient<PracticeLibrary>('library',{offset:0})).cards.map(c=>c.person)).toEqual(['child']);
  expect((await owner<PracticeLibrary>('library',{offset:0})).cards.map(c=>c.person)).toEqual([null]);
  sql.prepare("UPDATE aggregates SET deleted=1 WHERE id='child'").run();
  expect((await recipient<PracticeLibrary>('library',{offset:0})).cards).toEqual([]);
 });
 it('stops one account from filling the workspace and changes nothing when it is full',async()=>{
  const {sql,p,owner,join,arrow,save,share}=await fixture();arrow({value:'M'});await save();
  const add=sql.prepare('INSERT INTO quick_practices VALUES(1,?,?,?,1,1,0,?)');
  const fill=(who:string,count:number,body='{}')=>{for(let i=0;i<count;i++)add.run(who,'filler-'+who+i,Date.now()+1e9,body);};
  const kept=()=>sql.prepare('SELECT version,body FROM quick_practices WHERE id=?').get(p.id);
  fill('someone-else',practiceQuota.practices);fill('scorer',practiceQuota.practices-1);
  arrow({value:'9'});await save();
  await expect(owner('save',{practice:createPractice(['One more'],format)})).rejects.toMatchObject({status:413});
  sql.exec("DELETE FROM quick_practices WHERE id LIKE 'filler-scorer%'");
  fill('scorer',50,'é'.repeat(practiceQuota.bytes/100-1));const before=kept();arrow({value:'8'});
  await expect(save()).rejects.toMatchObject({status:413});expect(kept()).toEqual(before);
  sql.exec("DELETE FROM quick_practices WHERE id LIKE 'filler-scorer%'");await save();expect(kept()).toMatchObject({version:3});
  p.finished=true;await save();const token=await share(),friend=join('friend');
  const card=sql.prepare("INSERT INTO personal_practice_cards VALUES(1,'x','x','x','friend',NULL,1,'big',?)");card.run('x'.repeat(practiceQuota.bytes));
  await expect(friend('redeem',{token,person:null})).rejects.toMatchObject({status:413});
  sql.exec("DELETE FROM personal_practice_cards WHERE id='big'");await friend('redeem',{token,person:null});
 });
 it('keeps a finished practice and its own card together when only one more card fits',async()=>{
  const {sql,p,owner,arrow}=await fixture();p.guests[0].self=true;arrow({value:'9'});await owner('save',{practice:p});
  const other=structuredClone(p),size=new TextEncoder().encode(JSON.stringify(cardFor(p,p.guests[0].code))).byteLength;
  other.id=crypto.randomUUID();await owner('save',{practice:other});p.finished=other.finished=true;
  sql.prepare("INSERT INTO personal_practice_cards VALUES(1,'x','x','x','scorer',NULL,1,'big',?)").run('x'.repeat(practiceQuota.bytes-size));
  await owner('save',{practice:p});await expect(owner('save',{practice:other})).rejects.toMatchObject({status:413});
  await owner('save',{practice:p});
  expect(sql.prepare('SELECT count(*) AS n FROM quick_practices WHERE finished=1').get()).toEqual({n:1});
  expect(sql.prepare("SELECT count(*) AS n FROM personal_practice_cards WHERE owner='scorer'").get()).toEqual({n:1});
 });
 it('expires 60 days from creation, even after late sync, and preserves only accepted private cards',async()=>{
  const {p,finish,join,owner,share,sql,b,db,save}=await fixture();
  vi.setSystemTime(p.created+practiceLifetime-1000);await finish();
  const token=await share(),later=join('new');
  await expect(owner('keep',{...b,person:null})).rejects.toMatchObject({status:400});
  await owner('redeem',{token:(await owner<{token:string}>('share',b)).token,person:null});
  vi.setSystemTime(p.created+practiceLifetime);
  await expect(later('redeem',{token,person:null})).rejects.toMatchObject({status:404});
  await expect(owner('read',{id:p.id})).rejects.toMatchObject({status:404});
  await expect(save()).rejects.toMatchObject({status:410});
  await purgePractices(db);
  for(const table of ['quick_practices','quick_links'])expect(sql.prepare('SELECT * FROM '+table).all()).toHaveLength(0);
  const library=await owner<PracticeLibrary>('library',{offset:0});
  expect(library.practices).toHaveLength(0);expect(library.cards).toHaveLength(1);
 });
});

describe('my private shooting',()=>{
 it('keeps exactly my own card on a late finish, never grants roster access and redacts IDs from individual cards',async()=>{
  const {owner,join,db,sql}=await fixture(),admin=join('admin'),other=join('friend');
  const practice=createPractice([{self:true,name:'Jordan'},{name:'Alex',personId:'roster-reference'},'Alex'],format);
  const [me,existing,guest]=practice.guests;
  const save=()=>owner<{ownCode?:string}>('save',{practice});
  expect((await save()).ownCode).toBeUndefined();
  for(const [archer,value] of [[me,'M'],[existing,'X'],[guest,'3']] as const)practice.changes.push(changeEnd(practice,archer.code,1,{value}));
  await save();expect((await owner<PracticeLibrary>('library',{offset:0})).cards).toEqual([]);
  practice.finished=true;
  const copy=structuredClone(practice);
  vi.setSystemTime(practice.created+practiceLifetime-1000);
  expect((await save()).ownCode).toBe(me.code);
  expect((await save()).ownCode).toBe(me.code);
  const source=await owner<SavedPractice>('read',{id:practice.id});
  expect(source.practice).toEqual(copy);expect(source.links).toEqual({[me.code]:'linked'});
  expect((await other<PracticeLibrary>('library',{offset:0})).cards).toEqual([]);
  await expect(owner('share',{id:practice.id,guest:me.code})).rejects.toMatchObject({status:404});
  const {token}=await owner<{token:string}>('share',{id:practice.id,guest:existing.code});
  const shared=await other<CardReceipt>('redeem',{token,person:null});
  expect(shared.card).toEqual({guest:{code:existing.code,name:'Alex'},round:[['X'],[]],created:practice.created,...format});
  expect(JSON.stringify(shared.card)).not.toContain('roster-reference');
  vi.setSystemTime(practice.created+practiceLifetime);await purgePractices(db);
  const library=await owner<PracticeLibrary>('library',{offset:0});
  expect(library.practices).toEqual([]);expect(library.cards).toHaveLength(1);
  expect(library.cards[0]).toMatchObject({person:null,card:{guest:{name:'Jordan'},round:[['M'],[]]}});
  expect(JSON.stringify(library.cards)).not.toMatch(/roster-reference|self|Alex/);
  expect((await admin<PracticeLibrary>('library',{offset:0})).cards).toEqual([]);
  expect(sql.prepare('SELECT * FROM aggregates').all()).toHaveLength(0);
 });
 it('rolls back a failed personal card insert and rejects incompatible identities or a concurrent finish',async()=>{
  const {owner,sql}=await fixture();
  const practice=createPractice([{self:true,name:'Lee'},'Other'],format);
  const [me,guest]=practice.guests;
  const save=()=>owner('save',{practice});
  expect(()=>createPractice([{name:'A',self:true},{name:'B',self:true}],format)).toThrow();
  expect(()=>createPractice([{name:'A',personId:'p'},{name:'A',personId:'p'}],format)).toThrow();
  expect(practiceSchema.safeParse({...practice,guests:[{...me,personId:'p'}]}).success).toBe(false);
  await save();
  practice.changes.push(changeEnd(practice,me.code,1,{value:'9'}));practice.finished=true;
  sql.exec("CREATE TRIGGER prevent_card BEFORE INSERT ON personal_practice_cards BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
  await expect(save()).rejects.toThrow(/synthetic failure/);
  expect((await owner<SavedPractice>('read',{id:practice.id})).practice.finished).toBe(false);
  sql.exec('DROP TRIGGER prevent_card');
  await save();practice.changes[0].values=['7'];
  await expect(save()).rejects.toMatchObject({status:409});
  expect((await owner<PracticeLibrary>('library',{offset:0})).cards[0].card.round).toEqual([['9'],[]]);
  const empty=createPractice([{self:true,name:'New'},guest.name],format);
  empty.changes.push(changeEnd(empty,empty.guests[1].code,1,{value:'3'}));empty.finished=true;
  await owner('save',{practice:empty});
  expect((await owner<PracticeLibrary>('library',{offset:0})).cards).toHaveLength(1);
 });
 it('scopes history by person and setup, orders by shooting date and never turns a blank into a miss',()=>{
  const practice=createPractice(['Alex'],{...format,ends:1});
  const item=(n:number,person:string|null,distance:number|null,values:('X'|'9'|'M')[]):CardReceipt=>({
   id:String(n),person,claimed:100-n,card:{...cardFor(practice,practice.guests[0].code),created:n,distance,round:[values]}
  });
  const cards=[item(1,null,10,['X','M','9']),item(2,'child',10,['X']),item(3,null,10,['M']),item(4,null,20,[])];
  const mine=privateShooting(cards,null);
  expect(mine.rows.map(r=>r.receipt.id)).toEqual(['4','3','1']);expect(mine.arrows).toBe(4);expect(mine.complete).toBe(1);
  expect(mine.rows.map(r=>r.average)).toEqual([null,0,19/3]);
  expect(privateShooting(cards,null,mine.formats[1].key).rows.map(r=>r.points)).toEqual([0,19]);
  expect(privateShooting(cards,'child').rows.map(r=>r.points)).toEqual([10]);
 });
});
