import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {serializeSignedCookie} from 'better-call';
import {app} from '../src/server/index';
import {OptionalWorkBusy} from '../src/server/optional-work-admission';
import type {Env} from '../src/server/db';

const admission=vi.hoisted(()=>({
  admit:vi.fn(),
  acquire:vi.fn(),
  releases:[] as ReturnType<typeof vi.fn>[],
}));
const authStub=vi.hoisted(()=>({users:{} as Record<string,{id:string;name:string;email:string;roles:('admin'|'scorer')[]}>}));
vi.mock('../src/server/auth',async()=>{
  const actual=await vi.importActual<typeof import('../src/server/auth')>('../src/server/auth');
  return {...actual,currentUser:async(_env:unknown,request:Request)=>authStub.users[request.headers.get('X-OpenNock-User')??'']??null};
});
vi.mock('../src/server/optional-work-admission',async()=>{
  const {HTTPException}=await import('hono/http-exception');
  class MockOptionalWorkBusy extends HTTPException{
    constructor(readonly reason:'optional-work'|'optional-work-unavailable'|'optional-work-capacity',readonly retryAfterSeconds:number){
      super(reason==='optional-work'?429:503,{message:'Optional work is busy. Retry this request.'});
    }
  }
  return {
    OptionalWorkBusy:MockOptionalWorkBusy,
    admitOptionalWork:(...args:unknown[])=>admission.admit(...args),
    acquireOptionalWorkSlot:()=>admission.acquire(),
    optionalWorkPressureMeasurement:(value:string|null)=>value&&['optional-work','optional-work-unavailable','optional-work-capacity'].includes(value)?value:undefined,
  };
});

const databases:DatabaseSync[]=[];
const origin='https://optional-work.example.test',secret='synthetic-optional-work-secret'.repeat(2);
type Actor={id:string;name:string;email:string;roles:('admin'|'scorer')[];token:string;cookie:string};
async function fixture(){
  const sql=new DatabaseSync(':memory:');databases.push(sql);
  for(const file of ['0001_initial.sql','0002_operation_journal.sql','0003_auth_admission.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  const queries:string[]=[];
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
    bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
    async first<T=Record<string,unknown>>(column?:string){queries.push(this.query);const row=sql.prepare(this.query).get(...this.values) as Record<string,unknown>|undefined;return (column?row?.[column]??null:row??null) as T|null;}
    async all<T=Record<string,unknown>>(){queries.push(this.query);return {results:sql.prepare(this.query).all(...this.values) as T[]};}
    async run(){queries.push(this.query);const result=sql.prepare(this.query).run(...this.values);return {meta:{changes:Number(result.changes)}};}
  }
  const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){return Promise.all(statements.map(statement=>statement.run()));}} as unknown as D1Database;
  const actors:Actor[]=[];
  for(const [id,roles] of [['administrator',['admin']],['ordinary-member',['scorer']]] as const){
    const actor:Actor={id,name:id,email:`${id}@example.test`,roles:[...roles],token:`session-${id}`,cookie:''};
    sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(actor.id,actor.name,actor.email,Date.now(),Date.now());
    sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(actor.id,JSON.stringify(actor.roles));
    sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run(`id-${actor.id}`,Date.now()+86_400_000,actor.token,Date.now(),Date.now(),actor.id);
    actor.cookie=(await serializeSignedCookie('__Secure-better-auth.session_token',actor.token,secret,{httpOnly:true,secure:true,path:'/'})).split(';')[0]!;
    actors.push(actor);
    authStub.users[actor.id]={id:actor.id,name:actor.name,email:actor.email,roles:actor.roles};
  }
  sql.prepare('UPDATE site SET initialized=1').run();
  let r2Calls=0;
  const env:Env={DB:db,BETTER_AUTH_SECRET:secret,APP_ENV:'local',APP_ORIGIN:origin,EVIDENCE:{async get(){r2Calls++;return null;},async put(){r2Calls++;},async delete(){r2Calls++;}} as unknown as R2Bucket};
  return {sql,db,env,actors,queries,domainQueries:()=>queries.filter(query=>/\bsite\b|\bjournal\b|\baggregates\b|\bevidence_uploads\b/i.test(query)),r2Calls:()=>r2Calls};
}
function request(actor:Actor,path:string,method:'GET'|'POST',body?:ReadableStream<Uint8Array>,contentType?:string){
  const headers=new Headers({Origin:origin,Cookie:actor.cookie,'X-OpenNock-User':actor.id});if(contentType)headers.set('Content-Type',contentType);
  return new Request(new URL(path,origin),{method,headers,...(body?{body,duplex:'half' as const}:{})} as RequestInit);
}
function unreadBody(){
  let pulls=0;
  const stream=new ReadableStream<Uint8Array>({pull(controller){pulls++;controller.enqueue(new TextEncoder().encode('synthetic request body'));controller.close();}},{highWaterMark:0});
  return {stream,pulls:()=>pulls};
}

beforeEach(()=>{
  authStub.users={};
  admission.admit.mockReset().mockResolvedValue(undefined);
  admission.releases.length=0;
  admission.acquire.mockReset().mockImplementation(()=>{const release=vi.fn();admission.releases.push(release);return release;});
  vi.spyOn(console,'info').mockImplementation(()=>{});
  vi.spyOn(console,'warn').mockImplementation(()=>{});
});
afterEach(()=>{vi.restoreAllMocks();for(const db of databases.splice(0))db.close();});

describe('optional-work route admission',()=>{
  it('rejects evidence upload before reading the body, loading domain state, or touching evidence storage',async()=>{
    const f=await fixture(),actor=f.actors[0]!,busy=new OptionalWorkBusy('optional-work',37),body=unreadBody();
    admission.admit.mockRejectedValueOnce(busy);
    const response=await app.fetch(request(actor,'/api/evidence','POST',body.stream,'multipart/form-data; boundary=synthetic'),f.env);
    expect(response.status,await response.clone().text()).toBe(429);expect(response.headers.get('Retry-After')).toBe('37');expect(response.headers.get('X-OpenNock-Backpressure')).toBe('optional-work');
    expect(body.pulls()).toBe(0);expect(f.domainQueries()).toEqual([]);expect(f.r2Calls()).toBe(0);
    expect(admission.admit).toHaveBeenCalledWith(f.db,actor.id,'upload');expect(admission.releases).toHaveLength(1);expect(admission.releases[0]).toHaveBeenCalledTimes(1);
    const log=JSON.parse(vi.mocked(console.info).mock.calls.at(-1)![0] as string);expect(log.backpressure).toBe('optional-work');expect(JSON.stringify(log)).not.toContain(actor.id);
  });

  it('authorizes export and restore before charging their admission budget',async()=>{
    const f=await fixture(),actor=f.actors[1]!;
    const exportResponse=await app.fetch(request(actor,'/api/export','GET'),f.env);
    const restoreBody=unreadBody(),restoreResponse=await app.fetch(request(actor,'/api/restore','POST',restoreBody.stream,'application/json'),f.env);
    expect(exportResponse.status).toBe(403);expect(restoreResponse.status).toBe(403);expect(admission.admit).not.toHaveBeenCalled();expect(admission.acquire).not.toHaveBeenCalled();expect(restoreBody.pulls()).toBe(0);
  });

  it('rejects restore before parsing its body or starting a restore snapshot',async()=>{
    const f=await fixture(),actor=f.actors[0]!,busy=new OptionalWorkBusy('optional-work-unavailable',2),body=unreadBody();
    admission.admit.mockRejectedValueOnce(busy);
    const response=await app.fetch(request(actor,'/api/restore','POST',body.stream,'application/json'),f.env);
    expect(response.status).toBe(503);expect(response.headers.get('Retry-After')).toBe('2');expect(response.headers.get('X-OpenNock-Backpressure')).toBe('optional-work-unavailable');
    expect(body.pulls()).toBe(0);expect(f.domainQueries()).toEqual([]);expect(f.r2Calls()).toBe(0);
    expect(admission.admit).toHaveBeenCalledWith(f.db,actor.id,'restore');expect(admission.releases.at(-1)).toHaveBeenCalledTimes(1);
    const log=JSON.parse(vi.mocked(console.info).mock.calls.at(-1)![0] as string);expect(log.backpressure).toBe('optional-work-unavailable');expect(JSON.stringify(log)).not.toContain(actor.id);
  });

  it('rejects export before building a domain snapshot and emits only allowlisted capacity telemetry',async()=>{
    const f=await fixture(),actor=f.actors[0]!,busy=new OptionalWorkBusy('optional-work-capacity',2);
    admission.admit.mockRejectedValueOnce(busy);
    const response=await app.fetch(request(actor,'/api/export','GET'),f.env);
    expect(response.status).toBe(503);expect(response.headers.get('Retry-After')).toBe('2');expect(response.headers.get('X-OpenNock-Backpressure')).toBe('optional-work-capacity');
    expect(f.domainQueries()).toEqual([]);expect(f.r2Calls()).toBe(0);expect(admission.admit).toHaveBeenCalledWith(f.db,actor.id,'export');expect(admission.releases.at(-1)).toHaveBeenCalledTimes(1);
    const log=JSON.parse(vi.mocked(console.info).mock.calls.at(-1)![0] as string);expect(log.backpressure).toBe('optional-work-capacity');expect(JSON.stringify(log)).not.toContain(actor.id);
  });
});
