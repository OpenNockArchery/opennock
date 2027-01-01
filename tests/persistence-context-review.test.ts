import 'fake-indexeddb/auto';
import {describe,expect,it} from 'vitest';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {scoreKey,type Bootstrap,type ScoreEnd} from '../src/domain/types';

function fixture(){
  const userId=crypto.randomUUID(),data:Bootstrap={...createSampleData(userId),siteId:userId,generation:1,revision:0,user:{id:userId,email:`${userId}@example.test`,name:'Synthetic keeper',roles:['scorer']}};
  const entry=data.entries[0],key=scoreKey(entry.id,userId,1),password='test-only-long-password';
  const initial:ScoreEnd={id:key,eventId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:data.user.name,slot:'A',end:1,marks:[],revision:0,lastOperationId:'',orderKnown:false,outOfOrder:false,source:'digital',actorId:userId,clientAt:'',receivedAt:''};
  const context={siteId:userId,generation:1,deviceId:'device',grantId:'grant',eventId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:data.user.name,actorId:userId,slot:'A' as const,end:1,source:'digital' as const,laneVisitId:'captured-visit'};
  return {data,initial,key,context,password};
}
describe('local context review lifecycle',()=>{
  it('locks a received review head and unlocks only after the attributable correction refresh, retaining its reviewed context on later edits',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'arrow',symbol:'9'}]}));
    const operation=structuredClone(vault.state.outbox[0].operation);
    await vault.receipt([{operationId:operation.id,status:'received',revision:1,receivedAt:'2026-11-21T10:00:00Z'}]);
    const received=structuredClone(vault.state.records[f.key].score),review={...received,contextReview:{expectedVisitId:'scheduled-visit',reason:'Original captured setup needs official review.'}};
    await vault.refresh({...f.data,revision:2,scores:[review]});
    expect(vault.state.records[f.key]).toMatchObject({status:'conflict',score:{laneVisitId:'captured-visit',contextReview:review.contextReview}});
    await expect(vault.capture(f.context,f.initial,score=>score)).rejects.toThrow('This end needs review');
    const corrected={...received,revision:2,lastOperationId:'formal-context-correction',laneVisitId:'reviewed-visit',actorId:'official'};
    await vault.refresh({...f.data,revision:3,scores:[corrected]});
    expect(vault.state.records[f.key]).toMatchObject({status:'received',history:[],score:corrected});expect(vault.state.records[f.key].score.contextReview).toBeUndefined();expect(vault.state.records[f.key].reason).toBeUndefined();
    await vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password);
    await reopened.capture(f.context,f.initial,score=>({...score,marks:[{id:'arrow',symbol:'8'}]}));
    expect(reopened.state.outbox[0].operation).toMatchObject({baseRevision:2,predecessorId:'formal-context-correction',laneVisitId:'reviewed-visit'});
    await reopened.capture(f.context,f.initial,score=>score,'undo');
    expect(reopened.state.outbox[1].operation.laneVisitId).toBe('reviewed-visit');expect(reopened.state.records[f.key].score.marks).toEqual(received.marks);
    expect(operation.laneVisitId).toBe('captured-visit');await reopened.lock();
  });
  it('does not retarget or discard queued original-context edits when a remote correction arrives',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'arrow',symbol:'9'}]}));
    await vault.capture({...f.context,laneVisitId:'later-scheduled-visit'},f.initial,score=>({...score,outOfOrder:true}));
    const queued=vault.state.outbox.map(item=>JSON.stringify(item.operation)),local=structuredClone(vault.state.records[f.key]);
    await vault.refresh({...f.data,revision:5,scores:[{...local.score,revision:4,lastOperationId:'official-correction',laneVisitId:'reviewed-visit',receivedAt:'2026-11-21T10:00:00Z'}]});
    expect(vault.state.outbox.map(item=>JSON.stringify(item.operation))).toEqual(queued);expect(vault.state.records[f.key]).toEqual(local);
    await vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(reopened.state.outbox.map(item=>JSON.stringify(item.operation))).toEqual(queued);expect(reopened.state.outbox.every(item=>item.operation.laneVisitId==='captured-visit')).toBe(true);
    await reopened.lock();
  });
});
