import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {assignmentAt,effectiveGroupEntries} from '../src/domain/assignments';
import {scoreRecordKey,type Entry,type Grant,type LaneVisit,type Movement,type Round,type ScoreEnd,type ScoreOperation,type User} from '../src/domain/types';
import {saveMovement} from '../src/server/movements';
import {prepareRoundLaneVisits} from '../src/server/round-lanes';
import {loadRound} from '../src/server/rounds';
import {receive} from '../src/server/operations';
import {operation} from '../src/server/validation';
import {commit,get,hash,list,site,type Change,type Env} from '../src/server/db';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const sql of databases.splice(0))sql.close();});
async function fixture(memberCount=2,second:{patch?:Partial<Entry>;copies?:number;otherLane?:string|null}={}){
  const sql=new DatabaseSync(':memory:');databases.push(sql);
  for(const migration of ['0001_initial.sql','0002_operation_journal.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  let beforeBatch:(()=>Promise<void>)|undefined,afterMovementLookup:(()=>Promise<void>)|undefined,lastBatchSize=0;
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
    bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit exceeded');return new Statement(this.query,values);}
    async first(){const result=sql.prepare(this.query).get(...this.values)??null;if(this.query.startsWith('SELECT * FROM aggregates')&&this.values[1]==='movements'&&afterMovementLookup){const after=afterMovementLookup;afterMovementLookup=undefined;await after();}return result;}
    async all(){return {success:true,results:sql.prepare(this.query).all(...this.values)};}
  }
  const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const before=beforeBatch;beforeBatch=undefined;if(before)await before();lastBatchSize=statements.length;sql.exec('BEGIN');try{const results=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
  const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},keeper:User={id:'keeper',name:'Keeper',email:'keeper@example.test',roles:['scorer']},mover:User={id:'mover',name:'Lane official',email:'mover@example.test',roles:['scorer']};
  for(const user of [owner,keeper,mover])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  const sample=createSampleData('movements'),event={...sample.events[0],status:'active' as const},preset={...sample.presets[0],ends:6,arrowsPerEnd:1};
  const group={...sample.groups[0],id:'group-1',laneId:'lane-1'},otherGroup={...group,id:'group-2',name:'Other group',entryIds:[] as string[],...(second.otherLane===undefined?{}:{laneId:second.otherLane})};
  const members:Entry[]=Array.from({length:memberCount},(_,i)=>({...sample.entries[0],id:`entry-${i}`,archerId:`person-${i}`,archerNumber:String(i+1),groupId:group.id,laneId:null,distance:i%2?25:18,unit:i%2?'yd':'m',face:i%2?'60 cm':'40 cm'}));group.entryIds=members.map(e=>e.id);
  const joiner:Entry={...members[0],id:'joiner',archerId:'other-person',archerNumber:'9001',groupId:null,laneId:'lane-2',...second.patch},entries=[...members,joiner,...Array.from({length:(second.copies??1)-1},(_,i)=>({...joiner,id:'extra-'+i}))];
  otherGroup.entryIds=entries.filter(e=>e.groupId===otherGroup.id).map(e=>e.id);
  const round:Round={id:event.id,eventId:event.id,name:'Round 1',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',sealedAt:'2026-11-21T09:00:00.000Z',policyDeclarations:[{id:'policy',policy:'single',kind:'initial',effectiveAt:'2026-11-21T09:00:00.000Z',actorId:owner.id,scope:'whole-round'}]};
  const grant:Grant={id:'keeper-grant',userId:keeper.id,keeperId:keeper.id,keeperName:keeper.name,eventId:event.id,roundId:round.id,policyDeclarationId:'policy',entryIds:members.map(e=>e.id),slot:'A',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
  const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
  await save([{collection:'events',id:event.id,before:null,body:event},{collection:'rounds',id:round.id,before:null,body:round},{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},...entries.map(e=>({collection:'entries',id:e.id,before:null,body:e})),...[group,otherGroup].map(g=>({collection:'groups',id:g.id,before:null,body:g})),...['lane-1','lane-2','lane-3'].map(id=>({collection:'lanes',id,before:null,body:{id,name:id,distance:70,unit:'m',face:'122 cm'}})),{collection:'grants',id:grant.id,before:null,body:grant}]);
  const state=await site(db),context=(await loadRound(db,state,{eventId:event.id,roundId:round.id}))!;
  const visits=await prepareRoundLaneVisits(db,state,context,entries.map(e=>e.id),owner);await save(visits);const initial=visits.map(c=>c.body as LaneVisit);
  const currentVisits=()=>list<LaneVisit>(db,1,'laneVisits');
  const input=async({id=crypto.randomUUID(),kind='group-move',firstEnd=2,groupId=group.id as string|null,entryId=undefined as string|undefined,laneId='lane-2' as string|null,affected=members}: {id?:string;kind?:'group-move'|'entry-assignment'|'entry-setup';firstEnd?:number;groupId?:string|null;entryId?:string;laneId?:string|null;affected?:Entry[]}={})=>{
    const laneVisits=await currentVisits();
    return {id,eventId:event.id,roundId:round.id,kind,firstEnd,groupId,entryId,laneId,reason:'Explicit future assignment',entries:affected.map(entry=>{const assignment=assignmentAt({laneVisits},{eventId:event.id,roundId:round.id,entryId:entry.id,end:firstEnd});return {entryId:entry.id,expectedVisitId:assignment.status==='resolved'?assignment.visit.id:null,bow:entry.bow,division:entry.division,distance:entry.distance,unit:entry.unit??preset.unit,face:entry.face??preset.face};})};
  };
  const command=(patch:Partial<ScoreOperation>={}):ScoreOperation=>({id:crypto.randomUUID(),siteId:state.site_id,generation:1,deviceId:'device',grantId:grant.id,eventId:event.id,roundId:round.id,policyDeclarationId:'policy',entryId:members[0].id,keeperId:keeper.id,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:[{id:'arrow',symbol:'9'}],orderKnown:false,outOfOrder:false,source:'digital',kind:'marks',clientAt:'1900-01-01T00:00:00.000Z',laneVisitId:initial.find(v=>v.entryId===members[0].id)!.id,...patch});
  const counts=()=>['mutations','journal','audit','aggregates','operations'].map(table=>Number(sql.prepare('SELECT COUNT(*) n FROM '+table).get()!.n));
  return {sql,db,env,owner,keeper,mover,event,preset,round,group,otherGroup,members,joiner,entries,grant,initial,currentVisits,input,command,save,counts,beforeNextCommit:(action:()=>Promise<void>)=>{beforeBatch=action;},afterNextMovementLookup:(action:()=>Promise<void>)=>{afterMovementLookup=action;},lastBatchSize:()=>lastBatchSize};
}

describe('atomic effective-end movement',()=>{
  it('moves and revisits a group with immutable per-entry setup, distinct visits, original membership and unchanged keeper authority',async()=>{
    const f=await fixture(),old=f.initial,firstInput=await f.input(),first=await saveMovement(f.env,f.owner,firstInput);
    expect(first.visits).toHaveLength(2);expect(first.visits.map(v=>[v.distance,v.unit,v.face])).toEqual([[18,'m','40 cm'],[25,'yd','60 cm']]);
    for(const visit of old)expect((await get<LaneVisit>(f.db,1,'laneVisits',visit.id))!.body).toEqual(visit);
    let laneVisits=await f.currentVisits();for(const entry of f.members){expect(assignmentAt({laneVisits},{eventId:f.event.id,roundId:f.round.id,entryId:entry.id,end:1})).toMatchObject({status:'resolved',visit:{laneId:'lane-1'}});expect(assignmentAt({laneVisits},{eventId:f.event.id,roundId:f.round.id,entryId:entry.id,end:2})).toMatchObject({status:'resolved',visit:{laneId:'lane-2',sequence:2}});}
    const revisit=await saveMovement(f.env,f.owner,await f.input({firstEnd:3,laneId:'lane-1'}));expect(revisit.visits.every(v=>v.sequence===3&&v.laneId==='lane-1')).toBe(true);expect(revisit.visits.every(v=>!old.some(o=>o.id===v.id))).toBe(true);
    laneVisits=await f.currentVisits();expect(effectiveGroupEntries({laneVisits,entries:f.entries},{eventId:f.event.id,roundId:f.round.id,groupId:f.group.id,end:3}).map(e=>e.id)).toEqual(f.members.map(e=>e.id));
    expect((await get<Grant>(f.db,1,'grants',f.grant.id))!.body).toEqual(f.grant);expect((await get<Entry>(f.db,1,'entries',f.members[0].id))!.body).toEqual(f.members[0]);
    expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='round-movement'").get()!.n).toBe(2);
  });
  it('joins and leaves with explicit inherited/future assignments without granting a keeper the new entry',async()=>{
    const f=await fixture();await saveMovement(f.env,f.owner,await f.input());
    const bad=await f.input({kind:'entry-assignment',entryId:f.joiner.id,affected:[f.joiner],laneId:'lane-1'});await expect(saveMovement(f.env,f.owner,bad)).rejects.toMatchObject({status:400});
    const joined=await saveMovement(f.env,f.owner,{...bad,id:'join',laneId:'lane-2'});expect(joined.visits[0]).toMatchObject({groupId:f.group.id,laneId:'lane-2',entryId:f.joiner.id});
    const grant=await get<Grant>(f.db,1,'grants',f.grant.id);expect(grant!.body.entryIds).not.toContain(f.joiner.id);
    const foreign=f.command({id:'joiner-not-authorized',entryId:f.joiner.id,end:2,laneVisitId:joined.visits[0].id});expect(await receive(f.env,f.keeper,foreign)).toMatchObject({status:'rejected'});
    const left=await saveMovement(f.env,f.owner,await f.input({kind:'entry-assignment',firstEnd:3,groupId:null,entryId:f.joiner.id,laneId:null,affected:[f.joiner]}));expect(left.visits[0]).toMatchObject({groupId:null,laneId:null,previousVisitId:joined.visits[0].id});
    const laneVisits=await f.currentVisits();expect(effectiveGroupEntries({laneVisits,entries:f.entries},{eventId:f.event.id,roundId:f.round.id,groupId:f.group.id,end:2}).map(e=>e.id)).toContain(f.joiner.id);expect(effectiveGroupEntries({laneVisits,entries:f.entries},{eventId:f.event.id,roundId:f.round.id,groupId:null,end:3}).map(e=>e.id)).toContain(f.joiner.id);
  });
  it('retains one actor-bound receipt for retries and rejects changed payloads, actors, missing members and stale visits',async()=>{
    const f=await fixture(),input=await f.input(),first=await saveMovement(f.env,f.owner,input),before=f.counts();
    expect(await saveMovement(f.env,f.owner,input)).toEqual(first);expect(f.counts()).toEqual(before);
    await expect(saveMovement(f.env,f.owner,{...input,laneId:'lane-3'})).rejects.toMatchObject({status:409});await expect(saveMovement(f.env,f.mover,input)).rejects.toMatchObject({status:403});
    await expect(saveMovement(f.env,f.owner,{...input,id:'stale'})).rejects.toMatchObject({status:409});
    const next=await f.input({firstEnd:3});await expect(saveMovement(f.env,f.owner,{...next,entries:next.entries.slice(0,1)})).rejects.toMatchObject({status:409});expect(f.counts()).toEqual(before);
  });
  it('requires explicit scoped lane capability for every entry and rejects a permission revocation inside the commit race',async()=>{
    const f=await fixture(),input=await f.input();await expect(saveMovement(f.env,f.keeper,input)).rejects.toMatchObject({status:403});
    const permission:Grant={...f.grant,id:'move-authority',userId:f.mover.id,actions:['assign-lane'],entryIds:[f.members[0].id]};await f.save([{collection:'grants',id:permission.id,before:null,body:permission}]);
    await expect(saveMovement(f.env,f.mover,input)).rejects.toMatchObject({status:403});
    const partial=await get<Grant>(f.db,1,'grants',permission.id),full={...permission,entryIds:f.members.map(e=>e.id)};await f.save([{collection:'grants',id:permission.id,before:partial,body:full}]);
    f.beforeNextCommit(async()=>{const current=await get<Grant>(f.db,1,'grants',permission.id);await f.save([{collection:'grants',id:permission.id,before:current,body:{...full,revoked:true}}]);});
    await expect(saveMovement(f.env,f.mover,input)).rejects.toMatchObject({status:409});expect(await list(f.db,1,'movements')).toEqual([]);expect(await f.currentVisits()).toHaveLength(f.initial.length);
  });
  it('gives someone without lane permission the same answer whether or not scores have arrived',async()=>{
    const f=await fixture(),input=await f.input({firstEnd:1}),refused={status:403,message:'You need permission to change these assignments.'};
    await expect(saveMovement(f.env,f.mover,input)).rejects.toMatchObject(refused);
    expect(await receive(f.env,f.keeper,f.command({laneVisitId:f.initial.find(visit=>visit.entryId===f.members[0].id)!.id}))).toMatchObject({status:'received'});
    await expect(saveMovement(f.env,f.owner,input)).rejects.toMatchObject({status:409,message:expect.stringContaining('Received scores')});
    await expect(saveMovement(f.env,f.mover,input)).rejects.toMatchObject(refused);
  });
  it('lets a mover change where archers shoot, but not their bow, division, distance or target face',async()=>{
    const f=await fixture(),permission:Grant={...f.grant,id:'move-authority',userId:f.mover.id,actions:['assign-lane'],entryIds:f.entries.map(e=>e.id)};await f.save([{collection:'grants',id:permission.id,before:null,body:permission}]);
    const only=[f.members[0]],setup=await f.input({kind:'entry-setup',entryId:only[0].id,laneId:'lane-1',affected:only}),move=await f.input(),join=await f.input({kind:'entry-assignment',entryId:f.joiner.id,laneId:'lane-1',affected:[f.joiner]}),before=f.counts();
    await expect(saveMovement(f.env,f.mover,setup)).rejects.toMatchObject({status:403});
    for(const change of [{bow:'Compound'},{division:'Another division'},{distance:30},{unit:'yd' as const},{face:'80 cm'}])for(const input of [setup,move,join]){
      const changed={...input,entries:input.entries.map((entry,index)=>index?entry:{...entry,...change})};
      await expect(saveMovement(f.env,f.mover,changed),input.kind+JSON.stringify(change)).rejects.toMatchObject({status:403,message:expect.stringContaining('Only an organizer')});
    }
    expect(f.counts()).toEqual(before);
    expect((await saveMovement(f.env,f.mover,move)).visits.map(visit=>[visit.laneId,visit.distance,visit.setup!.bow])).toEqual(f.members.map(entry=>['lane-2',entry.distance,entry.bow]));
    expect((await saveMovement(f.env,f.owner,await f.input({kind:'entry-setup',firstEnd:3,entryId:only[0].id,affected:only}))).visits).toHaveLength(1);
  });
  it('gives a mover their receipt again only while they may still change every entry',async()=>{
    const f=await fixture(),permission:Grant={...f.grant,id:'move-authority',userId:f.mover.id,actions:['assign-lane'],entryIds:f.members.map(e=>e.id)};await f.save([{collection:'grants',id:permission.id,before:null,body:permission}]);
    const input=await f.input(),first=await saveMovement(f.env,f.mover,input);expect(await saveMovement(f.env,f.mover,input)).toEqual(first);
    for(const patch of [{entryIds:[f.members[0].id]},{actions:['check-in'] as Grant['actions']},{expiresAt:'2020-01-01T00:00:00.000Z'},{revoked:true}]){
      await f.save([{collection:'grants',id:permission.id,before:await get<Grant>(f.db,1,'grants',permission.id),body:{...permission,...patch}}]);
      await expect(saveMovement(f.env,f.mover,input),JSON.stringify(patch)).rejects.toMatchObject({status:403});
    }
    expect(await list(f.db,1,'movements')).toHaveLength(1);expect((await get<Movement>(f.db,1,'movements',input.id))!.body).toEqual(first.movement);
  });
  it('uses an omitted round only as event-wide task authority while scoring remains bound to the legacy round',async()=>{
    const f=await fixture(),second:Round={...f.round,id:'round-2',name:'Round 2',ordinal:2},permission:Grant={...f.grant,id:'event-task',userId:f.mover.id,roundId:undefined,policyDeclarationId:undefined,actions:['assign-lane']};
    await f.save([{collection:'rounds',id:second.id,before:null,body:second},{collection:'grants',id:permission.id,before:null,body:permission}]);
    const input={...await f.input({firstEnd:1}),roundId:second.id,entries:(await f.input()).entries.map(entry=>({...entry,expectedVisitId:null}))};
    expect((await saveMovement(f.env,f.mover,input)).visits.every(visit=>visit.roundId===second.id)).toBe(true);
    const current=await get<Grant>(f.db,1,'grants',permission.id);await f.save([{collection:'grants',id:permission.id,before:current,body:{...permission,roundId:f.round.id}}]);
    await expect(saveMovement(f.env,f.mover,{...input,id:'wrong-round',firstEnd:2,entries:(await list<LaneVisit>(f.db,1,'laneVisits')).filter(visit=>visit.roundId===second.id).map(visit=>({...input.entries.find(entry=>entry.entryId===visit.entryId)!,expectedVisitId:visit.id}))})).rejects.toMatchObject({status:403});
    const legacy=await get<Grant>(f.db,1,'grants',f.grant.id);await f.save([{collection:'grants',id:f.grant.id,before:legacy,body:{...f.grant,roundId:undefined,policyDeclarationId:undefined}}]);
    expect(await receive(f.env,f.keeper,f.command({id:'legacy-cannot-score-new-round',roundId:second.id}))).toMatchObject({status:'rejected',reason:expect.stringMatching(/round or policy/)});
  });
  it('returns the original receipt if an identical retry commits between lookup and stale-preview validation',async()=>{
    const f=await fixture(),input=await f.input();let original:Awaited<ReturnType<typeof saveMovement>>|undefined;
    f.afterNextMovementLookup(async()=>{original=await saveMovement(f.env,f.owner,input);});
    expect(await saveMovement(f.env,f.owner,input)).toEqual(original);expect(await list(f.db,1,'movements')).toHaveLength(1);expect(await f.currentVisits()).toHaveLength(f.initial.length+f.members.length);
    expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='round-movement'").get()!.n).toBe(1);
  });
  it('captures setup changes without moving the entry or claiming that prior equipment checks approve the new setup',async()=>{
    const f=await fixture(),input=await f.input({kind:'entry-setup',entryId:f.members[0].id,laneId:'lane-1',affected:[f.members[0]]}),changed={...input,entries:input.entries.map(entry=>({...entry,bow:'Compound',division:'Open',distance:30,unit:'yd' as const,face:'80 cm'}))};
    await expect(saveMovement(f.env,f.owner,{...changed,laneId:'lane-2'})).rejects.toMatchObject({status:400});
    const result=await saveMovement(f.env,f.owner,changed);expect(result.visits[0]).toMatchObject({groupId:f.group.id,laneId:'lane-1',distance:30,unit:'yd',face:'80 cm',setup:{bow:'Compound',division:'Open'}});
    expect(result.warnings.join(' ')).toMatch(/Equipment readiness needs review/);expect((await get<Movement>(f.db,1,'movements',result.movement.id))!.body.warnings).toEqual(result.warnings);
    expect((await get<Entry>(f.db,1,'entries',f.members[0].id))!.body).toEqual(f.members[0]);expect((await get<LaneVisit>(f.db,1,'laneVisits',input.entries[0].expectedVisitId!))!.body).toEqual(f.initial.find(visit=>visit.id===input.entries[0].expectedVisitId));
  });
  it('blocks damaged history for a possible member while allowing an unrelated group to move',async()=>{
    const f=await fixture(),original=f.initial.find(visit=>visit.entryId===f.joiner.id)!,fork={...original,id:'unrelated-root'};await f.save([{collection:'laneVisits',id:fork.id,before:null,body:fork}]);
    expect((await saveMovement(f.env,f.owner,await f.input())).visits).toHaveLength(f.members.length);
    await expect(saveMovement(f.env,f.owner,await f.input({kind:'entry-assignment',entryId:f.joiner.id,affected:[f.joiner]}))).rejects.toMatchObject({status:409});
    const other=await fixture(),old=other.initial.find(visit=>visit.entryId===other.members[0].id)!,record=await get<LaneVisit>(other.db,1,'laneVisits',old.id);await other.save([{collection:'laneVisits',id:old.id,before:record,body:{...old,lastEnd:1}}]);
    await expect(saveMovement(other.env,other.owner,await other.input())).rejects.toMatchObject({status:409});expect(await list(other.db,1,'movements')).toEqual([]);
  });
  it('allows only one atomic winner for competing moves and refuses earlier insertion or received-end reinterpretation',async()=>{
    const f=await fixture(),input=await f.input(),results=await Promise.allSettled([saveMovement(f.env,f.owner,input),saveMovement(f.env,f.owner,{...input,id:'other-move',laneId:'lane-3'})]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect((results.find(r=>r.status==='rejected') as PromiseRejectedResult).reason).toMatchObject({status:409});
    await expect(saveMovement(f.env,f.owner,await f.input({firstEnd:1,laneId:'lane-3'}))).rejects.toMatchObject({status:409});
    const current=(await f.currentVisits()).find(v=>v.entryId===f.members[0].id&&v.sequence===2)!;expect(await receive(f.env,f.keeper,f.command({end:2,laneVisitId:current.id}))).toMatchObject({status:'received'});
    await expect(saveMovement(f.env,f.owner,await f.input({firstEnd:2,laneId:'lane-1'}))).rejects.toMatchObject({status:409});
    expect((await saveMovement(f.env,f.owner,await f.input({firstEnd:3,laneId:'lane-1'}))).visits).toHaveLength(2);
  });
  it('retains a queued original first head and command bytes for context review after movement, and prevents ordinary context changes',async()=>{
    const f=await fixture(),queued=f.command({end:2}),original=JSON.stringify(operation.parse(queued));const moved=await saveMovement(f.env,f.owner,await f.input());
    expect(await receive(f.env,f.keeper,queued)).toMatchObject({status:'received',revision:1});const score=(await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(queued)))!.body;
    expect(score).toMatchObject({laneVisitId:queued.laneVisitId,contextReview:{expectedVisitId:moved.visits.find(v=>v.entryId===queued.entryId)!.id}});
    const row=f.sql.prepare('SELECT body,payload_hash FROM operations WHERE id=?').get(queued.id)!;expect(row).toEqual({body:original,payload_hash:await hash(original)});
    const continued={...queued,id:'continued-original',baseRevision:1,predecessorId:queued.id,marks:[{id:'arrow',symbol:'8'}]};expect(await receive(f.env,f.keeper,continued)).toMatchObject({status:'received',revision:2});
    const retained=(await get<ScoreEnd>(f.db,1,'scores',score.id))!.body;expect(retained.contextReview).toEqual(score.contextReview);expect(retained.laneVisitId).toBe(queued.laneVisitId);
    expect(await receive(f.env,f.keeper,{...continued,id:'silent-retarget',baseRevision:2,predecessorId:continued.id,laneVisitId:score.contextReview!.expectedVisitId!})).toMatchObject({status:'rejected'});
    expect((await get<ScoreEnd>(f.db,1,'scores',score.id))!.body).toEqual(retained);expect(await receive(f.env,f.keeper,queued)).toMatchObject({status:'duplicate'});
  });
  it('rejects changed provenance and invalid evidence without overwriting a sorted paper end',async()=>{
    const f=await fixture(),grant={...f.grant,id:'import-grant',mode:'paper'};
    const sheet={id:'sheet',kind:'scorecard',eventId:f.event.id,roundId:f.round.id,slot:'A',
     pages:[{page:1,status:'bound',entryId:f.members[0].id}],hash:'original'};
    const files=[sheet,{...sheet,id:'photo',kind:'target'},{...sheet,id:'gone',deletion:{at:'2026-01-01'}},
     {...sheet,id:'wrong',entryId:f.members[1].id}];
    await f.save([{collection:'grants',id:grant.id,before:null,body:grant},
     ...files.map(body=>({collection:'evidence',id:body.id,before:null,body}))]);
    const first=f.command({source:'paper',grantId:grant.id,evidenceId:sheet.id,evidencePage:1,sortedImport:true,laneVisitId:undefined});
    const key=scoreRecordKey(first);
    for(const patch of [{evidenceId:'photo'},{evidenceId:'gone'},{evidenceId:'wrong'},{orderKnown:true},{outOfOrder:true},{marks:[]}]){
     expect(await receive(f.env,f.keeper,{...first,...patch,id:crypto.randomUUID()})).toMatchObject({status:'rejected'});
     expect(await get(f.db,1,'scores',key)).toBeNull();
    }
    expect(await receive(f.env,f.keeper,first)).toMatchObject({status:'received',revision:1});
    expect(await receive(f.env,f.keeper,first)).toMatchObject({status:'duplicate',revision:1});
    const next={...first,predecessorId:first.id,baseRevision:1};
    for(const patch of [{sortedImport:undefined},{orderKnown:true},{outOfOrder:true},{kind:'sequence'},{kind:'order'}])
     expect(await receive(f.env,f.keeper,{...next,...patch,id:crypto.randomUUID()})).toMatchObject({status:'rejected'});
    expect((await get<ScoreEnd>(f.db,1,'scores',key))?.body).toMatchObject({revision:1,sortedImport:true,marks:first.marks,orderKnown:false});
    const edit={...next,id:'fixed',marks:[{id:'arrow',symbol:'8'}]};
    expect(await receive(f.env,f.keeper,edit)).toMatchObject({status:'received',revision:2});
    const second=f.command({...first,id:'entered',sortedImport:undefined,end:2});
    expect(await receive(f.env,f.keeper,second)).toMatchObject({status:'received'});
    expect(await receive(f.env,f.keeper,{...second,id:'changed-origin',baseRevision:1,predecessorId:second.id,sortedImport:true})).toMatchObject({status:'rejected'});
  });
  it('checks scoring access against the receipt time for both accepted and conflicting edits',async()=>{
    const f=await fixture(),first=f.command();
    expect(await receive(f.env,f.keeper,first)).toMatchObject({status:'received'});
    const current=await get<Grant>(f.db,1,'grants',f.grant.id);
    const now=Date.now();
    await f.save([{collection:'grants',id:f.grant.id,before:current,body:{...f.grant,expiresAt:new Date(now-1).toISOString()}}]);
    // Date.now() represents the initial permission check. The receipt clock
    // uses the later wall time, after those reads have completed.
    const earlier=vi.spyOn(Date,'now').mockReturnValue(now-1000);
    try{
     for(const attempt of [f.command({end:2}),f.command()])
      expect(await receive(f.env,f.keeper,attempt)).toMatchObject({status:'rejected',reason:expect.stringMatching(/expired/)});
    }finally{earlier.mockRestore();}
    const saved=(await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(first)))!.body;
    expect(saved.revision).toBe(1);expect(saved.conflict).toBeFalsy();
  });
  it('keeps received source, evidence file and page immutable across authorized ordinary edits and Undo',async()=>{
    const f=await fixture(),paperGrant={...f.grant,id:'paper-source-grant',mode:'paper'},evidence={id:'source-card',kind:'scorecard',eventId:f.event.id,roundId:f.round.id,slot:'A',pages:[{page:1,status:'bound',entryId:f.members[0].id},{page:2,status:'bound',entryId:f.members[0].id}],hash:'original'},other={...evidence,id:'other-card',hash:'other-original'};
    await f.save([{collection:'grants',id:paperGrant.id,before:null,body:paperGrant},...[evidence,other].map(body=>({collection:'evidence',id:body.id,before:null,body}))]);
    const paper=f.command({id:'paper-original',grantId:paperGrant.id,source:'paper',evidenceId:evidence.id,evidencePage:1,writtenTotal:9});expect(await receive(f.env,f.keeper,paper)).toMatchObject({status:'received'});
    const edit={...paper,id:'same-source-edit',baseRevision:1,predecessorId:paper.id,marks:[{id:'arrow',symbol:'8'}],writtenTotal:8};expect(await receive(f.env,f.keeper,edit)).toMatchObject({status:'received',revision:2});
    const retained=(await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(paper)))!.body,next={...edit,baseRevision:2,predecessorId:edit.id};
    const attempts:ScoreOperation[]=[{...next,id:'paper-to-digital',grantId:f.grant.id,source:'digital',evidenceId:undefined,evidencePage:undefined,writtenTotal:undefined},{...next,id:'other-evidence',evidenceId:other.id},{...next,id:'other-page-undo',evidencePage:2,kind:'undo'}];
    for(const attempt of attempts){expect(await receive(f.env,f.keeper,attempt)).toMatchObject({status:'rejected',reason:expect.stringMatching(/original source/)});expect((await get<ScoreEnd>(f.db,1,'scores',retained.id))!.body).toEqual(retained);expect(f.sql.prepare('SELECT body FROM operations WHERE id=?').get(attempt.id)!.body).toBe(JSON.stringify(operation.parse(attempt)));}
    const undo={...next,id:'same-source-undo',kind:'undo' as const,marks:paper.marks,writtenTotal:9};expect(await receive(f.env,f.keeper,undo)).toMatchObject({status:'received',revision:3});
    expect((await get<ScoreEnd>(f.db,1,'scores',retained.id))!.body).toMatchObject({source:'paper',evidenceId:evidence.id,evidencePage:1,marks:paper.marks,writtenTotal:9});
    const digital=f.command({id:'digital-original',end:2});expect(await receive(f.env,f.keeper,digital)).toMatchObject({status:'received'});expect(await receive(f.env,f.keeper,{...digital,id:'digital-to-paper',baseRevision:1,predecessorId:digital.id,source:'paper',grantId:paperGrant.id,evidenceId:evidence.id,evidencePage:1})).toMatchObject({status:'rejected',reason:expect.stringMatching(/original source/)});
    const unknown:ScoreEnd={...retained,id:scoreRecordKey({...paper,end:3}),end:3,evidenceId:undefined,evidencePage:undefined,lastOperationId:'legacy-paper',revision:1};await f.save([{collection:'scores',id:unknown.id,before:null,body:unknown}]);
    expect(await receive(f.env,f.keeper,{...paper,id:'infer-legacy-evidence',end:3,baseRevision:1,predecessorId:unknown.lastOperationId})).toMatchObject({status:'rejected',reason:expect.stringMatching(/original source/)});
    const historical=(await get<ScoreEnd>(f.db,1,'scores',unknown.id))!.body;expect(historical.evidenceId).toBeUndefined();expect(historical.evidencePage).toBeUndefined();expect(historical.marks).toEqual(unknown.marks);
  });
  it('checks move/receive races atomically in both directions and retains missing digital context while paper remains unknown',async()=>{
    const f=await fixture(),queued=f.command({end:2}),input=await f.input();
    f.beforeNextCommit(async()=>{await saveMovement(f.env,f.owner,input);});expect(await receive(f.env,f.keeper,queued)).toMatchObject({status:'blocked'});expect(await list(f.db,1,'scores')).toEqual([]);
    expect(await receive(f.env,f.keeper,queued)).toMatchObject({status:'received'});expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(queued)))!.body.contextReview).toBeDefined();
    const other=await fixture(),move=await other.input();other.beforeNextCommit(async()=>{expect(await receive(other.env,other.keeper,other.command({end:2}))).toMatchObject({status:'received'});});await expect(saveMovement(other.env,other.owner,move)).rejects.toMatchObject({status:409});expect(await list(other.db,1,'movements')).toEqual([]);
    const missing=other.command({id:'missing-context',end:3,laneVisitId:undefined});expect(await receive(other.env,other.keeper,missing)).toMatchObject({status:'received'});expect((await get<ScoreEnd>(other.db,1,'scores',scoreRecordKey(missing)))!.body).toMatchObject({contextReview:{expectedVisitId:other.initial.find(v=>v.entryId===missing.entryId)!.id}});
    const paperGrant={...other.grant,id:'paper',mode:'paper'},evidence={id:'card',kind:'scorecard',eventId:other.event.id,roundId:other.round.id,slot:'A',pages:[{page:1,status:'bound',entryId:other.members[0].id}],hash:'original'};await other.save([{collection:'grants',id:paperGrant.id,before:null,body:paperGrant},{collection:'evidence',id:evidence.id,before:null,body:evidence}]);
    const paper=other.command({id:'unknown-paper',grantId:paperGrant.id,end:4,source:'paper',evidenceId:evidence.id,evidencePage:1,laneVisitId:undefined});expect(await receive(other.env,other.keeper,paper)).toMatchObject({status:'received'});const paperScore=(await get<ScoreEnd>(other.db,1,'scores',scoreRecordKey(paper)))!.body;expect(paperScore.contextReview).toBeUndefined();expect(paperScore.laneVisitId).toBeUndefined();
  });
  it('appends a same-end successor without rewriting history and records potential dual-bow scheduling warnings',async()=>{
    const f=await fixture(),before=await get<Entry>(f.db,1,'entries',f.joiner.id),dual={...f.joiner,archerId:f.members[0].archerId,bow:'Compound'};await f.save([{collection:'entries',id:dual.id,before,body:dual}]);
    const first=await saveMovement(f.env,f.owner,await f.input({firstEnd:1,laneId:'lane-3'}));expect(first.warnings.join(' ')).toMatch(/another entry on a different lane for this end/);
    const second=await saveMovement(f.env,f.owner,await f.input({firstEnd:1,laneId:'lane-1'}));expect(second.visits.every(v=>v.sequence===3&&v.firstEnd===1)).toBe(true);
    expect((await get<Movement>(f.db,1,'movements',first.movement.id))!.body.warnings).toEqual(first.warnings);
    for(const old of first.visits)expect((await get<LaneVisit>(f.db,1,'laneVisits',old.id))!.body).toEqual(old);
  });
  it('warns once, without blocking, when an archer’s entries are in different groups for the same end',async()=>{
    const group='Archer #1 has another entry in a different group for this end.',lane='Archer #1 has another entry on a different lane for this end.';
    const about=(warnings:string[])=>warnings.filter(warning=>warning.includes('another entry'));
    // A second bow for the first member, prepared in the other group.
    const dual=(second:Parameters<typeof fixture>[1]={})=>fixture(2,{...second,patch:{archerId:'person-0',bow:'Compound',groupId:'group-2',laneId:null,...second.patch}});
    // Without lanes the group numbers alone show the conflict, once for any number of entries.
    for(const copies of [1,2]){
      const f=await dual({copies,otherLane:null}),moved=await saveMovement(f.env,f.owner,await f.input({laneId:null}));
      expect(about(moved.warnings)).toEqual([group]);expect(moved.visits).toHaveLength(2);
      expect((await get<Movement>(f.db,1,'movements',moved.movement.id))!.body.warnings).toEqual(moved.warnings);
    }
    // An entry added after preparation has no visit yet; its starting group counts.
    const late=await fixture(),added:Entry={...late.members[0],id:'late',bow:'Compound',groupId:late.otherGroup.id};
    await late.save([{collection:'entries',id:added.id,before:null,body:added}]);
    expect(about((await saveMovement(late.env,late.owner,await late.input({laneId:null}))).warnings)).toEqual([group]);
    // No warning for an ungrouped or withdrawn second entry.
    const ungrouped=await dual({patch:{groupId:null}});
    expect(about((await saveMovement(ungrouped.env,ungrouped.owner,await ungrouped.input({laneId:null}))).warnings)).toEqual([]);
    const gone=await dual(),before=await get<Entry>(gone.db,1,'entries',gone.joiner.id);
    await gone.save([{collection:'entries',id:gone.joiner.id,before,body:{...gone.joiner,status:'withdrawn'}}]);
    expect(about((await saveMovement(gone.env,gone.owner,await gone.input({laneId:null}))).warnings)).toEqual([]);
    // Joining the same group clears it.
    const same=await dual(),joined=await saveMovement(same.env,same.owner,await same.input({kind:'entry-assignment',entryId:same.joiner.id,affected:[same.joiner],laneId:'lane-1'}));
    expect(about(joined.warnings)).toEqual([]);
    // Different lanes and groups are one conflict; on a shared lane the group still differs.
    const apart=await dual();
    expect(about((await saveMovement(apart.env,apart.owner,await apart.input({laneId:'lane-3'}))).warnings)).toEqual([lane]);
    expect(about((await saveMovement(apart.env,apart.owner,await apart.input({firstEnd:3,laneId:'lane-1'}))).warnings)).toEqual([group]);
  });
  it('commits 1,000 prepared members under one delegated grant in a bounded batch without partial membership or D1 parameter expansion',async()=>{
    const f=await fixture(1000),permission:Grant={...f.grant,id:'large-event-task',userId:f.mover.id,roundId:undefined,policyDeclarationId:undefined,actions:['assign-lane']};await f.save([{collection:'grants',id:permission.id,before:null,body:permission}]);
    const input=await f.input(),result=await saveMovement(f.env,f.mover,input);
    expect(result.visits).toHaveLength(1000);expect(f.lastBatchSize()).toBeLessThan(20);expect(await f.currentVisits()).toHaveLength(2001);
    const journal=f.sql.prepare("SELECT COUNT(*) n FROM journal WHERE collection='laneVisits' AND json_extract(body,'$.movementId')=?").get(input.id)!;expect(journal.n).toBe(1000);
  });
  it('rejects oversized encoded group history before any mutation even when the input entry count is allowed',async()=>{
    const f=await fixture(1000),input=await f.input(),before=f.counts();
    await expect(saveMovement(f.env,f.owner,{...input,reason:'長'.repeat(2000)})).rejects.toMatchObject({status:400,message:expect.stringMatching(/history size/)});
    expect(f.counts()).toEqual(before);expect(await list(f.db,1,'movements')).toEqual([]);expect(await f.currentVisits()).toHaveLength(1001);
  });
});
