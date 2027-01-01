import {test} from '../empty-workspace';
import {expect,type APIRequestContext} from '@playwright/test';
import {postFixtureLogin} from '../auth-browser';
import type {Bootstrap,Grant,Health,OperationReceipt,ScoreEnd,ScoreOperation,User} from '../../src/domain/types';
import type {AudienceResults} from '../../src/domain/audiences';

const password='Local-test-password-18349';
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
  const response=body===undefined?await client.get('/api'+path):path==='/login'?await postFixtureLogin(client,{data:body}):await client.post('/api'+path,{data:body});
  expect(response.ok(),`${path}: ${response.status()} ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

test('D1 receipts are idempotent, independent keepers remain blind, and concurrent edits cannot overwrite silently',async({playwright,emptyOrigin:origin})=>{
  const owner=await playwright.request.newContext({baseURL:origin,extraHTTPHeaders:{Origin:origin}});
  const reviewer=await playwright.request.newContext({baseURL:origin,extraHTTPHeaders:{Origin:origin}});
  const anonymous=await playwright.request.newContext({baseURL:origin});
  const keeper=await playwright.request.newContext({baseURL:origin,extraHTTPHeaders:{Origin:origin}});
  try{
    const state=await json<{initialized:boolean}>(owner,'/session');
    const credentials={name:'Local Test Owner',email:'owner@local-club.test',password};
    await json(owner,state.initialized?'/login':'/setup',credentials);
    await json(owner,'/admin/seed',{});
    const boot=await json<Bootstrap>(owner,'/bootstrap');
    const uid=crypto.randomUUID(),sample=boot.events.find(e=>boot.presets.some(p=>p.id===e.presetId&&p.version===e.presetVersion&&p.arrowsPerEnd===3))!;
    const event={...sample,id:'integrity-'+uid,name:'Private integrity fixture',recordPolicy:'double' as const,spectatorLive:true,venueLive:true,spectatorIdentity:'numbers' as const,venueIdentity:'numbers' as const};
    const savedEvent=await json<{item:typeof event}>(owner,'/admin/events',{item:event});
    const entry={...boot.entries.find(e=>e.eventId===sample.id)!,id:'entry-'+uid,eventId:event.id,groupId:null,laneId:null};
    await json(owner,'/admin/entries',{item:entry});
    const grantA:Grant={id:'grant-a-'+uid,userId:boot.user.id,keeperId:boot.user.id,keeperName:boot.user.name,eventId:event.id,entryIds:[entry.id],slot:'A',expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false};
    await json(owner,'/admin/grants',{item:grantA});
    const email=`keeper-${uid}@local-club.test`;
    const invitation=await json<{token:string}>(owner,'/admin/invites',{email,name:'Independent Keeper',roles:['scorer']});
    const enrolled=await json<{user:User}>(keeper,'/invites/accept',{token:invitation.token,email,name:'Independent Keeper',password});
    const grantB:Grant={...grantA,id:'grant-b-'+uid,userId:enrolled.user.id,keeperId:enrolled.user.id,keeperName:enrolled.user.name,slot:'B'};
    await json(owner,'/admin/grants',{item:grantB});
    // Even an administrator must not export another independent keeper's records.
    const blocked=await owner.get('/api/export');
    expect(blocked.status()).toBe(403);
    expect((await blocked.json()).error).toContain('You’re scoring in a round with two records');
    const limited=await json(owner,'/health');
    expect(limited).toEqual({status:'limited',database:'ok',build:expect.any(String)});
    const reviewEmail=`reviewer-${uid}@local-club.test`;
    const invite=await json<{token:string}>(owner,'/admin/invites',{email:reviewEmail,name:'Health reviewer',roles:['admin']});
    await json(reviewer,'/invites/accept',{token:invite.token,email:reviewEmail,name:'Health reviewer',password});
    const prepared=await json<Bootstrap>(owner,'/bootstrap');
    const visit=prepared.laneVisits.find(v=>v.entryId===entry.id&&(v.roundId??v.eventId)===event.id)!;expect(visit).toBeTruthy();
    const makeOperation=(grant:Grant,symbols:string[],baseRevision=0,predecessorId:string|null=null):ScoreOperation=>({
      id:crypto.randomUUID(),siteId:boot.siteId,generation:boot.generation,deviceId:'browser-integrity-fixture',grantId:grant.id,eventId:event.id,entryId:entry.id,keeperId:grant.keeperId,slot:grant.slot,end:1,baseRevision,predecessorId,laneVisitId:visit.id,
      marks:symbols.map(symbol=>({id:crypto.randomUUID(),symbol})),orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:new Date().toISOString(),
    });
    const send=async(client:APIRequestContext,op:ScoreOperation)=>(await json<{receipts:OperationReceipt[]}>(client,'/operations',{operations:[op]})).receipts[0];
    const a=makeOperation(grantA,['9','8','10']);
    const beforeMismatch=await json<Bootstrap>(owner,'/bootstrap');
    const mismatched=await owner.post('/api/operations',{headers:{'X-OpenNock-User':enrolled.user.id},data:{operations:[a]}});
    expect(mismatched.status()).toBe(401);
    expect(await mismatched.json()).not.toHaveProperty('receipts');
    const afterMismatch=await json<Bootstrap>(owner,'/bootstrap');
    expect(afterMismatch.revision).toBe(beforeMismatch.revision);
    expect(afterMismatch.scores).toEqual(beforeMismatch.scores);
    const matching=await owner.post('/api/operations',{headers:{'X-OpenNock-User':boot.user.id},data:{operations:[a]}});
    expect(matching.ok()).toBe(true);
    expect((await matching.json()).receipts).toMatchObject([{operationId:a.id,status:'received',revision:1}]);
    // Retrying an uncertain delivery must return its original receipt, without a second score version.
    expect(await send(owner,a)).toMatchObject({status:'duplicate',revision:1});
    const replayByOtherActor=await send(keeper,a);
    expect(replayByOtherActor).toMatchObject({status:'rejected'});
    expect(replayByOtherActor.revision).toBeUndefined();
    expect(replayByOtherActor.receivedAt).toBeUndefined();
    expect(await send(owner,{...a,marks:[{id:'changed-payload',symbol:'7'}]})).toMatchObject({status:'rejected'});
    const blindB=await json<Bootstrap>(keeper,'/bootstrap');
    expect(blindB.scores.filter(s=>s.entryId===entry.id)).toEqual([]);
    const partial=makeOperation(grantB,['8']);
    expect(await send(keeper,partial)).toMatchObject({status:'received',revision:1});
    const blindA=await json<Bootstrap>(owner,'/bootstrap');
    expect(blindA.scores.filter(s=>s.entryId===entry.id).map(s=>s.slot)).toEqual(['A']);
    const token=savedEvent.item.publicToken!;
    const publicDuringScoring=await owner.get(`/api/public/${token}`);
    expect([403,404]).toContain(publicDuringScoring.status());
    const anonymousDuring=await json<AudienceResults>(anonymous,`/public/${token}`);
    expect(anonymousDuring.rows.find(r=>r.archerNumber===entry.archerNumber)).toMatchObject({total:null,rank:null,gap:null});
    const complete=makeOperation(grantB,['8','10','9'],1,partial.id);
    expect(await send(keeper,complete)).toMatchObject({status:'received',revision:2});
    for(const client of [owner,keeper]){
      const data=await json<Bootstrap>(client,'/bootstrap');
      expect(data.scores.filter(s=>s.entryId===entry.id).map(s=>s.slot).sort()).toEqual(['A','B']);
    }
    const denied=await keeper.post('/api/admin/seed',{data:{}});
    expect(denied.status()).toBe(403);
    const forged=await owner.post('/api/operations',{headers:{Origin:'https://another-origin.invalid'},data:{operations:[]}});
    expect(forged.status()).toBe(403);
    const outside=makeOperation(grantB,['1']);outside.entryId=boot.entries[0].id;
    expect(await send(keeper,outside)).toMatchObject({status:'rejected'});
    const branches=[makeOperation(grantA,['6','8','10'],1,a.id),makeOperation(grantA,['7','8','10'],1,a.id)];
    const receipts=await Promise.all(branches.map(op=>send(owner,op)));
    expect(receipts.filter(r=>r.status==='received')).toHaveLength(1);
    const loser=receipts.findIndex(r=>r.status!=='received');
    expect(['blocked','conflict']).toContain(receipts[loser].status);
    if(receipts[loser].status==='blocked')expect(await send(owner,branches[loser])).toMatchObject({status:'conflict'});
    const conflicted=await json<Bootstrap>(owner,'/bootstrap');
    expect(conflicted.scores.find(s=>s.entryId===entry.id&&s.slot==='A')).toMatchObject({revision:2,conflict:true});
    expect(await send(owner,branches[loser])).toMatchObject({status:'conflict'});
    // Resolving a record clears its current alarm without deleting its conflict receipt.
    expect(await json(owner,'/health')).toEqual(limited);
    const beforeResolution=await json<Health>(reviewer,'/health');
    expect(beforeResolution.conflicts).toBeGreaterThan(0);
    expect(beforeResolution.alerts.some(alert=>alert.code==='SCORE_CONFLICTS')).toBe(true);
    const record=conflicted.scores.find(s=>s.entryId===entry.id&&s.slot==='A')!;
    const dispute=await json<{version:number;alternatives:{symbols:string[]}[]}>(owner,'/score-conflicts?scoreId='+encodeURIComponent(record.id));
    expect(dispute.alternatives.map(row=>row.symbols)).toEqual([branches[loser].marks.map(m=>m.symbol)]);
    const correction={operationId:crypto.randomUUID(),scoreId:record.id,expectedRevision:record.revision,conflictVersion:dispute.version,
      marks:record.marks,orderKnown:record.orderKnown,outOfOrder:record.outOfOrder,
      reason:'Reviewed retained concurrent submissions and confirmed this record.'};
    expect((await keeper.get('/api/score-conflicts?scoreId='+encodeURIComponent(record.id))).status()).toBe(404);
    for(const conflictVersion of [undefined,dispute.version+1]){
      const stale=await owner.post('/api/corrections',{data:{...correction,conflictVersion}});
      expect(stale.status()).toBe(409);
    }
    const resolved=await json<{score:ScoreEnd;receipt:OperationReceipt}>(owner,'/corrections',correction);
    expect(resolved.score).toMatchObject({revision:3,conflict:false});
    expect(await json(owner,'/health')).toEqual(limited);
    const afterResolution=await json<Health>(reviewer,'/health');
    expect(afterResolution.conflicts).toBe(beforeResolution.conflicts-1);
    expect(afterResolution.alerts.some(alert=>alert.code==='SCORE_CONFLICTS')).toBe(afterResolution.conflicts>0);
    expect(await send(owner,branches[loser])).toMatchObject({status:'conflict'});
    const retried=await json<{score:ScoreEnd;receipt:OperationReceipt}>(owner,'/corrections',correction);
    expect(retried.receipt).toEqual(resolved.receipt);
    expect(retried.score).toMatchObject({revision:3,conflict:false});
    expect(await json(owner,'/health')).toEqual(limited);
    expect((await json<Health>(reviewer,'/health')).conflicts).toBe(afterResolution.conflicts);

    // A task-specific assignment cannot be used as a scoring or correction credential.
    const checkInGrant:Grant={...grantB,id:'check-in-'+uid,actions:['check-in']};
    await json(owner,'/admin/grants',{item:checkInGrant});
    expect(await send(keeper,makeOperation(checkInGrant,['9','8','10']))).toMatchObject({status:'rejected',reason:expect.stringContaining('does not authorize scoring')});
    const keeperBoot=await json<Bootstrap>(keeper,'/bootstrap');
    const keeperRecord=keeperBoot.scores.find(s=>s.entryId===entry.id&&s.slot==='B')!;
    const keeperCorrection={operationId:crypto.randomUUID(),scoreId:keeperRecord.id,expectedRevision:keeperRecord.revision,marks:keeperRecord.marks,orderKnown:true,outOfOrder:false,reason:'Reviewed this original record.'};
    expect((await keeper.post('/api/corrections',{data:keeperCorrection})).status()).toBe(403);
    const versionedGrant=keeperBoot.grants.find(g=>g.id===grantB.id)!;
    await json(owner,'/admin/grants',{item:{...versionedGrant,actions:['score','correct']}});
    const corrected=await json<{score:ScoreEnd}>(keeper,'/corrections',keeperCorrection);
    expect(corrected.score.revision).toBe(keeperRecord.revision+1);
    expect((await keeper.post('/api/corrections',{data:{...keeperCorrection,operationId:crypto.randomUUID(),scoreId:resolved.score.id,expectedRevision:resolved.score.revision}})).status()).toBe(403);
  }finally{await owner.dispose();await reviewer.dispose();await keeper.dispose();await anonymous.dispose();}
});
