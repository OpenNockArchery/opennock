import 'fake-indexeddb/auto';
import {describe,it,expect} from 'vitest';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {scoreRecordKey,type Bootstrap,type ScoreEnd} from '../src/domain/types';

function fixture(withDeclaration=true){
 const userId=crypto.randomUUID(),data:Bootstrap={...createSampleData(userId),siteId:userId,generation:1,revision:0,user:{id:userId,name:'Keeper',email:userId+'@example.test',roles:['scorer']}};
 const entry=data.entries[0],declaration={recordId:'order-record:original',declarationId:crypto.randomUUID()};
 const context={siteId:data.siteId,generation:1,deviceId:'test-device',grantId:'test-grant',eventId:entry.eventId,roundId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:'Keeper',actorId:userId,slot:'A' as const,end:1,source:'digital' as const,...(withDeclaration?{orderDeclaration:declaration}:{})};
 const initial:ScoreEnd={id:scoreRecordKey(context),...context,marks:[],revision:0,lastOperationId:'',orderKnown:withDeclaration,outOfOrder:false,clientAt:'',receivedAt:''};
 return {data,context,initial,password:'synthetic-order-test-password'};
}

describe('captured shooting order in encrypted storage',()=>{
 it('retains the original declaration through further marks, Undo, reload and transient retries',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
  await vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'one',symbol:'9'}]}));
  const later={...f.context,orderDeclaration:{recordId:'later-record',declarationId:crypto.randomUUID()}};
  await vault.capture(later,f.initial,score=>({...score,marks:[...score.marks,{id:'two',symbol:'8'}]}));
  await vault.capture(later,f.initial,score=>score,'undo');
  expect(vault.state.outbox.every(item=>JSON.stringify(item.operation.orderDeclaration)===JSON.stringify(f.context.orderDeclaration))).toBe(true);
  const exact=vault.state.outbox.map(item=>JSON.stringify(item.operation));
  await vault.receipt(vault.state.outbox.map(item=>({operationId:item.operation.id,status:'blocked',retry:'declaration-pending',reason:'The setting has not arrived.'})));
  expect(vault.state.outbox.every(item=>item.status==='pending')).toBe(true);
  await vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password);
  expect(reopened.state.outbox.map(item=>JSON.stringify(item.operation))).toEqual(exact);
  expect(reopened.state.records[f.initial.id].score).toMatchObject({orderKnown:true,orderDeclaration:f.context.orderDeclaration,marks:[{id:'one',symbol:'9'}]});
  await expect(reopened.capture(f.context,f.initial,score=>({...score,orderKnown:false}),'order')).rejects.toThrow(/official/i);
  expect(reopened.state.outbox.map(item=>JSON.stringify(item.operation))).toEqual(exact);await reopened.lock();
 });
 it('does not attach a later declaration to an already captured legacy end',async()=>{
  const f=fixture(false),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
  await vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'one',symbol:'9'}]}));
  await vault.capture({...f.context,orderDeclaration:{recordId:'later-record',declarationId:crypto.randomUUID()}},f.initial,score=>({...score,marks:[...score.marks,{id:'two',symbol:'8'}]}));
  expect(vault.state.outbox.every(item=>item.operation.orderDeclaration===undefined)).toBe(true);
  expect(vault.state.records[f.initial.id].score.orderKnown).toBe(false);await vault.lock();
 });
});
