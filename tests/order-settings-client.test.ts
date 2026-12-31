import 'fake-indexeddb/auto';
import {describe,expect,it} from 'vitest';
import {canonicalOrderJSON,type OrderRecord,type OrderSettingsReceipt} from '../src/domain/shooting-order';
import type {Bootstrap,Grant,ScoreEnd,ScoreOperation} from '../src/domain/types';
import type {LocalState,Vault} from '../src/client/persistence';
import {Vault as EncryptedVault} from '../src/client/persistence';
import {allOrderSettings,effectiveOrderPreference,effectiveOrderRecord,markOrderSettingFailed,nextReadyOrderSetting,orderSettingFirstEnd,pendingOrderSettings,queueOrderSetting,reconcileOrderSettings,receiveOrderSetting,retryOrderSetting,scoreOperationReady} from '../src/client/order-settings';

const at='2026-11-23T12:00:00.000Z';
const user={id:'keeper-a',name:'Keeper A',email:'keeper@example.test',roles:['admin'] as const};
const grant:Grant={id:'grant-a',userId:user.id,keeperId:user.id,keeperName:user.name,eventId:'event-a',roundId:'round-a',policyDeclarationId:'policy-a',entryIds:['entry-a'],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
const initialOrder:OrderRecord={id:'order-record-a',eventId:'event-a',roundId:'round-a',entryId:'entry-a',keeperId:user.id,slot:'A',source:'digital',revision:1,history:[{id:'00000000-0000-4000-8000-000000000001',revision:1,firstEnd:1,enabled:true,actorId:user.id,at,kind:'initial'}]};
function score(end:number,revision=1):ScoreEnd{return {id:`score-${end}`,eventId:'event-a',roundId:'round-a',entryId:'entry-a',keeperId:user.id,keeperName:user.name,slot:'A',end,marks:[{id:`mark-${end}`,symbol:'9'}],revision,lastOperationId:`score-op-${end}`,orderKnown:true,outOfOrder:false,source:'digital',actorId:user.id,clientAt:at,receivedAt:at};}
function operation(end:number,declarationId?:string):ScoreOperation{return {id:`queued-score-${end}`,siteId:'site-a',generation:1,deviceId:'device-a',grantId:grant.id,eventId:'event-a',roundId:'round-a',policyDeclarationId:'policy-a',entryId:'entry-a',keeperId:user.id,slot:'A',end,baseRevision:0,predecessorId:null,marks:[{id:`queued-mark-${end}`,symbol:'8'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:at,...(declarationId?{orderDeclaration:{recordId:initialOrder.id,declarationId}}:{})};}
function localState():LocalState{
  const bootstrap:Bootstrap={siteId:'site-a',generation:1,revision:1,user:{...user,roles:['admin']},people:[{id:'archer-a',name:'Archer A',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]}],presets:[{id:'preset-a',name:'Practice',version:1,ends:5,arrowsPerEnd:3,marks:[{symbol:'9',points:9,tieOrder:9}],distance:18,unit:'m',face:'40 cm',recordPolicy:'single',openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true}],events:[{id:'event-a',name:'Event A',date:'2026-11-23',timezone:'America/Los_Angeles',status:'active',presetId:'preset-a',presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'}],rounds:[{id:'round-a',eventId:'event-a',name:'Round A',ordinal:1,presetId:'preset-a',presetVersion:1,status:'open',policyDeclarations:[{id:'policy-a',policy:'single',kind:'initial',effectiveAt:at,actorId:user.id,scope:'whole-round'}]}],entries:[{id:'entry-a',eventId:'event-a',archerId:'archer-a',name:'Archer A',archerNumber:'1',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,unit:'m',face:'40 cm',status:'accepted',shootingOrder:false}],arrivals:[],groups:[],lanes:[],laneVisits:[],grants:[grant],scores:[score(1)],notes:[],goals:[],cohorts:[],evidence:[],orderPreferences:[],orderRecords:[initialOrder]};
  return {bootstrap,records:{},outbox:[{operation:operation(2),status:'pending'}],drafts:{},selection:{},metrics:{saves:0,lastSaveMs:0,maxSaveMs:0,syncFailures:0,lastSyncAt:null}};
}
function fakeVault(state=localState()):Vault{
  const value={state,async mutate<T>(change:(next:LocalState)=>T){const draft=structuredClone(this.state);const result=change(draft);this.state=draft;return result;}};
  return value as unknown as Vault;
}
async function hash(value:unknown){const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonicalOrderJSON(value)));return [...new Uint8Array(bytes)].map(byte=>byte.toString(16).padStart(2,'0')).join('');}

describe('encrypted client shooting-order settings queue',()=>{
  it('chooses an effective end after every known mark and sequences the command behind same-record work',async()=>{
    const vault=fakeVault();
    expect(orderSettingFirstEnd(vault.state,grant,'entry-a',1)).toBe(3);
    const item=await queueOrderSetting(vault,{grantId:grant.id,entryId:'entry-a',enabled:false,end:1});
    expect(item?.command.round).toMatchObject({expectedVersion:1,firstEnd:3,enabled:false});
    expect(item?.dependencies).toContainEqual({kind:'score',id:'queued-score-2'});
    expect(nextReadyOrderSetting(vault.state)).toBeUndefined();
    expect(effectiveOrderRecord(vault.state,grant,'entry-a')?.history.at(-1)).toMatchObject({id:item?.command.commandId,firstEnd:3,enabled:false,kind:'change'});
    expect(vault.state.records).toEqual({});
    await vault.mutate(state=>{state.outbox=[];});
    expect(nextReadyOrderSetting(vault.state)?.command).toEqual(item?.command);
  });

  it('keeps a future keeper preference offline without changing an existing round snapshot',async()=>{
    const vault=fakeVault();
    const item=await queueOrderSetting(vault,{grantId:grant.id,entryId:'entry-a',enabled:true});
    expect(item?.command.preference).toEqual({expectedVersion:0,enabled:true});
    expect(effectiveOrderPreference(vault.state,user.id,'archer-a')).toMatchObject({revision:1,enabled:true});
    expect(effectiveOrderRecord(vault.state,grant,'entry-a')).toEqual(initialOrder);
    const next=structuredClone(vault.state.bootstrap.orderRecords![0]!);
    expect(next.history[0].enabled).toBe(true);
    expect(pendingOrderSettings(vault.state)).toHaveLength(1);
    expect(allOrderSettings(vault.state)).toHaveLength(1);
  });

  it('retains exact commands on conflict, gates referencing scores until receipt, then reconciles only after refresh',async()=>{
    const vault=fakeVault(),item=await queueOrderSetting(vault,{grantId:grant.id,entryId:'entry-a',enabled:false,end:1});
    const proposal=operation(3,item!.command.commandId);
    expect(scoreOperationReady(vault.state,proposal)).toBe(false);
    await markOrderSettingFailed(vault,item!,'Version changed; review before retry.','conflict');
    expect(nextReadyOrderSetting(vault.state)).toBeUndefined();
    await retryOrderSetting(vault,item!.command.commandId);
    const exact=allOrderSettings(vault.state)[0]!;
    expect(exact.command).toEqual(item!.command);
    expect(exact.dependencies).toEqual(item!.dependencies);
    await vault.mutate(state=>{state.outbox=[];});
    const orderRecord=effectiveOrderRecord(vault.state,grant,'entry-a')!;
    const receipt:OrderSettingsReceipt={id:item!.command.commandId,siteId:'site-a',generation:1,actorId:user.id,at:item!.submittedAt,requestHash:await hash(item!.command),submitted:item!.command,record:orderRecord};
    const received=await receiveOrderSetting(vault,item!,receipt);
    expect(received.status).toBe('received');
    expect(scoreOperationReady(vault.state,proposal)).toBe(true);
    expect(pendingOrderSettings(vault.state)).toHaveLength(0);
    expect(allOrderSettings(vault.state)).toHaveLength(1);
    reconcileOrderSettings(vault.state);
    expect(allOrderSettings(vault.state)).toHaveLength(1);
    await vault.mutate(state=>{state.bootstrap.orderRecords=[orderRecord];});
    reconcileOrderSettings(vault.state);
    expect(allOrderSettings(vault.state)).toHaveLength(0);
  });

  it('does not roll a newer bootstrap preference back and drops receipt overlays from an old generation',async()=>{
    const vault=fakeVault(),item=await queueOrderSetting(vault,{grantId:grant.id,entryId:'entry-a',enabled:true});
    await vault.mutate(state=>{state.bootstrap.orderPreferences=[{id:'pref-a',keeperId:user.id,archerId:'archer-a',revision:4,enabled:false,actorId:user.id,at:at,commandId:'00000000-0000-4000-8000-000000000004'}];});
    expect(effectiveOrderPreference(vault.state,user.id,'archer-a')).toMatchObject({revision:4,enabled:false});
    await markOrderSettingFailed(vault,item!,'retry','blocked');
    await retryOrderSetting(vault,item!.command.commandId);
    await vault.mutate(state=>{state.outbox=[];});
    const receipt:OrderSettingsReceipt={id:item!.command.commandId,siteId:'site-a',generation:1,actorId:user.id,at:item!.submittedAt,requestHash:await hash(item!.command),submitted:item!.command,preference:{id:'pref-a',keeperId:user.id,archerId:'archer-a',revision:1,enabled:true,actorId:user.id,at:item!.submittedAt,commandId:item!.command.commandId}};
    await receiveOrderSetting(vault,item!,receipt);
    expect(effectiveOrderPreference(vault.state,user.id,'archer-a')).toMatchObject({revision:4,enabled:false});
    await vault.mutate(state=>{state.bootstrap.generation=2;});
    expect(reconcileOrderSettings(vault.state)).toBe(false);
    expect(allOrderSettings(vault.state)).toHaveLength(0);
  });

  it('derives failed score dependencies as blocked and refuses to queue behind terminal same-scope work',async()=>{
    const vault=fakeVault(),item=await queueOrderSetting(vault,{grantId:grant.id,entryId:'entry-a',enabled:false,end:1});
    expect(item).toBeDefined();
    await vault.mutate(state=>{state.outbox[0]!.status='rejected';state.outbox[0]!.reason='Score review required';});
    expect(pendingOrderSettings(vault.state)[0]).toMatchObject({status:'blocked',reason:'Score review required'});
    expect(nextReadyOrderSetting(vault.state)).toBeUndefined();
    await expect(queueOrderSetting(vault,{grantId:grant.id,entryId:'entry-a',enabled:true,end:1})).rejects.toThrow(/earlier shooting-order setting|saved score/i);

    const independent=fakeVault();
    await independent.mutate(state=>{state.outbox[0]!.status='rejected';});
    await expect(queueOrderSetting(independent,{grantId:grant.id,entryId:'entry-a',enabled:false,end:1})).rejects.toThrow(/saved score/i);
  });

  it('rejects a receipt that crosses keeper/archer or declaration-record scope',async()=>{
    const vault=fakeVault(),item=await queueOrderSetting(vault,{grantId:grant.id,entryId:'entry-a',enabled:true});
    const preference:OrderSettingsReceipt={id:item!.command.commandId,siteId:'site-a',generation:1,actorId:user.id,at:item!.submittedAt,requestHash:await hash(item!.command),submitted:item!.command,preference:{id:'pref-a',keeperId:'another-keeper',archerId:'archer-a',revision:1,enabled:true,actorId:user.id,at:item!.submittedAt,commandId:item!.command.commandId}};
    await expect(receiveOrderSetting(vault,item!,preference)).rejects.toThrow(/keeper and archer/);
  });

  it('persists proxy-safe settings through the encrypted vault and gates captured scores until exact receipt',async()=>{
    const data=localState();data.outbox=[];data.bootstrap.orderRecords![0]!.history[0]!.enabled=false;data.bootstrap.scores[0]!.orderKnown=false;
    const password='synthetic-encrypted-order-test-password',vault=await EncryptedVault.unlock(user.email,password,data.bootstrap);
    const item=await queueOrderSetting(vault,{grantId:grant.id,entryId:'entry-a',enabled:true,end:1});
    expect(item?.recordBefore?.history[0]?.enabled).toBe(false);
    expect(vault.state.outbox).toHaveLength(0);
    const exactCommand=canonicalOrderJSON(item?.command);
    await vault.lock();
    const reopened=await EncryptedVault.unlock(user.email,password);
    const restored=allOrderSettings(reopened.state)[0]!;
    expect(canonicalOrderJSON(restored.command)).toBe(exactCommand);
    expect(restored.recordBefore?.history[0]?.enabled).toBe(false);
    expect(restored.status).toBe('pending');
    await expect(reopened.refresh({...reopened.state.bootstrap,generation:2,revision:reopened.state.bootstrap.revision+1})).rejects.toThrow(/pending work/i);
    expect(reopened.state.bootstrap.generation).toBe(1);

    const context={siteId:'site-a',generation:1,deviceId:'device-a',grantId:grant.id,eventId:'event-a',roundId:'round-a',policyDeclarationId:'policy-a',entryId:'entry-a',keeperId:user.id,keeperName:user.name,actorId:user.id,slot:'A' as const,end:2,source:'digital' as const,orderDeclaration:{recordId:initialOrder.id,declarationId:restored.command.commandId}};
    const initial:ScoreEnd={id:'score-record-2',...context,marks:[],revision:0,lastOperationId:'',orderKnown:true,outOfOrder:false,clientAt:at,receivedAt:''};
    await reopened.capture(context,initial,score=>({...score,marks:[{id:'score-mark-2',symbol:'9'}]}));
    const scoreOperation=reopened.state.outbox[0]!.operation;
    expect(scoreOperation.orderDeclaration).toEqual(context.orderDeclaration);
    expect(scoreOperationReady(reopened.state,scoreOperation)).toBe(false);
    expect(nextReadyOrderSetting(reopened.state)?.command.commandId).toBe(restored.command.commandId);

    const resultingRecord=effectiveOrderRecord(reopened.state,grant,'entry-a')!;
    const resultingPreference={id:'pref-a',keeperId:user.id,archerId:'archer-a',revision:1,enabled:true,actorId:user.id,at:restored.submittedAt,commandId:restored.command.commandId};
    const receipt:OrderSettingsReceipt={id:restored.command.commandId,siteId:'site-a',generation:1,actorId:user.id,at:restored.submittedAt,requestHash:await hash(restored.command),submitted:restored.command,preference:resultingPreference,record:resultingRecord};
    await receiveOrderSetting(reopened,restored,receipt);
    expect(scoreOperationReady(reopened.state,scoreOperation)).toBe(true);
    await reopened.lock();
    const final=await EncryptedVault.unlock(user.email,password);
    expect(allOrderSettings(final.state)[0]?.receipt?.id).toBe(restored.command.commandId);
    expect(final.state.outbox[0]?.operation.orderDeclaration).toEqual(context.orderDeclaration);
    await final.lock();
  });
});
