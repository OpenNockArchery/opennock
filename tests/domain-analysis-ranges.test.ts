import {describe,expect,it} from 'vitest';
import {aggregateRounds,analysisMetricsKey,analyzeRound,compareRoundSets,defaultAnalysisMetrics,validateAnalysisMetrics,type AnalysisMetrics,type AnalysisMetricsV1,type AnalysisMetricsV2} from '../src/domain/analysis';
import {analysisMetricsSchema} from '../src/server/cohorts-schema';
import type {LaneVisit,Preset,ScoreEnd} from '../src/domain/types';

const at='2026-11-21T18:00:00.000Z';
const preset:Preset={id:'club',version:1,name:'Club',ends:4,arrowsPerEnd:3,marks:[...Array.from({length:11},(_,i)=>({symbol:String(i),points:i,tieOrder:i})),{symbol:'X',points:10,tieOrder:11},{symbol:'M',points:0,tieOrder:-1}],distance:18,unit:'m',face:'40 cm',recordPolicy:'single',openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true};
const records=(values:string[][],changes:Partial<ScoreEnd>={}):ScoreEnd[]=>values.map((symbols,index)=>({id:`score-${index}`,eventId:'event',roundId:'event',entryId:'entry',keeperId:'keeper',keeperName:'Keeper',slot:'A',end:index+1,marks:symbols.map((symbol,i)=>({id:`mark-${index}-${i}`,symbol})),revision:1,lastOperationId:`operation-${index}`,orderKnown:true,outOfOrder:false,source:'digital',actorId:'keeper',clientAt:at,receivedAt:at,...changes}));
const visit=(id:string,firstEnd:number,lastEnd:number|null,distance:number):LaneVisit=>({id,eventId:'event',roundId:'event',entryId:'entry',groupId:null,laneId:null,firstEnd,lastEnd,distance,unit:'m',face:'40 cm',at,actorId:'admin',setup:{bow:'Recurve',division:'Open',archerNumber:'1'}});
const fixture=[['6','8','10'],['9','9','8'],['M','10','10'],['8','7','6']];
const v1:AnalysisMetricsV1={algorithmVersion:'1',earlierPosition:1,laterPosition:3,openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true,precision:2};

describe('explicit diagnostic ranges and normalization',()=>{
  it('uses named arbitrary bounds without moving opening or closing to other completed ends',()=>{
    const p={...preset,ends:5},metrics=defaultAnalysisMetrics(p);
    metrics.ranges={firstHalf:{from:2,to:3},secondHalf:{from:4,to:5},opening:{from:2,to:4},closing:{from:4,to:5}};
    const result=analyzeRound(records([['10','9','8'],['9','9','9'],['8','8','8'],['7','7','7'],['6','6','6']]),p,{metrics});
    // End totals 27,27,24,21,18; the deliberately omitted first end cannot enter either named half.
    expect(result.halves).toMatchObject({first:{from:2,to:3,total:51,knownArrows:6,expectedEnds:2},second:{from:4,to:5,total:39},difference:-12,comparison:'total',unit:'points'});
    expect(result.opening).toMatchObject({from:2,to:4,total:72,mean:24,expectedEnds:3,knownArrows:9});
    expect(result.closing).toMatchObject({from:4,to:5,total:39,mean:19.5});
    expect(result.endStatistics).toEqual({includedEnds:5,expectedEnds:5,standardDeviationDefinition:'population'});
    const normalized=analyzeRound(records([['10','9','8'],['9','9','9'],['8','8','8'],['7','7','7'],['6','6','6']]),p,{metrics:{...metrics,halfComparison:'mean-end'}});
    expect(normalized.halves).toMatchObject({difference:-6,comparison:'mean-end',unit:'points per end'});
  });
  it('leaves unequal raw half totals unavailable until mean-per-end normalization is explicitly selected',()=>{
    const p={...preset,ends:3,arrowsPerEnd:2},metrics=defaultAnalysisMetrics(p),scores=records([['8','10'],['7','9'],['6','8']]);
    const raw=analyzeRound(scores,p,{metrics});expect(raw.halves).toMatchObject({first:{total:18,expectedEnds:1},second:{total:30,expectedEnds:2},difference:null,comparison:'total',unit:'points'});expect(raw.halves.reason).toContain('different lengths');
    const normalized=analyzeRound(scores,p,{metrics:{...metrics,halfComparison:'mean-end'}});
    expect(normalized.halves).toMatchObject({difference:-3,reason:null,comparison:'mean-end',unit:'points per end'});
    const unrounded=analyzeRound(records([['8','9'],['8','8'],['7','8']]),p,{metrics:{...metrics,halfComparison:'mean-end',precision:0}});expect(unrounded.halves.difference).toBe(-1.5);
  });
  it('keeps planned future closing ends pending and requires both selected half ranges complete',()=>{
    const metrics=defaultAnalysisMetrics(preset);metrics.ranges.closing={from:3,to:4};
    const first=analyzeRound(records(fixture.slice(0,2)),preset,{metrics});
    expect(first.closing).toEqual({from:3,to:4,total:0,mean:null,completeEnds:0,expectedEnds:2,knownArrows:0,expectedArrows:6,complete:false});
    expect(first.halves.difference).toBeNull();expect(first.halves.reason).toContain('complete');
    const partial=analyzeRound(records([...fixture.slice(0,3),['8','?']]),preset,{metrics:{...metrics,halfComparison:'mean-end'}});
    expect(partial.closing).toMatchObject({from:3,to:4,total:28,mean:20,knownArrows:4,expectedArrows:6,completeEnds:1,expectedEnds:2,complete:false});
    expect(partial.halves.difference).toBeNull();expect(partial.knownArrows).toBe(10);expect(partial.endStatistics.includedEnds).toBe(3);
  });
  it('does not make score range measures depend on shooting-order coverage',()=>{
    const scores=records(fixture);scores[0].orderKnown=false;scores[2].outOfOrder=true;
    const result=analyzeRound(scores,preset,{metrics:defaultAnalysisMetrics(preset)});
    expect(result).toMatchObject({total:91,knownArrows:12,endRange:6,endStatistics:{includedEnds:4},halves:{difference:-9},opening:{mean:24},closing:{mean:21},orderCoverage:{ends:2,arrows:6}});
    expect(result.pairedPosition.pairs).toBe(2);expect(result.recovery.opportunities).toBe(0);
  });
  it('counts only eligible received end sources in v2 diagnostics while preserving raw legacy semantics',()=>{
    const scores=records(fixture);scores[0].writtenTotal=999;scores[1].receivedAt='';scores[2].conflict=true;
    const result=analyzeRound(scores,preset,{metrics:defaultAnalysisMetrics(preset)});
    expect(result).toMatchObject({total:21,knownArrows:3,arrowMean:7,endRange:0,endStandardDeviation:0,endStatistics:{includedEnds:1},complete:false,topRingCount:0,missCount:0,lowShotCount:1});
    expect(result.halves.difference).toBeNull();expect(result.opening.mean).toBeNull();
    const legacy=analyzeRound(scores,preset);expect(legacy.total).toBe(91);expect(legacy.knownArrows).toBe(12);
    const awaiting=records(fixture,{receivedAt:''});const current=analyzeRound(awaiting,preset,{metrics:defaultAnalysisMetrics(preset)});
    expect(current).toMatchObject({total:0,knownArrows:0,arrowMean:null,complete:false,endStatistics:{includedEnds:0}});
    expect(aggregateRounds([current],{includeProvisional:true}).rounds).toBe(0);
  });
  it('does not combine incompatible half setups and can inspect a coherent selected segment',()=>{
    const scores=records(fixture).map(score=>({...score,laneVisitId:score.end<=2?'near':'far'})),laneVisits=[visit('near',1,2,18),visit('far',3,4,20)],metrics=defaultAnalysisMetrics(preset);
    const mixed=analyzeRound(scores,preset,{metrics,laneVisits});expect(mixed.context.status).toBe('mixed');expect(mixed.halves.difference).toBeNull();expect(mixed.halves.reason).toContain('setup changed or is unknown');
    expect(mixed.opening.mean).toBe(24);expect(mixed.closing.mean).toBe(21);expect(mixed.endRange).toBeNull();expect(mixed.endStatistics.includedEnds).toBe(0);
    const selected:AnalysisMetricsV2={...metrics,ranges:{...metrics.ranges,firstHalf:{from:1,to:1},secondHalf:{from:2,to:2},opening:{from:1,to:2}}};
    const coherent=analyzeRound(scores,preset,{metrics:selected,laneVisits});expect(coherent.halves.difference).toBe(2);expect(coherent.opening.mean).toBe(25);expect(coherent.eligible).toBe(false);
    // Missing context in an unrelated stage does not invent it, nor suppress the explicitly selected known stage.
    const unknown=analyzeRound(scores,preset,{metrics:selected,laneVisits:laneVisits.slice(0,1)});expect(unknown.context.status).toBe('unknown');expect(unknown.halves.difference).toBe(2);expect(unknown.closing.mean).toBeNull();
  });
  it('supports one-end formats with absent halves instead of overlapping invented ranges',()=>{
    const p={...preset,ends:1},metrics=defaultAnalysisMetrics(p);
    expect(metrics.ranges).toEqual({firstHalf:null,secondHalf:null,opening:{from:1,to:1},closing:{from:1,to:1}});expect(validateAnalysisMetrics(metrics,p)).toEqual([]);
    const result=analyzeRound(records([fixture[0]]),p,{metrics});expect(result.halves).toMatchObject({first:null,second:null,difference:null});expect(result.halves.reason).toContain('one-end');expect(result.opening.mean).toBe(24);
    expect(validateAnalysisMetrics(metrics,preset)).not.toEqual([]);
  });
  it('rejects out-of-bound, reversed, overlapping or incomplete definitions before analysis',()=>{
    const good=defaultAnalysisMetrics(preset);
    for(const ranges of [{...good.ranges,firstHalf:{from:0,to:1}},{...good.ranges,firstHalf:{from:2,to:1}},{...good.ranges,secondHalf:{from:2,to:4}},{...good.ranges,firstHalf:{from:3,to:4},secondHalf:{from:1,to:2}},{...good.ranges,closing:{from:4,to:5}},{...good.ranges,opening:{from:1.5,to:2}},{...good.ranges,firstHalf:null},{...good.ranges,firstHalf:null,secondHalf:null}]){
      const metrics={...good,ranges};expect(validateAnalysisMetrics(metrics,preset)).not.toEqual([]);expect(()=>analyzeRound(records(fixture),preset,{metrics})).toThrow(RangeError);
    }
    expect(validateAnalysisMetrics({...good,halfComparison:'implicit'} as unknown as AnalysisMetrics,preset)).not.toEqual([]);
    expect(validateAnalysisMetrics({...good,laterPosition:24},preset)).toEqual([]); // Unsupported shot positions remain explicitly unavailable.
  });
  it('allows the final shot position of every supported end size in both analysis and saved comparisons',()=>{
    const large={...preset,arrowsPerEnd:100};
    const scores=records([['8',...Array(98).fill('9'),'X'],['6',...Array(98).fill('8'),'M']]);
    for(const definition of [v1,defaultAnalysisMetrics(large)]){
      const metrics={...definition,earlierPosition:25,laterPosition:100};
      expect(analysisMetricsSchema.parse(metrics)).toEqual(metrics);
      expect(validateAnalysisMetrics(metrics,large)).toEqual([]);
      expect(analyzeRound(scores,large,{metrics}).pairedPosition).toMatchObject({
        earlierMean:8.5,laterMean:5,difference:-3.5,pairs:2
      });
      const tooFar={...metrics,laterPosition:101};
      expect(analysisMetricsSchema.safeParse(tooFar).success).toBe(false);
      expect(validateAnalysisMetrics(tooFar,large)).not.toEqual([]);
      expect(analyzeRound(records(fixture),preset,{metrics}).pairedPosition).toMatchObject({pairs:0,difference:null});
    }
  });
  it('preserves v1 values, source keys and presets exactly and canonicalizes v2 range property order',()=>{
    const p=structuredClone(preset),scores=records(fixture),legacy=analyzeRound(scores,p),explicit=analyzeRound(scores,p,{metrics:v1});
    expect(explicit).toEqual(legacy);expect(p).toEqual(preset);expect(explicit.metricVersion).toBe('1');
    const odd={...preset,ends:3,arrowsPerEnd:2};expect(analyzeRound(records([['8','10'],['7','9'],['6','8']]),odd,{metrics:v1}).halves.difference).toBeNull();
    const current=defaultAnalysisMetrics(preset),reordered={...current,ranges:{closing:{to:4,from:4},opening:{to:1,from:1},secondHalf:{to:4,from:3},firstHalf:{to:2,from:1}}};
    expect(analysisMetricsKey(current)).toBe(analysisMetricsKey(reordered));expect(analyzeRound(scores,p,{metrics:current}).scopeKey).toBe(analyzeRound(scores,p,{metrics:reordered}).scopeKey);
  });
  it('aggregates unrounded per-round normalized differences and declines incompatible definitions',()=>{
    const p={...preset,ends:3,arrowsPerEnd:2},metrics={...defaultAnalysisMetrics(p),halfComparison:'mean-end' as const};
    const a=analyzeRound(records([['8','10'],['7','9'],['6','8']],{entryId:'a'}),p,{metrics,archerId:'student'}),b=analyzeRound(records([['7','7'],['8','8'],['9','9']],{entryId:'b'}),p,{metrics,archerId:'student'});
    expect(a.halves.difference).toBe(-3);expect(b.halves.difference).toBe(3);expect(aggregateRounds([a,b])).toMatchObject({rounds:2,halfDifferenceRounds:2,meanHalfDifference:0});
    expect(compareRoundSets([a],[b]).difference.meanHalfDifference).toBe(6);
    const raw=analyzeRound(records([['7','7'],['8','8'],['9','9']],{entryId:'b'}),p,{metrics:{...metrics,halfComparison:'total'}});
    expect(compareRoundSets([a],[raw])).toMatchObject({comparable:false,difference:{meanHalfDifference:null}});
    const different=analyzeRound(records([['7','7'],['8','8'],['9','9']],{entryId:'b'}),p,{metrics:{...metrics,ranges:{...metrics.ranges,firstHalf:{from:1,to:1},secondHalf:{from:3,to:3}}}});
    expect(aggregateRounds([a,different])).toMatchObject({rounds:0,comparable:false});
    const differentPreset=analyzeRound(records([['7','7'],['8','8'],['9','9']],{entryId:'b'}),{...p,version:2},{metrics});
    expect(compareRoundSets([a],[differentPreset]).comparable).toBe(false);
  });
});
