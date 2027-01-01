import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it,vi} from 'vitest';
import {CoachingDraft,coachingDraftKey,openCoachingDraft,type CoachingCommandDraft} from '../src/client/coaching-drafts';
import {ApiFailure} from '../src/client/api';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap} from '../src/domain/types';

interface Draft extends CoachingCommandDraft {text:string;expectedVersion:number;previousId:string|null}
const fresh=():Draft=>({commandId:crypto.randomUUID(),text:'',expectedVersion:2,previousId:'original-head'});
async function fixture(){const userId=crypto.randomUUID(),data:Bootstrap={...createSampleData(userId),siteId:'site-'+userId,generation:4,revision:20,user:{id:userId,email:userId+'@example.test',name:'Private coach',roles:['coach']}},password='Synthetic-local-password';return {data,password,vault:await Vault.unlock(data.user.email,password,data)};}

describe('encrypted scoped coaching command drafts',()=>{
 it('refreshes only untouched defaults and never overwrites saved, saving or failed draft edits',async()=>{
  const f=await fixture(),key='audience-defaults',controller=new CoachingDraft<Draft>(f.vault,key,fresh),updated=()=>({...fresh(),expectedVersion:3});
  expect(controller.resetUnedited(updated)).toBe(true);expect(controller.snapshot().value.expectedVersion).toBe(3);expect(f.vault.readDraft(key)).toBeUndefined();
  const saving=controller.edit({text:'Retain this actual draft'});
  expect(controller.snapshot().saving).toBe(true);expect(controller.resetUnedited(()=>({...fresh(),expectedVersion:4}))).toBe(false);
  await saving;expect(controller.resetUnedited(()=>({...fresh(),expectedVersion:4}))).toBe(false);expect(controller.snapshot().value).toMatchObject({text:'Retain this actual draft',expectedVersion:3});
  const failed=new CoachingDraft<Draft>(f.vault,'audience-failed-write',fresh);vi.spyOn(f.vault,'saveDraft').mockRejectedValueOnce(new Error('Synthetic quota failure'));
  await expect(failed.edit({text:'Uncommitted text still needs recovery'})).rejects.toThrow('quota');expect(failed.snapshot().saved).toBe(false);expect(failed.resetUnedited(updated)).toBe(false);expect(failed.snapshot().value.text).toBe('Uncommitted text still needs recovery');
  await f.vault.lock();
 });
 const text=(value:Draft)=>({commandId:value.commandId,text:value.text}),gate=()=>{let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});return {wait,release,done:false};};
 it('reopens the same form with its latest typing while a save runs, fails or has finished',async()=>{
  const f=await fixture(),key='reopened-form',open=()=>openCoachingDraft<Draft>(f.vault,key,fresh),first=open();await first.edit({text:'18'});
  const save=f.vault.saveDraft.bind(f.vault);let held=gate(),fail=false;vi.spyOn(f.vault,'saveDraft').mockImplementation(async(...args)=>{await held.wait;if(fail)throw new Error('Device storage is full.');return save(...args);});
  const slow=first.edit({text:'30'});expect(open().snapshot()).toMatchObject({value:{text:'30'},saving:true});
  held.release();await slow;expect(open().snapshot()).toMatchObject({value:{text:'30'},saving:false,saved:true,error:''});
  held=gate();fail=true;const refused=expect(first.edit({text:'50'})).rejects.toThrow('full');held.release();await refused;
  expect(open().snapshot()).toMatchObject({value:{text:'50'},saving:false,saved:false,error:'Device storage is full.'});expect(f.vault.readDraft<Draft>(key)?.text).toBe('30');
  held=gate();fail=false;const older=first.edit({text:'60'}),newer=open().edit({text:'70'});held.release();await Promise.all([older,newer]);
  expect(open().snapshot()).toMatchObject({value:{text:'70'},saved:true});expect(f.vault.readDraft<Draft>(key)?.text).toBe('70');vi.restoreAllMocks();await f.vault.lock();
 });
 it('takes new defaults when an untouched form is reopened, and keeps separate forms and accounts apart',async()=>{
  const f=await fixture(),other=await fixture(),key='untouched';openCoachingDraft<Draft>(f.vault,key,fresh);
  expect(openCoachingDraft<Draft>(f.vault,key,()=>({...fresh(),expectedVersion:3})).snapshot().value.expectedVersion).toBe(3);
  await openCoachingDraft<Draft>(f.vault,key,fresh).edit({text:'mine'});
  expect(openCoachingDraft<Draft>(f.vault,key,()=>({...fresh(),expectedVersion:4})).snapshot().value).toMatchObject({text:'mine',expectedVersion:2});
  expect(openCoachingDraft<Draft>(f.vault,'another',fresh).snapshot().value.text).toBe('');expect(openCoachingDraft<Draft>(other.vault,key,fresh).snapshot().value.text).toBe('');
  await f.vault.lock();await other.vault.lock();
 });
 for(const answer of ['receipt','refusal'] as const)it(`leaves a newer command alone when a late ${answer} for an earlier one arrives`,async()=>{
  const f=await fixture(),key='late-'+answer,open=()=>openCoachingDraft<Draft>(f.vault,key,fresh),held=gate(),started=gate();await open().edit({text:'one'});
  const late=open().send(text,async()=>{started.release();await held.wait;if(answer==='refusal')throw new ApiFailure('Changed meanwhile.',409);},fresh);await started.wait;
  await open().send(text,async()=>{},fresh);await open().edit({text:'two'});
  await expect(open().send(text,async()=>{throw new Error('No response');},fresh)).rejects.toThrow('No response');const newer=f.vault.readDraft<Draft>(key);
  held.release();if(answer==='refusal')await expect(late).rejects.toThrow('Changed');else await late;
  expect(newer?.submitted?.text).toBe('two');expect(f.vault.readDraft<Draft>(key)).toEqual(newer);expect(open().snapshot().value).toEqual(newer);await f.vault.lock();
 });
 it('does not bring back a confirmed command when an earlier attempt is refused late',async()=>{
  const f=await fixture(),key='refused-after-confirmation',open=()=>openCoachingDraft<Draft>(f.vault,key,fresh),held=gate(),started=gate();await open().edit({text:'one'});
  const late=open().send(text,async()=>{started.release();await held.wait;throw new ApiFailure('Changed meanwhile.',409);},fresh);await started.wait;await open().send(text,async()=>{},fresh);
  held.release();await expect(late).rejects.toThrow('Changed');expect(f.vault.readDraft(key)).toBeUndefined();expect(open().snapshot()).toMatchObject({value:{text:''},saved:false,error:''});expect(open().snapshot().value.submitted).toBeUndefined();await f.vault.lock();
 });
 it('sends one payload under one command when the same saved draft is open twice',async()=>{
  const f=await fixture(),key='open-twice';await openCoachingDraft<Draft>(f.vault,key,fresh).edit({text:'one'});
  const first=openCoachingDraft<Draft>(f.vault,key,fresh),second=openCoachingDraft<Draft>(f.vault,key,fresh),sent:Record<string,unknown>[]=[],lost=async(request:Record<string,unknown>)=>{sent.push(request);throw new Error('No response');};
  await expect(first.send(value=>({...text(value),base:1}),lost,fresh)).rejects.toThrow('No response');await expect(second.send(value=>({...text(value),base:2}),lost,fresh)).rejects.toThrow('No response');
  expect(sent).toHaveLength(2);expect(sent[1]).toEqual(sent[0]);expect(()=>second.edit({text:'two'})).toThrow('Finish saving your last change');await f.vault.lock();
 });
 it('keeps a confirmed command locked until it is cleared, then shows every open form an empty draft',async()=>{
  const f=await fixture(),key='reopened-while-clearing',open=()=>openCoachingDraft<Draft>(f.vault,key,fresh),first=open(),held=gate(),started=gate(),save=f.vault.saveDraft.bind(f.vault),seen=vi.fn();await first.edit({text:'one'});
  vi.spyOn(f.vault,'saveDraft').mockImplementation(async(...args)=>{if(args[1]===undefined){started.release();await held.wait;}return save(...args);});
  const sent=first.send(text,async()=>{},fresh);await started.wait;const reopened=open();reopened.subscribe(seen);
  expect(reopened.snapshot().value.submitted?.text).toBe('one');expect(()=>reopened.edit({text:'typed too early'})).toThrow('Finish saving your last change');
  held.release();await sent;expect(seen).toHaveBeenCalled();expect(reopened.snapshot()).toMatchObject({saving:false,saved:false,error:'',value:{text:''}});
  expect(reopened.snapshot().value.submitted).toBeUndefined();expect(f.vault.readDraft(key)).toBeUndefined();
  await reopened.edit({text:'two'});expect(f.vault.readDraft<Draft>(key)?.text).toBe('two');vi.restoreAllMocks();await f.vault.lock();
 });
 for(const outcome of ['clears','fails to clear'] as const)it(`joins a retry pressed while the confirmed command ${outcome}`,async()=>{
  const f=await fixture(),key='retry-while-'+outcome,open=()=>openCoachingDraft<Draft>(f.vault,key,fresh),held=gate(),started=gate(),save=f.vault.saveDraft.bind(f.vault),retried=vi.fn(async()=>{throw new Error('No response');});await open().edit({text:'one'});const {commandId}=open().snapshot().value;
  vi.spyOn(f.vault,'saveDraft').mockImplementation(async(...args)=>{if(args[1]===undefined&&!held.done){started.release();await held.wait;held.done=true;if(outcome!=='clears')throw new Error('Device storage is full.');}return save(...args);});
  const sent=open().send(text,async()=>'received',fresh);await started.wait;const retry=open().send<string>(text,retried,fresh),both=Promise.allSettled([sent,retry]);held.release();
  const results=(await both).map(result=>result.status==='fulfilled'?result.value:result.reason.message);expect(retried).not.toHaveBeenCalled();
  if(outcome==='clears'){expect(results).toEqual(['received','received']);expect(f.vault.readDraft(key)).toBeUndefined();expect(open().snapshot()).toMatchObject({value:{text:''},saving:false,saved:false,error:''});expect(open().snapshot().value.submitted).toBeUndefined();}
  else{
   expect(results).toEqual(['Device storage is full.','Device storage is full.']);expect(open().snapshot()).toMatchObject({value:{commandId,text:'one'},error:'Device storage is full.'});
   const again=vi.fn(async()=>'received');await open().send(text,again,fresh);expect(again).toHaveBeenCalledWith({commandId,text:'one'});expect(f.vault.readDraft(key)).toBeUndefined();expect(open().snapshot()).toMatchObject({value:{text:''},error:''});
  }
  vi.restoreAllMocks();await f.vault.lock();
 });
 it('replaces a stored draft for its own late reply, but never one being changed at that moment',async()=>{
  const f=await fixture(),key='late-reply',own=(stored:{id:string})=>stored.id==='first';await f.vault.saveDraft(key,{id:'first',text:'one'});
  expect(await f.vault.replaceDraft(key,own,{id:'first',text:'checked'})).toBe(true);expect(f.vault.readDraft(key)).toEqual({id:'first',text:'checked'});
  const typing=f.vault.saveDraft(key,{id:'second',text:'typed'}),late=f.vault.replaceDraft(key,own,{id:'first',text:'late'}),clear=f.vault.replaceDraft(key,own);
  await typing;expect(await late).toBe(false);expect(await clear).toBe(false);expect(f.vault.readDraft(key)).toEqual({id:'second',text:'typed'});
  expect(await f.vault.replaceDraft<{id:string}>(key,stored=>stored.id==='second')).toBe(true);expect(f.vault.readDraft(key)).toBeUndefined();expect(await f.vault.replaceDraft(key,()=>true,{id:'third'})).toBe(false);await f.vault.lock();
 });
 it('never reports a draft as saved when storage fails without a message, even over an earlier save',async()=>{
  const f=await fixture(),key='silent-failure',form=openCoachingDraft<Draft>(f.vault,key,fresh);await form.edit({text:'stored'});vi.spyOn(f.vault,'saveDraft').mockRejectedValueOnce(new DOMException('','QuotaExceededError'));
  await expect(form.edit({text:'not stored'})).rejects.toHaveProperty('name','QuotaExceededError');
  expect(openCoachingDraft<Draft>(f.vault,key,fresh).snapshot()).toMatchObject({saving:false,saved:false,error:'Couldn’t save on this device.',value:{text:'not stored'}});
  expect(f.vault.readDraft<Draft>(key)?.text).toBe('stored');vi.restoreAllMocks();await f.vault.lock();
 });
 it('keeps one sender through a received version change before the committed response arrives',async()=>{
  const f=await fixture(),key='audience-commit-before-response',controller=new CoachingDraft<Draft>(f.vault,key,fresh);await controller.edit({text:'Enable the reviewed audience'});
  let started!:()=>void,acknowledge!:(value:{version:number})=>void;
  const sent=new Promise<void>(resolve=>{started=resolve;}),response=new Promise<{version:number}>(resolve=>{acknowledge=resolve;});let submitted:Record<string,unknown>|undefined;
  const pending=controller.send(value=>({commandId:value.commandId,expectedVersion:value.expectedVersion,text:value.text}),async request=>{submitted=request;started();return response;},receipt=>({...fresh(),expectedVersion:receipt.version}));
  await sent;
  // Bootstrap has already seen this command's commit; its response remains held.
  expect(controller.resetUnedited(()=>({...fresh(),expectedVersion:3}))).toBe(false);expect(controller.snapshot().value.submitted).toEqual(submitted);expect(f.vault.readDraft<Draft>(key)?.submitted).toEqual(submitted);
  acknowledge({version:3});await pending;expect(controller.snapshot()).toMatchObject({saved:false,saving:false,error:'',value:{expectedVersion:3,text:''}});expect(controller.snapshot().value.submitted).toBeUndefined();expect(f.vault.readDraft(key)).toBeUndefined();
  expect(controller.resetUnedited(()=>({...fresh(),expectedVersion:4}))).toBe(true);expect(controller.snapshot().value.expectedVersion).toBe(4);await f.vault.lock();
 });
 it('retains exact goal, evidence and activity commands across navigation, newer data and an encrypted restart',async()=>{
  const f=await fixture(),requests=new Map<string,Record<string,unknown>>();
  for(const kind of ['goal','evidence','activity'] as const){
   const key=coachingDraftKey(f.data,kind,['person-or-event','goal-or-round','root']),controller=new CoachingDraft<Draft>(f.vault,key,fresh);
   await Promise.all(['first private value','second private value','final private value'].map(text=>controller.edit({text})));
   await expect(controller.send(value=>({commandId:value.commandId,text:value.text,expectedVersion:value.expectedVersion,previousId:value.previousId,expectedRevision:20}),async request=>{expect(f.vault.readDraft<Draft>(key)?.submitted).toEqual(request);requests.set(kind,structuredClone(request));throw new TypeError('Lost response after commit');},fresh)).rejects.toThrow('Lost response');
  }
  await f.vault.refresh({...f.data,revision:50});await f.vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password);
  for(const kind of ['goal','evidence','activity'] as const){
   const key=coachingDraftKey(f.data,kind,['person-or-event','goal-or-round','root']),controller=new CoachingDraft<Draft>(reopened,key,()=>({...fresh(),expectedVersion:9,previousId:'new-head'})),make=vi.fn(()=>({replacement:true}));
   expect(controller.snapshot().value).toMatchObject({text:'final private value',expectedVersion:2,previousId:'original-head',submitted:requests.get(kind)});
   await controller.send(make,async request=>{expect(request).toEqual(requests.get(kind));return {received:true};},fresh);expect(make).not.toHaveBeenCalled();expect(reopened.readDraft(key)).toBeUndefined();
   for(const otherKey of [coachingDraftKey({...f.data,generation:5},kind,['person-or-event','goal-or-round','root']),coachingDraftKey({...f.data,user:{...f.data.user,id:'another-adult'}},kind,['person-or-event','goal-or-round','root']),coachingDraftKey(f.data,kind,['another-person','goal-or-round','root']),coachingDraftKey(f.data,kind,['person-or-event','another-goal','root']),coachingDraftKey(f.data,kind,['person-or-event','goal-or-round','another-root'])])expect(reopened.readDraft(otherKey)).toBeUndefined();
  }
  await reopened.lock();
 });
 it('never transmits when the pending command cannot be saved durably',async()=>{
  const f=await fixture(),key=coachingDraftKey(f.data,'goal',['person','new']),controller=new CoachingDraft<Draft>(f.vault,key,fresh),send=vi.fn();await controller.edit({text:'Retained draft before storage failure'});
  vi.spyOn(f.vault,'saveDraft').mockRejectedValueOnce(new Error('Synthetic quota failure'));
  await expect(controller.send(value=>({id:value.commandId,text:value.text}),send,fresh)).rejects.toThrow('quota');expect(send).not.toHaveBeenCalled();expect(f.vault.readDraft<Draft>(key)?.submitted).toBeUndefined();expect(controller.snapshot().error).toContain('quota');await f.vault.lock();
 });
 it('retains a confirmed command when durable clearing fails and retries its original identity',async()=>{
  const f=await fixture(),key=coachingDraftKey(f.data,'evidence',['person','goal','root']),controller=new CoachingDraft<Draft>(f.vault,key,fresh);await controller.edit({text:'Private process declaration'});
  const original=f.vault.saveDraft.bind(f.vault),serverIds=new Set<string>(),send=vi.fn(async(request:Record<string,unknown>)=>{serverIds.add(String(request.id));return {id:request.id};});
  const intercepted=vi.spyOn(f.vault,'saveDraft').mockImplementation(async(key,value)=>{if(value===undefined)throw new Error('Synthetic clear failure');await original(key,value);});
  await expect(controller.send(value=>({id:value.commandId,text:value.text,expectedVersion:value.expectedVersion,previousId:value.previousId}),send,fresh)).rejects.toThrow('clear failure');
  const submitted=f.vault.readDraft<Draft>(key)!.submitted;expect(submitted).toBeDefined();intercepted.mockRestore();await f.vault.lock();
  const reopened=await Vault.unlock(f.data.user.email,f.password),retried=new CoachingDraft<Draft>(reopened,key,fresh);await retried.send(()=>({wrong:true}),send,fresh);
  expect(send.mock.calls[1][0]).toEqual(submitted);expect(serverIds.size).toBe(1);expect(reopened.readDraft(key)).toBeUndefined();await reopened.lock();
 });
 it('keeps definitive conflicts with their original base until the author explicitly reviews the retained draft',async()=>{
  const f=await fixture(),key=coachingDraftKey(f.data,'activity',['event','round']),controller=new CoachingDraft<Draft>(f.vault,key,fresh);await controller.edit({text:'Original reason retained'});
  await expect(controller.send(value=>({id:value.commandId,text:value.text,expectedPreviousId:value.previousId,expectedVersion:value.expectedVersion}),async()=>{throw new ApiFailure('A newer declaration is available.',409);},fresh)).rejects.toThrow('newer');
  const command=controller.snapshot().value.commandId;expect(()=>controller.edit({text:'Silent overwrite'})).toThrow('Finish saving your last change');await f.vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password),restored=new CoachingDraft<Draft>(reopened,key,()=>({...fresh(),expectedVersion:8,previousId:'new-head'}));
  expect(restored.snapshot().value).toMatchObject({commandId:command,expectedVersion:2,previousId:'original-head',text:'Original reason retained',rejection:'A newer declaration is available.'});
  await restored.review();expect(restored.snapshot().value).toMatchObject({expectedVersion:2,previousId:'original-head',text:'Original reason retained'});expect(restored.snapshot().value.submitted).toBeUndefined();expect(restored.snapshot().value.commandId).not.toBe(command);await reopened.lock();
 });
 it('encrypts private text, scope and exact submitted payloads at rest',async()=>{
  const f=await fixture(),scope='private-person-scope',key=coachingDraftKey(f.data,'goal',[scope,'new']),controller=new CoachingDraft<Draft>(f.vault,key,fresh);await controller.edit({text:'Private goal details'});
  await expect(controller.send(value=>({id:value.commandId,archerId:scope,text:value.text}),async()=>{throw new Error('Offline');},fresh)).rejects.toThrow('Offline');
  const db=await openDB('opennock-private-v1'),stored=await db.getAll('drafts'),encoded=JSON.stringify(stored);expect(encoded).not.toContain(scope);expect(encoded).not.toContain('Private goal details');expect(encoded).not.toContain(controller.snapshot().value.commandId);expect(encoded).not.toContain(f.password);await f.vault.lock();db.close();
 });
});
