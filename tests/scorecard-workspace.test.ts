import {describe,expect,it} from 'vitest';
import {readKeeperScores} from '../src/client/ScoringReview';
import type {LocalState} from '../src/client/persistence';
import {createSampleData,defaultPreset} from '../src/domain/seed';
import {scoreRecordKey,type ScoreEnd,type Grant} from '../src/domain/types';

function example(){
  const sample=createSampleData(),entry=sample.entries[0],at='2026-11-24T18:00:00Z';
  const user={id:'keeper',email:'scorer@example.test',name:'Keeper',roles:['scorer' as const]};
  const grant:Grant={id:'first',userId:user.id,keeperId:user.id,keeperName:user.name,entryIds:[entry.id],eventId:entry.eventId,slot:'A',expiresAt:at,revoked:false};
  const score=(symbols:string[],partner=false):ScoreEnd=>({
    id:partner?'partner':'own',eventId:entry.eventId,entryId:entry.id,end:1,actorId:user.id,keeperId:partner?'other':user.id,keeperName:partner?'Other':user.name,
    marks:symbols.map((symbol,i)=>({symbol,id:String(i)})),orderKnown:false,outOfOrder:false,source:'digital',revision:1,
    lastOperationId:'op',clientAt:at,receivedAt:at,slot:partner?'B':'A',
  });
  const state:LocalState={bootstrap:{...sample,user,siteId:'site',generation:1,revision:1},records:{},outbox:[],selection:{},metrics:{saves:0,lastSaveMs:0,maxSaveMs:0,syncFailures:0,lastSyncAt:null}};
  const view=(double=false,order:'low'|'entered'='low')=>readKeeperScores(state,grant,defaultPreset,double,order)(entry.id,1);
  return {view,state,score};
}
describe('scoring roster and full card',()=>{
  it('distinguishes an absent end, unknowns, a partial miss and a received zero',()=>{
    const {view,state,score}=example();
    expect(view()).toMatchObject({total:null,complete:false,checked:false,status:'Pending'});
    for(const [values,total,checked] of [[['?','?','?'],null,false],[['M','?'],0,false],[['M','M','M'],0,true]] as const){
      state.bootstrap.scores=[score([...values])];
      expect(view()).toMatchObject({total,complete:checked,checked,received:true});
    }
  });
  it('shows only this keeper’s values and withholds agreement for a pending revision',()=>{
    const {view,state,score}=example();
    const a=score(['X','8','10']),b=score(['10','X','8'],true);
    state.bootstrap.scores=[b];
    expect(view(true)).toMatchObject({values:'—',matched:false,checked:false,total:null});
    state.bootstrap.scores.push(a);
    expect(view(true)).toMatchObject({values:'8 · 10 · X',matched:true,checked:true,total:28});
    expect(view(true,'entered').values).toBe('X · 8 · 10');
    const local={...a,revision:2,marks:score(['9','M','7']).marks};
    const key=scoreRecordKey(a);
    state.records[key]={score:local,status:'saved',history:[]};
    expect(view(true)).toMatchObject({total:16,values:'M · 7 · 9',checked:false,matched:false,received:false,disputed:false});
    state.records[key].status='conflict';
    expect(view(true)).toMatchObject({review:true,checked:false,received:false,status:'Review'});
  });
  it('reveals the other arrows only for the exact current received revision',()=>{
    const {view,state,score}=example();
    const a=score(['10','9','8']),b=score(['9','9','9'],true);
    const key=scoreRecordKey(a);
    state.bootstrap.scores=[a,b];
    state.records[key]={score:a,status:'received',history:[]};
    expect(view(true).differences?.map(row=>row.marks.map(mark=>mark.symbol))).toEqual([['8','9','10'],['9','9','9']]);
    for(const changed of [{revision:2},{lastOperationId:'replaced'},{receivedAt:''}]){
      state.records[key]={score:{...a,...changed},status:'received',history:[]};
      expect(view(true).differences).toBeUndefined();
      expect(view(true).disputed).toBe(false);
    }
    state.records[key]={score:a,status:'saved',history:[]};
    expect(view(true).differences).toBeUndefined();
    state.records[key]={score:a,status:'received',history:[]};
    state.bootstrap.scores=[b];
    expect(view(true).differences).toBeUndefined();
  });
  it('uses the current policy when showing a retained paper and digital pair',()=>{
    const {view,state,score}=example();
    const digital=score(['8','9','10']),paper={...score(['9','10','8'],true),source:'paper' as const,evidenceId:'page',evidencePage:1,writtenTotal:27};
    state.bootstrap.scores=[digital,paper];
    expect(view(true)).toMatchObject({checked:false,status:'Paper check pending'});
    expect(view(false)).toMatchObject({checked:true,status:'Received'});
    state.bootstrap.scores=[digital,{...paper,writtenTotal:26}];
    expect(view(false).checked).toBe(false);
  });
  it('never checks equal totals with different marks, a wrong visit or a different round',()=>{
    const {view,state,score}=example();
    const a=score(['8','8','10']),b=score(['8','9','9'],true);
    state.bootstrap.scores=[a,b];
    expect(view(true)).toMatchObject({total:26,disputed:true,matched:false,checked:false});
    state.bootstrap.scores=[a,{...b,marks:a.marks,laneVisitId:'later'}];
    expect(view(true).checked).toBe(false);
    state.bootstrap.scores=[a,{...b,marks:a.marks,roundId:'other'}];
    expect(view(true).checked).toBe(false);
    expect(view(false).checked).toBe(true);
  });
});
