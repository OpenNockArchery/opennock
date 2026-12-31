import {hasShootingOrder} from './sorted-import';
import type { LaneVisit, Preset, RecordPolicy, ScoreEnd } from './types';
import { MAX_ARROWS_PER_END, roundIdOf } from './types';
import { entryResult, markValue, validateMarks, type EntryResult } from './scoring';
import { assignmentAt, comparableSetupKey, scoreContext, type CapturedSetup } from './assignments';

export interface AnalysisRange {from:number;to:number}
interface AnalysisMetricOptions {earlierPosition:number;laterPosition:number;lowShotThreshold:number;recoveryTrigger:number;recoveryTarget:number;recoveryAcrossEnds:boolean;precision:number}
export interface AnalysisMetricsV1 extends AnalysisMetricOptions {algorithmVersion:'1';openingEnds:number;closingEnds:number}
export interface AnalysisMetricsV2 extends AnalysisMetricOptions {algorithmVersion:'2';ranges:{firstHalf:AnalysisRange|null;secondHalf:AnalysisRange|null;opening:AnalysisRange;closing:AnalysisRange};halfComparison:'total'|'mean-end'}
export type AnalysisMetrics=AnalysisMetricsV1|AnalysisMetricsV2;
export function defaultAnalysisMetrics(preset:Preset):AnalysisMetricsV2 {
  const split=Math.floor(preset.ends/2);
  return {algorithmVersion:'2',earlierPosition:1,laterPosition:Math.max(2,Math.min(3,preset.arrowsPerEnd)),lowShotThreshold:preset.lowShotThreshold,recoveryTrigger:preset.recoveryTrigger,recoveryTarget:preset.recoveryTarget,recoveryAcrossEnds:preset.recoveryAcrossEnds,precision:2,
    ranges:{firstHalf:preset.ends===1?null:{from:1,to:split},secondHalf:preset.ends===1?null:{from:split+1,to:preset.ends},opening:{from:1,to:preset.openingEnds},closing:{from:preset.ends-preset.closingEnds+1,to:preset.ends}},halfComparison:'total'};
}
/** Bounds are structural until a pinned preset supplies the actual planned end count. */
export function validateAnalysisMetrics(metrics:AnalysisMetrics,preset?:Pick<Preset,'ends'>):string[] {
  if(!metrics||typeof metrics!=='object')return ['Explicit metric definitions are required.'];
  const issues:string[]=[],m=metrics;
  const integer=(value:unknown,min:number,max:number)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=min&&value<=max;
  if(!integer(m.earlierPosition,1,MAX_ARROWS_PER_END)||!integer(m.laterPosition,1,MAX_ARROWS_PER_END)||m.laterPosition<=m.earlierPosition||!integer(m.precision,0,6)||![m.lowShotThreshold,m.recoveryTrigger,m.recoveryTarget].every(value=>typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=1e6)||typeof m.recoveryAcrossEnds!=='boolean')issues.push('Use supported positions, finite thresholds, an explicit recovery boundary, and display precision.');
  const maximum=preset?.ends??1000;
  if(m.algorithmVersion==='1'){
    if(!integer(m.openingEnds,1,maximum)||!integer(m.closingEnds,1,maximum))issues.push('Opening and closing ranges must fit the planned round.');
  }else if(m.algorithmVersion==='2'){
    if(!['total','mean-end'].includes(m.halfComparison))issues.push('Choose total points or explicitly normalized mean points per end for the half comparison.');
    const valid=(range:AnalysisRange|null|undefined)=>!!range&&integer(range.from,1,maximum)&&integer(range.to,1,maximum)&&range.from<=range.to;
    if(!m.ranges||!valid(m.ranges.opening)||!valid(m.ranges.closing))issues.push('Opening and closing ranges must be nonempty, ordered, and within the planned round.');
    if(m.ranges){
      const {firstHalf:first,secondHalf:second}=m.ranges;
      if(first===null&&second===null){if(preset&&preset.ends!==1)issues.push('Only a one-end format can omit both half ranges.');}
      else if(!valid(first)||!valid(second)||first!.to>=second!.from)issues.push('Both half ranges must be nonempty, in chronological order, within the planned round, and must not overlap.');
    }
  }else issues.push('This metric algorithm version is unsupported.');
  return issues;
}
export function analysisMetricsKey(m:AnalysisMetrics):string {
  const range=(r:AnalysisRange|null)=>r?[r.from,r.to]:null;
  return JSON.stringify([m.algorithmVersion,m.earlierPosition,m.laterPosition,m.lowShotThreshold,m.recoveryTrigger,m.recoveryTarget,m.recoveryAcrossEnds,m.precision,m.algorithmVersion==='1'?[m.openingEnds,m.closingEnds]:[range(m.ranges.firstHalf),range(m.ranges.secondHalf),range(m.ranges.opening),range(m.ranges.closing),m.halfComparison]]);
}

export interface RangeAnalysis { from: number; to: number; total: number; mean: number | null; completeEnds: number; expectedEnds: number; knownArrows: number; expectedArrows: number; complete: boolean }
export interface Recovery { successes: number; opportunities: number; rate: number | null }
export interface SetupSegment { from: number; to: number; visitId: string | null; setup: CapturedSetup | null; status: 'known' | 'unknown' | 'review'; reason: string | null; recordedEnds: number; total: number; knownArrows: number }
export interface AnalysisContext { status: 'unchecked' | 'known' | 'mixed' | 'unknown' | 'review'; comparable: boolean; reason: string | null; segments: SetupSegment[] }
export interface RecoveryPair {
  end:number;position:number;symbol:string;
  nextEnd:number;nextPosition:number;nextSymbol:string;success:boolean;
}
export interface RoundAnalysis {
  recoveryDetails?: RecoveryPair[];
  restricted?: boolean;
  resultId: string; eventId: string; roundId: string; entryId: string; archerId: string | null; environment: 'practice' | 'competition'; scopeKey: string; metricVersion: '1'|'2';
  total: number; arrowMean: number | null; knownArrows: number; expectedArrows: number; complete: boolean; eligible: boolean; status: EntryResult['status'];
  shotPositions: {position:number; arrows:number; mean:number|null}[];
  pairedPosition: { earlierPosition: number; laterPosition: number; earlierMean: number | null; laterMean: number | null; difference: number | null; pairs: number };
  halves: { first: RangeAnalysis|null; second: RangeAnalysis|null; difference: number | null; reason: string | null; comparison:'total'|'mean-end';unit:'points'|'points per end' };
  opening: RangeAnalysis; closing: RangeAnalysis; endRange: number | null; endStandardDeviation: number | null;
  endStatistics:{includedEnds:number;expectedEnds:number;standardDeviationDefinition:'population'};
  ringCounts: Record<string, number>; xCount: number; topRingCount: number; missCount: number; lowShotCount: number; recovery: Recovery;
  orderCoverage: { ends: number; arrows: number; expectedEnds: number; expectedArrows: number };
  excludedEnds: { end: number; reason: string }[]; orderSources: { end: number; keeperId: string; source: ScoreEnd['source']; independentlyVerified: boolean }[];
  context: AnalysisContext;
}
export interface AnalysisOptions { explainRecovery?:boolean; entryId?: string; eventId?: string; roundId?: string; recordPolicy?: RecordPolicy; earlierPosition?: number; laterPosition?: number; environment?: 'practice' | 'competition'; archerId?: string; bow?: string; distance?: number; unit?: 'm' | 'yd'; face?: string; laneVisits?: readonly LaneVisit[]; restricted?: boolean;metrics?:AnalysisMetrics }
const mean = (values: number[]): number | null => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

function analyzeContext(result: EntryResult, preset: Preset, ref: {eventId: string; roundId: string; entryId: string}, laneVisits?: readonly LaneVisit[]): AnalysisContext {
  if (laneVisits === undefined) return {status: 'unchecked', comparable: true, reason: null, segments: []};
  const segments: SetupSegment[] = [];
  for (const end of result.ends) {
    const captured = end.score ? scoreContext({laneVisits}, end.score) : undefined;
    const planned = !end.score ? assignmentAt({laneVisits}, {...ref, end: end.end}) : undefined;
    const visit = captured?.visit ?? (planned?.status === 'resolved' ? planned.visit : undefined);
    const setup = captured?.status === 'resolved' ? captured.setup : planned?.status === 'resolved' ? planned.setup : undefined;
    const review = end.score?.contextReview ?? end.partner?.contextReview;
    const differs = !!end.partner && end.partner.laneVisitId !== end.score?.laneVisitId;
    const status = review || differs ? 'review' : setup ? 'known' : 'unknown';
    const reason = review ? review.reason : differs ? 'Independent records captured different assignment or setup visits.' : status === 'unknown' ? captured?.status === 'unknown' ? captured.reason : planned?.status !== 'resolved' ? planned?.reason ?? 'Historical setup is unknown.' : 'Historical equipment or setup was not captured.' : null;
    const segment: SetupSegment = {from: end.end, to: end.end, visitId: visit?.id ?? end.score?.laneVisitId ?? null, setup: setup ?? null, status, reason, recordedEnds: end.score ? 1 : 0, total: end.total, knownArrows: end.score ? validateMarks(end.score.marks, preset).knownCount : 0};
    const previous = segments.at(-1);
    if (previous && previous.to === segment.from - 1 && JSON.stringify([previous.visitId, previous.setup, previous.status, previous.reason]) === JSON.stringify([segment.visitId, segment.setup, segment.status, segment.reason])) {
      previous.to = segment.to; previous.recordedEnds += segment.recordedEnds; previous.total += segment.total; previous.knownArrows += segment.knownArrows;
    } else segments.push(segment);
  }
  const keys = new Set(segments.flatMap(segment => segment.setup ? [comparableSetupKey(segment.setup, preset)] : []));
  const status = segments.some(segment => segment.status === 'review') ? 'review' : segments.some(segment => segment.status === 'unknown') ? 'unknown' : keys.size > 1 ? 'mixed' : 'known';
  return {status, comparable: status === 'known', reason: status === 'review' ? 'Captured setup needs review before comparisons.' : status === 'unknown' ? 'Historical setup is unknown; current defaults cannot establish comparability.' : status === 'mixed' ? 'Setup changed during this round; compare individual segments.' : null, segments};
}

export function analyzeRound(scores: readonly ScoreEnd[], preset: Preset, options: AnalysisOptions = {}): RoundAnalysis {
  const metrics=options.metrics,version=metrics?.algorithmVersion??'1',explicitRanges=metrics?.algorithmVersion==='2'?metrics.ranges:null;
  if(metrics){
    const issues=validateAnalysisMetrics(metrics,preset);if(issues.length)throw new RangeError(issues.join(' '));
    preset={...preset,lowShotThreshold:metrics.lowShotThreshold,recoveryTrigger:metrics.recoveryTrigger,recoveryTarget:metrics.recoveryTarget,recoveryAcrossEnds:metrics.recoveryAcrossEnds,...(metrics.algorithmVersion==='1'?{openingEnds:metrics.openingEnds,closingEnds:metrics.closingEnds}:{})};
  }
  if(options.restricted){
    // No private score values or source details enter a restricted analysis,
    // even if a caller accidentally supplies an unfiltered server snapshot.
    const empty=analyzeRound([],preset,{...options,restricted:false});
    const reason='Coaching progress is withheld until both current independent records are complete and received.';
    return {...empty,restricted:true,eligible:false,scopeKey:JSON.stringify({restricted:true,presetId:preset.id,presetVersion:preset.version}),context:{status:'review',comparable:false,reason,segments:[]},halves:{...empty.halves,difference:null,reason}};
  }
  const candidates = scores.filter(score => (!options.entryId || score.entryId === options.entryId) && (!options.eventId || score.eventId === options.eventId));
  if (new Set(candidates.map(score => JSON.stringify([score.eventId, score.entryId]))).size > 1) throw new Error('Analyze one event entry at a time; select entryId and eventId.');
  const eventId = options.eventId ?? candidates[0]?.eventId ?? '', entryId = options.entryId ?? candidates[0]?.entryId ?? '';
  const roundId = options.roundId ?? eventId;
  const filtered = candidates.filter(score => roundIdOf(score) === roundId);
  const result = entryResult({ id: entryId, eventId }, filtered, preset, options.recordPolicy, roundId);
  const context = analyzeContext(result, preset, {eventId, roundId, entryId}, options.laneVisits);
  const earlierPosition = metrics?.earlierPosition??options.earlierPosition ?? 1, laterPosition = metrics?.laterPosition??options.laterPosition ?? Math.min(3, preset.arrowsPerEnd);
  const positionsSupported = Number.isInteger(earlierPosition) && Number.isInteger(laterPosition) && earlierPosition >= 1 && laterPosition > earlierPosition && laterPosition <= preset.arrowsPerEnd;
  const ringCounts: Record<string, number> = Object.fromEntries(preset.marks.map(mark => [mark.symbol, 0]));
  let knownArrows = 0, total = 0, lowShotCount = 0;
  const eligibleEnd=(end:EntryResult['ends'][number])=>version==='1'||!!end.score?.receivedAt&&end.valid&&end.comparison.status!=='invalid'&&end.comparison.status!=='disputed';
  for (const end of result.ends.filter(eligibleEnd)) for (const mark of end.score?.marks ?? []) {
    const value = markValue(mark.symbol, preset);
    if (value === null) continue;
    knownArrows++; total += value; ringCounts[mark.symbol] = (ringCounts[mark.symbol] ?? 0) + 1;
    if (value <= preset.lowShotThreshold) lowShotCount++;
  }
  const range = (from: number, to: number): RangeAnalysis => {
    const ends = result.ends.filter(end => end.end >= from && end.end <= to&&eligibleEnd(end));
    const complete = ends.filter(end => end.complete);
    const expectedEnds = Math.max(0, to - from + 1);
    const known = ends.reduce((sum, end) => sum + (end.score ? validateMarks(end.score.marks, preset).knownCount : 0), 0);
    const segments = context.segments.filter(segment => segment.from <= to && segment.to >= from);
    const comparable = options.laneVisits === undefined || segments.every(segment => segment.status === 'known') && new Set(segments.flatMap(segment => segment.setup ? [comparableSetupKey(segment.setup, preset)] : [])).size === 1;
    return { from, to, total: ends.reduce((sum, end) => sum + end.total, 0), mean: comparable ? mean(complete.map(end => end.total)) : null, completeEnds: complete.length, expectedEnds, knownArrows: known, expectedArrows: expectedEnds * preset.arrowsPerEnd, complete: expectedEnds > 0 && complete.length === expectedEnds };
  };
  const split = Math.floor(preset.ends / 2),first=explicitRanges?(explicitRanges.firstHalf?range(explicitRanges.firstHalf.from,explicitRanges.firstHalf.to):null):range(1,split),second=explicitRanges?(explicitRanges.secondHalf?range(explicitRanges.secondHalf.from,explicitRanges.secondHalf.to):null):range(split+1,preset.ends);
  const halfComparison=metrics?.algorithmVersion==='2'?metrics.halfComparison:'total';
  const halfSegments=context.segments.filter(segment=>[first,second].some(selected=>selected&&segment.from<=selected.to&&segment.to>=selected.from));
  const halfComparable=version==='1'?context.comparable:options.laneVisits===undefined||halfSegments.every(segment=>segment.status==='known')&&new Set(halfSegments.flatMap(segment=>segment.setup?[comparableSetupKey(segment.setup,preset)]:[])).size===1;
  const halfReason=!first||!second?'A one-end format has no two nonoverlapping half ranges.':!halfComparable?(version==='1'?context.reason:'The selected half ranges contain unknown, unresolved, or different shooting conditions.'):halfComparison==='total'&&first.expectedEnds!==second.expectedEnds?'Unequal half ranges need an explicit normalization; raw totals are not directly compared.':!first.complete||!second.complete?'Both named half ranges must be complete.':null;
  const halfDifference=halfReason===null&&first&&second?(halfComparison==='mean-end'?second.total/second.expectedEnds-first.total/first.expectedEnds:second.total-first.total):null;
  const opening = explicitRanges?range(explicitRanges.opening.from,explicitRanges.opening.to):range(1, preset.openingEnds), closing = explicitRanges?range(explicitRanges.closing.from,explicitRanges.closing.to):range(preset.ends - preset.closingEnds + 1, preset.ends);
  const completeTotals = result.ends.filter(end => end.complete&&eligibleEnd(end)).map(end => end.total), endMean = mean(completeTotals);
  const excludedEnds: RoundAnalysis['excludedEnds'] = [], orderSources: RoundAnalysis['orderSources'] = [];
  const ordered = new Map<number, ScoreEnd>();
  for (const end of result.ends) {
    const segment = context.segments.find(segment => segment.from <= end.end && segment.to >= end.end);
    if (segment && segment.status !== 'known') { excludedEnds.push({end: end.end, reason: segment.reason ?? 'Historical setup is unresolved.'}); continue; }
    if (end.comparison.status === 'invalid' || end.comparison.status === 'disputed' || end.comparison.orderAgrees === false) {
      excludedEnds.push({ end: end.end, reason: end.comparison.orderAgrees === false ? 'Conflicting actual shooting-order claims.' : 'Record validation or comparison is unresolved.' }); continue;
    }
    const source = [end.score, end.partner].find(score => score && (version==='1'||!!score.receivedAt) && hasShootingOrder(score) && !score.conflict && validateMarks(score.marks, preset).valid);
    if (!source) { excludedEnds.push({ end: end.end, reason: end.score?.outOfOrder ? 'Out of order for this end.' : end.score ? 'Shooting order not recorded.' : 'End not received.' }); continue; }
    ordered.set(end.end, source);
    orderSources.push({ end: end.end, keeperId: source.keeperId, source: source.source, independentlyVerified: end.comparison.orderAgrees === true });
  }
  // Per-position means keep their own sample sizes. The paired difference
  // below still requires both positions from the same end.
  const shotPositions = Array.from({length:preset.arrowsPerEnd},(_,index)=>{
    let points=0,arrows=0;
    if(context.comparable)for(const source of ordered.values()){
      const mark=source.marks[index],value=mark?markValue(mark.symbol,preset):null;
      if(value!==null){points+=value;arrows++;}
    }
    return {position:index+1,arrows,mean:arrows?points/arrows:null};
  });
  const earlier: number[] = [], later: number[] = [];
  if (positionsSupported && context.comparable) for (const score of ordered.values()) {
    const a = score.marks[earlierPosition - 1], b = score.marks[laterPosition - 1];
    const av = a ? markValue(a.symbol, preset) : null, bv = b ? markValue(b.symbol, preset) : null;
    if (av !== null && bv !== null) { earlier.push(av); later.push(bv); }
  }
  // Only an individual review needs the source arrows. Aggregate callers never
  // receive these details. Keep eligibility and the explanation in one pass.
  const recoveryDetails: RecoveryPair[]|undefined=options.explainRecovery?[]:undefined;
  let successes = 0, opportunities = 0;
  for (let end = 1; end <= preset.ends; end++) {
    const score = ordered.get(end);
    if (!score) continue;
    for (let index = 0; index < score.marks.length; index++) {
      const value = markValue(score.marks[index].symbol, preset);
      if (value === null || value > preset.recoveryTrigger) continue;
      const across=index+1===preset.arrowsPerEnd;
      if(across&&!preset.recoveryAcrossEnds)continue;
      const following=across?ordered.get(end+1):score;
      if(!following)continue;
      if(across&&(following.laneVisitId!==score.laneVisitId||(options.laneVisits!==undefined&&!score.laneVisitId)))continue;
      const nextIndex=across?0:index+1;
      const nextMark=following.marks[nextIndex];
      if(!nextMark)continue;
      const next=markValue(nextMark.symbol,preset);
      if(next===null)continue;
      const success=next>=preset.recoveryTarget;
      opportunities++;
      if(success)successes++;
      recoveryDetails?.push({end,position:index+1,symbol:score.marks[index].symbol,
        nextEnd:following.end,nextPosition:nextIndex+1,nextSymbol:nextMark.symbol,success});
    }
  }
  const earlierMean = mean(earlier), laterMean = mean(later);
  const setup = context.status === 'known' ? context.segments[0]?.setup : null;
  const canonicalRange=(selected:RangeAnalysis|null)=>selected?{from:selected.from,to:selected.to}:null;
  const scopeKey = JSON.stringify({ ends: preset.ends, arrowsPerEnd: preset.arrowsPerEnd, marks: preset.marks.map(({ symbol, points }) => [symbol, points]), distance: options.laneVisits === undefined ? options.distance ?? preset.distance : setup?.distance ?? null, unit: options.laneVisits === undefined ? options.unit ?? preset.unit : setup?.unit ?? null, face: options.laneVisits === undefined ? options.face ?? preset.face : setup?.face ?? null, bow: options.laneVisits === undefined ? options.bow ?? null : setup?.bow ?? null, ...(options.laneVisits === undefined ? version==='2'?{presetId:preset.id,presetVersion:preset.version}:{} : {presetId: preset.id, presetVersion: preset.version, context: context.status}), earlierPosition, laterPosition, ...(version==='1'?{openingEnds:preset.openingEnds,closingEnds:preset.closingEnds}:{algorithmVersion:'2',ranges:{firstHalf:canonicalRange(first),secondHalf:canonicalRange(second),opening:canonicalRange(opening),closing:canonicalRange(closing)},halfComparison}), lowShotThreshold: preset.lowShotThreshold, recoveryTrigger: preset.recoveryTrigger, recoveryTarget: preset.recoveryTarget, recoveryAcrossEnds: preset.recoveryAcrossEnds });
  const topRingCount=version==='1'?result.topRingCount:preset.marks.filter(mark=>mark.points===Math.max(...preset.marks.map(item=>item.points))).reduce((sum,mark)=>sum+(ringCounts[mark.symbol]??0),0);
  return { resultId: roundId === eventId ? `${eventId}:${entryId}` : JSON.stringify([eventId, roundId, entryId]), eventId, roundId, entryId, archerId: options.archerId ?? null, environment: options.environment ?? 'practice', scopeKey, metricVersion: version, context, total, arrowMean: knownArrows ? total / knownArrows : null, knownArrows, expectedArrows: preset.ends * preset.arrowsPerEnd, complete: version==='1'?result.completeEnds===preset.ends:result.ends.every(end=>end.complete&&eligibleEnd(end)), eligible: result.status === 'valid' && context.comparable, status: result.status,
    shotPositions,
    pairedPosition: { earlierPosition, laterPosition, earlierMean, laterMean, difference: mean(earlier.map((value, index) => later[index] - value)), pairs: earlier.length },
    halves: { first, second, difference: halfDifference, reason: halfReason,comparison:halfComparison,unit:halfComparison==='mean-end'?'points per end':'points' }, opening, closing,
    endRange: context.comparable && completeTotals.length ? Math.max(...completeTotals) - Math.min(...completeTotals) : null, endStandardDeviation: !context.comparable || endMean === null ? null : Math.sqrt(completeTotals.reduce((sum, value) => sum + (value - endMean) ** 2, 0) / completeTotals.length),
    endStatistics:{includedEnds:context.comparable?completeTotals.length:0,expectedEnds:preset.ends,standardDeviationDefinition:'population'},
    ...(recoveryDetails?{recoveryDetails}:{}),
    ringCounts, xCount: version==='1'?result.xCount:ringCounts.X??0, topRingCount, missCount: version==='1'?result.missCount:ringCounts.M??0, lowShotCount, recovery: { successes, opportunities, rate: opportunities ? successes / opportunities : null },
    orderCoverage: { ends: ordered.size, arrows: [...ordered.values()].reduce((sum, score) => sum + validateMarks(score.marks, preset).knownCount, 0), expectedEnds: preset.ends, expectedArrows: preset.ends * preset.arrowsPerEnd }, excludedEnds, orderSources };
}

export interface RoundAggregate {
  rounds: number; archers: number; activeRounds: number; excludedRounds: number; duplicateRounds: number; conflictingDuplicates: number; comparable: boolean; reason: string | null;
  total: number; arrows: number; arrowMean: number | null; meanScore: number | null; meanTopRingCount: number | null; meanXCount: number | null; meanMissCount: number | null; meanLowShotCount: number | null;
  meanHalfDifference: number | null; halfDifferenceRounds: number; meanPositionDifference: number | null; positionDifferenceRounds: number; pairedEnds: number; recovery: Recovery;
}
export interface Comparison { practice: RoundAggregate; competition: RoundAggregate; difference: { arrowMean: number | null; meanScore: number | null; meanTopRingCount: number | null; meanXCount: number | null; meanMissCount: number | null; meanLowShotCount: number | null; meanHalfDifference: number | null; meanPositionDifference: number | null; recoveryPercentagePoints: number | null }; comparable: boolean; reason: string | null }

export function aggregateRounds(rounds: readonly RoundAnalysis[], options: { includeProvisional?: boolean } = {}): RoundAggregate {
  const unique = new Map<string, RoundAnalysis>(), conflicting = new Set<string>();
  for (const round of rounds) {
    const previous = unique.get(round.resultId);
    if (!previous) unique.set(round.resultId, round);
    else if (JSON.stringify(previous) !== JSON.stringify(round)) conflicting.add(round.resultId);
  }
  const all = [...unique.values()];
  const candidates = all.filter(round => !round.restricted && !conflicting.has(round.resultId) && round.context.comparable && round.complete && (round.eligible || (options.includeProvisional && round.status === 'awaiting')));
  const comparable = new Set(candidates.map(round => round.scopeKey)).size <= 1;
  const eligible = comparable ? candidates : [];
  const half = eligible.flatMap(round => round.halves.difference === null ? [] : [round.halves.difference]);
  const position = eligible.flatMap(round => round.pairedPosition.difference === null ? [] : [round.pairedPosition.difference]);
  const total = eligible.reduce((sum, round) => sum + round.total, 0), arrows = eligible.reduce((sum, round) => sum + round.knownArrows, 0);
  const successes = eligible.reduce((sum, round) => sum + round.recovery.successes, 0), opportunities = eligible.reduce((sum, round) => sum + round.recovery.opportunities, 0);
  return { comparable, reason: comparable ? conflicting.size ? 'Conflicting copies of a canonical result were excluded.' : all.some(round=>round.restricted) ? 'Restricted coaching records are excluded from completed benchmarks.' : null : 'Select one comparable format, setup and metric definition.', conflictingDuplicates: conflicting.size, rounds: eligible.length, archers: new Set(eligible.map(round => round.archerId).filter(id => id !== null)).size, activeRounds: all.filter(round => !round.restricted&&!round.complete).length, excludedRounds: all.length - eligible.length, duplicateRounds: rounds.length - all.length,
    total, arrows, arrowMean: arrows ? total / arrows : null, meanScore: mean(eligible.map(round => round.total)), meanTopRingCount: mean(eligible.map(round => round.topRingCount)), meanXCount: mean(eligible.map(round => round.xCount)), meanMissCount: mean(eligible.map(round => round.missCount)), meanLowShotCount: mean(eligible.map(round => round.lowShotCount)),
    meanHalfDifference: mean(half), halfDifferenceRounds: half.length, meanPositionDifference: mean(position), positionDifferenceRounds: position.length, pairedEnds: eligible.reduce((sum, round) => sum + round.pairedPosition.pairs, 0), recovery: { successes, opportunities, rate: opportunities ? successes / opportunities : null } };
}

export function compareRoundSets(practiceRounds: readonly RoundAnalysis[], competitionRounds: readonly RoundAnalysis[], options: { includeProvisional?: boolean } = {}): Comparison {
  const practice = aggregateRounds(practiceRounds, options), competition = aggregateRounds(competitionRounds, options);
  const scopes = new Set([...practiceRounds, ...competitionRounds].filter(round => !round.restricted && round.context.comparable && round.complete && (round.eligible || options.includeProvisional && round.status === 'awaiting')).map(round => round.scopeKey));
  const comparable = scopes.size <= 1;
  const delta = (p: number | null, c: number | null) => comparable && p !== null && c !== null ? c - p : null;
  return { practice, competition, comparable, reason: comparable ? null : 'Select rounds with comparable format, setup and metric definitions.', difference: { arrowMean: delta(practice.arrowMean, competition.arrowMean), meanScore: delta(practice.meanScore, competition.meanScore), meanTopRingCount: delta(practice.meanTopRingCount, competition.meanTopRingCount), meanXCount: delta(practice.meanXCount, competition.meanXCount), meanMissCount: delta(practice.meanMissCount, competition.meanMissCount), meanLowShotCount: delta(practice.meanLowShotCount, competition.meanLowShotCount), meanHalfDifference: delta(practice.meanHalfDifference, competition.meanHalfDifference), meanPositionDifference: delta(practice.meanPositionDifference, competition.meanPositionDifference), recoveryPercentagePoints: delta(practice.recovery.rate === null ? null : practice.recovery.rate * 100, competition.recovery.rate === null ? null : competition.recovery.rate * 100) } };
}

export function analyzeTeam(rounds: readonly RoundAnalysis[], archerIds: readonly string[] = []) {
  const roster = [...new Set([...archerIds, ...rounds.flatMap(round => round.archerId ? [round.archerId] : [])])];
  return { ...compareRoundSets(rounds.filter(round => round.environment === 'practice'), rounds.filter(round => round.environment === 'competition')), population: roster.length, archers: roster.map(archerId => { const selected = rounds.filter(round => round.archerId === archerId); return { archerId, ...compareRoundSets(selected.filter(round => round.environment === 'practice'), selected.filter(round => round.environment === 'competition')), hasEligibleRounds: selected.some(round => round.eligible && round.complete) }; }) };
}
