import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it,vi} from 'vitest';
import {checkedClubList,checkedClubDetail,checkedClubHistory,checkedClubReceipt,checkedClubRelationship,clubDraftKey,clubMetadataDraftScope,clubRelationshipDraftScope,clubRequest,mergeClubPage,reviewClubDraft,type ClubDraft,type ClubKind,type ClubCommand} from '../src/client/club-commands';
import {CoachingDraft} from '../src/client/coaching-drafts';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {ApiFailure} from '../src/client/api';
import type {Bootstrap} from '../src/domain/types';

const scope={siteId:'club-test-site',generation:3},actorId='club-admin',clubId='north',at='2026-11-22T19:00:00.000Z';
const definitions={club:{name:'North Archery',active:true},membership:{clubId,personId:'young-archer',periods:[{id:'first-period',joinedOn:'2026-01-01',leftOn:null}]},authority:{clubId,userId:'club-manager',actions:['roster','manage-access'],revoked:false,expiresAt:null,issuedSiteId:scope.siteId,issuedGeneration:scope.generation}};
function head(kind:ClubKind='club',count=1){const definition=structuredClone(definitions[kind]);const history=Array.from({length:count},(_,index)=>({id:'revision-'+(index+1),version:index+1,...(index?{previousId:'revision-'+index}:{}),at,actorId,actorName:'Authorized adult',reason:'Reviewed club change',commandId:crypto.randomUUID() as string,requestHash:'a'.repeat(64),definition:structuredClone(definition)}));return {id:kind==='club'?clubId:kind+'-record',...definition,revision:count,history};}
function current(kind:ClubKind='club',count=1){const {history,...record}=head(kind,count);return {...record,historyCount:history.length};}
function detail(){return {...scope,revision:20,clubId,club:current(),actions:['metadata','roster','manage-access'],memberships:[current('membership')],authorities:[current('authority')],people:[{id:'young-archer',name:'Young Archer',bowTypes:['Recurve']}],accounts:[{id:'club-manager',name:'Club Manager'}],canCreatePerson:true,canAddAccount:true,membersNext:null,accessNext:null,peopleNext:null,accountsNext:null};}
function request(kind:ClubKind='club'):ClubCommand {const record=head(kind),{issuedSiteId,issuedGeneration,...authority}=definitions.authority;return {commandId:record.history[0].commandId,id:record.id,expectedGeneration:scope.generation,expectedVersion:0,definition:structuredClone(kind==='authority'?authority:definitions[kind]) as ClubCommand['definition'],reason:'Reviewed club change'};}
function receipt(kind:ClubKind,command=request(kind)){const record=head(kind,command.expectedVersion+1);record.history.at(-1)!.commandId=command.commandId;return {...scope,revision:21,clubId,recordId:record.id,commandId:command.commandId,kind,record};}
function history(kind:ClubKind='membership',count=26){const record=head(kind,count),rows=record.history.slice(-25).reverse();return {...scope,revision:30,clubId,kind,recordId:record.id,recordVersion:count,history:rows,nextBefore:count>25?rows.at(-1)!.version:null};}

describe('club read projections bind current permitted scope',()=>{
 it('accepts only explicit club actions and bounded minimal people/account projections',()=>{
  const list=checkedClubList({...scope,revision:20,canCreate:false,clubs:[{club:{id:clubId,name:'North',active:true,revision:1},actions:['roster']}]},scope);
  expect(list.clubs[0].actions).toEqual(['roster']);expect(checkedClubDetail(detail(),scope,clubId).people[0]).toEqual({id:'young-archer',name:'Young Archer',bowTypes:['Recurve']});
 });
 it.each(['siteId','generation','clubId'] as const)('rejects a detail response for another %s',field=>{const value=detail();(value as Record<string,unknown>)[field]=field==='generation'?4:'foreign';expect(()=>checkedClubDetail(value,scope,clubId)).toThrow('Couldn’t confirm this');});
 it.each(['coachIds','guardianIds','email','fields'])('rejects unintended private person field %s',field=>{const value=detail();Object.assign(value.people[0],{[field]:field==='fields'?{private:'text'}:['private-id']});expect(()=>checkedClubDetail(value,scope,clubId)).toThrow();});
 it('rejects unrelated authority and roster scope, duplicate IDs, unbounded pages and phantom capabilities',()=>{
  for(const mutate of [(v:ReturnType<typeof detail>)=>{Object.assign(v.memberships[0],{clubId:'south'});},(v:ReturnType<typeof detail>)=>{v.people.push(v.people[0]);},(v:ReturnType<typeof detail>)=>{v.memberships=Array.from({length:26},()=>current('membership'));},(v:ReturnType<typeof detail>)=>{v.actions=['metadata'];},(v:ReturnType<typeof detail>)=>{v.club.historyCount=2;}]){const value=detail();mutate(value);expect(()=>checkedClubDetail(value,scope,clubId)).toThrow();}
  expect(()=>checkedClubList({...scope,revision:20,canCreate:false,clubs:Array.from({length:201},(_,index)=>({club:{id:'club-'+index,name:'Club',active:true,revision:1},actions:[]}))},scope)).toThrow();
 });
 it('allows display-name enrichment while keeping each relationship page at25',()=>{const value=detail();value.people=Array.from({length:50},(_,index)=>({id:'person-'+index,name:'Permitted '+index,bowTypes:[]}));expect(checkedClubDetail(value,scope,clubId).people).toHaveLength(50);value.people.push({id:'extra',name:'Extra',bowTypes:[]});expect(()=>checkedClubDetail(value,scope,clubId)).toThrow();});
 it('merges same-snapshot pages without duplicates and refuses stale or foreign page composition',()=>{
  const first=checkedClubDetail(detail(),scope,clubId),second=checkedClubDetail({...detail(),people:[...detail().people,{id:'second',name:'Second permitted person',bowTypes:[]}],peopleNext:'second'},scope,clubId);
  expect(mergeClubPage(first,second,'people').people.map(value=>value.id)).toEqual(['young-archer','second']);
  expect(()=>mergeClubPage(first,{...second,revision:21},'people')).toThrow('This club changed');expect(()=>mergeClubPage(first,{...second,generation:4},'people')).toThrow('This club changed');
  expect(()=>mergeClubPage(first,{...second,people:[{...second.people[0],name:'Contradictory same revision'}]},'people')).toThrow('Couldn’t confirm this');
 });
 it('resolves an exact off-page relationship and distinguishes verified absence from a wrong target',()=>{
  const value={...scope,revision:20,clubId,kind:'membership',targetId:'young-archer',record:current('membership')};expect(checkedClubRelationship(value,scope,clubId,'membership','young-archer').record?.revision).toBe(1);
  expect(checkedClubRelationship({...value,record:null},scope,clubId,'membership','young-archer').record).toBeNull();
  for(const patch of [{targetId:'other'},{clubId:'south'},{kind:'authority'},{record:{...current('membership'),personId:'other'}}])expect(()=>checkedClubRelationship({...value,...patch},scope,clubId,'membership','young-archer')).toThrow();
 });
});

describe('club commands and receipts',()=>{
 it.each(['club','membership','authority'] as const)('validates exact %s command identity before acknowledging a receipt',kind=>{const command=request(kind);expect(checkedClubReceipt(receipt(kind,command),scope,kind,command,actorId).record.revision).toBe(1);});
 it.each(['commandId','siteId','generation','clubId','recordId','kind','actorId','definition','reason','recordRevision','issuedContext'])('rejects mismatched %s without claiming success',field=>{
  const command=request('authority'),value=receipt('authority',command) as any;
  if(field==='actorId')value.record.history[0].actorId='other-adult';else if(field==='definition'){value.record.actions=['metadata'];value.record.history[0].definition.actions=['metadata'];}
  else if(field==='reason')value.record.history[0].reason='Other reviewed change';else if(field==='recordRevision')value.record=head('authority',2);
  else if(field==='issuedContext'){value.record.issuedGeneration=2;value.record.history[0].definition.issuedGeneration=2;}
  else value[field]=field==='generation'?4:field==='kind'?'membership':'foreign';
  expect(()=>checkedClubReceipt(value,scope,'authority',command,actorId)).toThrow();
 });
 it('retains complete historical receipt semantics on replay rather than requiring a later current head',()=>{const command=request('club'),value=receipt('club',command);expect(checkedClubReceipt(value,scope,'club',command,actorId).revision).toBe(21);expect(checkedClubReceipt(value,scope,'club',command,actorId)).toEqual(checkedClubReceipt(structuredClone(value),scope,'club',command,actorId));});
 it('creates only explicit minimal person fields and requires a chosen bow capability',()=>{
  const command=request('membership'),draft:ClubDraft={commandId:command.commandId,id:command.id,expectedVersion:0,definition:command.definition,reason:command.reason,newPerson:{id:'young-archer',name:' Young Archer ',bowTypes:[' Recurve ']}};
  const body=clubRequest('membership',draft,scope);expect(body.newPerson).toEqual({id:'young-archer',name:'Young Archer',bowTypes:['Recurve']});
  const value={...receipt('membership',body),person:body.newPerson};expect(checkedClubReceipt(value,scope,'membership',body,actorId).person).toEqual(body.newPerson);
  expect(()=>clubRequest('membership',{...draft,newPerson:{...draft.newPerson!,bowTypes:[]}},scope)).toThrow('Choose a bow');
  expect(()=>clubRequest('membership',{...draft,newPerson:{...draft.newPerson!,id:'another-person'}},scope)).toThrow();
  expect(()=>checkedClubReceipt({...value,person:{...body.newPerson,guardianIds:['inferred-adult']}},scope,'membership',body,actorId)).toThrow();
  expect(()=>checkedClubReceipt({...value,person:undefined},scope,'membership',body,actorId)).toThrow();
 });
 it('does not put server authority activation context or private person fields into commands',()=>{
  const original=request('authority'),draft:ClubDraft={...original,reason:'  Reviewed club change  '};const body=clubRequest('authority',draft,scope);
  expect(body.definition).toEqual(original.definition);expect(body.definition).not.toHaveProperty('issuedSiteId');expect(body.definition).not.toHaveProperty('issuedGeneration');expect(body.reason).toBe('Reviewed club change');
  expect(()=>clubRequest('membership',{...draft,definition:definitions.membership,newPerson:{id:'young-archer',name:'Young Archer',bowTypes:['Recurve'],coachIds:['automatic']} as any},scope)).toThrow();
 });
});

describe('inspectable immutable membership corrections',()=>{
 it('checks newest-first history and a bounded continuation without losing past definitions',()=>{
  const value=history(),first=checkedClubHistory(value,scope,'membership',clubId,'membership-record');expect(first.history).toHaveLength(25);expect(first.history[0].version).toBe(26);expect(first.nextBefore).toBe(2);
  const record=head('membership',26),last=checkedClubHistory({...value,history:record.history.slice(0,1),nextBefore:null},scope,'membership',clubId,'membership-record',2);expect(last.history[0].version).toBe(1);
 });
 it.each(['recordId','clubId','kind','recordVersion','nextBefore','order','personScope'])('rejects malformed history %s',field=>{
  const value=history() as any;if(field==='order')value.history.reverse();else if(field==='personScope')value.history[0].definition.clubId='south';else value[field]=field==='recordVersion'?27:field==='nextBefore'?3:field==='kind'?'club':'other';
  expect(()=>checkedClubHistory(value,scope,'membership',clubId,'membership-record')).toThrow();
 });
});

async function vaultFixture(){const userId=crypto.randomUUID(),data:Bootstrap={...createSampleData(userId),...scope,siteId:'private-club-'+userId,revision:20,user:{id:userId,name:'Private club administrator',email:userId+'@example.test',roles:['admin']}},password='Synthetic-club-device-password';return {data,password,vault:await Vault.unlock(data.user.email,password,data)};}
describe('encrypted club command recovery',()=>{
 it('keeps arbitrary club/target IDs and new-form sentinels in separate draft namespaces',()=>{
  const scopes=[clubRelationshipDraftScope('a:b','membership','c'),clubRelationshipDraftScope('a','membership','b:c'),clubRelationshipDraftScope('a','membership','new-person'),clubRelationshipDraftScope('a','membership'),clubRelationshipDraftScope('a','authority','new-person'),clubMetadataDraftScope(),clubMetadataDraftScope('new')];
  expect(new Set(scopes).size).toBe(scopes.length);
 });
 it.each(['club','membership','authority'] as const)('fetches and validates current %s before explicitly rebasing a rejected draft',async kind=>{
  const original=request(kind),fresh=():ClubDraft=>({...original,expectedVersion:1,reason:'Retained intended correction',submitted:{...original},rejection:'Stale revision'}),save=vi.fn(async()=>{}),controller=new CoachingDraft({readDraft:()=>undefined,saveDraft:save},'review',fresh),before=controller.snapshot().value;
  const response=kind==='club'?{...detail(),club:current('club',3)}:{...scope,revision:24,clubId,kind,targetId:kind==='membership'?'young-archer':'club-manager',record:current(kind,3)};
  const read=vi.fn(async(path:string)=>{expect(save).not.toHaveBeenCalled();expect(controller.snapshot().value).toBe(before);expect(path).toContain(kind==='club'?'/clubs/north':`/relationship?kind=${kind}&targetId=`);return response;});
  const latest=await reviewClubDraft(controller,kind,scope,read);expect(latest?.revision).toBe(3);expect(save).toHaveBeenCalledTimes(1);expect(controller.snapshot().value).toMatchObject({id:original.id,expectedVersion:3,definition:before.definition,reason:before.reason});expect(controller.snapshot().value.commandId).not.toBe(before.commandId);expect(controller.snapshot().value.submitted).toBeUndefined();expect(controller.snapshot().value.rejection).toBeUndefined();
 });
 it('retains the exact rejected command after failed, stale or wrong-scope current-record review',async()=>{
  const original=request('membership'),fresh=():ClubDraft=>({...original,expectedVersion:2,submitted:{...original},rejection:'Stale revision'}),save=vi.fn(async()=>{}),controller=new CoachingDraft({readDraft:()=>undefined,saveDraft:save},'review',fresh),before=controller.snapshot().value;
  const valid={...scope,revision:24,clubId,kind:'membership',targetId:'young-archer',record:current('membership',3)};
  for(const read of [async()=>{throw new ApiFailure('No current access',403);},async()=>({...valid,generation:4}),async()=>({...valid,record:current('membership',1)}),async()=>({...valid,targetId:'other'}),async()=>({...valid,record:null})]){await expect(reviewClubDraft(controller,'membership',scope,read)).rejects.toThrow();expect(controller.snapshot().value).toBe(before);expect(save).not.toHaveBeenCalled();}
 });
 it.each(['club','membership'] as const)('recovers a definitively rejected new %s after unrelated workspace concurrency without querying a nonexistent entity',async kind=>{
  const f=await vaultFixture(),key=clubDraftKey(f.data,kind,'rejected-create'),fresh=():ClubDraft=>({commandId:crypto.randomUUID(),id:kind==='club'?'new-club':'new-timeline',expectedVersion:0,definition:kind==='club'?definitions.club:{...definitions.membership,personId:'new-person-id'},reason:'Retained creation reason',...(kind==='membership'?{newPerson:{id:'new-person-id',name:'New unclaimed archer',bowTypes:['Recurve']}}:{})}),controller=new CoachingDraft(f.vault,key,fresh);
  await expect(controller.send(value=>clubRequest(kind,value,f.data) as unknown as Record<string,unknown>,async()=>{throw new ApiFailure('Workspace changed; review and retry.',409);},fresh)).rejects.toThrow('Workspace changed');
  const before=structuredClone(controller.snapshot().value),read=vi.fn(async(path:string)=>{expect(path).toBe(kind==='club'?'/clubs':'/clubs/north');return kind==='club'?{siteId:f.data.siteId,generation:f.data.generation,revision:21,canCreate:true,clubs:[]}:{...detail(),siteId:f.data.siteId,generation:f.data.generation,revision:21};});
  expect(await reviewClubDraft(controller,kind,f.data,read)).toBeNull();expect(read).toHaveBeenCalledTimes(1);expect(controller.snapshot().value).toMatchObject({id:before.id,expectedVersion:0,definition:before.definition,reason:before.reason,...(before.newPerson?{newPerson:before.newPerson}:{})});expect(controller.snapshot().value.commandId).not.toBe(before.commandId);expect(controller.snapshot().value.submitted).toBeUndefined();expect(controller.snapshot().value.rejection).toBeUndefined();
  await f.vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password),restored=new CoachingDraft(reopened,key,fresh);expect(restored.snapshot().value).toEqual(controller.snapshot().value);await reopened.lock();
 });
 it.each(['club','membership'] as const)('retains uncertain new %s commands, and known rejection drafts when create permission or existing IDs conflict',async kind=>{
  const base:ClubDraft={commandId:crypto.randomUUID(),id:kind==='club'?'new-club':'new-timeline',expectedVersion:0,definition:kind==='club'?definitions.club:{...definitions.membership,personId:'new-person-id'},reason:'Reviewed create',...(kind==='membership'?{newPerson:{id:'new-person-id',name:'New unclaimed archer',bowTypes:['Recurve']}}:{})},save=vi.fn(async()=>{}),controller=new CoachingDraft({readDraft:()=>undefined,saveDraft:save},'create',()=>base);
  await expect(controller.send(value=>clubRequest(kind,value,scope) as unknown as Record<string,unknown>,async()=>{throw new Error('Lost response');},()=>base)).rejects.toThrow('Lost response');const uncertain=controller.snapshot().value,read=vi.fn();await expect(reviewClubDraft(controller,kind,scope,read)).rejects.toThrow('can’t tell if your last change was saved');expect(read).not.toHaveBeenCalled();expect(controller.snapshot().value).toBe(uncertain);
  await expect(controller.send(value=>clubRequest(kind,value,scope) as unknown as Record<string,unknown>,async()=>{throw new ApiFailure('Known rejection',409);},()=>base)).rejects.toThrow('Known rejection');save.mockClear();const rejected=controller.snapshot().value;
  const values=kind==='club'?[{...scope,revision:21,canCreate:false,clubs:[]},{...scope,revision:21,canCreate:true,clubs:[{club:{id:base.id,name:'Already recorded',active:true,revision:1},actions:['metadata']}]}]:[{...detail(),canCreatePerson:false},{...detail(),people:[...detail().people,{id:'new-person-id',name:'Existing person',bowTypes:['Recurve']}]},{...detail(),memberships:[{...current('membership'),id:base.id,personId:'new-person-id'}]}];
  for(const value of values){await expect(reviewClubDraft(controller,kind,scope,async()=>value)).rejects.toThrow();expect(controller.snapshot().value).toBe(rejected);expect(save).not.toHaveBeenCalled();}
 });
 it('stores before transmission, survives an encrypted restart, retries identical command, and clears only a validated receipt',async()=>{
  const f=await vaultFixture(),key=clubDraftKey(f.data,'club','new'),fresh=():ClubDraft=>({commandId:crypto.randomUUID(),id:clubId,expectedVersion:0,definition:definitions.club,reason:'Reviewed club change'}),controller=new CoachingDraft(f.vault,key,fresh);await controller.edit({reason:'Reviewed club change'});let original:ClubCommand|undefined;
  const send=async(body:Record<string,unknown>)=>{original=structuredClone(body) as unknown as ClubCommand;expect(f.vault.readDraft<ClubDraft>(key)?.submitted).toEqual(body);throw new Error('Lost committed response');};
  await expect(controller.send(value=>clubRequest('club',value,f.data) as unknown as Record<string,unknown>,send,fresh)).rejects.toThrow('Lost');await f.vault.lock();
  const reopened=await Vault.unlock(f.data.user.email,f.password),restored=new CoachingDraft(reopened,key,fresh);expect(restored.snapshot().value.submitted).toEqual(original);
  const result={...receipt('club',original!),siteId:f.data.siteId,record:{...receipt('club',original!).record,history:[{...receipt('club',original!).record.history[0],actorId:f.data.user.id}]}};
  await expect(restored.send(()=>({wrong:true}),async body=>checkedClubReceipt({...result,commandId:crypto.randomUUID()},f.data,'club',body as unknown as ClubCommand,f.data.user.id),fresh)).rejects.toThrow('Couldn’t confirm this');expect(reopened.readDraft<ClubDraft>(key)?.submitted).toEqual(original);
  const create=vi.fn(()=>({wrong:true}));await restored.send(create,async body=>{expect(body).toEqual(original);return checkedClubReceipt(result,f.data,'club',body as unknown as ClubCommand,f.data.user.id);},fresh);expect(create).not.toHaveBeenCalled();expect(reopened.readDraft(key)).toBeUndefined();await reopened.lock();
 });
 it('does not transmit after local draft failure and retains confirmed command after clear failure',async()=>{
  const f=await vaultFixture(),key=clubDraftKey(f.data,'club','new'),fresh=():ClubDraft=>({commandId:crypto.randomUUID(),id:clubId,expectedVersion:0,definition:definitions.club,reason:'Reviewed club change'}),controller=new CoachingDraft(f.vault,key,fresh),send=vi.fn();
  vi.spyOn(f.vault,'saveDraft').mockRejectedValueOnce(new Error('Quota failure'));await expect(controller.send(value=>clubRequest('club',value,f.data) as unknown as Record<string,unknown>,send,fresh)).rejects.toThrow('Quota');expect(send).not.toHaveBeenCalled();vi.restoreAllMocks();
  const save=f.vault.saveDraft.bind(f.vault);vi.spyOn(f.vault,'saveDraft').mockImplementation(async(key,value)=>{if(value===undefined)throw new Error('Clear failed');return save(key,value);});
  await expect(controller.send(value=>clubRequest('club',value,f.data) as unknown as Record<string,unknown>,async body=>({id:body.id}),fresh)).rejects.toThrow('Clear failed');expect(f.vault.readDraft<ClubDraft>(key)?.submitted).toBeDefined();vi.restoreAllMocks();await f.vault.lock();
 });
 it('does not rebase a saved rejection, and binds encrypted draft lookup to original site/generation/account/target',async()=>{
  const f=await vaultFixture(),key=clubDraftKey(f.data,'membership','north:young'),fresh=():ClubDraft=>({commandId:crypto.randomUUID(),id:'membership-record',expectedVersion:2,definition:definitions.membership,reason:'Private corrected dates'}),controller=new CoachingDraft(f.vault,key,fresh);await controller.edit({reason:'Private corrected dates'});
  await expect(controller.send(value=>clubRequest('membership',value,f.data) as unknown as Record<string,unknown>,async()=>{throw new ApiFailure('Current access changed',409);},fresh)).rejects.toThrow('access changed');expect(controller.resetUnedited(()=>({...fresh(),expectedVersion:3}))).toBe(false);expect(controller.snapshot().value.expectedVersion).toBe(2);
  for(const other of [clubDraftKey({...f.data,siteId:'other'},'membership','north:young'),clubDraftKey({...f.data,generation:4},'membership','north:young'),clubDraftKey({...f.data,user:{...f.data.user,id:'other'}},'membership','north:young'),clubDraftKey(f.data,'membership','south:young')])expect(f.vault.readDraft(other)).toBeUndefined();
  const db=await openDB('opennock-private-v1'),stored=JSON.stringify(await db.getAll('drafts'));expect(stored).not.toContain('Private corrected dates');expect(stored).not.toContain(controller.snapshot().value.commandId);db.close();await f.vault.lock();
 });
});
