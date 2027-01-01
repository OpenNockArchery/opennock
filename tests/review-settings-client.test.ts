import 'fake-indexeddb/auto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {setRequestIdentity} from '../src/client/api';
import {Vault} from '../src/client/persistence';
import {applyReview,deliverReviewSettings,editReview,reviewSettingsKey,reviewView,savedReviewSettings,type ReviewDraft} from '../src/client/review-settings';
import {defaultAnalysisMetrics,type AnalysisMetrics,type AnalysisMetricsV2} from '../src/domain/analysis';
import type {ReviewSettings,ReviewSettingsCommand} from '../src/domain/review-settings';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap} from '../src/domain/types';

vi.setConfig({testTimeout:30_000});
afterEach(()=>{vi.unstubAllGlobals();setRequestIdentity(null);});
const signal=()=>new AbortController().signal,password='synthetic-device-password';
/** A small account server. Devices share it and refresh from it. */
function account(){
 const id=crypto.randomUUID(),sample=createSampleData(id),event=sample.events[0],entry=sample.entries[0];
 const preset=sample.presets.find(p=>p.id===event.presetId&&p.version===event.presetVersion)!,scope={eventId:event.id,roundId:event.id,entryId:entry.id};
 const base={...sample,siteId:'site-'+id,generation:1,revision:1,user:{id,email:id+'@example.test',name:'Synthetic Coach',roles:['coach']},scores:[],
  rounds:[{id:event.id,eventId:event.id,name:'Round 1',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',policyDeclarations:[]}]} as unknown as Bootstrap;
 const server={revision:1,generation:1,record:undefined as ReviewSettings|undefined,seen:new Map<string,number>(),posts:[] as ReviewSettingsCommand[],refuse:0,loseReply:false};
 const store=(command:ReviewSettingsCommand)=>{
  const revision=(server.record?.revision??0)+1;server.revision++;server.seen.set(command.commandId,revision);
  server.record={...scope,id:'record',authorId:id,authorName:'Synthetic Coach',createdAt:'',updatedAt:'',revision,commandId:command.commandId,metrics:command.metrics,history:[]};
 };
 vi.stubGlobal('fetch',async(_path:string,options:RequestInit)=>{
  const command=JSON.parse(String(options.body)) as ReviewSettingsCommand;server.posts.push(command);
  const reply=(status:number,body:object)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
  if(server.refuse)return reply(server.refuse,{error:'Refused'});
  if(!server.seen.has(command.commandId)){
   if(command.generation!==server.generation||command.expectedVersion!==(server.record?.revision??0))return reply(409,{error:'Changed'});
   store(command);
  }
  if(server.loseReply){server.loseReply=false;throw TypeError('Synthetic lost reply');}
  return reply(200,{commandId:command.commandId,revision:server.seen.get(command.commandId)});
 });
 const data=():Bootstrap=>structuredClone({...base,generation:server.generation,revision:server.revision,reviewSettings:server.record?[server.record]:[]});
 const low=(value:number):AnalysisMetricsV2=>({...defaultAnalysisMetrics(preset),lowShotThreshold:value});
 /** Another device saves without this one knowing. */
 const elsewhere=(value:number)=>store({commandId:crypto.randomUUID(),metrics:low(value)} as ReviewSettingsCommand);
 return {id,base,scope,preset,server,data,low,elsewhere,email:base.user.email};
}
type Account=ReturnType<typeof account>;
/** The exact calls the round review makes, on an ordinary object vault or a real one. */
function device(f:Account,vault:Pick<Vault,'state'|'mutate'>&{refresh(data:Bootstrap):Promise<void>}){
 const key=()=>reviewSettingsKey(vault.state.bootstrap,f.scope);
 const draft=()=>vault.state.drafts?.[key()] as ReviewDraft|undefined;
 const view=()=>reviewView(draft(),savedReviewSettings(vault.state.bootstrap,f.scope),f.preset);
 const change=(make:(local:ReviewDraft|undefined)=>ReviewDraft)=>vault.mutate(state=>{(state.drafts??={})[key()]=make(state.drafts[key()] as ReviewDraft|undefined);});
 const use=(metrics:AnalysisMetrics,chosen=false,shown=view())=>change(local=>applyReview(vault.state.bootstrap,f.scope,f.preset,local,metrics,shown,chosen));
 const type=(metrics:AnalysisMetricsV2)=>change(local=>editReview(local,savedReviewSettings(vault.state.bootstrap,f.scope),f.preset,{draft:metrics}));
 const refresh=()=>vault.refresh(f.data());
 const sync=async()=>{if(await deliverReviewSettings(vault,signal(),refresh))await refresh();};
 return {vault,key,draft,view,use,type,refresh,sync,now:()=>view().applied.lowShotThreshold,offered:()=>view().choices.map(c=>[c.from,c.metrics.lowShotThreshold])};
}
function memory(f:Account,drafts:Record<string,unknown>={}){
 const state={bootstrap:f.data(),records:{},outbox:[],drafts,selection:{},metrics:{}} as unknown as Vault['state'];
 return device(f,{state,async mutate<T>(work:(state:Vault['state'])=>T){return work(state);},async refresh(data:Bootstrap){state.bootstrap=data;}} as Parameters<typeof device>[1]);
}

describe('round review settings on several devices',()=>{
 it('works at once offline, saves once later and appears on the other device by itself',async()=>{
  const f=account(),phone=memory(f),laptop=memory(f);
  await phone.use(f.low(3));await phone.use(f.low(4));
  expect(phone.now()).toBe(4);expect(f.server.posts).toEqual([]);
  await phone.sync();
  expect(f.server.posts.map(p=>[p.expectedVersion,p.metrics.lowShotThreshold])).toEqual([[0,4]]);
  expect(phone.draft()).toMatchObject({saved:1});expect(phone.draft()?.unsent).toBeUndefined();
  await phone.sync();expect(f.server.posts).toHaveLength(1);
  await laptop.refresh();expect(laptop.now()).toBe(4);expect(laptop.offered()).toEqual([]);
  await laptop.use(f.low(6));await laptop.sync();await phone.refresh();
  expect(phone.now()).toBe(6);expect(phone.offered()).toEqual([]);expect(phone.view().form.lowShotThreshold).toBe(6);
 });

 it('offers both choices when another device saved different settings, and keeps the one picked',async()=>{
  for(const pick of ['device','account'] as const){
   const f=account(),phone=memory(f);
   await phone.use(f.low(4));f.elsewhere(7);await phone.sync();
   expect(f.server.record!.metrics.lowShotThreshold).toBe(7);
   expect(phone.now()).toBe(4);expect(phone.offered()).toEqual([['account',7]]);
   const sent=f.server.posts.length;await phone.sync();expect(f.server.posts).toHaveLength(sent);
   await phone.use(f.low(pick==='device'?4:7),true);
   expect(phone.offered()).toEqual([]);await phone.sync();
   expect(f.server.record).toMatchObject({revision:pick==='device'?2:1,metrics:{lowShotThreshold:pick==='device'?4:7}});
   expect(phone.now()).toBe(pick==='device'?4:7);
  }
 });

 it('asks nothing when both devices chose the same settings',async()=>{
  const f=account(),phone=memory(f);
  await phone.use(f.low(4));f.elsewhere(4);await phone.sync();
  expect(phone.offered()).toEqual([]);expect(phone.draft()).toMatchObject({saved:1});expect(phone.draft()?.unsent).toBeUndefined();
 });

 it('closes the question by itself once both have the same settings',async()=>{
  const f=account(),phone=memory(f);
  await phone.use(f.low(4));f.elsewhere(7);await phone.sync();expect(phone.offered()).toHaveLength(1);
  f.elsewhere(4);await phone.refresh();expect(phone.offered()).toEqual([]);
 });

 it('acts on the choice that was on screen, even if a newer one has just arrived',async()=>{
  const f=account(),phone=memory(f);
  await phone.use(f.low(4));f.elsewhere(7);await phone.sync();
  const shown=phone.view(),{bootstrap}=phone.vault.state;f.elsewhere(8);await phone.refresh();
  expect(bootstrap).not.toBe(phone.vault.state.bootstrap);
  await phone.use(f.low(4),true,shown);await phone.sync();
  expect(f.server.record!.metrics.lowShotThreshold).toBe(8);expect(phone.offered()).toEqual([['account',8]]);
 });

 it('asks again if the account changed while the person was choosing',async()=>{
  const f=account(),phone=memory(f);
  await phone.use(f.low(4));f.elsewhere(7);await phone.sync();
  f.elsewhere(8);await phone.use(f.low(4),true);await phone.sync();
  expect(f.server.record!.metrics.lowShotThreshold).toBe(8);expect(phone.offered()).toEqual([['account',8]]);
 });

 it('does not mistake a save whose reply was lost for another device',async()=>{
  const f=account(),phone=memory(f);
  await phone.use(f.low(4));f.server.loseReply=true;
  await expect(phone.sync()).rejects.toThrow('Can’t reach the server');
  // Changed again before the retry. The first save did arrive.
  await phone.use(f.low(5));await phone.sync();
  expect(phone.offered()).toEqual([]);expect(phone.now()).toBe(5);
  expect(f.server.record).toMatchObject({revision:2,metrics:{lowShotThreshold:5}});
  await phone.use(f.low(6));f.server.loseReply=true;
  await expect(phone.sync()).rejects.toThrow();await phone.sync();
  expect(f.server.record!.revision).toBe(3);expect(phone.draft()?.unsent).toBeUndefined();
 });

 it('treats settings typed before a newer save arrived as a choice, not a replacement',async()=>{
  const f=account(),phone=memory(f);
  await phone.type(f.low(4));f.elsewhere(7);await phone.refresh();
  expect(phone.now()).toBe(7);expect(phone.view().form.lowShotThreshold).toBe(4);
  await phone.use(phone.view().form);await phone.sync();
  expect(f.server.record!.metrics.lowShotThreshold).toBe(7);expect(phone.offered()).toEqual([['account',7]]);
 });

 it('keeps older device-only settings, never sends them alone and saves them when applied',async()=>{
  const f=account(),old={schema:1,applied:f.low(2),draft:f.low(2),source:'B',order:'entered'},key=reviewSettingsKey(f.base,f.scope);
  const phone=memory(f,{[key]:structuredClone(old)});
  await phone.sync();expect(f.server.posts).toEqual([]);expect(phone.now()).toBe(2);
  f.elsewhere(7);await phone.refresh();
  expect(phone.now()).toBe(2);expect(phone.offered()).toEqual([['account',7]]);await phone.sync();expect(f.server.posts).toEqual([]);
  await phone.use(f.low(2));await phone.sync();
  expect(f.server.record).toMatchObject({revision:2,metrics:{lowShotThreshold:2}});expect(phone.draft()).toMatchObject({source:'B',order:'entered'});
  // A device that only picked an arrow order has nothing to choose between.
  const plain=memory(f,{[key]:{...old,applied:defaultAnalysisMetrics(f.preset),draft:defaultAnalysisMetrics(f.preset)}});
  expect(plain.now()).toBe(2);expect(plain.offered()).toEqual([]);
 });

 it('stops sending when access ends and says the settings are only here',async()=>{
  const f=account(),phone=memory(f);
  await phone.use(f.low(4));f.server.refuse=403;await phone.sync();await phone.sync();
  expect(f.server.posts).toHaveLength(1);expect(phone.now()).toBe(4);expect(phone.view().onlyHere).toBe(true);
  f.server.refuse=0;await phone.use(f.low(4));await phone.sync();
  expect(f.server.record!.metrics.lowShotThreshold).toBe(4);expect(phone.view().onlyHere).toBe(false);
 });
});

describe('unsent round review settings in the encrypted vault',()=>{
 const open=async(f:Account)=>device(f,await Vault.unlock(f.email,password,f.data()));
 it('survive signing out and are sent at the next sign-in',async()=>{
  const f=account(),first=await open(f);await first.use(f.low(4));await (first.vault as Vault).lock();
  const again=await open(f);expect(again.now()).toBe(4);await again.sync();
  expect(f.server.record!.metrics.lowShotThreshold).toBe(4);await (again.vault as Vault).lock();
 });

 it('do not hold up a restored site, are not sent to it and stay in view',async()=>{
  const f=account(),phone=await open(f);await phone.use(f.low(4));
  f.elsewhere(7);f.server.generation=2;await phone.refresh();
  await phone.sync();expect(f.server.posts).toEqual([]);
  expect(phone.now()).toBe(4);expect(phone.offered()).toEqual([['account',7]]);
  await phone.use(f.low(4),true);await phone.sync();
  expect(f.server.posts.map(p=>p.generation)).toEqual([2]);expect(f.server.record!.metrics.lowShotThreshold).toBe(4);
  await (phone.vault as Vault).lock();
 });

 it('stay on the device unsent when the restored site no longer has the round',async()=>{
  const f=account(),phone=await open(f),before=phone.key();await phone.use(f.low(4));
  f.server.generation=2;f.server.revision++;await phone.vault.refresh({...f.data(),entries:[]});await phone.sync();
  expect(f.server.posts).toEqual([]);expect((phone.vault as Vault).readDraft(before)).toMatchObject({unsent:{status:'pending'}});
  await (phone.vault as Vault).lock();
 });

 it('are dropped by a restore only when the account already had them',async()=>{
  const f=account(),phone=await open(f);await phone.use(f.low(4));await phone.sync();
  f.server.generation=2;f.server.record={...f.server.record!,metrics:f.low(3)};f.server.revision++;await phone.refresh();
  expect(phone.now()).toBe(3);expect(phone.offered()).toEqual([]);await (phone.vault as Vault).lock();
 });

 it('come back after a password change without stopping recovery or hiding a newer choice',async()=>{
  const next='synthetic-new-password';
  for(const here of ['nothing','saved','unsent','same'] as const){
   const f=account(),first=await open(f);await first.use(f.low(4));await (first.vault as Vault).lock();
   const vault=await Vault.startBeside(next,f.data()),phone=device(f,vault);
   if(here==='saved'){f.elsewhere(7);await phone.refresh();await phone.type(phone.view().form);}
   if(here==='unsent')await phone.use(f.low(6));
   if(here==='same')await phone.use(f.low(4));
   expect(await vault.recoverLockedWork(password),here).toBe(1);
   expect(phone.now(),here).toBe(here==='unsent'?6:4);
   expect(phone.offered(),here).toEqual(here==='unsent'?[['earlier',4]]:[]);
   await phone.sync();
   if(here==='saved'){expect(phone.offered()).toEqual([['account',7]]);expect(f.server.record!.metrics.lowShotThreshold).toBe(7);}
   if(here==='unsent'){
    expect(f.server.record!.metrics.lowShotThreshold).toBe(6);expect(phone.offered()).toEqual([['earlier',4]]);
    await phone.use(f.low(4),true);await phone.sync();
   }
   if(here!=='saved')expect(f.server.record!.metrics.lowShotThreshold,here).toBe(4);
   if(here!=='saved')expect(phone.offered(),here).toEqual([]);
   await vault.lock();
  }
 });

 it('bring back edits that were never applied after a password change',async()=>{
  for(const here of ['order','typed','applied'] as const){
   const f=account(),first=await open(f);await first.type(f.low(4));await (first.vault as Vault).lock();
   const vault=await Vault.startBeside('synthetic-new-password',f.data()),phone=device(f,vault);
   // Changing the arrow order alone already writes a draft for this round.
   if(here==='order')await vault.mutate(state=>{(state.drafts??={})[phone.key()]=editReview(undefined,undefined,f.preset,{order:'entered'});});
   if(here==='typed')await phone.type(f.low(7));
   if(here==='applied')await phone.use(f.low(7));
   expect(await vault.recoverLockedWork(password),here).toBe(1);
   expect(phone.view().form.lowShotThreshold,here).toBe(here==='typed'?7:4);
   expect(phone.offered(),here).toEqual(here==='typed'?[['earlier',4]]:[]);
   expect(phone.now(),here).toBe(here==='applied'?7:defaultAnalysisMetrics(f.preset).lowShotThreshold);
   if(here==='order')expect(phone.draft()?.order).toBe('entered');
   await phone.sync();expect(f.server.posts.map(p=>p.metrics.lowShotThreshold),here).toEqual(here==='applied'?[7]:[]);
   await vault.lock();
  }
 });

 it('keep an offline return to the defaults as a choice after a restore',async()=>{
  const f=account(),defaults=defaultAnalysisMetrics(f.preset),phone=await open(f);
  await phone.use(f.low(4));await phone.sync();
  await phone.use(defaults);f.server.generation=2;f.server.revision++;await phone.refresh();await phone.sync();
  expect(phone.now()).toBe(defaults.lowShotThreshold);expect(phone.offered()).toEqual([['account',4]]);
  // A second restore before the person answers changes nothing.
  f.server.generation=3;f.server.revision++;await phone.refresh();expect(phone.offered()).toEqual([['account',4]]);
  await phone.use(defaults,true);await phone.sync();
  expect(f.server.record!.metrics.lowShotThreshold).toBe(defaults.lowShotThreshold);expect(phone.offered()).toEqual([]);
  expect(phone.draft()?.kept).toBeUndefined();await (phone.vault as Vault).lock();
 });

 it('keep typed edits through a restore and ask before they replace the restored settings',async()=>{
  const f=account(),phone=await open(f);await phone.use(f.low(4));await phone.sync();await phone.type(f.low(5));
  f.server.generation=2;f.server.record={...f.server.record!,metrics:f.low(3)};f.server.revision++;await phone.refresh();
  expect(phone.now()).toBe(3);expect(phone.view().form.lowShotThreshold).toBe(5);expect(phone.offered()).toEqual([]);
  await phone.use(phone.view().form);await phone.sync();
  expect(f.server.record!.metrics.lowShotThreshold).toBe(3);expect(phone.offered()).toEqual([['account',3]]);
  await (phone.vault as Vault).lock();
 });
});
