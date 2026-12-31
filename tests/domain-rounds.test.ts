import {describe, expect, it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {Round, ScoreEnd} from '../src/domain/types';
import {roundIdOf, scoreKey, scoreRecordKey} from '../src/domain/types';
import {findRound, roundPolicy, roundPreset, roundsForEvent} from '../src/domain/rounds';
import {compareEnds, entryResult, latestScores, standings} from '../src/domain/scoring';
import {aggregateRounds, analyzeRound} from '../src/domain/analysis';
import {publicStandings} from '../src/domain/public-results';

const data = createSampleData('rounds'), event = data.events[0], entry = data.entries[0];
const preset = {...data.presets[0], ends: 1, openingEnds: 1, closingEnds: 1};
const later: Round = {id: 'round-2', eventId: event.id, name: 'Round 2', ordinal: 2, presetId: preset.id, presetVersion: preset.version, status: 'open', sealedAt: '2026-11-21T10:00:00Z', policyDeclarations: [{id: 'round-2:initial', policy: 'single', kind: 'initial', actorId: 'admin', effectiveAt: '2026-11-21T10:00:00Z', scope: 'whole-round'}]};
function score(symbols: string[], changes: Partial<ScoreEnd> = {}): ScoreEnd {
  return {id: 'score', eventId: event.id, entryId: entry.id, keeperId: 'keeper-a', keeperName: 'Keeper A', slot: 'A', end: 1, marks: symbols.map((symbol, index) => ({id: String(index), symbol})), revision: 1, lastOperationId: 'op', orderKnown: true, outOfOrder: false, source: 'digital', actorId: 'adult', clientAt: '1900-01-01T00:00:00Z', receivedAt: '2026-11-21T10:00:01Z', ...changes};
}
function partner(symbols: string[], changes: Partial<ScoreEnd> = {}) {
  return score(symbols, {id: 'score-b', lastOperationId: 'op-b', keeperId: 'keeper-b', keeperName: 'Keeper B', slot: 'B', ...changes});
}

describe('explicit round identity and immutable context', () => {
  it('keeps legacy keys and virtual first-round identity stable when later rounds exist', () => {
    const source = score(['10', '9', '8']), encoded = JSON.stringify(source);
    const rounds = roundsForEvent({rounds: [later]}, event);
    expect(rounds.map(round => round.id)).toEqual([event.id, later.id]);
    expect(findRound({events: [event], rounds: [later]}, source)?.id).toBe(event.id);
    expect(findRound({events: [event], rounds: [later]}, {...source, roundId: later.id})).toEqual(later);
    expect(findRound({events: [event], rounds: [later]}, {...source, roundId: 'missing'})).toBeUndefined();
    expect(roundIdOf(source)).toBe(event.id);
    expect(scoreRecordKey(source)).toBe(scoreKey(entry.id, 'keeper-a', 1));
    expect(scoreRecordKey({...source, roundId: event.id})).toBe(scoreRecordKey(source));
    expect(scoreRecordKey({...source, roundId: later.id})).not.toBe(scoreRecordKey(source));
    expect(JSON.stringify(source)).toBe(encoded);
    expect(rounds[0].policyDeclarations[0]).toMatchObject({id: `${event.id}:initial`, kind: 'initial', policy: event.recordPolicy, actorId: 'legacy', scope: 'whole-round'});
  });
  it('uses pinned preset versions and append-order rulings rather than event defaults or device clocks', () => {
    const pinned = {...preset, version: 7}, eventDefault = {...preset, version: 8};
    const declared: Round = {...later, presetVersion: 7, policyDeclarations: [...later.policyDeclarations, {id: 'ruling', policy: 'double', kind: 'ruling', actorId: 'admin', effectiveAt: '1900-01-01T00:00:00Z', scope: 'whole-round', reason: 'Require the independent copy.'}]};
    expect(roundPreset({presets: [eventDefault, pinned]}, declared)).toBe(pinned);
    expect(roundPreset({presets: [eventDefault]}, declared)).toBeUndefined();
    expect(roundPolicy(declared)).toBe('double');
    expect(roundPolicy(later)).toBe('single');
    expect(roundsForEvent({rounds: [declared]}, {...event, presetVersion: 8})[1]).toBe(declared);
  });
  it('does not collide or compare matching keeper/end numbers from separate rounds', () => {
    const first = score(['10', '9', '8']), second = score(['6', '6', '6'], {roundId: later.id, revision: 99});
    expect(latestScores([first, {...first, roundId: event.id}, second])).toHaveLength(2);
    expect(compareEnds(first, partner(['10', '9', '8'], {roundId: later.id}), preset)).toMatchObject({status: 'invalid', scoreAgrees: null});
    expect(entryResult(entry, [first, second], preset, 'single')).toMatchObject({total: 27, status: 'valid'});
    expect(entryResult(entry, [first, second], preset, 'single', later.id)).toMatchObject({total: 18, status: 'valid'});
    expect(standings([entry], [first, second], preset, 'single', later.id)[0]).toMatchObject({total: 18, rank: 1});
    expect(entryResult(entry, [second], preset, 'single')).toMatchObject({total: 0, status: 'unscored'});
  });
  it('separates different round scoring formats, sequence analysis and aggregate identity', () => {
    const twoArrow = {...preset, arrowsPerEnd: 2}, first = score(['6', '8', '10']), second = score(['9', '9'], {roundId: later.id});
    const initial = analyzeRound([first, second], preset, {archerId: entry.archerId});
    const selected = analyzeRound([first, second], twoArrow, {roundId: later.id, archerId: entry.archerId});
    expect(initial).toMatchObject({eventId: event.id, roundId: event.id, entryId: entry.id, total: 24, knownArrows: 3, eligible: true, recovery: {opportunities: 1, successes: 1}});
    expect(selected).toMatchObject({eventId: event.id, roundId: later.id, entryId: entry.id, total: 18, knownArrows: 2, eligible: true, recovery: {opportunities: 0}});
    expect(selected.resultId).not.toBe(initial.resultId);
    expect(aggregateRounds([initial, selected])).toMatchObject({duplicateRounds: 0, comparable: false, rounds: 0});
    const sameFormat = analyzeRound([score(['9', '9', '9'], {roundId: later.id})], preset, {roundId: later.id, archerId: entry.archerId});
    expect(aggregateRounds([initial, sameFormat])).toMatchObject({rounds: 2, duplicateRounds: 0, meanScore: 25.5});
  });
});

describe('round policy changes preserve recorded evidence and blind totals', () => {
  it('does not fabricate a second record on upgrade or erase disagreement on downgrade', () => {
    const a = score(['10', '9', '8'], {roundId: later.id}), b = partner(['9', '9', '8'], {roundId: later.id});
    expect(entryResult(entry, [a], preset, 'single', later.id).status).toBe('valid');
    expect(entryResult(entry, [a], preset, 'double', later.id).status).toBe('awaiting');
    expect(entryResult(entry, [a, b], preset, 'double', later.id).status).toBe('disputed');
    expect(entryResult(entry, [a, b], preset, 'single', later.id).status).toBe('disputed');
    expect(entryResult(entry, [a, {...b, marks: a.marks}], preset, 'single', later.id).status).toBe('valid');
    expect(entryResult(entry, [a, {...b, receivedAt: ''}], preset, 'single', later.id).status).toBe('awaiting');
    expect(analyzeRound([a, b], preset, {roundId: later.id, recordPolicy: 'single'})).toMatchObject({eligible: false, status: 'disputed', orderSources: []});
  });
  it('never uses a partner from another round to reveal anonymous results', () => {
    const legacyA = score(['10', '10', '10']), laterA = score(['8', '8', '8'], {roundId: later.id}), laterB = partner(['8', '8', '8'], {roundId: later.id});
    expect(publicStandings([entry], [legacyA, laterA, laterB], preset, 'double')[0]).toMatchObject({total: null, rank: null, gap: null, status: 'awaiting'});
    expect(publicStandings([entry], [legacyA, laterA, laterB], preset, 'double', later.id)[0]).toMatchObject({total: 24, rank: 1, gap: 0, status: 'valid'});
    expect(publicStandings([entry], [legacyA, laterB], preset, 'double', later.id)[0]).toMatchObject({total: null, rank: null, gap: null, status: 'awaiting'});
  });
  it('keeps a submitted incomplete partner blind after downgrade while retaining single-record behavior', () => {
    const a = score(['10', '10', '10'], {roundId: later.id}), b = partner(['10'], {roundId: later.id});
    expect(publicStandings([entry], [a, b], preset, 'single', later.id)[0]).toMatchObject({total: null, rank: null, gap: null, status: 'awaiting'});
    expect(publicStandings([entry], [a, {...b, marks: a.marks, receivedAt: ''}], preset, 'single', later.id)[0].total).toBeNull();
    expect(publicStandings([entry], [a], preset, 'single', later.id)[0]).toMatchObject({total: 30, rank: 1, status: 'valid'});
    expect(publicStandings([entry], [{...a, marks: a.marks.slice(0, 1)}], preset, 'single', later.id)[0]).toMatchObject({total: 10, status: 'partial'});
    expect(publicStandings([entry], [a, {...b, marks: a.marks}], preset, 'single', later.id)[0]).toMatchObject({total: 30, rank: 1, status: 'valid'});
  });
});
