import {contextId,initialSeason,seasonHistory,selectSeason,validSeason,type SeasonSelection} from '../src/domain/season';
import {describe,it,expect} from 'vitest';
import {evaluateGoal,goalDefinition,latestActivity,latestGoalEvidence,validateGoalDefinition,type ActivityDeclaration,type CoachingData,type Goal,type GoalDefinition,type GoalEvidence,type Note} from '../src/domain/coaching';
import {activityDeclarationSchema,goalDefinitionSchema,goalEvidenceSchema,goalSchema,noteSchema} from '../src/server/coaching-schema';
import type {Preset,ScoreEnd} from '../src/domain/types';

const at='2026-11-21T18:00:00.000Z';
const preset:Preset={id:'club',name:'Club',version:1,ends:2,arrowsPerEnd:3,marks:Array.from({length:11},(_,i)=>({symbol:String(i),points:i,tieOrder:i})),distance:18,unit:'m',face:'40 cm',recordPolicy:'single',openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:9,recoveryAcrossEnds:true};
const definition=(change:Partial<GoalDefinition>={}):GoalDefinition=>({type:'score',target:50,startsOn:'2026-11-01',due:'2026-11-30',text:'Season target',criteria:{presetId:'club',presetVersion:1,bow:'Recurve',distance:18,unit:'m',face:'40 cm',environments:['practice','competition'],doubleOnly:false},...change});
const goal=(change:Partial<GoalDefinition>={}):Goal=>{const def=definition(change);return {id:'goal',archerId:'archer',...def,authorId:'coach',authorName:'Coach',createdAt:at,updatedAt:at,revision:1,history:[{id:'goal-rev-1',version:1,at,actorId:'coach',actorName:'Coach',reason:'Created target',requestHash:'hash',definition:def}]};};
const activity=(change:Partial<ActivityDeclaration>={}):ActivityDeclaration=>({id:'practice',eventId:'event',roundId:'event',sequence:1,environment:'practice',occurredOn:'2026-11-21',actorId:'admin',at,reason:'Declared session',requestHash:'hash',...change});
const score=(end:number,symbols:string[],change:Partial<ScoreEnd>={}):ScoreEnd=>({id:`score-${end}`,eventId:'event',roundId:'event',policyDeclarationId:'policy',entryId:'entry',keeperId:'keeper',keeperName:'Keeper',slot:'A',end,marks:symbols.map((symbol,i)=>({id:`mark-${end}-${i}`,symbol})),revision:1,lastOperationId:`op-${end}`,orderKnown:false,outOfOrder:false,source:'digital',actorId:'keeper',clientAt:at,receivedAt:at,laneVisitId:'visit',...change});
const data=():CoachingData=>({siteId:'site',generation:1,revision:40,user:{id:'coach',name:'Coach',email:'coach@example.test',roles:['coach']},people:[],presets:[preset],events:[{id:'event',name:'Club practice',date:'2026-11-21',timezone:'UTC',status:'active',presetId:'club',presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'}],rounds:[{id:'event',eventId:'event',name:'Round 1',ordinal:1,presetId:'club',presetVersion:1,status:'open',sealedAt:at,policyDeclarations:[{id:'policy',policy:'single',kind:'initial',effectiveAt:at,actorId:'admin',scope:'whole-round'}]}],entries:[{id:'entry',eventId:'event',archerId:'archer',name:'Archer',archerNumber:'1',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,unit:'m',face:'40 cm',status:'accepted',shootingOrder:false}],groups:[],lanes:[],laneVisits:[{id:'visit',eventId:'event',roundId:'event',entryId:'entry',groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',at,actorId:'admin',setup:{bow:'Recurve',division:'Open',archerNumber:'1'}}],grants:[],scores:[score(1,['10','9','8']),score(2,['9','8','7'])],notes:[],goals:[],cohorts:[],evidence:[],activityDeclarations:[activity()],goalEvidence:[]});
const evidence=(change:Partial<GoalEvidence>={}):GoalEvidence=>({id:'evidence',rootId:'evidence',goalId:'goal',goalVersion:1,archerId:'archer',sequence:1,kind:'process',quantity:2,unit:'routines',occurredOn:'2026-11-21',text:'Practised the full routine',status:'confirmed',actorId:'coach',actorName:'Coach',at,reason:'Observed routine',requestHash:'hash',...change});
const revise=(g:Goal,change:Partial<GoalDefinition>):Goal=>{const def={...goalDefinition(g),...change},version=g.revision!+1;return {...g,...def,revision:version,history:[...g.history!,{id:`goal-rev-${version}`,version,at,actorId:'coach',actorName:'Coach',reason:'Revised target',requestHash:`hash-${version}`,definition:def}]};};

describe('score-goal eligibility and correction propagation',()=>{
  it('counts valid current and imported single practice without requiring shooting order',()=>{
    for(const source of ['digital','paper'] as const){const d=data();d.scores=d.scores.map(s=>({...s,source,outOfOrder:true}));const result=evaluateGoal(goal(),d);
      // Independent arithmetic: (10+9+8)+(9+8+7)=51.
      expect(result).toMatchObject({status:'achieved',value:51,target:50,qualifying:1,definitionVersion:1,sourceRevision:40});
      expect(result.included[0]).toMatchObject({value:51,activityDeclarationId:'practice',scoreRefs:[{id:'score-1',revision:1},{id:'score-2',revision:1}]});
      expect(result.included[0].source).toContain('Single record');
    }
  });
  it('requires fulfilled declared double policy, not just two records or equal totals',()=>{
    const g=goal({criteria:{...definition().criteria!,doubleOnly:true}}),d=data();
    expect(evaluateGoal(g,d).value).toBeNull();
    d.scores.push(...d.scores.map(s=>({...s,id:`${s.id}-B`,keeperId:'keeper-B',slot:'B' as const})));
    expect(evaluateGoal(g,d).value).toBeNull();
    d.rounds![0].policyDeclarations[0].policy='double';
    expect(evaluateGoal(g,d).value).toBe(51);
    d.scores[2]=score(1,['10','10','7'],{id:'score-1-B',keeperId:'keeper-B',slot:'B'});
    expect(evaluateGoal(g,d).value).toBeNull(); // Same 27-point total, different marks.
    d.scores.pop();
    expect(evaluateGoal(g,d).value).toBeNull();
  });
  it('requires a current competition publication and removes achievement on reopening',()=>{
    const d=data();d.activityDeclarations=[activity({environment:'competition'})];
    expect(evaluateGoal(goal(),d)).toMatchObject({status:'no-data',value:null});
    d.rounds![0].status='closed';d.rounds![0].publication={at,actorId:'admin',revision:40,snapshotId:'publication'};
    expect(evaluateGoal(goal(),d).included[0].publicationSnapshotId).toBe('publication');
    d.rounds![0].status='open';delete d.rounds![0].publication;
    expect(evaluateGoal(goal(),d).value).toBeNull();
  });
  it('never infers activity, date, scoring requirements or captured setup from mutable defaults',()=>{
    const cases:((d:CoachingData)=>void)[]=[d=>{d.activityDeclarations=[];},d=>{d.activityDeclarations=[activity({environment:'unknown'})];},d=>{d.activityDeclarations=[activity({occurredOn:'2026-02-30'})];},d=>{d.scores[0].policyDeclarationId=undefined;},d=>{d.rounds![0].legacyCaptureAmbiguous=true;},d=>{d.scores[0].laneVisitId=undefined;},d=>{d.laneVisits[0].setup=undefined;}];
    for(const change of cases){const d=data();change(d);expect(evaluateGoal(goal(),d)).toMatchObject({status:'unknown',value:null,qualifying:0});}
    const d=data();d.entries[0].bow='Compound';d.entries[0].distance=50;
    expect(evaluateGoal(goal(),d).value).toBe(51); // Historical visit still says Recurve at 18m.
  });
  it('applies exact goal dates, format, physical setup and accepted entry eligibility',()=>{
    const changes:((d:CoachingData)=>void)[]=[d=>{d.activityDeclarations![0].occurredOn='2026-10-31';},d=>{d.activityDeclarations![0].occurredOn='2026-12-01';},d=>{d.rounds![0].presetVersion=2;},d=>{d.laneVisits[0].distance=20;},d=>{d.laneVisits[0].unit='yd';},d=>{d.entries[0].status='disqualified';},d=>{d.scores[0].marks.pop();},d=>{d.scores[0].conflict=true;}];
    for(const change of changes){const d=data();change(d);expect(evaluateGoal(goal(),d).value).toBeNull();}
    for(const occurredOn of ['2026-11-01','2026-11-30']){const d=data();d.activityDeclarations![0].occurredOn=occurredOn;expect(evaluateGoal(goal(),d).value).toBe(51);}
  });
  it('recomputes from corrected marks and preserves goal definition and original source snapshots',()=>{
    const d=data(),g=goal(),before=structuredClone(d.scores),first=evaluateGoal(g,d);
    d.scores[0]={...d.scores[0],revision:2,marks:d.scores[0].marks.map((m,i)=>i===0?{...m,symbol:'7'}:m)};
    const corrected=evaluateGoal(g,d);
    expect(first).toMatchObject({status:'achieved',value:51});expect(corrected).toMatchObject({status:'in-progress',value:48});
    expect(corrected.included[0].scoreRefs?.[0].revision).toBe(2);expect(before[0].marks[0].symbol).toBe('10');expect(g.history).toHaveLength(1);
    d.activityDeclarations!.push(activity({id:'amend',sequence:2,previousId:'practice',occurredOn:'2026-10-01',at:'2020-01-01T00:00:00.000Z'}));
    expect(evaluateGoal(g,d).value).toBeNull();
  });
  it('deduplicates records and copies while preserving legitimate separate entries',()=>{
    const d=data();d.scores.push(...structuredClone(d.scores));d.entries.push(structuredClone(d.entries[0]));
    expect(evaluateGoal(goal(),d).qualifying).toBe(1);
    d.entries.push({...d.entries[0],id:'second-entry'});d.laneVisits.push({...d.laneVisits[0],id:'second-visit',entryId:'second-entry'});
    d.scores.push(...d.scores.slice(0,2).map(s=>({...s,id:`second-${s.id}`,entryId:'second-entry',laneVisitId:'second-visit'})));
    expect(evaluateGoal(goal(),d)).toMatchObject({qualifying:2,value:51});
  });
  it('does not collapse incompatible score identities or metadata before eligibility checks',()=>{
    for(const changed of [{id:'competing-record',revision:2},{policyDeclarationId:'unknown-policy'},{receivedAt:''}]){
      const d=data(),duplicate={...d.scores[0],...changed};d.scores.push(duplicate);
      for(const scores of [d.scores,[...d.scores].reverse()])expect(evaluateGoal(goal(),{...d,scores})).toMatchObject({status:'unknown',value:null,qualifying:0});
    }
    const d=data();d.scores.push({...d.scores[0],revision:2,marks:d.scores[0].marks.map((m,i)=>i===0?{...m,symbol:'7'}:m)});
    expect(evaluateGoal(goal(),d).value).toBe(48); // Same identity with an actual later revision.
  });
  it('withholds a restricted entry before inspecting marks, without suppressing another entry',()=>{
    const d=data();d.coachingRestrictions=[{entryId:'entry',eventId:'event',roundId:'event',reason:'Partner hidden'}];
    const result=evaluateGoal(goal(),d);expect(result).toMatchObject({status:'unknown',value:null,included:[]});expect(JSON.stringify(result)).not.toContain('51');
    d.coachingRestrictions[0].entryId='another-entry';expect(evaluateGoal(goal(),d).value).toBe(51);
  });
  it('requires resolved configured classification coherent with captured physical setup',()=>{
    const d=data();d.rounds![0].classificationPolicy={id:'scheme',version:1};
    expect(evaluateGoal(goal(),d).value).toBeNull();
    d.classificationSchemes=[{id:'scheme',version:1,eventId:'event',name:'Open',referenceDate:'2026-11-21',bindings:[],defaults:{},nodes:[{id:'open',parentId:null,label:'Open',order:0,conditions:[]}]}];
    d.classificationAssignments=[{id:'classification',eventId:'event',roundId:'event',entryId:'entry',scheme:{id:'scheme',version:1},sequence:1,divisionId:'open',path:['Open'],status:'eligible',issues:[],values:[],setup:{bow:'Recurve',distance:18,unit:'m',face:'40 cm'},actorId:'admin',at,reason:'Reviewed',requestHash:'hash'}];
    expect(evaluateGoal(goal(),d).value).toBe(51);
    d.classificationAssignments[0].setup.distance=20;expect(evaluateGoal(goal(),d).value).toBeNull();
  });
});

describe('declared activity and process evidence',()=>{
  const processGoal=()=>goal({type:'process',target:5,criteria:undefined,activitySource:'declared',unit:'routines'});
  it('uses declared amounts independently from scores; attendance and high scores cannot create process evidence',()=>{
    const d=data(),g=processGoal();d.arrivals=[{id:'arrival',eventId:'event',archerId:'archer',arrived:true,notes:'',actorId:'admin',at}];
    expect(evaluateGoal(g,d)).toMatchObject({status:'no-data',value:null,qualifying:0});
    d.goalEvidence=[evidence(),evidence({id:'second',rootId:'second',quantity:3})];d.scores=[];
    expect(evaluateGoal(g,d)).toMatchObject({status:'achieved',value:5,qualifying:2});
    const activityGoal=goal({type:'activity',target:5,criteria:undefined,activitySource:'declared',unit:'sessions'});
    d.goalEvidence=[evidence({kind:'activity',unit:'sessions',quantity:4})];expect(evaluateGoal(activityGoal,d)).toMatchObject({status:'in-progress',value:4});
  });
  it('amends and retracts canonical evidence without double counting, ignoring wall clocks',()=>{
    const d=data(),g=processGoal(),first=evidence(),second=evidence({id:'amendment',sequence:2,previousId:'evidence',quantity:4,at:'2020-01-01T00:00:00.000Z'});
    d.goalEvidence=[second,first];expect(evaluateGoal(g,d)).toMatchObject({value:4,qualifying:1});
    d.goalEvidence.push(evidence({id:'retraction',sequence:3,previousId:'amendment',quantity:4,status:'retracted'}));
    expect(evaluateGoal(g,d)).toMatchObject({status:'no-data',value:null});
    expect(d.goalEvidence).toHaveLength(3);
  });
  it('retains old source definitions across target revisions and rejects missing source history or changed units',()=>{
    const d=data(),g=revise(processGoal(),{target:2});d.goalEvidence=[evidence()];
    expect(evaluateGoal(g,d)).toMatchObject({status:'achieved',value:2,definitionVersion:2});
    d.goalEvidence[0].goalVersion=3;expect(evaluateGoal(g,d)).toMatchObject({status:'unknown',value:null});
    d.goalEvidence=[evidence({unit:'sessions'})];expect(evaluateGoal(g,d).value).toBeNull();
    const changed=revise(g,{unit:'sessions'});expect(evaluateGoal(changed,d)).toMatchObject({status:'unknown',value:null});
    expect(goalSchema.safeParse(changed).success).toBe(false);
    const otherAuthor=structuredClone(g);otherAuthor.history![1].actorId='another-coach';expect(goalSchema.safeParse(otherAuthor).success).toBe(false);expect(evaluateGoal(otherAuthor,d).status).toBe('unknown');
  });
  it('rejects evidence forks, missing predecessors, repeated identities and root author changes',()=>{
    const first=evidence(),second=evidence({id:'amend',sequence:2,previousId:'evidence'});
    for(const records of [[first,first],[second],[first,second,{...second,id:'fork'}],[first,{...second,actorId:'other'}],[first,{...second,goalId:'other'}],[{...first,rootId:'elsewhere'}]]){
      const result=latestGoalEvidence(records);expect(result.resolved).toEqual([]);expect(result.excluded.length).toBeGreaterThan(0);
    }
    expect(latestGoalEvidence([second,first]).resolved).toEqual([second]);
  });
});

describe('versioned coaching schemas and unknown legacy records',()=>{
  it('requires strict dates, types, units and complete head/history agreement',()=>{
    const g=goal();expect(goalSchema.safeParse(g).success).toBe(true);expect(goalDefinitionSchema.safeParse(definition()).success).toBe(true);
    for(const change of [{due:'2026-02-30'},{startsOn:'2026-12-01'},{target:NaN},{criteria:undefined}])expect(validateGoalDefinition(definition(change)).length).toBeGreaterThan(0);
    expect(goalDefinitionSchema.safeParse({...definition(),target:'50'}).success).toBe(false);
    expect(goalSchema.safeParse({...g,target:49}).success).toBe(false);expect(goalSchema.safeParse({...g,secret:'no'}).success).toBe(false);
    const legacy:Goal={id:'legacy',archerId:'archer',type:'score',target:50,due:'2026-11-30',text:'Old target',authorId:'coach',createdAt:at};
    expect(goalSchema.safeParse(legacy).success).toBe(true);expect(evaluateGoal(legacy,data())).toMatchObject({status:'unknown',value:null});
    const reordered=structuredClone(g);reordered.history![0].definition.criteria!.environments.reverse();expect(evaluateGoal(reordered,data()).value).toBe(51);
  });
  it('resolves activity by explicit connected sequence and rejects ambiguous calendars/history',()=>{
    const first=activity(),second=activity({id:'second',sequence:2,previousId:first.id,environment:'competition',at:'2020-01-01T00:00:00.000Z'}),scope={eventId:'event',roundId:'event'};
    expect(latestActivity([second,first],scope)).toEqual({status:'resolved',declaration:second});
    for(const records of [[second],[first,first],[first,second,{...second,id:'fork'}],[{...first,occurredOn:'2025-02-29'}]])expect(latestActivity(records,scope).status).toBe('ambiguous');
    expect(latestActivity([],scope).status).toBe('missing');
    expect(activityDeclarationSchema.safeParse({...first,occurredOn:'2024-02-29'}).success).toBe(true);
    expect(activityDeclarationSchema.safeParse({...first,occurredOn:'2026-02-29'}).success).toBe(false);
    expect(activityDeclarationSchema.safeParse({...first,sequence:2}).success).toBe(false);
    expect(goalEvidenceSchema.safeParse(evidence()).success).toBe(true);expect(goalEvidenceSchema.safeParse(evidence({quantity:0})).success).toBe(false);
  });
  it('keeps note revision context, author and exact history; supports honest legacy upgrade versions',()=>{
    const note:Note={id:'note',eventId:'event',roundId:'event',entryId:'entry',end:1,authorId:'coach',authorName:'Coach',text:'Kept routine',createdAt:at,updatedAt:at,kind:'observation',revision:1,history:[{id:'note-rev',version:1,text:'Kept routine',at,actorId:'coach',actorName:'Coach',reason:'Observation',requestHash:'hash',context:{sourceRevision:40,scoreRefs:[{id:'score-1',revision:1}],total:27,status:'valid'}}]};
    expect(noteSchema.safeParse(note).success).toBe(true);
    const amended=structuredClone(note);amended.text='Paused before release';amended.revision=2;amended.history!.push({...amended.history![0],id:'note-rev-2',version:2,text:amended.text});
    expect(noteSchema.safeParse(amended).success).toBe(true);expect(amended.history![0].context.total).toBe(27);
    expect(noteSchema.safeParse({...amended,text:'Unsaved replacement'}).success).toBe(false);
    amended.history![1].actorId='other';expect(noteSchema.safeParse(amended).success).toBe(false);
    const legacyUpgrade=structuredClone(note);legacyUpgrade.revision=7;legacyUpgrade.history![0].version=7;legacyUpgrade.history![0].context={sourceRevision:0,scoreRefs:[],total:null,status:'Historical context unavailable'};
    expect(noteSchema.safeParse(legacyUpgrade).success).toBe(true);
    const legacyAtOne=structuredClone(legacyUpgrade);legacyAtOne.revision=1;legacyAtOne.createdAt='2025-01-01T00:00:00.000Z';legacyAtOne.history![0].version=1;legacyAtOne.history![0].requestHash='legacy';
    expect(noteSchema.safeParse(legacyAtOne).success).toBe(true);
    legacyAtOne.history![0].requestHash='ordinary';expect(noteSchema.safeParse(legacyAtOne).success).toBe(false);
    const {history,revision,...legacy}=note;expect(noteSchema.safeParse(legacy).success).toBe(true);
  });
});

describe('season progress and comparative setups',()=>{
 const permitted=()=>{
  const d=data();
  d.people.push({id:'archer',name:'Archer',coachIds:['coach'],guardianIds:[],fields:{},bowTypes:['Recurve']});
  d.goals.push(goal());
  return d;
 };
 const period={from:'2026-09-01',through:'2027-07-01',mode:'all',setup:''} as const;
 const view=(d:CoachingData,patch:Partial<SeasonSelection>={})=>selectSeason(d,seasonHistory(d,'archer')!,{...period,...patch})!;
 it('withholds a roster member from scorers, unrelated coaches and unrelated participants',()=>{
  const d=permitted();
  d.user.roles=['scorer'];expect(seasonHistory(d,'archer')).toBeNull();
  d.user.roles=['participant'];expect(seasonHistory(d,'archer')).toBeNull();
  d.people[0].guardianIds.push(d.user.id);expect(view(d).best?.achievement.value).toBe(51);
  d.user.roles=['coach'];d.people[0].coachIds=[];expect(seasonHistory(d,'archer')).toBeNull();
  d.cohorts=[{id:'group',name:'Training',coachIds:['coach'],archerIds:['archer']}];
  expect(view(d).best?.achievement.value).toBe(51);
  d.coachingRestrictions=[{entryId:'entry',eventId:'event',roundId:'event',reason:'Partner hidden'}];
  expect(seasonHistory(d,'archer')).toBeNull();
  d.user.roles=['admin'];expect(seasonHistory(d,'archer')).toBeNull();
 });
 it('accepts school years, includes both boundaries, and never guesses dates from the event',()=>{
  const d=permitted();
  expect(initialSeason(seasonHistory(d,'archer')!)).toEqual({from:'2026-01-01',through:'2026-12-31',mode:'all',setup:''});
  expect(validSeason({...period,from:'2026-02-29'})).toBe(false);
  expect(validSeason({...period,through:'2026-08-31'})).toBe(false);
  expect(view(d,{from:'2026-11-21',through:'2026-11-21'}).included).toHaveLength(1);
  expect(view(d,{from:'2026-11-22'}).included).toHaveLength(0);
  d.activityDeclarations=[];
  expect(view(d)).toMatchObject({best:null,excluded:[{row:{occurredOn:null}}]});
 });
 it('groups by the saved visit and pinned rules, keeping the chosen setup after new arrivals',()=>{
  const d=permitted(),key=view(d).key;
  d.entries[0].distance=25;d.entries[0].bow='Compound';
  d.entries.push({...d.entries[0],id:'second-entry'});
  d.laneVisits.push({...d.laneVisits[0],id:'second-visit',entryId:'second-entry',distance:25});
  d.scores.push(...d.scores.map(s=>({...s,id:'second-'+s.id,entryId:'second-entry',laneVisitId:'second-visit'})));
  const original=view(d,{setup:key});
  expect(original.contexts.size).toBe(2);expect(original.included).toHaveLength(1);
  expect(original.best?.setup).toMatchObject({bow:'Recurve',distance:18});
  expect(original.goals).toMatchObject([{value:51,count:1}]);
  const second=contextId({...original.best!.setup,distance:25});
  expect(view(d,{setup:second})).toMatchObject({best:{entryId:'second-entry'},goals:[]});
  expect(view(d,{setup:contextId({...original.best!.setup,presetVersion:2})}).best).toBeNull();
 });
 it('retains a genuine zero, collapses identical copies and removes incomplete or conflicting records',()=>{
  const d=permitted();
  d.scores=[score(1,['0','0','0']),score(2,['0','0','0'])];
  d.scores.push(...structuredClone(d.scores));expect(view(d).included).toHaveLength(1);
  expect(view(d).best?.achievement.value).toBe(0);
  d.scores[3].marks[0].symbol='1';
  expect(view(d).best).toBeNull();expect(view(d).excluded).toHaveLength(1);
  d.scores=[d.scores[0]];
  expect(view(d)).toMatchObject({best:null,excluded:[{row:{completeEnds:1}}]});
 });
 it('uses only two agreeing records for double scoring and withdraws results after disagreement',()=>{
  const d=permitted(),double=()=>view(d,{mode:'double'});
  expect(double()).toMatchObject({best:null,goals:[{value:null,preview:true}]});
  d.rounds![0].policyDeclarations[0].policy='double';
  d.scores.push(...structuredClone(d.scores).map(s=>({...s,id:s.id+'-B',keeperId:'second',slot:'B' as const})));
  expect(double()).toMatchObject({best:{achievement:{value:51}},goals:[{value:51,count:1}]});
  d.scores[3].marks[0].symbol='1';expect(double().best).toBeNull();
  expect(view(d).goals[0].value).toBeNull();
 });
 it('updates both the best and goal when a publication is withdrawn',()=>{
  const d=permitted(),round=d.rounds![0];
  d.activityDeclarations=[activity({environment:'competition'})];
  expect(view(d).best).toBeNull();
  round.status='closed';round.publication={at,actorId:'admin',revision:40,snapshotId:'publication'};
  expect(view(d).best?.achievement.publicationSnapshotId).toBe('publication');
  round.status='open';delete round.publication;
  expect(view(d)).toMatchObject({best:null,goals:[{value:null}]});
 });
});
