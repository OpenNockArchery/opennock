import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,it,expect} from 'vitest';
import {previewRoster,commitRoster} from '../src/server/roster';
import {commit,get,site,type Env} from '../src/server/db';
import type {Person,User} from '../src/domain/types';
const databases:DatabaseSync[]=[];
function fixture(){
  const sql=new DatabaseSync(':memory:');databases.push(sql);sql.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));
  const user:User={id:'roster-admin',name:'Synthetic admin',email:'roster-admin@example.test',roles:['admin']};
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  let maxBatch=0,beforePeopleRead:(()=>Promise<void>)|undefined;
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
    bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit exceeded');return new Statement(this.query,values);}
    async first(){return sql.prepare(this.query).get(...this.values)??null;}
    async all(){if(this.query.includes('LEFT JOIN aggregates')&&beforePeopleRead){const hook=beforePeopleRead;beforePeopleRead=undefined;await hook();}return {results:sql.prepare(this.query).all(...this.values),success:true,meta:{}};}
    async run(){return {success:true,meta:{changes:Number(sql.prepare(this.query).run(...this.values).changes)}};}
  }
  const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){maxBatch=Math.max(maxBatch,statements.length);sql.exec('BEGIN');try{const result=statements.map(statement=>({meta:{changes:Number(sql.prepare(statement.query).run(...statement.values).changes)}}));sql.exec('COMMIT');return result;}catch(e){sql.exec('ROLLBACK');throw e;}}} as unknown as D1Database;
  const env:Pick<Env,'DB'|'BETTER_AUTH_SECRET'>={DB:db,BETTER_AUTH_SECRET:'local-roster-tests-only-not-production-123456789'};
  async function seed(person:Person){expect(await commit(db,await site(db),user,[{collection:'people',id:person.id,before:null,body:person}])).toBe(true);}
  const countPeople=()=>Number(sql.prepare("SELECT COUNT(*) AS count FROM aggregates WHERE collection='people' AND deleted=0").get()!.count);
  const personJournal=()=>Number(sql.prepare("SELECT COUNT(*) AS count FROM journal WHERE collection='people'").get()!.count);
  return {sql,db,env,user,seed,countPeople,personJournal,maxBatch:()=>maxBatch,beforePeopleRead:(hook:()=>Promise<void>)=>{beforePeopleRead=hook;}};
}
const row=(externalId:string,name='Synthetic archer',line=2)=>({row:line,externalId,name,fields:{},bowTypes:['Recurve']});
const person=(id:string,externalId:string):Person=>({id,externalId,source:'club-roster',name:'Original',bowTypes:['Barebow'],fields:{unrelated:'keep'},coachIds:['coach'],guardianIds:['guardian']});
afterEach(()=>{for(const db of databases.splice(0))db.close();});
describe('roster server preview and atomic receipt',()=>{
  it('rejects every duplicate and blank row, commits only reviewed eligible people, and returns the same receipt on retry',async()=>{
    const f=fixture(),input={source:'club-roster',rows:[row('0001','One',2),row('0001','Duplicate',3),row('','Blank',4),row('0002','Two',5)]};
    const preview=await previewRoster(f.env,f.user,input);
    expect(preview).toMatchObject({created:1,updated:0,unchanged:0});expect(preview.rejected.map(r=>r.row)).toEqual([2,3,4]);expect(f.countPeople()).toBe(0);
    const command={...input,approval:preview.approval},first=await commitRoster(f.env,f.user,command);
    expect(first.rows).toEqual(preview.rows);expect(f.countPeople()).toBe(1);expect(f.personJournal()).toBe(1);
    expect(await commitRoster(f.env,f.user,command)).toEqual(first);expect(f.personJournal()).toBe(1);
  });
  it('updates an existing canonical person without changing their relationships or prior entry history',async()=>{
    const f=fixture(),before=person('canonical-person','0007');await f.seed(before);
    const entry={id:'prior-entry',archerId:before.id,eventId:'past-event',name:'Historical display name'};
    expect(await commit(f.db,await site(f.db),f.user,[{collection:'entries',id:entry.id,before:null,body:entry}])).toBe(true);
    const input={source:'club-roster',rows:[{row:2,externalId:'0007',name:'Updated',fields:{Grade:'5'}}]},preview=await previewRoster(f.env,f.user,input);
    expect(preview).toMatchObject({created:0,updated:1,unchanged:0});expect(preview.rows[0].personId).toBe(before.id);
    await commitRoster(f.env,f.user,{...input,approval:preview.approval});
    const state=await site(f.db),stored=await get<Person>(f.db,state.generation,'people',before.id);
    expect(stored?.body).toEqual({...before,name:'Updated',fields:{unrelated:'keep',Grade:'5'}});
    expect((await get(f.db,state.generation,'entries',entry.id))?.body).toEqual(entry);
    const again=await previewRoster(f.env,f.user,input);expect(again).toMatchObject({created:0,updated:0,unchanged:1});
    await commitRoster(f.env,f.user,{...input,approval:again.approval});expect(f.personJournal()).toBe(2);expect((await get<Person>(f.db,state.generation,'people',before.id))?.version).toBe(2);
  });
  it('does not merge ambiguous existing source keys or accept ambiguous direct API values',async()=>{
    const f=fixture();await f.seed(person('first','0007'));await f.seed(person('second','0007'));
    const preview=await previewRoster(f.env,f.user,{source:'club-roster',rows:[row('0007')]});expect(preview.rejected).toHaveLength(1);expect(preview.created).toBe(0);expect(f.countPeople()).toBe(2);
    const numeric=await previewRoster(f.env,f.user,{source:'club-roster',rows:[{...row('0008'),externalId:8}]});expect(numeric.rejected).toHaveLength(1);
    const duplicateLines=await previewRoster(f.env,f.user,{source:'club-roster',rows:[row('0008'),row('0009')]});expect(duplicateLines.rejected).toHaveLength(2);
  });
  it('coalesces concurrent retries of the same reviewed import into one people mutation',async()=>{
    const f=fixture(),input={source:'club-roster',rows:[row('0007')]},preview=await previewRoster(f.env,f.user,input),command={...input,approval:preview.approval};
    const [a,b]=await Promise.all([commitRoster(f.env,f.user,command),commitRoster(f.env,f.user,command)]);
    expect(a).toEqual(b);expect(a.created).toBe(1);expect(f.countPeople()).toBe(1);expect(f.personJournal()).toBe(1);
  });
  it('rejects a stale review and changed input without overwriting newer profile data',async()=>{
    const f=fixture(),before=person('canonical','0007');await f.seed(before);
    const input={source:'club-roster',rows:[row('0007','Imported change')]},preview=await previewRoster(f.env,f.user,input);
    const state=await site(f.db),stored=await get<Person>(f.db,state.generation,'people',before.id);
    expect(await commit(f.db,state,f.user,[{collection:'people',id:before.id,before:stored,body:{...before,name:'Concurrent edit'}}])).toBe(true);
    await expect(commitRoster(f.env,f.user,{...input,approval:preview.approval})).rejects.toThrow(/changed after your review/);
    expect((await get<Person>(f.db,state.generation,'people',before.id))?.body.name).toBe('Concurrent edit');
    await expect(commitRoster(f.env,f.user,{source:'club-roster',rows:[row('0008')],approval:preview.approval})).rejects.toThrow(/different input/);
    await expect(previewRoster(f.env,{...f.user,roles:['scorer']},input)).rejects.toThrow(/Administrator/);
  });
  it('returns the original receipt when another retry commits between receipt lookup and planning',async()=>{
    const f=fixture(),input={source:'club-roster',rows:[row('0007')]},preview=await previewRoster(f.env,f.user,input),command={...input,approval:preview.approval};
    let entered!:()=>void,resume!:()=>void;
    const paused=new Promise<void>(resolve=>{entered=resolve;}),released=new Promise<void>(resolve=>{resume=resolve;});
    f.beforePeopleRead(async()=>{entered();await released;});
    const delayed=commitRoster(f.env,f.user,command);
    await paused;
    const first=await commitRoster(f.env,f.user,command);resume();
    expect(await delayed).toEqual(first);expect(first.created).toBe(1);expect(f.countPeople()).toBe(1);expect(f.personJournal()).toBe(1);
  });
  it('commits 1,000 eligible people with a fixed bounded SQL batch',async()=>{
    const f=fixture(),input={source:'club-roster',rows:Array.from({length:1000},(_,i)=>row(String(i).padStart(6,'0'),'Synthetic '+i,i+2))};
    const preview=await previewRoster(f.env,f.user,input);expect(preview.created).toBe(1000);
    expect((await commitRoster(f.env,f.user,{...input,approval:preview.approval})).created).toBe(1000);
    expect(f.countPeople()).toBe(1000);expect(f.personJournal()).toBe(1000);expect(f.maxBatch()).toBeLessThanOrEqual(12);
  },15000);
});
