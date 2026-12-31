import 'fake-indexeddb/auto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {matchPreparedSession,startDeviceSession,watchDeviceSession} from '../src/client/device-session';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap,ScoreEnd} from '../src/domain/types';
import {longSession,shortSession} from '../src/server/auth';

const password='synthetic-device-password',record='opennock.device.v1',short=shortSession*1000,long=longSession*1000,day=12*60*60_000;
type Handler=(event:unknown)=>void;
let online=true,stored:Map<string,string>,handlers:Map<string,Set<Handler>>,stops:(()=>void)[];
const page={hidden:false,cookie:''};
const emit=(type:string,event:object={isTrusted:true})=>{for(const handler of [...handlers.get(type)??[]])handler(event);};
beforeEach(()=>{
 online=true;page.hidden=false;page.cookie='';stored=new Map();handlers=new Map();stops=[];
 const listen={addEventListener:(type:string,handler:Handler,{signal}:{signal:AbortSignal})=>{
  const all=handlers.get(type)??new Set();handlers.set(type,all.add(handler));signal.addEventListener('abort',()=>all.delete(handler));
 }};
 vi.stubGlobal('window',{...listen,setTimeout:(...input:Parameters<typeof setTimeout>)=>setTimeout(...input),clearTimeout:(id:number)=>clearTimeout(id)});
 vi.stubGlobal('document',Object.assign(page,listen));
 vi.stubGlobal('location',{protocol:'http:',origin:'http://localhost'});
 vi.stubGlobal('navigator',{get onLine(){return online;}});
 vi.stubGlobal('localStorage',{getItem:(key:string)=>stored.get(key)??null,setItem:(key:string,value:string)=>{stored.set(key,value);},removeItem:(key:string)=>{stored.delete(key);}});
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
});
afterEach(()=>{for(const stop of stops)stop();vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks();});

async function open(){
 const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),siteId:'site-'+id,generation:1,revision:0,user:{id,email:id+'@example.test',name:'Synthetic Member',roles:['scorer']},scores:[]};
 return {data,vault:await Vault.unlock(data.user.email,password,data)};
}
function watch(vault:Vault){const lock=vi.fn();stops.push(watchDeviceSession(vault,lock)!);return lock;}
/** Sign in with a server that grants a session, then replace that server. */
async function signedIn(remember=false){
 const f=await open(),server=vi.fn(async()=>Response.json({binding:'binding-'+f.data.user.id,expiresAt:Date.now()+(remember?long:short),key:[...new Uint8Array(32)]}));
 vi.stubGlobal('fetch',server);await startDeviceSession(f.vault,password,remember,new AbortController().signal);
 return {...f,server,saved:stored.get(record)!};
}

describe('a device unlocked without an online session',()=>{
 it.each([[false,day],[true,long]])('locks after the offline idle time (remembered: %s)',async(remember,idle)=>{
  online=false;const {vault}=await open();await matchPreparedSession(vault,remember);const lock=watch(vault);
  await vi.advanceTimersByTimeAsync(idle-1);expect(lock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);expect(lock).toHaveBeenCalledTimes(1);await vault.lock();
 });

 it('stays open for someone using it, and ignores scripted or hidden input',async()=>{
  online=false;const {vault}=await open(),lock=watch(vault);
  for(const type of ['pointerdown','keydown','wheel','click','input']){await vi.advanceTimersByTimeAsync(day-1000);emit(type);}
  await vi.advanceTimersByTimeAsync(day-1);expect(lock).not.toHaveBeenCalled();
  emit('keydown',{isTrusted:false});page.hidden=true;emit('keydown');
  await vi.advanceTimersByTimeAsync(1);expect(lock).toHaveBeenCalledTimes(1);await vault.lock();
 });

 it.each(['pointerdown','visibilitychange'])('locks on %s after the device slept through its timer',async type=>{
  online=false;const {vault}=await open(),lock=watch(vault);
  vi.setSystemTime(Date.now()+day);emit(type);expect(lock).toHaveBeenCalledTimes(1);await vault.lock();
 });

 it('returns the same unsent scores, drafts and photo after it locks',async()=>{
  online=false;const {data,vault}=await open(),entry=data.entries[0],scope={eventId:entry.eventId,entryId:entry.id,keeperId:data.user.id,slot:'A' as const,end:1,source:'digital' as const,keeperName:data.user.name,actorId:data.user.id};
  const initial:ScoreEnd={...scope,id:'',revision:0,lastOperationId:'',marks:[],orderKnown:true,outOfOrder:false,clientAt:'',receivedAt:''};
  const mark=(symbol:string)=>vault.capture({...scope,siteId:data.siteId,generation:1,deviceId:'device',grantId:'grant'},initial,score=>({...score,marks:[...score.marks,{id:symbol,symbol}]}));
  await mark('10');await vault.saveDraft('coaching-note:one',{text:'Private note'});await vault.saveAttachmentDraft('photo',{id:'photo'},new Uint8Array([1,2,3]));
  let locked:Promise<void>|undefined;
  // A mark accepted just before the lock is still written.
  stops.push(watchDeviceSession(vault,()=>{last=mark('9');locked=vault.lock();})!);let last:Promise<ScoreEnd>|undefined;
  await vi.advanceTimersByTimeAsync(day);await last;await locked;
  const again=await Vault.unlock(data.user.email,password);
  expect(again.state.outbox.map(item=>item.operation.marks.map(item=>item.symbol))).toEqual([['10'],['10','9']]);
  expect(Object.values(again.state.records)[0].score.marks.map(item=>item.symbol)).toEqual(['10','9']);
  expect(again.readDraft('coaching-note:one')).toEqual({text:'Private note'});expect(await again.readDraftAttachment('photo')).toEqual(new Uint8Array([1,2,3]));await again.lock();
 });

 it('locks when another tab signs in to a different account, not to this one',async()=>{
  const other=await signedIn(),mine=await signedIn();
  // The same account opened again here, with no session of its own.
  await mine.vault.lock();online=false;const vault=await Vault.unlock(mine.data.user.email,password),lock=watch(vault);
  emit('storage',{key:'something-else',newValue:other.saved});emit('storage',{key:record,newValue:null});emit('storage',{key:null,newValue:null});emit('storage',{key:record,newValue:mine.saved});
  await new Promise(resolve=>setImmediate(resolve));await vi.waitFor(()=>crypto.subtle.digest('SHA-256',new Uint8Array(1)));expect(lock).not.toHaveBeenCalled();
  emit('storage',{key:record,newValue:other.saved});await vi.waitFor(()=>expect(lock).toHaveBeenCalledTimes(1));
  await vault.lock();await other.vault.lock();
 });
});

describe('a device with an online session',()=>{
 it('locks when idle offline and keeps the session another tab may be using',async()=>{
  const {vault,server,saved}=await signedIn(),lock=watch(vault);server.mockClear();online=false;
  await vi.advanceTimersByTimeAsync(day-1);expect(lock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);expect(lock).toHaveBeenCalledTimes(1);
  expect(server).not.toHaveBeenCalled();expect(stored.get(record)).toBe(saved);await vault.lock();
 });

 it('lets the server decide while it can be reached',async()=>{
  const {vault}=await signedIn();let status=200;
  vi.stubGlobal('fetch',vi.fn(async()=>status===200?Response.json({expiresAt:Date.now()+short}):Response.json({error:'Sign in again.'},{status})));
  const lock=watch(vault);
  await vi.advanceTimersByTimeAsync(short*3);expect(lock).not.toHaveBeenCalled();
  status=401;await vi.advanceTimersByTimeAsync(short+1000);expect(lock).toHaveBeenCalledTimes(1);await vault.lock();
 });

 it('locks when idle behind a connection that only looks online',async()=>{
  const {vault}=await signedIn();vi.stubGlobal('fetch',vi.fn(async()=>{throw new TypeError('Synthetic network failure');}));
  const lock=watch(vault);
  await vi.advanceTimersByTimeAsync(day-1000);expect(lock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);expect(lock).toHaveBeenCalledTimes(1);await vault.lock();
 });
});
