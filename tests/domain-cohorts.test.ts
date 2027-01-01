import {describe,expect,it} from 'vitest';
import {evaluateComparisonView,latestMembership,membershipAt,sameComparisonViewDefinition,validateComparisonViewDefinition,type CohortData,type CohortMembership,type ComparisonAccess,type ComparisonView,type ComparisonViewDefinition} from '../src/domain/cohorts';
import {cohortMembershipSchema,comparisonViewDefinitionSchema,comparisonViewSchema} from '../src/server/cohorts-schema';
import type {Preset,ScoreEnd} from '../src/domain/types';
import {defaultAnalysisMetrics,type AnalysisMetricsV1} from '../src/domain/analysis';

const at='2026-11-21T18:00:00.000Z';
const preset:Preset={id:'club',name:'Club',version:1,ends:2,arrowsPerEnd:3,marks:[...Array.from({length:11},(_,i)=>({symbol:String(i),points:i,tieOrder:i})),{symbol:'M',points:0,tieOrder:-1},{symbol:'X',points:10,tieOrder:11}],distance:18,unit:'m',face:'40 cm',recordPolicy:'single',openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true};
const access:ComparisonAccess={archerIds:['a','b','c'],cohortIds:['team']};
const member=(archerId='a',change:Partial<CohortMembership>={}):CohortMembership=>({id:`member-${archerId}`,cohortId:'team',archerId,effectiveOn:'2026-11-01',member:true,sequence:1,actorId:'admin',at,reason:'Joined the cohort',requestHash:'hash',...change});
const definition=(change:Partial<ComparisonViewDefinition>={}):ComparisonViewDefinition=>({population:{kind:'cohort',cohortId:'team'},from:'2026-11-01',to:'2026-11-30',setup:{presetId:'club',presetVersion:1,bow:'Recurve',distance:18,unit:'m',face:'40 cm'},metrics:{algorithmVersion:'1',earlierPosition:1,laterPosition:3,openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true,precision:2},includeProvisional:false,doubleOnly:false,selection:{kind:'matching'},display:{tab:'archers',sort:'date-desc',columns:['total','arrowMean','positions','recovery','coverage']},...change});
const data=():CohortData=>({siteId:'site',generation:1,revision:50,user:{id:'coach',name:'Coach',email:'coach@example.test',roles:['coach']},people:['a','b','c'].map(id=>({id,name:`Archer ${id}`,bowTypes:['Recurve'],fields:{},coachIds:['coach'],guardianIds:[]})),presets:[structuredClone(preset)],events:[],rounds:[],entries:[],groups:[],lanes:[],laneVisits:[],grants:[],scores:[],notes:[],goals:[],cohorts:[{id:'team',name:'Team',archerIds:['a','b','c'],coachIds:['coach']}],evidence:[],activityDeclarations:[],cohortMemberships:['a','b','c'].map(id=>member(id)),comparisonViews:[]});
function addRound(d:CohortData,id:string,archerId='a',environment:'practice'|'competition'='practice',values:string[][]=[['10','9','8'],['9','8','7']],date='2026-11-21'){
  d.events.push({id,name:`Event ${id}`,date,timezone:'UTC',status:'active',presetId:'club',presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  d.rounds!.push({id,eventId:id,name:'Round 1',ordinal:1,presetId:'club',presetVersion:1,status:'open',sealedAt:at,policyDeclarations:[{id:`policy-${id}`,policy:'single',kind:'initial',effectiveAt:at,actorId:'admin',scope:'whole-round'}]});
  d.entries.push({id:`entry-${id}`,eventId:id,archerId,name:`Archer ${archerId}`,archerNumber:'1',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,unit:'m',face:'40 cm',status:'accepted',shootingOrder:true});
  d.laneVisits.push({id:`visit-${id}`,eventId:id,roundId:id,entryId:`entry-${id}`,groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',at,actorId:'admin',setup:{bow:'Recurve',division:'Open',archerNumber:'1'}});
  d.activityDeclarations!.push({id:`activity-${id}`,eventId:id,roundId:id,sequence:1,environment,occurredOn:date,actorId:'admin',at,reason:'Declared session',requestHash:'hash'});
  d.scores.push(...values.map((symbols,index):ScoreEnd=>({id:`score-${id}-${index+1}`,eventId:id,roundId:id,entryId:`entry-${id}`,policyDeclarationId:`policy-${id}`,keeperId:'keeper',keeperName:'Keeper',slot:'A',end:index+1,marks:symbols.map((symbol,i)=>({id:`m-${index}-${i}`,symbol})),revision:1,lastOperationId:`op-${id}-${index+1}`,orderKnown:true,outOfOrder:false,source:'digital',actorId:'keeper',clientAt:at,receivedAt:at,laneVisitId:`visit-${id}`})));
}
const run=(d:CohortData,def=definition(),permission=access)=>evaluateComparisonView(def,d,permission);

describe('effective cohort membership',()=>{
  it('uses inclusive dates and explicit sequence, leaving prehistory unknown',()=>{
    const first=member('a',{effectiveOn:'2026-11-10'}),leave=member('a',{id:'leave',sequence:2,previousId:first.id,effectiveOn:'2026-11-20',member:false,at:'2020-01-01T00:00:00.000Z'}),join=member('a',{id:'join',sequence:3,previousId:'leave',effectiveOn:'2026-11-25'}),history=[join,leave,first],scope={cohortId:'team',archerId:'a'};
    expect(latestMembership(history,scope)).toEqual({status:'resolved',membership:join});
    expect(membershipAt(history,scope,'2026-11-09').status).toBe('unknown');
    expect(membershipAt(history,scope,'2026-11-10')).toEqual({status:'member',membership:first});
    expect(membershipAt(history,scope,'2026-11-19').status).toBe('member');
    expect(membershipAt(history,scope,'2026-11-20')).toEqual({status:'not-member',membership:leave});
    expect(membershipAt(history,scope,'2026-11-25')).toEqual({status:'member',membership:join});
    const sameDay={...join,effectiveOn:'2026-11-20'};expect(membershipAt([first,leave,sameDay],scope,'2026-11-20')).toEqual({status:'member',membership:sameDay});
  });
  it('fails closed on forks, duplicate identities, missing predecessors, retroactive dates and invalid calendars',()=>{
    const first=member(),second=member('a',{id:'leave',sequence:2,previousId:first.id,effectiveOn:'2026-11-20',member:false}),scope={cohortId:'team',archerId:'a'};
    for(const records of [[first,first],[second],[first,{...second,previousId:'missing'}],[first,second,{...second,id:'fork'}],[first,{...second,effectiveOn:'2026-10-31'}],[{...first,effectiveOn:'2026-02-29'}],[first,{...first,cohortId:'elsewhere'}]]){
      expect(latestMembership(records,scope).status).toBe('ambiguous');expect(membershipAt(records,scope,'2026-11-21').status).toBe('ambiguous');
    }
    expect(latestMembership([],scope).status).toBe('missing');expect(membershipAt([first],scope,'not-a-date').status).toBe('unknown');
  });
  it('does not rewrite historical affiliation when current authority roster changes',()=>{
    const d=data();d.cohortMemberships=[member('a',{effectiveOn:'2026-11-10'}),member('a',{id:'leave',sequence:2,previousId:'member-a',effectiveOn:'2026-11-20',member:false}),member('a',{id:'return',sequence:3,previousId:'leave',effectiveOn:'2026-11-25'})];
    for(const day of [9,10,19,20,25])addRound(d,`r-${day}`,'a','practice',undefined,`2026-11-${String(day).padStart(2,'0')}`);
    d.cohorts[0].archerIds=['b','c'];
    const result=run(d);expect(result.included.map(item=>item.eventId).sort()).toEqual(['r-10','r-19','r-25']);
    expect(result.roster.find(row=>row.archerId==='a')?.membership).toBe('member');
    expect(result.included.find(item=>item.eventId==='r-25')?.membershipId).toBe('return');
    expect(result.roster.find(row=>row.archerId==='b')).toMatchObject({membership:'unknown'});
    expect(result.excluded.find(row=>row.eventId==='r-20')?.reason).toContain('wasn’t in this team');
  });
  it('retains a full current roster with no eligible data and explains absent effective history',()=>{
    const d=data();d.cohortMemberships=[member('a',{member:false}),member('c',{effectiveOn:'2026-12-01'})];addRound(d,'r');
    const result=run(d);expect(result.population).toBe(3);expect(result.included).toEqual([]);
    expect(result.roster.map(row=>row.membership)).toEqual(['not-member','unknown','unknown']);
    expect(result.archers.every(row=>!row.hasEligibleRounds&&!!row.missingReason)).toBe(true);
    expect(result.comparison.practice.arrowMean).toBeNull();
  });
});

describe('auditable team comparison arithmetic',()=>{
  it('uses per-round position differences and pooled recovery with unequal contributors',()=>{
    const d=data();addRound(d,'p1','a','practice',[['6','8','10'],['9','9','8']]);addRound(d,'p2','b','practice',[['8','8','6'],['10','10','10']]);addRound(d,'p3','a','practice',[['6','7','6'],['7','6','9']]);addRound(d,'c1','b','competition',[['10','10','10'],['10','10','10']]);
    d.scores.find(score=>score.id==='score-p2-2')!.orderKnown=false;
    const result=run(d),p=result.comparison.practice;
    // Round totals 50,52,41. Position deltas +1.5,-2,+1 each receive one vote.
    expect(result.status).toBe('ready');expect(result.population).toBe(3);expect(result.included).toHaveLength(4);
    expect(p).toMatchObject({rounds:3,archers:2,total:143,arrows:18,positionDifferenceRounds:3,pairedEnds:5});
    expect(p.meanScore).toBeCloseTo(143/3);expect(p.arrowMean).toBeCloseTo(143/18);expect(p.meanPositionDifference).toBeCloseTo(1/6);
    expect(p.recovery).toEqual({successes:2,opportunities:4,rate:0.5});
    expect(result.comparison.difference.meanScore).toBeCloseTo(37/3);expect(result.comparison.difference.recoveryPercentagePoints).toBeNull();
    expect(result.contributors).toEqual({practice:['a','b'],competition:['b']});
    expect(result.coverage.practice).toEqual({rounds:3,archers:2,orderedEnds:5,expectedEnds:6,orderedArrows:15,expectedArrows:18,pairedEnds:5,positionRounds:3,halfRounds:3,recoverySuccesses:2,recoveryOpportunities:4});
    expect(result.archers.find(row=>row.archerId==='a')?.comparison.practice.meanScore).toBe(45.5);
    expect(result.archers.find(row=>row.archerId==='c')).toMatchObject({hasEligibleRounds:false,comparison:{practice:{rounds:0,meanScore:null}}});
    expect(result.method).toContain('do not establish');
  });
  it('pins editable metric definitions without changing scoring rules or source preset',()=>{
    const d=data();addRound(d,'p','a','practice',[['6','8','10'],['9','9','8']]);const before=structuredClone(d);
    const def=definition({metrics:{...definition().metrics as AnalysisMetricsV1,laterPosition:2,lowShotThreshold:8,recoveryTarget:9,recoveryAcrossEnds:false,openingEnds:2,closingEnds:2}}),result=run(d,def);
    expect(result.included[0].analysis).toMatchObject({total:50,lowShotCount:3,pairedPosition:{difference:1},opening:{total:50,expectedEnds:2},recovery:{successes:0,opportunities:1,rate:0}});
    expect(d).toEqual(before);expect(result.sourceRevision).toBe(50);
    expect(run(d,definition({metrics:{...def.metrics as AnalysisMetricsV1,openingEnds:3}})).status).toBe('invalid');
  });
  it('evaluates version-two named ranges and retains metric normalization in comparison identity',()=>{
    const d=data();d.presets[0].ends=3;addRound(d,'p','a','practice',[['10','9','8'],['9','8','7'],['8','7','6']]);
    const metrics={...defaultAnalysisMetrics(d.presets[0]),halfComparison:'mean-end' as const},def=definition({metrics}),result=run(d,def);
    // First 27; second range (24+21)/2=22.5; delta -4.5 points per end.
    expect(result.included[0].analysis).toMatchObject({metricVersion:'2',halves:{difference:-4.5,unit:'points per end'}});
    expect(result.comparison.practice).toMatchObject({meanHalfDifference:-4.5,halfDifferenceRounds:1});expect(result.method).toContain('explicitly normalized');
    const raw=definition({metrics:{...metrics,halfComparison:'total'}});expect(run(d,raw).comparison.practice.meanHalfDifference).toBeNull();expect(sameComparisonViewDefinition(def,raw)).toBe(false);
    expect(run(d,definition({metrics:{...metrics,ranges:{...metrics.ranges,closing:{from:3,to:4}}}})).status).toBe('invalid');
  });
  it('keeps unsupported positions unavailable while adapting explicit supported positions',()=>{
    const d=data();d.presets[0].arrowsPerEnd=2;addRound(d,'p','a','practice',[['8','10'],['7','9']]);
    expect(run(d).included[0].analysis.pairedPosition).toMatchObject({pairs:0,difference:null});
    const def=definition({metrics:{...definition().metrics,laterPosition:2}});expect(run(d,def).comparison.practice.meanPositionDifference).toBe(2);
  });
  it('excludes unknown activity and captured setup instead of inferring practice or using current defaults',()=>{
    const changes:((d:CohortData)=>void)[]=[d=>{d.activityDeclarations=[];},d=>{d.activityDeclarations![0].environment='unknown';},d=>{d.activityDeclarations!.push({...d.activityDeclarations![0],id:'fork'});},d=>{d.activityDeclarations![0].occurredOn='2026-02-30';},d=>{d.scores[0].laneVisitId=undefined;},d=>{d.laneVisits[0].setup=undefined;},d=>{d.scores[0].policyDeclarationId=undefined;},d=>{d.rounds![0].legacyCaptureAmbiguous=true;}];
    for(const change of changes){const d=data();addRound(d,'r');change(d);const result=run(d);expect(result.included).toEqual([]);expect(result.excluded.length).toBeGreaterThan(0);}
    const d=data();addRound(d,'r');d.entries[0].bow='Compound';d.entries[0].distance=50;d.events[0].date='2020-01-01';expect(run(d).comparison.practice.total).toBe(51);
  });
  it('honors exact setup, inclusive dates, entry eligibility, and explicit record references',()=>{
    const d=data();for(const date of ['2026-10-31','2026-11-01','2026-11-30','2026-12-01'])addRound(d,date,'a','practice',undefined,date);
    expect(run(d).included.map(item=>item.date)).toEqual(['2026-11-30','2026-11-01']);
    const ref={eventId:'2026-11-01',roundId:'2026-11-01',entryId:'entry-2026-11-01'},def=definition({selection:{kind:'explicit',rounds:[ref,{eventId:'unavailable',roundId:'unavailable',entryId:'unavailable'}]}});
    expect(run(d,def).included.map(item=>item.id)).toEqual([JSON.stringify(Object.values(ref))]);
    expect(run(d,def).excluded.some(row=>row.reason.includes('isn’t available for this selection'))).toBe(true);
    for(const change of [(d:CohortData)=>{d.laneVisits[1].distance=20;},(d:CohortData)=>{d.laneVisits[1].unit='yd';},(d:CohortData)=>{d.laneVisits[1].setup!.bow='Compound';},(d:CohortData)=>{d.laneVisits[1].face='60 cm';},(d:CohortData)=>{d.entries[1].status='withdrawn';},(d:CohortData)=>{d.rounds![1].presetVersion=2;}]){const copy=structuredClone(d);change(copy);expect(run(copy,def).included).toEqual([]);}
  });
  it('keeps unstarted entries on the roster without treating them as live scores',()=>{
    const d=data();addRound(d,'unstarted','a','practice');
    for(const empty of [d.scores.map(s=>({...s,marks:[]})),[]]){
      const result=run({...d,scores:empty});
      expect(result.active).toEqual([]);
      expect(result.included).toEqual([]);
      expect(result.archers.find(a=>a.archerId==='a')).toMatchObject({hasEligibleRounds:false,missingReason:'No arrows have been recorded for this round.'});
    }
  });
  it('separates active rounds and only includes complete provisional results explicitly',()=>{
    const d=data();addRound(d,'active','a','practice',[['9']]);addRound(d,'awaiting');d.rounds![1].policyDeclarations[0].policy='double';
    expect(run(d).active).toHaveLength(1);expect(run(d).included).toEqual([]);
    const provisional=run(d,definition({includeProvisional:true}));expect(provisional.included).toHaveLength(1);expect(provisional.included[0]).toMatchObject({provisional:true,analysis:{status:'awaiting'}});
    expect(provisional.comparison.practice).toMatchObject({rounds:1,total:51});
    expect(run(d,definition({includeProvisional:true,doubleOnly:true})).included).toEqual([]);
    d.scores.push(...d.scores.filter(score=>score.eventId==='awaiting').map(score=>({...structuredClone(score),id:`${score.id}-B`,keeperId:'second',slot:'B' as const})));
    expect(run(d,definition({doubleOnly:true})).included).toHaveLength(1);
    d.scores.at(-1)!.marks[0].symbol='1';expect(run(d,definition({includeProvisional:true})).included).toEqual([]);
  });
  it('updates aggregates and exact score and activity references after corrections',()=>{
    const d=data();addRound(d,'r');const first=run(d);d.scores.push({...d.scores[0],revision:2,marks:d.scores[0].marks.map((mark,index)=>index===0?{...mark,symbol:'7'}:mark)});
    const corrected=run(d);expect(first.comparison.practice.total).toBe(51);expect(corrected.comparison.practice.total).toBe(48);expect(corrected.included[0].scoreRefs).toContainEqual({id:'score-r-1',revision:2});
    d.activityDeclarations!.push({...d.activityDeclarations![0],id:'activity-amend',sequence:2,previousId:'activity-r',environment:'competition',at:'2020-01-01T00:00:00.000Z'});
    const moved=run(d);expect(moved.comparison.practice.rounds).toBe(0);expect(moved.comparison.competition.total).toBe(48);expect(moved.included[0].activityDeclarationId).toBe('activity-amend');
  });
  it('deduplicates identical copies, excludes conflicting identities, and keeps legitimate separate entries',()=>{
    const d=data();addRound(d,'r');d.scores.push(...structuredClone(d.scores));d.entries.push(structuredClone(d.entries[0]));d.rounds!.push(structuredClone(d.rounds![0]));d.events.push(structuredClone(d.events[0]));
    expect(run(d).included).toHaveLength(1);
    d.entries.push({...d.entries[0],id:'second-entry'});d.laneVisits.push({...d.laneVisits[0],id:'second-visit',entryId:'second-entry'});d.scores.push(...d.scores.slice(0,2).map(score=>({...score,id:`second-${score.id}`,entryId:'second-entry',laneVisitId:'second-visit'})));
    expect(run(d).comparison.practice).toMatchObject({rounds:2,total:102});
    for(const change of [{id:'competing-id',revision:3},{receivedAt:''},{policyDeclarationId:'wrong'}]){const copy=structuredClone(d);copy.scores.push({...copy.scores[0],...change});for(const scores of [copy.scores,[...copy.scores].reverse()])expect(run({...copy,scores}).included).toHaveLength(1);}
    const copy=structuredClone(d);copy.entries.push({...copy.entries[0],archerNumber:'altered'});expect(run(copy).included).toHaveLength(1);
  });
  it('requires resolved configured eligibility while preserving the original physical setup',()=>{
    const d=data();addRound(d,'r');d.rounds![0].classificationPolicy={id:'scheme',version:1};expect(run(d).included).toEqual([]);
    d.classificationSchemes=[{id:'scheme',version:1,eventId:'r',name:'Open',referenceDate:'2026-11-21',bindings:[],defaults:{},nodes:[{id:'open',parentId:null,label:'Open',order:0,conditions:[]}]}];
    d.classificationAssignments=[{id:'classification',eventId:'r',roundId:'r',entryId:'entry-r',scheme:{id:'scheme',version:1},sequence:1,divisionId:'open',path:['Open'],status:'eligible',issues:[],values:[],setup:{bow:'Recurve',distance:18,unit:'m',face:'40 cm'},actorId:'admin',at,reason:'Reviewed',requestHash:'hash'}];
    expect(run(d).comparison.practice.total).toBe(51);d.classificationAssignments[0].setup.distance=20;expect(run(d).included).toEqual([]);
  });
  it('keeps canonical identities distinct even when old colon-delimited display keys collide',()=>{
    const d=data();addRound(d,'a:b');addRound(d,'a');
    for(const [eventId,entryId] of [['a:b','c'],['a','b:c']]){
      d.entries.find(entry=>entry.eventId===eventId)!.id=entryId;
      d.laneVisits.find(visit=>visit.eventId===eventId)!.entryId=entryId;
      d.scores.filter(score=>score.eventId===eventId).forEach(score=>{score.entryId=entryId;});
    }
    expect(run(d).comparison.practice).toMatchObject({rounds:2,total:102,conflictingDuplicates:0});
  });
});

describe('private selection and immutable view schemas',()=>{
  it('never lets membership or selection grant authority, even with a raw bootstrap',()=>{
    const d=data();addRound(d,'secret','a');const result=run(d,definition(),{archerIds:['b','c'],cohortIds:['team']});
    expect(result.population).toBe(2);expect(result.included).toEqual([]);expect(JSON.stringify(result)).not.toContain('Event secret');expect(JSON.stringify(result)).not.toContain('Archer a');
    expect(run(d,definition({population:{kind:'archers',archerIds:['a']}}),{archerIds:['b'],cohortIds:[]}).status).toBe('invalid');
    expect(run(d,definition(),{archerIds:['a'],cohortIds:[]}).status).toBe('invalid');
    expect(evaluateComparisonView(definition(),d,undefined as unknown as ComparisonAccess).status).toBe('invalid');
    // Individual selection does not manufacture or require a historical cohort affiliation.
    d.cohortMemberships=[];expect(run(d,definition({population:{kind:'archers',archerIds:['a']}})).included).toHaveLength(1);
  });
  it('withholds restricted values before touching them, retaining independently permitted entries',()=>{
    const d=data();addRound(d,'hidden','a');addRound(d,'visible','b');d.coachingRestrictions=[{eventId:'hidden',roundId:'hidden',entryId:'entry-hidden',reason:'Private'}];
    Object.defineProperty(d.scores[0],'marks',{get(){throw new Error('Private marks were inspected');}});
    const result=run(d);expect(result.included.map(item=>item.eventId)).toEqual(['visible']);expect(result.active).toEqual([]);expect(result.excluded[0].reason).toContain('both scorers');expect(result.contributors.practice).toEqual(['b']);
  });
  it('requires strict fields, real dates, unique selections and full author-owned head history',()=>{
    const def=definition(),view:ComparisonView={id:'view',name:'Season',authorId:'coach',authorName:'Coach',createdAt:at,updatedAt:at,revision:1,definition:def,history:[{id:'view-rev',version:1,name:'Season',at,actorId:'coach',actorName:'Coach',reason:'Saved comparison',requestHash:'hash',definition:def}]};
    expect(comparisonViewSchema.safeParse(view).success).toBe(true);expect(cohortMembershipSchema.safeParse(member()).success).toBe(true);
    for(const changed of [{from:'2026-02-30'},{from:'2026-12-01'},{includeProvisional:'false'},{display:{...def.display,columns:['total','total']}},{population:{kind:'archers',archerIds:['a','a']}},{metrics:{...def.metrics,algorithmVersion:'2'}},{setup:{...def.setup,distance:'18'}},{selection:{kind:'explicit',rounds:[{eventId:'e',roundId:'r',entryId:'i'},{eventId:'e',roundId:'r',entryId:'i'}]}},{unexpected:'reject'}])expect(comparisonViewDefinitionSchema.safeParse({...def,...changed}).success).toBe(false);
    for(const changed of [{member:'true'},{effectiveOn:'2026-02-29'},{sequence:2},{previousId:'member-a'},{sequence:10001},{secret:'reject'}])expect(cohortMembershipSchema.safeParse({...member(),...changed}).success).toBe(false);
    for(const change of [(v:ComparisonView)=>{v.name='changed';},(v:ComparisonView)=>{v.history[0].actorId='other';},(v:ComparisonView)=>{v.revision=2;},(v:ComparisonView)=>{v.definition={...v.definition,doubleOnly:true};}]){const copy=structuredClone(view);change(copy);expect(comparisonViewSchema.safeParse(copy).success).toBe(false);}
    const changed=structuredClone(view);changed.name='New season';changed.revision=2;changed.definition={...changed.definition,doubleOnly:true};changed.history.push({...changed.history[0],id:'view-rev-2',version:2,name:changed.name,definition:changed.definition});expect(comparisonViewSchema.safeParse(changed).success).toBe(true);expect(changed.history[0].definition.doubleOnly).toBe(false);
    expect(validateComparisonViewDefinition({...def,to:'2026-02-29'})).not.toEqual([]);
    const a=definition({population:{kind:'archers',archerIds:['a','b']}}),b=definition({population:{kind:'archers',archerIds:['b','a']}});expect(sameComparisonViewDefinition(a,b)).toBe(true);
  });
});


describe('club membership as a coaching filter',()=>{
 const roster={siteId:'site',generation:1,revision:50,actorId:'coach',clubId:'north',expiresAt:null,members:[
  {id:'a-record',personId:'a',revision:4,periods:[{id:'winter',joinedOn:'2026-11-08',leftOn:'2026-11-12'},{id:'return',joinedOn:'2026-11-18',leftOn:null}]},
  {id:'b-record',personId:'b',revision:1,periods:[{id:'joined',joinedOn:'2026-11-30',leftOn:null}]},
  {id:'c-record',personId:'c',revision:1,periods:[{id:'left',joinedOn:'2026-10-01',leftOn:'2026-11-01'}]}
 ]};
 const def=definition({population:{kind:'club',clubId:'north'}});
 it('uses effective periods at activity time, includes members without scores and keeps the exact membership revision',()=>{
  const d=data();
  for(const day of ['07','08','11','12','17','18'])addRound(d,day,'a','practice',undefined,'2026-11-'+day);
  addRound(d,'late','c');
  const result=run(d,def,{...access,clubRoster:roster});
  expect(result.status).toBe('ready');
  expect(result.roster.map(r=>r.archerId)).toEqual(['a','b']);
  expect(result.archers[1]).toMatchObject({hasEligibleRounds:false});
  expect(result.included.map(r=>[r.roundId,r.membershipId,r.membershipRevision,r.membershipPeriodId]).sort()).toEqual([
   ['08','a-record',4,'winter'],['11','a-record',4,'winter'],['18','a-record',4,'return']
  ]);
  expect(result.excluded.every(row=>row.archerId==='a')).toBe(true);
  expect(run(d,def,{...access,archerIds:['b'],clubRoster:roster})).toMatchObject({population:1,included:[],excluded:[]});
  expect(sameComparisonViewDefinition(def,definition({population:{kind:'cohort',cohortId:'north'}}))).toBe(false);
  expect(sameComparisonViewDefinition(def,definition({population:{kind:'club',clubId:'south'}}))).toBe(false);
  expect(comparisonViewDefinitionSchema.safeParse({...def,population:{...def.population,members:roster.members}}).success).toBe(false);
 });
 it('never substitutes a cached, wrong-account, malformed, duplicate, expired or stale roster',()=>{
  const d=data();addRound(d,'1');
  for(const patch of [{actorId:'other'},{revision:49},{generation:2},{clubId:'south'},{siteId:'other'},{expiresAt:at},{expiresAt:'bad'},
   {members:[...roster.members,roster.members[0]]},{members:[{...roster.members[1],id:'a-record'},roster.members[0]]},
   {members:[{...roster.members[0],periods:[{id:'bad',joinedOn:'2026-02-29',leftOn:null}]}]}]){
   expect(evaluateComparisonView(def,d,{...access,clubRoster:{...roster,...patch}},Date.parse(at))).toMatchObject({status:'invalid',roster:[],included:[],active:[],excluded:[]});
  }
  expect(run(d,def)).toMatchObject({status:'invalid',population:0});
  expect(evaluateComparisonView(def,d,{...access,clubRoster:{...roster,expiresAt:at}},Date.parse(at)-1)).toMatchObject({status:'ready',population:2});
 });
});
