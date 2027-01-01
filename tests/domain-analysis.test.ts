import { describe, expect, it } from 'vitest';
import type { Preset, ScoreEnd } from '../src/domain/types';
import { aggregateRounds, analyzeRound, analyzeTeam, compareRoundSets } from '../src/domain/analysis';
import { defaultPreset } from '../src/domain/seed';
const preset: Preset = { ...defaultPreset, ends: 4, openingEnds: 1, closingEnds: 1, lowShotThreshold: 6, recoveryTrigger: 6, recoveryTarget: 8, recoveryAcrossEnds: true };
function round(values: string[][], changes: Partial<ScoreEnd> = {}): ScoreEnd[] {
  return values.map((symbols, index) => ({ id: `s-${index}`, eventId: 'event', entryId: 'entry', keeperId: 'a', keeperName: 'A', slot: 'A', end: index + 1, marks: symbols.map((symbol, i) => ({ id: `m-${i}`, symbol })), revision: 1, lastOperationId: `op-${index}`, orderKnown: true, outOfOrder: false, source: 'digital', actorId: 'adult', clientAt: '2026-11-21T00:00:00Z', receivedAt: '2026-11-21T00:00:01Z', ...changes }));
}
const fixture = [['6', '8', '10'], ['9', '9', '8'], ['M', '10', '10'], ['8', '7', '6']];

describe('independently calculated round diagnostics', () => {
  it('explains the actual adjacent shots once, only on authorized individual requests',()=>{
    const records=round([['10','9','6'],['9','6','8'],['8','7','6'],['9','8','6']]);
    records[2].outOfOrder=true;
    const settings={...preset,recoveryTarget:9,recoveryAcrossEnds:true};
    expect(analyzeRound(records,settings)).not.toHaveProperty('recoveryDetails');
    const result=analyzeRound(records,settings,{explainRecovery:true});
    expect(result.recovery).toEqual({successes:1,opportunities:2,rate:.5});
    expect(result.recoveryDetails).toEqual([
      {end:1,position:3,symbol:'6',nextEnd:2,nextPosition:1,nextSymbol:'9',success:true},
      {end:2,position:2,symbol:'6',nextEnd:2,nextPosition:3,nextSymbol:'8',success:false}
    ]);
    expect(analyzeRound(records,settings,{explainRecovery:true,restricted:true}).recoveryDetails).toEqual([]);
    expect(analyzeRound(records,{...settings,recoveryAcrossEnds:false},{explainRecovery:true}).recoveryDetails).toEqual(result.recoveryDetails!.slice(1));
    records[1].laneVisitId='different';
    expect(analyzeRound(records,settings,{explainRecovery:true}).recoveryDetails).toEqual(result.recoveryDetails!.slice(1));
    records[1].marks[2].symbol='?';
    expect(analyzeRound(records,settings,{explainRecovery:true}).recoveryDetails).toEqual([]);
  });
  it('matches hand sums, paired positions, halves, ranges and recovery counts', () => {
    // Ends 24,26,20,21; total 91. First positions 6,9,0,8; third 10,8,10,6.
    // Two eligible low->next transitions: 6->8 and M->10. Last 6 has no follow-up.
    const result = analyzeRound(round(fixture), preset);
    expect(result).toMatchObject({ total: 91, knownArrows: 12, expectedArrows: 12, complete: true, eligible: true, topRingCount: 3, missCount: 1, lowShotCount: 3 });
    expect(result.arrowMean).toBeCloseTo(91 / 12);
    expect(result.shotPositions).toEqual([{position:1,arrows:4,mean:23/4},{position:2,arrows:4,mean:34/4},{position:3,arrows:4,mean:34/4}]);
    expect(result.pairedPosition).toEqual({ earlierPosition: 1, laterPosition: 3, earlierMean: 5.75, laterMean: 8.5, difference: 2.75, pairs: 4 });
    expect(result.halves.first!.total).toBe(50);
    expect(result.halves.second!.total).toBe(41);
    expect(result.halves.difference).toBe(-9);
    expect(result.opening.mean).toBe(24);
    expect(result.closing.mean).toBe(21);
    expect(result.endRange).toBe(6);
    expect(result.endStandardDeviation).toBeCloseTo(Math.sqrt(5.6875));
    expect(result.recovery).toEqual({ successes: 2, opportunities: 2, rate: 1 });
  });
  it('withholds position averages for unknown order, unverified setups and restricted records',()=>{
    for(const result of [
      analyzeRound(round(fixture,{orderKnown:false}),preset),
      analyzeRound(round(fixture),preset,{laneVisits:[]}),
      analyzeRound(round(fixture),preset,{restricted:true}),
    ])expect(result.shotPositions).toEqual([1,2,3].map(position=>({position,arrows:0,mean:null})));
  });
  it('excludes unknown order only from sequence metrics, never from valid score totals', () => {
    const records = round(fixture); records[1].outOfOrder = true;
    const result = analyzeRound(records, preset);
    expect(result.total).toBe(91);
    expect(result.halves.difference).toBe(-9);
    expect(result.pairedPosition).toMatchObject({ pairs: 3, difference: 4 });
    expect(result.orderCoverage).toEqual({ ends: 3, arrows: 9, expectedEnds: 4, expectedArrows: 12 });
    expect(result.excludedEnds).toContainEqual({ end: 2, reason: 'Out of order for this end.' });
  });
  it('leaves future closing ends pending and separates active rounds from completed benchmarks', () => {
    const records = round([fixture[0], ['9']]);
    const result = analyzeRound(records, preset);
    expect(result).toMatchObject({ total: 33, knownArrows: 4, complete: false, eligible: false });
    expect(result.arrowMean).toBe(8.25);
    expect(result.closing).toMatchObject({ from: 4, to: 4, total: 0, mean: null, complete: false });
    expect(result.halves.difference).toBeNull();
    expect(aggregateRounds([result])).toMatchObject({ rounds: 0, activeRounds: 1, arrows: 0, meanScore: null, arrowMean: null });
  });
  it('requires paired available positions rather than independently sized samples', () => {
    const records = round([['10', '9', '?'], ['?', '8', '6'], ['6', '8', '9'], ['8', '8', '10']]);
    const result = analyzeRound(records, preset);
    expect(result.shotPositions).toEqual([{position:1,arrows:3,mean:8},{position:2,arrows:4,mean:33/4},{position:3,arrows:3,mean:25/3}]);
    expect(result.pairedPosition).toEqual({ earlierPosition: 1, laterPosition: 3, earlierMean: 7, laterMean: 9.5, difference: 2.5, pairs: 2 });
    expect(result.knownArrows).toBe(10);
  });
  it('adapts positions to two-arrow rounds and explicitly declines unequal half totals', () => {
    const p: Preset = { ...preset, ends: 3, arrowsPerEnd: 2 };
    const result = analyzeRound(round([['8', '10'], ['7', '9'], ['6', '8']]), p);
    expect(result.pairedPosition).toMatchObject({ earlierPosition: 1, laterPosition: 2, difference: 2, pairs: 3 });
    expect(result.halves.first!.total).toBe(18);
    expect(result.halves.second!.total).toBe(30);
    expect(result.halves.difference).toBeNull();
    expect(result.halves.reason).toContain('different lengths');
  });
  it('uses an identified partner sequence when only that source records actual order', () => {
    const a = round(fixture, { orderKnown: false }), b = round(fixture, { slot: 'B', keeperId: 'b', keeperName: 'B' });
    const result = analyzeRound([...a, ...b], preset, { recordPolicy: 'double' });
    expect(result.eligible).toBe(true);
    expect(result.shotPositions[0]).toEqual({position:1,arrows:4,mean:23/4});
    expect(result.orderSources.every(source => source.keeperId === 'b' && !source.independentlyVerified)).toBe(true);
    expect(result.pairedPosition.pairs).toBe(4);
  });
  it('withholds disputed actual order without invalidating matching mark scores', () => {
    const a = round(fixture), b = round(fixture, { slot: 'B', keeperId: 'b' });
    b[0].marks.reverse();
    const result = analyzeRound([...a, ...b], preset, { recordPolicy: 'double' });
    expect(result).toMatchObject({ total: 91, eligible: true, complete: true });
    expect(result.pairedPosition.pairs).toBe(3);
    expect(result.excludedEnds[0].reason).toContain('different shooting orders');
    expect(result.shotPositions[0]).toEqual({position:1,arrows:3,mean:17/3});
  });
});

describe('recovery preserves known immediate adjacency', () => {
  it('does not bridge an excluded end, unknown intervening arrow or missing follow-up', () => {
    const records = round([['8', '8', '6'], ['9', '9', '9'], ['6', '?', '10'], ['8', '8', '6']]);
    records[1].outOfOrder = true;
    expect(analyzeRound(records, preset).recovery).toEqual({ successes: 0, opportunities: 0, rate: null });
  });
  it('distinguishes zero recovery successes from zero opportunities', () => {
    expect(analyzeRound(round([['6', '7', '9']]), preset).recovery).toEqual({ successes: 0, opportunities: 1, rate: 0 });
    expect(analyzeRound(round([['9', '9', '9']]), preset).recovery).toEqual({ successes: 0, opportunities: 0, rate: null });
  });
  it('respects the cross-end policy and setup/visit boundaries', () => {
    const records = round([['8', '8', '6'], ['10', '9', '9']]);
    expect(analyzeRound(records, preset).recovery.opportunities).toBe(1);
    expect(analyzeRound(records, { ...preset, recoveryAcrossEnds: false }).recovery.opportunities).toBe(0);
    records[0].laneVisitId = 'old'; records[1].laneVisitId = 'new';
    expect(analyzeRound(records, preset).recovery.opportunities).toBe(0);
  });
});

describe('comparison and team denominators', () => {
  it('uses mean per-round paired differences despite unequal eligible end counts', () => {
    const p = analyzeRound(round(fixture, { entryId: 'p' }), preset, { archerId: 'student' });
    const other = round([['8', '8', '6'], ['10', '10', '10'], ['10', '10', '10'], ['10', '10', '10']], { entryId: 'q' });
    for (let i = 1; i < 4; i++) other[i].orderKnown = false;
    const q = analyzeRound(other, preset, { archerId: 'student' });
    const pooled = aggregateRounds([p, q]);
    // Round differences +2.75 and -2 average +0.375; pooling 5 ends would yield +1.8.
    expect(pooled.meanPositionDifference).toBe(0.375);
    expect(pooled.positionDifferenceRounds).toBe(2);
    expect(pooled.pairedEnds).toBe(5);
    expect(pooled.meanTopRingCount).toBe(6);
    expect(pooled.meanScore).toBe(101.5);
    expect(pooled.arrowMean).toBeCloseTo(203 / 24);
  });
  it('pools recovery counts rather than averaging per-round percentages', () => {
    const p = { ...preset, ends: 2 };
    const a = analyzeRound(round([['6', '8', '9'], ['9', '9', '9']], { entryId: 'a' }), p);
    const b = analyzeRound(round([['6', '7', '6'], ['7', '6', '9']], { entryId: 'b' }), p);
    // a:1/1; b:1/3; combined2/4, not average(1,1/3).
    expect(a.recovery).toEqual({ successes: 1, opportunities: 1, rate: 1 });
    expect(b.recovery).toEqual({ successes: 1, opportunities: 3, rate: 1 / 3 });
    expect(aggregateRounds([a, b]).recovery).toEqual({ successes: 2, opportunities: 4, rate: 0.5 });
  });
  it('deduplicates canonical results but retains legitimate separate entries and roster members with no data', () => {
    const a = analyzeRound(round(fixture, { entryId: 'bow-a' }), preset, { archerId: 'student' });
    const b = analyzeRound(round(fixture, { entryId: 'bow-b' }), preset, { archerId: 'student' });
    const team = analyzeTeam([a, a, b], ['student', 'no-rounds']);
    expect(team.practice).toMatchObject({ rounds: 2, archers: 1, duplicateRounds: 1 });
    expect(team.population).toBe(2);
    expect(team.archers.find(archer => archer.archerId === 'no-rounds')).toMatchObject({ hasEligibleRounds: false, practice: { rounds: 0, meanScore: null } });
  });
  it('computes competition-minus-practice with units and declines mismatched setup comparisons', () => {
    const practice = analyzeRound(round(fixture), preset);
    const competition = analyzeRound(round([['10', '10', '10'], ['10', '10', '10'], ['10', '10', '10'], ['10', '10', '10']], { entryId: 'competition' }), preset, { environment: 'competition' });
    const comparison = compareRoundSets([practice], [competition]);
    expect(comparison.comparable).toBe(true);
    expect(comparison.difference.meanScore).toBe(29);
    expect(comparison.difference.recoveryPercentagePoints).toBeNull();
    const far = analyzeRound(round(fixture, { entryId: 'far' }), { ...preset, distance: 30 });
    expect(compareRoundSets([practice], [far])).toMatchObject({ comparable: false, difference: { meanScore: null } });
  });
  it('withholds mixed-scope aggregates and conflicting duplicate outcomes', () => {
    const a = analyzeRound(round(fixture), preset);
    const far = analyzeRound(round(fixture, { entryId: 'far' }), preset, { distance: 30 });
    expect(aggregateRounds([a, far])).toMatchObject({ comparable: false, rounds: 0, meanScore: null, excludedRounds: 2 });
    expect(aggregateRounds([a, { ...a, total: 92 }])).toMatchObject({ rounds: 0, conflictingDuplicates: 1, meanScore: null });
  });
  it('does not combine different people or event entries in a single round', () => {
    expect(() => analyzeRound([...round(fixture), ...round(fixture, { entryId: 'other' })], preset)).toThrow('one event entry');
  });
});
