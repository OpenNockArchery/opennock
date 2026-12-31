import {afterEach,describe,expect,it,vi} from 'vitest';
import {createPractice,changeEnd,practiceLifetime} from '../src/domain/quick-practice';
import {beginPractice,deliverPractices,editPractice,loadPractice,localPractice,localPractices,prunePractices} from '../src/client/quick-practice';
import type {LocalState,Vault} from '../src/client/persistence';

afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
async function device(){
 const scope={actor:'scorer',siteId:'site',generation:1};
 const state={bootstrap:{siteId:scope.siteId,generation:scope.generation,user:{id:scope.actor}},drafts:{other:'keep'},outbox:[],records:{}} as unknown as LocalState;
 const vault={state,async mutate(change:(next:LocalState)=>unknown){
  const next=structuredClone(state),value=change(next);Object.assign(state,next);return value;
 }} as unknown as Vault;
 const practice=createPractice(['Robin'],{distance:null,unit:'m',ends:1,perEnd:3}),id=practice.id;
 await beginPractice(vault,practice);
 const score=()=>editPractice(vault,id,d=>{d.practice.changes.push(changeEnd(d.practice,d.code,1,{value:'7'}));d.dirty=true;});
 const local=()=>localPractice(state,id)!;
 const response=()=>({id,...scope,head:local().practice.changes.at(-1)?.id??null,count:local().practice.changes.length,finished:false,expires:practice.created+practiceLifetime});
 const sync=()=>deliverPractices(vault,new AbortController().signal);
 return {state,vault,practice,id,score,local,response,sync};
}
describe('private practice delivery',()=>{
 it('retries the same payload on lost or misdirected receipts and never creates official operations',async()=>{
  const {score,local,response,sync,state}=await device();await score();
  const sent:string[]=[];
  let reply:unknown;
  vi.stubGlobal('fetch',async(path:string,options:RequestInit)=>{
   expect(path).toBe('/api/quick-practice');sent.push(String(options.body));
   if(!reply)throw Error('lost response');
   return Response.json(reply);
  });
  await expect(sync()).rejects.toBeDefined();
  for(const change of [{generation:2},{actor:'other'},{siteId:'other'},{id:crypto.randomUUID()},{head:null},{count:0},{finished:true},{expires:response().expires+1}]){
   reply={...response(),...change};await expect(sync()).rejects.toThrow();expect(local().dirty).toBe(true);
  }
  reply=response();await sync();expect(local().dirty).toBe(false);expect(new Set(sent).size).toBe(1);
  expect(state.outbox).toEqual([]);expect(state.records).toEqual({});
 });
 it('holds a self-scored finish until the server also confirms the selected personal card',async()=>{
  const {vault,id,score,local,response,sync}=await device();
  await score();await editPractice(vault,id,d=>{d.practice.guests[0].self=true;d.practice.finished=true;});
  const receipt={...response(),finished:true};
  for(const reply of [receipt,{...receipt,ownCode:'wrong'}]){
   vi.stubGlobal('fetch',async()=>Response.json(reply));
   await expect(sync()).rejects.toThrow('pending');expect(local().dirty).toBe(true);
  }
  vi.stubGlobal('fetch',async()=>Response.json({...receipt,ownCode:local().practice.guests[0].code}));
  await sync();expect(local().dirty).toBe(false);
 });
 it('keeps the device copy and says so when there is no room online',async()=>{
  const {vault,id,score,local,response,sync}=await device();await score();const before=structuredClone(local().practice);
  const send=vi.fn(async()=>Response.json({error:'full'},{status:413}));vi.stubGlobal('fetch',send);
  await sync();expect(local()).toMatchObject({dirty:true,problem:'full'});expect(local().practice).toEqual(before);
  await editPractice(vault,id,d=>{d.practice.finished=true;});await sync();expect(send).toHaveBeenCalledTimes(1);expect(local().practice.finished).toBe(true);
  await editPractice(vault,id,d=>{delete d.problem;});vi.stubGlobal('fetch',async()=>Response.json({...response(),finished:true}));
  await sync();expect(local()).toMatchObject({dirty:false});
 });
 it('keeps an arrow entered during delivery pending, including when a delayed read arrives',async()=>{
  const {vault,id,score,local,response,sync}=await device();await score();
  const old=structuredClone(local().practice),first=response();
  vi.stubGlobal('fetch',async()=>{await score();return Response.json(first);});
  await sync();expect(local().dirty).toBe(true);expect(local().practice.changes).toHaveLength(2);
  vi.stubGlobal('fetch',async()=>Response.json(response()));
  await sync();expect(local().dirty).toBe(false);
  vi.stubGlobal('fetch',async()=>Response.json({practice:old,expires:first.expires,version:1,links:{}}));
  await loadPractice(vault,id);
  expect(local().practice.changes).toHaveLength(2);
 });
 it('does not send drafts from another account, site or restore generation',async()=>{
  const {state,sync}=await device();
  const request=vi.fn();vi.stubGlobal('fetch',request);
  const original=structuredClone(state.bootstrap);
  for(const change of [{user:{...original.user,id:'other'}},{generation:2},{siteId:'other'}]){
   state.bootstrap={...original,...change};
   expect(localPractices(state)).toEqual([]);await sync();
  }
  expect(request).not.toHaveBeenCalled();
 });
 it('hides and prunes expired device copies offline without removing other drafts',async()=>{
  vi.useFakeTimers({toFake:['Date']});
  const {practice,state,vault,sync}=await device();
  const request=vi.fn();vi.stubGlobal('fetch',request);
  vi.setSystemTime(practice.created+practiceLifetime);
  expect(localPractices(state)).toEqual([]);await sync();await prunePractices(vault);
  expect(request).not.toHaveBeenCalled();expect(state.drafts).toEqual({other:'keep'});
 });
});
