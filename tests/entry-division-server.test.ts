import {describe,expect,it} from 'vitest';
import {checkedDivisionReceipt,checkedMissingDivisions,type DivisionCommand} from '../src/client/entry-divisions';
import {assignmentAt,capturedDivision} from '../src/domain/assignments';
import {liveRows,type LiveField} from '../src/domain/live-event';
import {standings} from '../src/domain/scoring';
import type {EventAction} from '../src/domain/event-management';
import {divisionGap} from '../src/domain/entry-divisions';
import type {PublicationReviewView} from '../src/domain/publication-review';
import {roundIdOf,type Bootstrap,type Entry,type Event,type Grant,type LaneVisit,type Round,type ScoreEnd,type User} from '../src/domain/types';
import {rawBootstrap} from '../src/server/access';
import {commit,get,hash,site} from '../src/server/db';
import {validateEntryDivisionHistory} from '../src/server/entry-division-portability';
import {saveDivisions,readMissingDivisions} from '../src/server/entry-divisions';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';
import {startPublicationReview,advancePublicationReview,publishReviewedRound} from '../src/server/publication-reviews';
import {eventReviewFixture} from './event-review-fixture';
import {compound,date,eventId,home,recurve,restoreTarget,visitingArcherFixture} from './visiting-archer-fixture';

const path='event-management/'+eventId+'/operations/divisions',reason='Left blank at registration';
type Journey=Awaited<ReturnType<typeof visitingArcherFixture>>;
const listed=async(f:Journey,entryId?:string)=>checkedMissingDivisions(await f.read(f.admin,path+(entryId?'?entryId='+entryId:'')),f,eventId,entryId);
async function fill(f:Journey,values:Record<string,string>,afterScoring:boolean):Promise<DivisionCommand>{
 const {entries}=await listed(f);
 return {commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'add-division',input:{
  entries:Object.entries(values).map(([entryId,division])=>({entryId,division,expectedVersion:entries.find(row=>row.id===entryId)?.version??1})),afterScoring,reason}};
}
const both={[recurve.id]:'Open Recurve',[compound.id]:'Open Compound'};
const setups=async(f:Journey)=>Object.fromEntries((await f.boot()).laneVisits.map(visit=>[visit.entryId,visit.setup!.division]));
/** Setups as they were stored before added divisions were left out of them. */
async function nameSetups(f:Journey){
 const {laneVisits,entries}=await f.boot(),changes=[];
 for(const visit of laneVisits){
  const row=(await get<LaneVisit>(f.env.DB,f.generation,'laneVisits',visit.id))!;
  changes.push({collection:'laneVisits',id:visit.id,before:row,body:{...row.body,setup:{...row.body.setup!,division:entries.find(item=>item.id===visit.entryId)!.division}}});
 }
 expect(await commit(f.env.DB,await site(f.env.DB),f.admin,changes)).toBe(true);
}
const entry=async(f:Journey,id:string)=>(await f.boot()).entries.find(row=>row.id===id)!;

describe('an entry accepted without a division',()=>{
 it('can get one before scoring, although its registration is locked',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');
  const locked=await f.send(f.admin,'event-management/registration',f.registration(recurve,f.nora,'accepted','Open Recurve',2));
  expect(locked.status).toBe(409);
  expect((await listed(f)).entries.map(row=>[row.id,row.status,row.scored,row.known])).toEqual([[compound.id,'ready',false,null],[recurve.id,'ready',false,null]]);
  expect((await listed(f)).divisions).toEqual(['Open']);
  const history=f.sql.prepare("SELECT body FROM aggregates WHERE collection='eventRegistrations' ORDER BY id").all(),before=await entry(f,recurve.id);
  const command=await fill(f,{[recurve.id]:'  Open Recurve '},false);
  await f.post(f.admin,path,command);
  expect(await entry(f,recurve.id)).toEqual({...before,division:'Open Recurve',divisionAdded:true,_version:2});
  expect(f.sql.prepare("SELECT body FROM aggregates WHERE collection='eventRegistrations' ORDER BY id").all()).toEqual(history);
  expect((await listed(f)).entries.map(row=>row.id)).toEqual([compound.id]);
  expect(await listed(f,recurve.id)).toMatchObject({entries:[],added:[{id:recurve.id,division:'Open Recurve',version:2,scored:false,status:'ready'}]});
  expect(await listed(f,compound.id)).toMatchObject({entries:[{id:compound.id}],added:[]});
  // The round prepared afterwards records what was captured, so the added division stays correctable. A registered one is recorded.
  await f.assign();
  expect(await setups(f)).toEqual({[recurve.id]:'',[compound.id]:'',[home.id]:'Open'});
  expect((await listed(f,recurve.id)).added).toMatchObject([{division:'Open Recurve',status:'ready'}]);
 });

 it('can get one after an assignment is prepared but before any arrow',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');const grant=await f.assign();
  expect((await listed(f)).entries.every(row=>!row.scored)).toBe(true);
  const visits=(await f.boot()).laneVisits;
  await f.post(f.admin,path,await fill(f,both,false));
  expect((await f.boot()).laneVisits).toEqual(visits);
  await f.deliver(await f.operations(grant));
  await f.post(f.admin,'publish',{eventId,roundId:eventId});
 });

 it('can get one after scoring, changes nothing else and then counts once everywhere',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.compare();
  await f.deliver(await f.operations(await f.assign()));await f.declare();
  const refused=await f.send(f.admin,'publish',{eventId,roundId:eventId});
  expect(refused.status).toBe(409);
  const figures=async()=>Promise.all((['visitor','all','club'] as const).flatMap(name=>['Recurve','Compound'].map(async bow=>(await f.comparison(name,bow)).comparison.competition)));
  const records=f.stored(),before=await figures(),operations=f.sql.prepare('SELECT * FROM operations ORDER BY id').all(),blank=await entry(f,recurve.id);
  const command=await fill(f,both,true);
  const receipt=checkedDivisionReceipt(await f.post(f.admin,path,command),f,command);
  expect(receipt.result.entries).toEqual([{entryId:recurve.id,division:'Open Recurve',version:2},{entryId:compound.id,division:'Open Compound',version:2}]);
  // Scores, rounds, captured setups and scoring operations are byte for byte the same.
  expect(f.stored()).toEqual(records);
  expect(f.sql.prepare('SELECT * FROM operations ORDER BY id').all()).toEqual(operations);
  expect(await entry(f,recurve.id)).toEqual({...blank,division:'Open Recurve',divisionAdded:true,_version:2});
  expect(f.sql.prepare("SELECT entry_id,actor_id,before_json,after_json,reason FROM audit WHERE kind='division-added' ORDER BY entry_id").all()).toEqual(
   [[compound.id,'Open Compound'],[recurve.id,'Open Recurve']].map(([entry_id,division])=>({entry_id,actor_id:f.admin.id,before_json:'{"division":""}',after_json:JSON.stringify({eventId,division}),reason})));
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM audit WHERE kind='division-added' AND julianday(at)>julianday('now','-1 minute')").get()).toEqual({n:2});
  expect((await listed(f)).entries).toEqual([]);
  expect(await figures()).toEqual(before);
  expect(before.map(row=>row.total)).toEqual([30,37,44,37,14,0]);
  const live=await f.read<LiveField>(f.admin,'event-management/'+eventId+'/live');
  expect(live.rows.map(row=>[row.id,row.division,row.total]).sort()).toEqual([[compound.id,'Open Compound',37],[recurve.id,'Open Recurve',30],[home.id,'Open',14]].sort());
  await f.post(f.admin,'publish',{eventId,roundId:eventId});
  const publication=JSON.parse(String(f.sql.prepare("SELECT body FROM aggregates WHERE collection='publications'").get()!.body)) as {results:{entryId:string;entry:Entry;total:number;rank:number}[]};
  expect(publication.results.map(row=>[row.entryId,row.entry.division,row.total,row.rank]).sort()).toEqual([[compound.id,'Open Compound',37,1],[recurve.id,'Open Recurve',30,1],[home.id,'Open',14,1]].sort());
  expect(await figures()).toEqual(before);
  expect(await f.progress()).toEqual([[compound.id,'Compound',37],[recurve.id,'Recurve',30]]);
  // The published round is finished. Nothing is left to add.
  expect((await f.send(f.admin,path,{...command,commandId:crypto.randomUUID()})).status).toBe(409);
  const text=f.logs.join('\n')+JSON.stringify(f.sql.prepare('SELECT * FROM metrics').all());
  for(const secret of ['Open Recurve',reason,f.nora.name])expect(text).not.toContain(secret);
 });

 it('never replaces a recorded division, through this command or an ordinary save',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');
  expect((await f.send(f.admin,path,await fill(f,{[home.id]:'Barebow'},false))).status).toBe(409);
  await f.post(f.admin,path,await fill(f,both,false));
  const again=await fill(f,{[recurve.id]:'Barebow'},false);
  again.input.entries[0].expectedVersion=2;
  expect((await f.send(f.admin,path,again)).status).toBe(409);
  const saved=await entry(f,recurve.id);
  for(const item of [{...saved,division:'Barebow'},{...saved,division:''}])expect((await f.send(f.admin,'admin/entries',{item})).status).toBe(409);
  const forged={...await entry(f,home.id),divisionAdded:true};
  await f.send(f.admin,'admin/entries',{item:forged});
  expect((await entry(f,home.id)).divisionAdded).toBeUndefined();
  expect(await entry(f,recurve.id)).toEqual(saved);
 });

 it('keeps an added division through withdrawal and return',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.post(f.admin,path,await fill(f,both,false));
  await f.post(f.guest,'event-management/registration',f.registration(recurve,f.nora,'withdrawn','',2));
  expect(await entry(f,recurve.id)).toMatchObject({status:'withdrawn',division:'Open Recurve',divisionAdded:true});
  await f.post(f.admin,'event-management/registration',f.registration(recurve,f.nora,'accepted','',3));
  expect(await entry(f,recurve.id)).toMatchObject({status:'accepted',division:'Open Recurve',divisionAdded:true});
 });

 it('survives two restores and rejects altered history',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.deliver(await f.operations(await f.assign()));
  await f.post(f.admin,path,await fill(f,both,true));
  // Publish through the staged review, whose frozen parts are recalculated on restore.
  const reviews='event-management/'+eventId+'/operations/publication-reviews',reviewId=crypto.randomUUID(),round=(await f.read<{rounds:{version:number}[]}>(f.admin,'event-management/'+eventId+'/operations/review?kind=publish')).rounds[0];
  let view=await f.post<PublicationReviewView>(f.admin,reviews,{reviewId,roundId:eventId,expectedGeneration:f.generation,expectedVersion:round.version});
  while(view.status==='building')view=await f.post(f.admin,reviews+'/'+reviewId+'/advance',{expectedGeneration:f.generation,after:view.after});
  expect(view.preview).toMatchObject({ready:true,accepted:3});
  await f.post(f.admin,reviews+'/'+reviewId+'/publish',{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'publish-reviewed',input:{reviewId,roundId:eventId,expectedVersion:round.version,sourceRevision:view.preview!.sourceRevision,digest:view.preview!.digest,reason:'Final results'}});
  const bundle=await exportBundle(f.env,f.admin),first=await restoreTarget(),second=await restoreTarget(),untouched=await restoreTarget();
  await restoreBundle(first.env,first.admin,structuredClone(bundle));
  const again=await exportBundle(first.env,first.admin);
  await restoreBundle(second.env,second.admin,structuredClone(again));
  const last=await exportBundle(second.env,second.admin);
  for(const copy of [again,last]){
   for(const name of ['entries','laneVisits','scores','rounds','publications','publicationParts','eventRegistrations'])expect(copy.collections[name],name).toEqual(bundle.collections[name]);
   expect(copy.audit.filter(row=>row.kind==='division-added').map(row=>[row.entry_id,row.actor_id,row.after_json,row.reason])).toEqual(bundle.audit.filter(row=>row.kind==='division-added').map(row=>[row.entry_id,row.actor_id,row.after_json,row.reason]));
  }
  const added=(copy:Bundle)=>copy.journal.find(row=>row.collection==='entries'&&row.entity_id===recurve.id&&JSON.parse(row.body).divisionAdded)!;
  const rewrite=(copy:Bundle,change:(value:Entry)=>void)=>{
   const row=added(copy),value=JSON.parse(row.body);change(value);row.body=JSON.stringify(value);
   copy.collections.entries=copy.collections.entries.map(item=>item.id===value.id?value:item);
  };
  const decision=(copy:Bundle)=>copy.audit.find(row=>row.kind==='division-added'&&row.entry_id===recurve.id)!;
  const attacks:Record<string,(copy:Bundle)=>void>={
   'another division':copy=>rewrite(copy,value=>{value.division='Barebow';}),
   'a blank division':copy=>rewrite(copy,value=>{value.division='';}),
   'the marker removed':copy=>rewrite(copy,value=>{delete value.divisionAdded;}),
   'another field changed':copy=>rewrite(copy,value=>{value.archerNumber='99';}),
   'no audit':copy=>{copy.audit=copy.audit.filter(row=>row!==decision(copy));},
   'no reason':copy=>{decision(copy).reason=' ';},
   'another entry':copy=>{decision(copy).entry_id=home.id;},
   'an earlier value':copy=>{decision(copy).before_json='{"division":"Open"}';},
   'an unused audit':copy=>{copy.audit.push({...decision(copy),id:'extra'});},
  };
  for(const [name,attack] of Object.entries(attacks)){
   const copy=structuredClone(bundle),target=untouched;attack(copy);
   const {checksum:_checksum,...body}=copy;copy.checksum=await hash(JSON.stringify(body));
   const before=await site(target.env.DB);
   await expect(restoreBundle(target.env,target.admin,copy),name).rejects.toMatchObject({status:400});
   expect(await site(target.env.DB)).toEqual(before);
  }
 });
});

/** The event review fixture with its division left blank: one double round with both records complete. */
async function blankEvent({scored=true}={}){
 const f=await eventReviewFixture(),entry=(await get<Entry>(f.db,1,'entries','entry'))!,visit=(await get<LaneVisit>(f.db,1,'laneVisits','visit'))!;
 await f.seed([{collection:'entries',id:'entry',before:entry,body:{...entry.body,division:''}},{collection:'laneVisits',id:'visit',before:visit,body:{...visit.body,setup:{...visit.body.setup!,division:''}}}]);
 if(!scored)f.sql.prepare("DELETE FROM aggregates WHERE collection='scores'").run();
 const command=(division='Open',afterScoring=scored)=>({commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:1,kind:'add-division',input:{entries:[{entryId:'entry',division,expectedVersion:2}],afterScoring,reason}});
 const allow=(actions:EventAction[])=>{const authority={...f.authority,actions,history:f.authority.history.map(row=>({...row,definition:{...row.definition,actions}}))};f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='eventAuthorities' AND id=?").run(JSON.stringify(authority),authority.id);};
 const add=(input:object,user:User=f.manager)=>saveDivisions(f.env,user,'north',input),list=(user:User=f.manager)=>readMissingDivisions(f.env,user,'north',{});
 const saved=async()=>(await get<Entry>(f.db,1,'entries','entry'))!.body;
 const keep=async()=>{const grant:Grant={id:'keeper',eventId:'north',roundId:'north',userId:f.manager.id,keeperId:f.manager.id,keeperName:f.manager.name,entryIds:['entry'],slot:'A',actions:['score'],mode:'digital',expiresAt:new Date(Date.now()+3600000).toISOString(),revoked:false};await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);};
 return {...f,command,allow,add,list,saved,keep};
}

describe('who may add a division',()=>{
 const cases:[EventAction[],boolean,boolean][]=[
  [['register'],true,false],[['register','correct'],true,true],[['correct'],false,false],[['publish'],false,false],
  [['correct','publish'],false,false],[['configure','prepare','assign-tasks','rule','audience','monitor','manage-access'],false,false],
 ];
 it.each(cases)('%j: before scoring %s, after scoring %s',async(actions,early,late)=>{
  for(const [scored,allowed] of [[false,early],[true,late]] as const){
   const f=await blankEvent({scored});f.allow(actions);
   const reads=actions.some(action=>['register','correct','publish'].includes(action)),before=f.counts();
   if(reads)expect((await f.list()).entries).toMatchObject([{id:'entry',status:allowed?'ready':'ask',scored}]);
   else await expect(f.list()).rejects.toMatchObject({status:403});
   if(allowed){await f.add(f.command());expect(await f.saved()).toMatchObject({division:'Open',divisionAdded:true});}
   else{await expect(f.add(f.command())).rejects.toMatchObject({status:403});expect(f.counts()).toEqual(before);expect((await f.saved()).division).toBe('');}
  }
 });
 it('refuses other accounts, other events and expired access',async()=>{
  const f=await blankEvent();
  await expect(f.list(f.other)).rejects.toMatchObject({status:403});await expect(f.add(f.command(),f.other)).rejects.toMatchObject({status:403});
  await expect(saveDivisions(f.env,f.manager,'south',{...f.command(),eventId:'south'})).rejects.toMatchObject({status:403});
  await expect(saveDivisions(f.env,f.owner,'south',{...f.command(),eventId:'south'})).rejects.toMatchObject({status:403});
  f.before(async()=>{f.sql.prepare('UPDATE session SET expiresAt=? WHERE userId=?').run('2000-01-01T00:00:00.000Z',f.manager.id);});
  await expect(f.add(f.command())).rejects.toMatchObject({status:403});
  expect((await f.saved()).division).toBe('');
 });
 it('cannot hide that scoring has started, or claim it has',async()=>{
  const scored=await blankEvent();scored.allow(['register']);
  await expect(scored.add(scored.command('Open',false))).rejects.toMatchObject({status:409});
  const unscored=await blankEvent({scored:false});
  await expect(unscored.add(unscored.command('Open',true))).rejects.toMatchObject({status:409});
 });
 it('keeps an independent scorekeeper out until both records are complete',async()=>{
  const f=await blankEvent();await f.keep();
  const partner=(await get<ScoreEnd>(f.db,1,'scores','score-B'))!;
  f.sql.prepare("DELETE FROM aggregates WHERE collection='scores' AND id='score-B'").run();
  // The answer is the same whether or not anyone has scored.
  const row=(await f.list()).entries;expect(row).toMatchObject([{id:'entry',status:'withheld',scored:false,known:null}]);
  await expect(f.add(f.command())).rejects.toMatchObject({status:403});
  const own=(await get<ScoreEnd>(f.db,1,'scores','score-A'))!;
  f.sql.prepare("DELETE FROM aggregates WHERE collection='scores'").run();
  expect((await f.list()).entries).toEqual(row);await expect(f.add(f.command('Open',false))).rejects.toMatchObject({status:403});
  // Someone who keeps no record here can still do it.
  expect((await f.list(f.owner)).entries).toMatchObject([{status:'ready'}]);
  await f.seed([own,partner].map(score=>({collection:'scores',id:score.id,before:null,body:score.body})));
  expect((await f.list()).entries).toMatchObject([{status:'ready',scored:true}]);
  await f.add(f.command());expect((await f.saved()).division).toBe('Open');
 });
});

describe('one durable division change',()=>{
 it('returns the original receipt after a lost reply and never applies it twice',async()=>{
  const f=await blankEvent(),command=f.command();f.lose();
  const receipt=await f.add(command),after=f.counts();
  expect(receipt).toMatchObject({commandId:command.commandId,result:{entries:[{entryId:'entry',division:'Open',version:3}]}});
  expect(await f.add(command)).toEqual(receipt);expect(f.counts()).toEqual(after);
  await expect(f.add({...command,input:{...command.input,reason:'Something else'}})).rejects.toMatchObject({status:409});
  await expect(f.add(command,f.owner)).rejects.toMatchObject({status:403});
  f.allow(['register']);await expect(f.add(command)).rejects.toMatchObject({status:403});
  expect(f.counts()).toEqual(after);
 });
 it('lets one of two officials win',async()=>{
  const f=await blankEvent();f.before(async()=>{await f.add(f.command('Barebow'),f.owner);});
  await expect(f.add(f.command('Open'))).rejects.toMatchObject({status:409});
  expect((await f.saved()).division).toBe('Barebow');
  expect(f.sql.prepare("SELECT actor_id FROM audit WHERE kind='division-added'").all()).toEqual([{actor_id:f.owner.id}]);
 });
 it('stops when the entry changed since it was read, and stores nothing when the save fails',async()=>{
  const f=await blankEvent(),entry=(await get<Entry>(f.db,1,'entries','entry'))!,command=f.command();
  f.fail(3);await expect(f.add(command)).rejects.toMatchObject({status:503});expect((await f.saved()).division).toBe('');
  await f.seed([{collection:'entries',id:'entry',before:entry,body:{...entry.body,laneId:'lane-2'}}]);
  await expect(f.add(command)).rejects.toMatchObject({status:409});expect((await f.saved()).division).toBe('');
 });
 it('makes an earlier publication review out of date and the next one ready',async()=>{
  const f=await blankEvent(),review=async()=>{
   const version=(await get<Round>(f.db,1,'rounds','north'))!.version,reviewId=crypto.randomUUID();
   let view=await startPublicationReview(f.env,f.manager,'north',{reviewId,roundId:'north',expectedGeneration:1,expectedVersion:version});
   while(view.status==='building')view=await advancePublicationReview(f.env,f.manager,'north',reviewId,{expectedGeneration:1,after:view.after});
   return view;
  };
  const first=await review();expect(first.preview).toMatchObject({ready:false,unresolved:1});
  await f.add(f.command());
  const again=await review();expect(again.preview).toMatchObject({ready:true,unresolved:0});
 });
});

describe('which divisions are missing',()=>{
 it('leaves rounds with division rules and published rounds to their own review',async()=>{
  for(const patch of [{classificationPolicy:{id:'rules',version:1}},{publication:{at:new Date().toISOString(),actorId:'owner',revision:1,snapshotId:'done'}}] as Partial<Round>[]){
   const f=await blankEvent(),before=(await get<Round>(f.db,1,'rounds','north'))!;
   await f.seed([{collection:'rounds',id:'north',before,body:{...before.body,...patch}}]);
   expect((await f.list()).entries).toEqual([]);
   await expect(f.add(f.command())).rejects.toMatchObject({status:409,message:patch.publication?'These results are already published.':'This event uses division rules. Set the division there.'});
  }
 });
 it('accepts only the division already recorded for part of the round',async()=>{
  const f=await blankEvent(),visit=(await get<LaneVisit>(f.db,1,'laneVisits','visit'))!,score=(await get<ScoreEnd>(f.db,1,'scores','score-B'))!;
  await f.seed([{collection:'laneVisits',id:'later',before:null,body:{...visit.body,id:'later',setup:{...visit.body.setup!,division:'Senior'}}},{collection:'scores',id:'score-B',before:score,body:{...score.body,laneVisitId:'later'}}]);
  expect((await f.list()).entries).toMatchObject([{known:'Senior',status:'ready'}]);
  await expect(f.add(f.command('Open'))).rejects.toMatchObject({status:409});
  await f.add(f.command('Senior'));expect((await f.saved()).division).toBe('Senior');
 });
 it('reports every recorded name and ignores entries that need nothing',()=>{
  const round={id:'r',eventId:'e'} as Round,base={id:'a',eventId:'e',division:'',status:'accepted'} as Entry;
  const visit=(id:string,division:string,firstEnd:number,lastEnd:number|null)=>({id,eventId:'e',roundId:'r',entryId:'a',firstEnd,lastEnd,distance:18,unit:'m',face:'40',setup:{bow:'Recurve',division,archerNumber:'1'}}) as LaneVisit;
  expect(divisionGap(base,[round],[],new Set())).toEqual({known:[]});
  expect(divisionGap({...base,division:'Open'},[round],[],new Set())).toBeNull();
  expect(divisionGap({...base,status:'dns'},[round],[],new Set())).toBeNull();
  expect(divisionGap({...base,divisionAdded:true,division:'Open'},[round],[visit('one','',1,null)],new Set())).toBeNull();
  expect(divisionGap(base,[],[],new Set())).toBeNull();
  expect(divisionGap(base,[round],[visit('one','',1,2),visit('two','Open',3,4),visit('three','Barebow',5,null)],new Set())).toEqual({known:['Barebow','Open']});
  expect(divisionGap(base,[round],[visit('one','Open',1,null)],new Set())).toBeNull();
 });
});

const typo={[recurve.id]:'Opne Recurve',[compound.id]:'Open Compound'};
const audits=(f:{sql:Journey['sql']},kind:string)=>f.sql.prepare('SELECT * FROM audit WHERE kind=? ORDER BY entry_id,at').all(kind);
/** Corrects from the list an official would see. */
async function fix(f:Journey,entryId:string,division:string,patch:object={}):Promise<DivisionCommand>{
 const row=(await listed(f)).added.find(item=>item.id===entryId);
 return {commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'correct-division',input:{entries:[{entryId,division,expectedVersion:row?.version??1}],afterScoring:row?.scored??false,reason:'Spelling',...patch}};
}

/** Moves one archer as the Groups & lanes page does. */
async function move(f:Journey,entryId:string,setup:{division:string}){
 const data=await f.boot(),item=data.entries.find(row=>row.id===entryId)!,current=assignmentAt(data,{eventId,entryId,end:1});
 return f.post<{visits:LaneVisit[];warnings:string[]}>(f.admin,'movements',{id:crypto.randomUUID(),eventId,roundId:eventId,kind:'entry-setup',firstEnd:1,groupId:null,entryId,laneId:null,reason:'Update shooting setup.',
  entries:[{entryId,expectedVisitId:current.status==='resolved'?current.visit.id:null,bow:item.bow,distance:item.distance,unit:item.unit??'m',face:item.face??'40 cm',...setup}]});
}
async function shown(f:Journey,entryId:string){
 const data=await f.boot(),current=assignmentAt(data,{eventId,entryId,end:1});
 return current.status==='resolved'?capturedDivision(data.entries.find(row=>row.id===entryId)!,current.setup!.division):null;
}
describe('correcting an added division',()=>{
 it('moves the result to the right ranking and changes nothing else',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.compare();await f.deliver(await f.operations(await f.assign()));await f.declare();
  await f.post(f.admin,path,await fill(f,typo,true));
  const figures=async()=>Promise.all((['visitor','all','club'] as const).flatMap(name=>['Recurve','Compound'].map(async bow=>(await f.comparison(name,bow)).comparison.competition)));
  const records=f.stored(),numbers=await figures(),first=audits(f,'division-added'),before=await entry(f,recurve.id),registrations=f.sql.prepare("SELECT * FROM aggregates WHERE collection='eventRegistrations' ORDER BY id").all();
  expect((await listed(f)).added.map(row=>[row.id,row.division,row.scored,row.status])).toEqual([[compound.id,'Open Compound',true,'ready'],[recurve.id,'Opne Recurve',true,'ready']]);
  const command=await fix(f,recurve.id,'  Open '),receipt=checkedDivisionReceipt(await f.post(f.admin,path,command),f,{...command,input:{...command.input,entries:[{...command.input.entries[0],division:'Open'}]}});
  expect(receipt).toMatchObject({kind:'correct-division',result:{entries:[{entryId:recurve.id,division:'Open',version:3}]}});
  expect(await entry(f,recurve.id)).toEqual({...before,division:'Open',_version:3});
  expect(f.stored()).toEqual(records);expect(await figures()).toEqual(numbers);
  expect(f.sql.prepare("SELECT * FROM aggregates WHERE collection='eventRegistrations' ORDER BY id").all()).toEqual(registrations);
  expect(audits(f,'division-added')).toEqual(first);
  expect(audits(f,'division-corrected')).toMatchObject([{entry_id:recurve.id,actor_id:f.admin.id,before_json:'{"division":"Opne Recurve"}',after_json:JSON.stringify({eventId,division:'Open'}),reason:'Spelling'}]);
  await f.post(f.admin,'publish',{eventId,roundId:eventId});
  // 30 beats 14 now that both are in Open.
  const publication=JSON.parse(String(f.sql.prepare("SELECT body FROM aggregates WHERE collection='publications'").get()!.body)) as {results:{entry:Entry;total:number;rank:number}[]};
  expect(publication.results.map(row=>[row.entry.id,row.entry.division,row.total,row.rank]).sort()).toEqual([[compound.id,'Open Compound',37,1],[recurve.id,'Open',30,1],[home.id,'Open',14,2]].sort());
  const text=f.logs.join('\n')+JSON.stringify(f.sql.prepare('SELECT * FROM metrics').all());
  for(const secret of ['Opne','Spelling',f.nora.name])expect(text).not.toContain(secret);
 });

 it('refuses a recorded, blank, unchanged, stale or withdrawn entry',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.post(f.admin,path,await fill(f,{[recurve.id]:'Opne'},false));
  const refuse=async(command:DivisionCommand,message:string)=>{const reply=await f.send(f.admin,path,command);expect(reply.status).toBe(409);expect(await reply.text()).toContain(message);};
  await refuse(await fix(f,home.id,'Barebow'),'Only a division added after acceptance');
  await refuse(await fix(f,compound.id,'Barebow'),'Only a division added after acceptance');
  await refuse(await fix(f,recurve.id,' Opne '),'This is already the division.');
  await refuse(await fix(f,recurve.id,'Open',{entries:[{entryId:recurve.id,division:'Open',expectedVersion:1}]}),'An entry changed.');
  for(const entries of [[{entryId:recurve.id,division:' ',expectedVersion:2}],Array.from({length:51},(_,index)=>({entryId:'e'+index,division:'Open',expectedVersion:1}))])
   expect((await f.send(f.admin,path,await fix(f,recurve.id,'Open',{entries}))).status).toBe(400);
  await refuse({...await fix(f,recurve.id,'Open'),kind:'add-division'},'An entry already has a division.');
  const saved=await entry(f,recurve.id);
  expect((await f.send(f.admin,'admin/entries',{item:{...saved,division:'Open'}})).status).toBe(409);
  const command=await fix(f,recurve.id,'Open',{});
  await f.post(f.guest,'event-management/registration',f.registration(recurve,f.nora,'withdrawn','',2));
  await refuse({...command,input:{...command.input,entries:[{...command.input.entries[0],expectedVersion:3}]}},'An entry is no longer accepted.');
  expect((await entry(f,recurve.id)).division).toBe('Opne');expect(audits(f,'division-corrected')).toEqual([]);
 });

 it('cannot differ from a setup that already names it, which is never rewritten',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.post(f.admin,path,await fill(f,typo,false));
  const grant=await f.assign();await nameSetups(f);
  const refuse=async()=>{
   const before=f.stored();
   expect((await listed(f)).added.map(row=>row.status)).toEqual(['captured','captured']);
   const reply=await f.send(f.admin,path,await fix(f,recurve.id,'Open Recurve'));
   expect(reply.status).toBe(409);expect(await reply.text()).toContain('The recorded setup already names this division');
   expect(f.stored()).toEqual(before);
  };
  await refuse();
  const old=(await f.boot()).laneVisits.find(visit=>visit.entryId===recurve.id)!;
  // Moving the archer carries the captured name along. The earlier setup stays as it was.
  const moved=await move(f,recurve.id,{division:'Opne Recurve'});
  expect(moved.visits[0]).toMatchObject({previousVisitId:old.id,setup:{division:'Opne Recurve'}});
  expect((await f.boot()).laneVisits.find(visit=>visit.id===old.id)).toEqual(old);
  await refuse();
  await f.deliver(await f.operations(grant,[home]));await refuse();
  expect(audits(f,'division-corrected')).toEqual([]);
 });

 it('stays out of every setup prepared from the entry',async()=>{
  const f=await visitingArcherFixture(),operations='event-management/'+eventId+'/operations/preparation';
  await f.enter('');await f.post(f.admin,path,await fill(f,typo,false));
  const lane=async(id:string)=>f.post(f.admin,'admin/lanes',{item:{id,name:id,distance:18,unit:'m',face:'40 cm'}});
  await lane('lane-1');await lane('lane-2');
  const version=async(id:string)=>(await get<Entry>(f.env.DB,f.generation,'entries',id))!.version;
  const save=async(kind:string,input:object)=>f.post(f.admin,operations,{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind,input:{...input,reason:'Starting places'}});
  const latest=async(id:string)=>{const {laneVisits}=await f.boot(),result=assignmentAt({laneVisits},{eventId,entryId:id,end:1});return result.status==='resolved'?[result.visit.laneId,result.setup!.division]:null;};
  await save('entry-starting-assignment',{entryId:recurve.id,expectedVersion:await version(recurve.id),groupId:null,laneId:'lane-1'});
  expect(await latest(recurve.id)).toEqual(['lane-1','']);
  await save('group-save',{id:'group-1',expectedVersion:0,name:'Group 1',laneId:'lane-2',entryIds:[recurve.id,home.id]});
  expect(await latest(recurve.id)).toEqual(['lane-2','']);expect(await latest(home.id)).toEqual(['lane-2','Open']);
  await f.post(f.admin,'starting-lane',{entryId:compound.id,expectedVersion:await version(compound.id),laneId:'lane-1',reason:'Start here'});
  expect(await latest(compound.id)).toEqual(['lane-1','']);
  expect((await listed(f)).added.map(row=>row.status)).toEqual(['ready','ready']);
  // A setup that already named the division keeps it when only the place changes.
  await nameSetups(f);
  await f.post(f.admin,'starting-lane',{entryId:compound.id,expectedVersion:await version(compound.id),laneId:'lane-2',reason:'Start there'});
  expect(await latest(compound.id)).toEqual(['lane-2','Open Compound']);
  await save('group-save',{id:'group-1',expectedVersion:1,name:'Group 1',laneId:'lane-1',entryIds:[recurve.id,home.id]});
  expect(await latest(recurve.id)).toEqual(['lane-1','Opne Recurve']);
 });

 it('stays out of a moved setup unless an official names a different one',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.post(f.admin,path,await fill(f,typo,false));await f.assign();
  const equipment=(reply:{warnings:string[]})=>reply.warnings.some(text=>text.includes('Check their equipment again'));
  // The official saves the division as shown, or leaves it alone.
  for(const division of ['Opne Recurve',' Opne Recurve ','']){
   const reply=await move(f,recurve.id,{division});
   expect(reply.visits[0].setup!.division).toBe('');expect(equipment(reply)).toBe(false);
  }
  await f.post(f.admin,path,await fix(f,recurve.id,'Open Recurve'));
  expect(await shown(f,recurve.id)).toBe('Open Recurve');
  // Clearing a name that matches the added division changes nothing about the equipment.
  await nameSetups(f);
  const cleared=await move(f,compound.id,{division:''});
  expect(cleared.visits[0].setup!.division).toBe('');expect(equipment(cleared)).toBe(false);expect(await shown(f,compound.id)).toBe('Open Compound');
  await move(f,recurve.id,{division:''});
  // A different name is what this archer really shot under from here on.
  const typed=await move(f,recurve.id,{division:'Senior Recurve'});
  expect(typed.visits[0].setup!.division).toBe('Senior Recurve');expect(equipment(typed)).toBe(true);
  expect(await shown(f,recurve.id)).toBe('Senior Recurve');
  expect((await listed(f,recurve.id)).added).toMatchObject([{division:'Open Recurve',status:'captured'}]);
  expect((await f.send(f.admin,path,await fix(f,recurve.id,'Barebow'))).status).toBe(409);
  const back=await move(f,recurve.id,{division:'Open Recurve'});
  expect(back.visits[0].setup!.division).toBe('');expect(equipment(back)).toBe(true);
  // An ordinary entry still records its own division.
  expect((await move(f,home.id,{division:'Open'})).visits[0].setup!.division).toBe('Open');
 });

 it('reads the same everywhere after assignment, scoring and a correction',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.compare();
  // The blank is filled in registration week, then the scorer is assigned and the arrows are received.
  await f.post(f.admin,path,await fill(f,typo,false));
  await f.deliver(await f.operations(await f.assign()));
  // A second round follows the event's division rules.
  const preset=(await f.boot()).presets.find(row=>row.id==='two-ends')!;
  const command=async(kind:string,input:object)=>f.post(f.admin,'event-management/'+eventId+'/operations/preparation',{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind,input:{...input,reason:'Second round'}});
  await command('round-save',{id:'ruled',expectedVersion:0,name:'Round 2',presetId:preset.id,presetVersion:1,recordPolicy:'single'});
  const scheme={id:'rules',version:1,eventId,name:'Bow rules',referenceDate:date,bindings:[],nodes:[...new Set([recurve.bow,compound.bow])].map((bow,order)=>({id:bow,parentId:null,label:bow+' rules',order,conditions:[],setup:{bow}}))};
  await f.post(f.admin,'classification/schemes',{scheme});
  await f.post(f.admin,'classification/round-policy',{eventId,roundId:'ruled',scheme:{id:'rules',version:1},expectedRevision:(await f.boot()).revision});
  for(const card of [recurve,compound,home]){
   const scope={eventId,roundId:'ruled',entryId:card.id,values:{}},preview=await f.post<{revision:number;previousId:string|null;previewHash:string}>(f.admin,'classification/preview',scope);
   await f.post(f.admin,'classification/assign',{...scope,id:'ruled-'+card.id,expectedRevision:preview.revision,expectedPreviousId:preview.previousId,previewHash:preview.previewHash,reason:'Bow used'});
  }
  const first=new Set((await f.boot()).laneVisits.map(visit=>visit.id));
  const grant=(await f.post<{item:Grant}>(f.admin,'admin/grants',{item:{id:'ruled-grant',userId:f.keeper.id,keeperId:f.keeper.id,keeperName:f.keeper.name,eventId,roundId:'ruled',entryIds:[recurve.id,compound.id,home.id],slot:'A',mode:'digital',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}})).item;
  const visits=(await f.boot()).laneVisits.filter(visit=>!first.has(visit.id));
  expect(visits.map(visit=>[visit.entryId,visit.setup!.division]).sort()).toEqual([[compound.id,''],[recurve.id,''],[home.id,'Open']].sort());
  const second=(await f.operations(grant)).map(item=>({...item,roundId:'ruled',laneVisitId:visits.find(visit=>visit.entryId===item.entryId)!.id,marks:item.marks.map(mark=>({...mark,id:'ruled-'+mark.id}))}));
  expect((await f.deliver(second)).map(row=>row.status)).toEqual(second.map(()=>'received'));

  /** Every place that names a division, worked out from one workspace's records. */
  const places=(data:Bootstrap)=>{
   const read=(roundId:string)=>{
    const round=data.rounds!.find(row=>row.id===roundId)!,rules=data.presets.find(row=>row.id===preset.id)!;
    const classification={round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]};
    return {results:Object.fromEntries(standings(data.entries,data.scores.filter(row=>roundIdOf(row)===roundId),rules,'single',roundId,data.laneVisits,classification).map(row=>[row.entry.id,[row.entry.division,row.rank,row.contextStatus]])),
     live:Object.fromEntries(liveRows(data,round,rules).map(row=>[row.id,row.division]))};
   };
   const scoring=(roundId:string)=>Object.fromEntries(data.entries.map(row=>{
    const context=assignmentAt(data,{eventId,roundId,entryId:row.id,end:2});
    return [row.id,context.status==='resolved'?capturedDivision(row,context.setup!.division):null];
   }));
   return {plain:read(eventId),ruled:read('ruled'),scoring:[scoring(eventId),scoring('ruled')]};
  };
  const expected=(division:string,rank:number,other:number)=>{
   const names={[recurve.id]:division,[compound.id]:'Open Compound',[home.id]:'Open'};
   return {plain:{results:{[recurve.id]:[division,rank,'known'],[compound.id]:['Open Compound',1,'known'],[home.id]:['Open',other,'known']},live:names},
    ruled:{results:{[recurve.id]:['Recurve rules',1,'known'],[compound.id]:['Compound rules',1,'known'],[home.id]:['Recurve rules',2,'known']},live:{[recurve.id]:'Recurve rules',[compound.id]:'Compound rules',[home.id]:'Recurve rules'}},
    scoring:[names,names]};
  };
  const live=async()=>Object.fromEntries((await f.read<LiveField>(f.admin,'event-management/'+eventId+'/live?roundId='+eventId)).rows.map(row=>[row.id,row.division]));
  const numbers=async()=>[await f.counted('all','Recurve'),await f.counted('all','Compound'),await f.counted('club','Recurve'),await f.progress()];
  await f.declare();
  expect(places(await f.boot())).toEqual(expected('Opne Recurve',1,1));
  const records=f.stored(),before=await numbers();
  expect(before[0]).toEqual([[recurve.id,30],[home.id,14]].sort());

  // On the day the typing mistake is noticed and corrected.
  expect((await listed(f)).added.map(row=>[row.id,row.scored,row.status])).toEqual([[compound.id,true,'ready'],[recurve.id,true,'ready']]);
  await f.post(f.admin,path,await fix(f,recurve.id,'Open'));
  expect(f.stored()).toEqual(records);expect(await numbers()).toEqual(before);
  const after=expected('Open',1,2);
  expect(places(await f.boot())).toEqual(after);expect(await live()).toEqual(after.plain.live);
  // The scorer's own copy names the same division.
  const scorer=await f.boot(f.keeper);
  expect(scorer.entries).toHaveLength(3);expect(places(scorer).scoring).toEqual(after.scoring);

  // The publication check agrees, and official results freeze the same division.
  const review=(await f.read<{rounds:{id:string;version:number}[]}>(f.admin,'event-management/'+eventId+'/operations/review?kind=publish')).rounds.find(row=>row.id===eventId)!;
  const base='event-management/'+eventId+'/operations/publication-reviews',reviewId=crypto.randomUUID();
  let view=await f.post<PublicationReviewView>(f.admin,base,{reviewId,roundId:eventId,expectedGeneration:f.generation,expectedVersion:review.version});
  while(view.status==='building')view=await f.post(f.admin,base+'/'+reviewId+'/advance',{expectedGeneration:f.generation,after:view.after});
  expect(view.preview).toMatchObject({ready:true,accepted:3});

  const restored=async()=>{
   const target=await restoreTarget();await restoreBundle(target.env,target.admin,await exportBundle(f.env,f.admin));
   return rawBootstrap(target.env.DB,await site(target.env.DB),target.admin);
  };
  expect(places(await restored())).toEqual(after);
  await f.post(f.admin,'publish',{eventId,roundId:eventId});
  const published=()=>f.sql.prepare("SELECT id,version,CAST(body AS BLOB) AS body FROM aggregates WHERE collection IN ('publications','publicationParts') ORDER BY id").all();
  const snapshot=published(),publication=JSON.parse(String(f.sql.prepare("SELECT body FROM aggregates WHERE collection='publications'").get()!.body)) as {results:{entry:Entry;rank:number}[]};
  expect(Object.fromEntries(publication.results.map(row=>[row.entry.id,[row.entry.division,row.rank,'known']]))).toEqual(after.plain.results);
  expect((await f.send(f.admin,path,await fix(f,recurve.id,'Barebow'))).status).toBe(409);
  expect(published()).toEqual(snapshot);
  expect(places(await restored())).toEqual(after);
 },20_000);

 it('keeps every correction through two restores, can continue there, and rejects altered history',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('');await f.deliver(await f.operations(await f.assign()));await f.post(f.admin,path,await fill(f,typo,true));
  await f.post(f.admin,path,await fix(f,recurve.id,'Barebow'));await f.post(f.admin,path,await fix(f,recurve.id,'Open Recurve'));
  const bundle=await exportBundle(f.env,f.admin),first=await restoreTarget(),second=await restoreTarget(),target=await restoreTarget();
  await restoreBundle(first.env,first.admin,structuredClone(bundle));
  const again=await exportBundle(first.env,first.admin);
  await restoreBundle(second.env,second.admin,structuredClone(again));
  const last=await exportBundle(second.env,second.admin),story=(copy:Bundle)=>copy.audit.filter(row=>row.kind.startsWith('division-')).map(row=>[row.kind,row.entry_id,row.actor_id,row.at,row.before_json,row.after_json,row.reason]);
  expect(story(bundle)).toHaveLength(4);
  for(const copy of [again,last]){expect(copy.collections.entries).toEqual(bundle.collections.entries);expect(story(copy)).toEqual(story(bundle));}
  const state=await site(second.env.DB),list=await readMissingDivisions(second.env,second.admin,eventId,{entryId:recurve.id});
  expect(list.added).toMatchObject([{division:'Open Recurve',status:'ready'}]);
  await saveDivisions(second.env,second.admin,eventId,{commandId:crypto.randomUUID(),eventId,expectedGeneration:state.generation,kind:'correct-division',input:{entries:[{entryId:recurve.id,division:'Senior',expectedVersion:list.added[0].version}],afterScoring:true,reason:'Age group'}});
  expect((await get<Entry>(second.env.DB,state.generation,'entries',recurve.id))!.body.division).toBe('Senior');

  const steps=(copy:Bundle)=>copy.journal.filter(row=>row.collection==='entries'&&row.entity_id===recurve.id&&JSON.parse(row.body).divisionAdded);
  const rewrite=(copy:Bundle,step:number,change:(value:Entry)=>void)=>{
   const row=steps(copy)[step],value=JSON.parse(row.body);change(value);row.body=JSON.stringify(value);
   if(step===2)copy.collections.entries=copy.collections.entries.map(item=>item.id===value.id?value:item);
  };
  const find=(copy:Bundle,kind:string,index=0)=>copy.audit.filter(row=>row.kind===kind&&row.entry_id===recurve.id)[index];
  const drop=(copy:Bundle,row:object)=>{copy.audit=copy.audit.filter(item=>item!==row);};
  const attacks:Record<string,(copy:Bundle)=>void>={
   'an unattributed correction':copy=>drop(copy,find(copy,'division-corrected',1)),
   'another value':copy=>rewrite(copy,2,value=>{value.division='Senior';}),
   'a blanked value':copy=>{rewrite(copy,2,value=>{value.division='';});find(copy,'division-corrected',1).after_json=JSON.stringify({eventId,division:''});},
   'the marker removed':copy=>rewrite(copy,2,value=>{delete value.divisionAdded;}),
   'another field changed':copy=>rewrite(copy,2,value=>{value.archerNumber='99';}),
   'no earlier add':copy=>{drop(copy,find(copy,'division-added'));rewrite(copy,0,value=>{delete value.divisionAdded;value.division='';});rewrite(copy,0,value=>{delete value.divisionAdded;value.division='';});drop(copy,find(copy,'division-corrected'));find(copy,'division-corrected').before_json='{"division":""}';},
   'a correction posing as the add':copy=>{find(copy,'division-added').kind='division-corrected';},
   'an add posing as a correction':copy=>{find(copy,'division-corrected').kind='division-added';},
   'no reason':copy=>{find(copy,'division-corrected').reason='';},
   'no actor':copy=>{find(copy,'division-corrected').actor_id='';},
   'another entry':copy=>{find(copy,'division-corrected').entry_id=home.id;},
   'an earlier value':copy=>{find(copy,'division-corrected').before_json='{"division":"Open"}';},
   'an unused audit':copy=>{copy.audit.push({...find(copy,'division-corrected'),id:'extra'});},
   'a decision that changed nothing':copy=>{copy.audit.push({...find(copy,'division-corrected'),id:'extra',entry_id:home.id});},
  };
  const refusal='A division added after acceptance does not match its retained history.';
  for(const [name,attack] of Object.entries(attacks)){
   const copy=structuredClone(bundle);attack(copy);
   const {checksum:_checksum,...body}=copy;copy.checksum=await hash(JSON.stringify(body));
   const before=await site(target.env.DB);
   await expect(restoreBundle(target.env,target.admin,copy),name).rejects.toMatchObject({status:400,message:refusal});
   expect(await site(target.env.DB)).toEqual(before);
  }
  // A division named at registration only had its setup completed. Nothing may replace it later.
  const named=structuredClone(bundle);
  expect(()=>validateEntryDivisionHistory(named.journal,named.audit)).not.toThrow();
  for(const row of named.journal.filter(row=>row.collection==='entries'&&row.entity_id===recurve.id&&!JSON.parse(row.body).divisionAdded))row.body=JSON.stringify({...JSON.parse(row.body),division:'Opne Recurve'});
  find(named,'division-added').before_json='{"division":"Opne Recurve"}';
  expect(()=>validateEntryDivisionHistory(named.journal,named.audit)).toThrow(refusal);
 },20_000);

 it.each(['snapshot','reviewed'] as const)('never changes published results (%s)',async form=>{
  const f=await visitingArcherFixture();
  // A second round stays open after the first is published.
  const second:Round={...(await f.boot()).rounds![0],id:'second',name:'Round 2',ordinal:2,status:'draft'};delete (second as {_version?:number})._version;
  expect(await commit(f.env.DB,await site(f.env.DB),f.admin,[{collection:'rounds',id:second.id,before:null,body:second}])).toBe(true);
  const event=(await f.boot()).events[0] as Event&{_version:number};
  await f.post(f.admin,'event-management/'+eventId+'/operations/audience',{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'audience-settings',input:{expectedVersion:event._version,reason:'Share results',participantLive:false,spectatorLive:false,venueLive:false,
   spectatorIdentity:'names',venueIdentity:'names',settings:{spectatorSharing:false,venueSharing:false,participantPublished:true,spectatorPublished:false,venuePublished:false,pageSize:8,dwellSeconds:10,reducedMotion:false}}});
  await f.enter('');await f.deliver(await f.operations(await f.assign()));await f.post(f.admin,path,await fill(f,typo,true));
  if(form==='snapshot')await f.post(f.admin,'publish',{eventId,roundId:eventId});
  else{
   const base='event-management/'+eventId+'/operations/publication-reviews',reviewId=crypto.randomUUID(),round=(await f.boot()).rounds!.find(row=>row.id===eventId)! as Round&{_version:number};
   let view=await f.post<PublicationReviewView>(f.admin,base,{reviewId,roundId:eventId,expectedGeneration:f.generation,expectedVersion:round._version});
   while(view.status==='building')view=await f.post(f.admin,base+'/'+reviewId+'/advance',{expectedGeneration:f.generation,after:view.after});
   await f.post(f.admin,base+'/'+reviewId+'/publish',{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'publish-reviewed',input:{reviewId,roundId:eventId,expectedVersion:round._version,sourceRevision:view.preview!.sourceRevision,digest:view.preview!.digest,reason:'Final'}});
  }
  const published=()=>f.sql.prepare("SELECT collection,id,version,CAST(body AS BLOB) AS body FROM aggregates WHERE collection IN ('publications','publicationParts') OR collection='rounds' AND id=? ORDER BY collection,id").all(eventId);
  const audience=async()=>{const {revision:_revision,...results}=await f.read<Record<string,unknown>>(f.guest,'events/'+eventId+'/results');return results;};
  const snapshot=published(),shown=await audience();expect(snapshot.length).toBeGreaterThan(1);expect(JSON.stringify(shown)).toContain('Opne Recurve');
  // The published round includes these entries, so their division stays.
  expect((await listed(f)).added.map(row=>row.status)).toEqual(['published','published']);
  const refused=await f.send(f.admin,path,await fix(f,recurve.id,'Open Recurve'));
  expect(refused.status).toBe(409);expect(await refused.text()).toContain('Published results use this division');
  expect(published()).toEqual(snapshot);expect(await audience()).toEqual(shown);

  // Someone who joins for the second round is not in those results. A mistake there can still be fixed.
  const late={...home,id:'late-entry',bow:'Barebow'},person={...f.nora,id:'late-person',name:'Lee Marsh'};
  await f.post(f.admin,'admin/people',{item:{id:person.id,name:person.name,bowTypes:['Barebow'],fields:{},coachIds:[],guardianIds:[]}});
  const joined=f.registration(late,person,'accepted','');joined.definition={...joined.definition,setup:{...(joined.definition as {setup:object}).setup,archerNumber:'77'}} as typeof joined.definition;
  await f.post(f.admin,'event-management/registration',joined);
  await f.post(f.admin,path,await fill(f,{[late.id]:'Opne Barebow'},false));
  await f.post(f.admin,path,await fix(f,late.id,'Open Barebow'));
  expect((await entry(f,late.id)).division).toBe('Open Barebow');
  expect(published()).toEqual(snapshot);expect(await audience()).toEqual(shown);

  // Reopening the round for a score correction withdraws the results. The division can then be corrected.
  const score=(await f.boot()).scores.find(row=>row.entryId===recurve.id&&row.end===1)!;
  await f.post(f.admin,'corrections',{operationId:crypto.randomUUID(),scoreId:score.id,expectedRevision:score.revision,marks:[{id:score.marks[0].id,symbol:'8'},{id:score.marks[1].id,symbol:'8'}],orderKnown:false,outOfOrder:false,reason:'Misread'});
  expect((await listed(f)).added.map(row=>[row.id,row.status])).toEqual([[late.id,'ready'],[compound.id,'ready'],[recurve.id,'ready']].sort());
  await f.post(f.admin,path,await fix(f,recurve.id,'Open Recurve'));
  expect(published().filter(row=>row.collection!=='rounds')).toEqual(snapshot.filter(row=>row.collection!=='rounds'));
 });
});

/** The same event once the owner has filled the blank with a typing mistake. */
async function typoEvent(options:{scored?:boolean}={}){
 const f=await blankEvent(options);
 await f.add(f.command('Opne'),f.owner);
 const correct=(division='Open',afterScoring=options.scored??true,expectedVersion=3)=>({commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:1,kind:'correct-division',input:{entries:[{entryId:'entry',division,expectedVersion}],afterScoring,reason:'Spelling'}});
 return {...f,correct};
}
describe('who may correct an added division',()=>{
 const cases:[EventAction[],boolean,boolean][]=[[['register'],true,false],[['register','correct'],true,true],[['correct'],false,false],[['publish'],false,false],[['correct','publish'],false,false],[['configure','prepare','assign-tasks','rule','audience','monitor','manage-access'],false,false]];
 it.each(cases)('%j: before scoring %s, after scoring %s',async(actions,early,late)=>{
  for(const [scored,allowed] of [[false,early],[true,late]] as const){
   const f=await typoEvent({scored});f.allow(actions);const before=f.counts();
   if(actions.some(action=>['register','correct','publish'].includes(action)))expect((await f.list()).added).toMatchObject([{id:'entry',division:'Opne',status:allowed?'ready':'ask',scored}]);
   if(allowed){await f.add(f.correct());expect((await f.saved()).division).toBe('Open');}
   else{await expect(f.add(f.correct('Open',scored))).rejects.toMatchObject({status:403});expect(f.counts()).toEqual(before);}
   if(!allowed)expect((await f.saved()).division).toBe('Opne');
  }
 });
 it('cannot hide that scoring has started, or reach another account or event',async()=>{
  const f=await typoEvent();
  await expect(f.add(f.correct('Open',false))).rejects.toMatchObject({status:409});
  await expect(f.add(f.correct(),f.other)).rejects.toMatchObject({status:403});
  await expect(saveDivisions(f.env,f.owner,'south',{...f.correct(),eventId:'south'})).rejects.toMatchObject({status:403});
  const early=await typoEvent({scored:false});await expect(early.add(early.correct('Open',true))).rejects.toMatchObject({status:409});
 });
 it('keeps an independent scorekeeper out until both records are complete',async()=>{
  const f=await typoEvent();await f.keep();
  const scores=await Promise.all(['score-A','score-B'].map(async name=>(await get<ScoreEnd>(f.db,1,'scores',name))!));
  f.sql.prepare("DELETE FROM aggregates WHERE collection='scores' AND id='score-B'").run();
  const row=(await f.list()).added;expect(row).toMatchObject([{id:'entry',status:'withheld',scored:false}]);
  await expect(f.add(f.correct())).rejects.toMatchObject({status:403});
  f.sql.prepare("DELETE FROM aggregates WHERE collection='scores'").run();
  expect((await f.list()).added).toEqual(row);await expect(f.add(f.correct('Open',false))).rejects.toMatchObject({status:403});
  await f.seed(scores.map(score=>({collection:'scores',id:score.id,before:null,body:score.body})));
  await f.add(f.correct());expect((await f.saved()).division).toBe('Open');
 });
 it('returns the original receipt after a lost reply and never applies it twice',async()=>{
  const f=await typoEvent(),command=f.correct();f.lose();
  const receipt=await f.add(command),after=f.counts();
  expect(receipt).toMatchObject({kind:'correct-division',result:{entries:[{entryId:'entry',division:'Open',version:4}]}});
  expect(await f.add(command)).toEqual(receipt);
  await f.add(f.correct('Senior',true,4));const later=f.counts();
  // The first command still answers with its own result, and does not undo the later one.
  expect(await f.add(command)).toEqual(receipt);expect(f.counts()).toEqual(later);expect(later).not.toEqual(after);expect((await f.saved()).division).toBe('Senior');
  await expect(f.add({...command,kind:'add-division'})).rejects.toMatchObject({status:409});
 });
 it('lets one of two officials win, and stores nothing when the save fails',async()=>{
  const f=await typoEvent();f.fail(3);await expect(f.add(f.correct())).rejects.toMatchObject({status:503});expect((await f.saved()).division).toBe('Opne');
  f.before(async()=>{await f.add(f.correct('Barebow'),f.owner);});
  await expect(f.add(f.correct('Open'))).rejects.toMatchObject({status:409});
  expect((await f.saved()).division).toBe('Barebow');expect(audits(f,'division-corrected')).toMatchObject([{actor_id:f.owner.id}]);
 });
 it('stays fixed when registration, part of the round or division rules name it',async()=>{
  // The entry was registered in Open and only its setup was blank.
  const named=await blankEvent(),entry=(await get<Entry>(named.db,1,'entries','entry'))!;
  await named.seed([{collection:'entries',id:'entry',before:entry,body:{...entry.body,division:'Open'}}]);
  const fill=named.command('Open');fill.input.entries[0].expectedVersion=3;await named.add(fill);
  expect((await named.list()).added).toMatchObject([{division:'Open',status:'captured'}]);
  await expect(named.add({...fill,commandId:crypto.randomUUID(),kind:'correct-division',input:{...fill.input,entries:[{entryId:'entry',division:'Senior',expectedVersion:4}]}})).rejects.toMatchObject({status:409});
  const part=await blankEvent(),visit=(await get<LaneVisit>(part.db,1,'laneVisits','visit'))!,score=(await get<ScoreEnd>(part.db,1,'scores','score-B'))!;
  await part.seed([{collection:'laneVisits',id:'later',before:null,body:{...visit.body,id:'later',setup:{...visit.body.setup!,division:'Senior'}}},{collection:'scores',id:'score-B',before:score,body:{...score.body,laneVisitId:'later'}}]);
  await part.add(part.command('Senior'));
  expect((await part.list()).added).toMatchObject([{division:'Senior',status:'captured'}]);
  await expect(part.add({...part.command('Open'),kind:'correct-division',input:{...part.command('Open').input,entries:[{entryId:'entry',division:'Open',expectedVersion:3}]}})).rejects.toMatchObject({status:409});
  const ruled=await typoEvent(),round=(await get<Round>(ruled.db,1,'rounds','north'))!;
  await ruled.seed([{collection:'rounds',id:'north',before:round,body:{...round.body,classificationPolicy:{id:'rules',version:1}}}]);
  expect((await readMissingDivisions(ruled.env,ruled.manager,'north',{entryId:'entry'})).added).toMatchObject([{status:'rules'}]);
  await expect(ruled.add(ruled.correct())).rejects.toMatchObject({status:409,message:'This event uses division rules. Set the division there.'});
 });
 it('makes an earlier publication review out of date',async()=>{
  const f=await typoEvent(),version=(await get<Round>(f.db,1,'rounds','north'))!.version,reviewId=crypto.randomUUID();
  let view=await startPublicationReview(f.env,f.manager,'north',{reviewId,roundId:'north',expectedGeneration:1,expectedVersion:version});
  while(view.status==='building')view=await advancePublicationReview(f.env,f.manager,'north',reviewId,{expectedGeneration:1,after:view.after});
  expect(view.preview).toMatchObject({ready:true});
  await f.add(f.correct());
  await expect(publishReviewedRound(f.env,f.manager,'north',{commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:1,kind:'publish-reviewed',input:{reviewId,roundId:'north',expectedVersion:version,sourceRevision:view.preview!.sourceRevision,digest:view.preview!.digest,reason:'Final'}})).rejects.toMatchObject({status:409});
 });
});
