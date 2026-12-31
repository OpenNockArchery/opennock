import {describe, expect, it} from 'vitest';
import type {Entry, LaneVisit, ScoreEnd} from '../src/domain/types';
import {assignmentAt, capturedEntryProjection, effectiveGroupEntries, scoreContext} from '../src/domain/assignments';
import {aggregateRounds, analyzeRound, compareRoundSets} from '../src/domain/analysis';
import {compareEnds, entryResult, displayStandings, latestScores, standings} from '../src/domain/scoring';
import {publicStandings} from '../src/domain/public-results';
import {defaultPreset} from '../src/domain/seed';

const entry: Entry = {id: 'entry', eventId: 'event', archerId: 'archer', name: 'Archer', archerNumber: '7', bow: 'Recurve', division: 'Junior', groupId: 'group', laneId: 'lane', distance: 18, unit: 'm', face: '40 cm', status: 'accepted', shootingOrder: true};
const preset = {...defaultPreset, ends: 2, openingEnds: 1, closingEnds: 1};
const visit = (changes: Partial<LaneVisit> = {}): LaneVisit => ({id: 'visit-1', eventId: entry.eventId, entryId: entry.id, sequence: 1, groupId: entry.groupId, laneId: entry.laneId, firstEnd: 1, lastEnd: null, distance: 18, unit: 'm', face: '40 cm', setup: {bow: entry.bow, division: entry.division, archerNumber: entry.archerNumber}, actorId: 'admin', at: '2099-01-01T00:00:00Z', ...changes});
const score = (end: number, symbols = ['8', '9', '10'], changes: Partial<ScoreEnd> = {}): ScoreEnd => ({id: `score-${end}`, eventId: entry.eventId, entryId: entry.id, keeperId: 'keeper-a', keeperName: 'Keeper A', slot: 'A', end, marks: symbols.map((symbol, i) => ({id: String(i), symbol})), revision: 1, lastOperationId: `op-${end}`, orderKnown: true, outOfOrder: false, source: 'digital', actorId: 'adult', clientAt: '1900-01-01T00:00:00Z', receivedAt: '2026-11-21T00:00:00Z', laneVisitId: 'visit-1', ...changes});
const scope = (end: number) => ({eventId: entry.eventId, entryId: entry.id, end});

describe('effective membership and immutable per-entry history', () => {
  it('uses predecessor sequence and effective end, never clocks, list order, or current defaults', () => {
    const first = visit(), moved = visit({id: 'visit-2', sequence: 2, previousVisitId: first.id, firstEnd: 2, groupId: 'other-group', laneId: 'other-lane', at: '1900-01-01T00:00:00Z'}), original = JSON.stringify(first);
    const data = {laneVisits: [moved, first]};
    expect(assignmentAt(data, scope(1))).toMatchObject({status: 'resolved', visit: {id: first.id}});
    expect(assignmentAt(data, scope(2))).toMatchObject({status: 'resolved', visit: {id: moved.id}});
    expect(assignmentAt(data, {...scope(2), roundId: 'different-round'}).status).toBe('missing');
    expect(JSON.stringify(first)).toBe(original);
    expect(scoreContext(data, score(2))).toMatchObject({status: 'resolved', visit: {id: first.id}});
  });
  it('supports same-end successors and distinct return visits without overwriting the first segment', () => {
    const first = visit(), second = visit({id: 'visit-2', sequence: 2, previousVisitId: first.id, firstEnd: 2, laneId: 'different-lane'}), third = visit({id: 'visit-3', sequence: 3, previousVisitId: second.id, firstEnd: 2});
    expect(assignmentAt({laneVisits: [first, third, second]}, scope(2))).toMatchObject({status: 'resolved', visit: {id: third.id, laneId: first.laneId}});
    expect(scoreContext({laneVisits: [first, third, second]}, score(2, undefined, {laneVisitId: second.id}))).toMatchObject({status: 'resolved', visit: {id: second.id}});
  });
  it('bridges legacy visits explicitly while preserving unknown historical equipment', () => {
    const old = visit({sequence: undefined, setup: undefined}), next = visit({id: 'new', sequence: 1, previousVisitId: old.id, firstEnd: 2});
    expect(assignmentAt({laneVisits: [old, next]}, scope(1))).toMatchObject({status: 'resolved', setup: undefined});
    expect(assignmentAt({laneVisits: [old, next]}, scope(2))).toMatchObject({status: 'resolved', visit: {id: next.id}});
    expect(scoreContext({laneVisits: [old, next]}, score(1))).toMatchObject({status: 'unknown', visit: {id: old.id}});
  });
  it('retains inactive empty legacy visits beside a current visit and its sequence-one successor', () => {
    const empty = visit({id: 'empty-legacy', sequence: undefined, firstEnd: 1, lastEnd: 0, supersededAt: '2026-11-21T00:00:00Z'}), current = visit({sequence: undefined}), successor = visit({id: 'new-chain', sequence: 1, previousVisitId: current.id, firstEnd: 2});
    const laneVisits = [empty, current, successor], unchanged = JSON.stringify(laneVisits);
    expect(assignmentAt({laneVisits}, scope(1))).toMatchObject({status: 'resolved', visit: {id: current.id}});
    expect(assignmentAt({laneVisits}, scope(2))).toMatchObject({status: 'resolved', visit: {id: successor.id}});
    expect(scoreContext({laneVisits}, score(1, undefined, {laneVisitId: empty.id}))).toMatchObject({status: 'unknown', visit: {id: empty.id}});
    expect(assignmentAt({laneVisits: [empty]}, scope(1)).status).toBe('missing');
    expect(JSON.stringify(laneVisits)).toBe(unchanged);
    expect(assignmentAt({laneVisits: [{...empty, sequence: 1}, current]}, scope(1)).status).toBe('ambiguous');
    expect(assignmentAt({laneVisits: [{...empty, firstEnd: 2}, current]}, scope(1)).status).toBe('ambiguous');
  });
  it('declines forks, missing predecessors, backwards effective ends and unrelated overlaps', () => {
    const first = visit(), second = visit({id: 'visit-2', sequence: 2, previousVisitId: first.id, firstEnd: 2});
    const malformed = [
      [first, second, {...second, id: 'fork'}],
      [{...second, previousVisitId: 'missing'}],
      [{...first, firstEnd: 2}, {...second, firstEnd: 1}],
      [first, visit({id: 'unrelated'})],
      [first, {...first}],
    ];
    for (const laneVisits of malformed) expect(assignmentAt({laneVisits}, scope(2)).status).toBe('ambiguous');
  });
  it('respects explicit bounds and rejects cross-entry provenance without inferring a replacement', () => {
    const bounded = visit({lastEnd: 1}), foreign = visit({id: 'foreign', entryId: 'other'});
    expect(assignmentAt({laneVisits: [bounded]}, scope(2)).status).toBe('missing');
    expect(scoreContext({laneVisits: [bounded]}, score(2)).status).toBe('unknown');
    expect(scoreContext({laneVisits: [visit(), foreign]}, score(1, undefined, {laneVisitId: 'foreign'})).status).toBe('unknown');
    expect(scoreContext({laneVisits: [visit()]}, score(1, undefined, {laneVisitId: undefined})).status).toBe('unknown');
  });
  it('moves effective members without expanding caller authority or replacing individual distances', () => {
    const near = {...entry, id: 'near', distance: 10}, far = {...entry, id: 'far', distance: 30};
    const laneVisits = [visit(), visit({id: 'near-visit', entryId: near.id, distance: 10}), visit({id: 'far-visit', entryId: far.id, distance: 30}), visit({id: 'left', sequence: 2, previousVisitId: 'near-visit', entryId: near.id, firstEnd: 2, groupId: null, laneId: null, distance: 10})];
    const permitted = {entries: [entry, near], laneVisits};
    expect(effectiveGroupEntries(permitted, {...scope(1), groupId: 'group'}).map(value => value.id)).toEqual([entry.id, near.id]);
    expect(effectiveGroupEntries(permitted, {...scope(2), groupId: 'group'}).map(value => value.id)).toEqual([entry.id]);
    expect(effectiveGroupEntries(permitted, {...scope(2), groupId: null}).map(value => value.id)).toEqual([near.id]);
    expect(assignmentAt(permitted, {...scope(2), entryId: near.id})).toMatchObject({status: 'resolved', visit: {laneId: null}, setup: {distance: 10}});
    expect(assignmentAt(permitted, {...scope(2), entryId: far.id})).toMatchObject({status: 'resolved', setup: {distance: 30}});
  });
});

describe('captured setup remains part of independent records and historical results', () => {
  it('shows unscored audiences the declared bow and division without ranking them', () => {
    const rows = publicStandings([entry, {...entry, id: 'second-entry', archerNumber: '8'}], [], preset, 'single', undefined, []);
    expect(rows.map(row => row.entry.archerNumber)).toEqual(['7', '8']);
    for (const row of rows) expect(row).toMatchObject({status: 'unscored', rank: null, total: null, contextStatus: 'unknown', contextReason: null, entry: {bow: 'Recurve', division: 'Junior', distance: 18}});
  });
  it('shows each unscored entry its first effective assignment, never a later or competing one', () => {
    const planned = (laneVisits: LaneVisit[], roundId?: string) => publicStandings([{...entry, bow: 'Compound', division: 'Senior'}], [], preset, 'single', roundId, laneVisits)[0];
    const first = visit(), later = visit({id: 'visit-2', sequence: 2, previousVisitId: first.id, firstEnd: 2, distance: 30, setup: {bow: 'Barebow', division: 'Open', archerNumber: '7'}});
    expect(planned([later, first])).toMatchObject({contextReason: null, entry: {bow: 'Recurve', division: 'Junior', distance: 18}});
    expect(planned([first, {...later, firstEnd: 1}])).toMatchObject({entry: {bow: 'Barebow', division: 'Open', distance: 30}});
    // A late start has no assignment on end 1. Its first shooting end does.
    expect(planned([visit({firstEnd: 2})])).toMatchObject({entry: {division: 'Junior'}});
    // Another round's lane never supplies this round's division.
    expect(planned([first, {...first, id: 'other-round', roundId: 'round-2', setup: {bow: 'Barebow', division: 'Open', archerNumber: '7'}}], 'round-2')).toMatchObject({entry: {division: 'Open'}});
    // A division an official added fills a blank setup and never replaces a named one.
    const added = (setup: LaneVisit['setup']) => publicStandings([{...entry, bow: 'Recurve', division: 'Senior', divisionAdded: true}], [], preset, 'single', undefined, [visit({setup})])[0];
    expect(added({bow: 'Recurve', division: '', archerNumber: '7'})).toMatchObject({entry: {division: 'Senior'}});
    expect(added({bow: 'Recurve', division: 'Junior', archerNumber: '7'})).toMatchObject({entry: {division: 'Junior'}});
    expect(planned([visit({setup: undefined})])).toMatchObject({entry: {bow: 'Compound', division: 'Senior', distance: 18}});
    expect(planned([first, visit({id: 'competing'})])).toMatchObject({divisionKey: '', rank: null, contextReason: 'Assignment needs review.', entry: {bow: '', division: ''}});
  });
  it('keeps a withheld or unknown scored entry on its captured setup, not the current plan', () => {
    const changed = {...entry, division: 'Senior'}, one = publicStandings([changed], [score(1)], preset, 'double', undefined, [visit()])[0];
    expect(one).toMatchObject({status: 'awaiting', total: null, rank: null, entry: {division: 'Junior'}});
    const unknown = score(1, undefined, {laneVisitId: undefined});
    for (const policy of ['single', 'double'] as const) expect(publicStandings([changed], [unknown], preset, policy, undefined, [visit()])[0]).toMatchObject({rank: null, contextStatus: 'unknown', divisionKey: '', entry: {bow: '', division: ''}});
    const reviewed = score(1, undefined, {contextReview: {expectedVisitId: 'visit-2', reason: 'Moved.'}});
    expect(publicStandings([changed], [reviewed], preset, 'single', undefined, [visit()])[0]).toMatchObject({total: null, rank: null, divisionKey: '', entry: {division: ''}});
  });
  it('leaves the standings used for publication unchanged and lists unscored entries after ranked ones', () => {
    const waiting = {...entry, id: 'waiting', archerNumber: '1'}, laneVisits = [visit(), visit({id: 'waiting-visit', entryId: waiting.id})], records = [score(1), score(2)];
    const rows = standings([waiting, entry], records, preset, 'single', undefined, laneVisits);
    expect(rows.find(row => row.entryId === 'waiting')).toMatchObject({divisionKey: '', contextStatus: 'unknown', contextReason: 'Historical setup or classification is unknown.', entry: {bow: '', division: ''}});
    const shown = displayStandings(rows, [waiting, entry], records, laneVisits);
    expect(shown.map(row => [row.entryId, row.rank, row.status, row.entry.division])).toEqual([['entry', 1, 'valid', 'Junior'], ['waiting', null, 'unscored', 'Junior']]);
    expect(shown[0]).toEqual(rows.find(row => row.entryId === 'entry'));
    expect(shown[1]).toMatchObject({contextStatus: 'unknown', gap: null, tied: false});
  });
  it('does not certify matching marks with differing or reviewed contexts, and withholds public values', () => {
    const a = score(1), b = score(1, undefined, {slot: 'B', keeperId: 'keeper-b', laneVisitId: 'visit-2'}), oneEnd = {...preset, ends: 1};
    expect(compareEnds(a, b, oneEnd)).toMatchObject({status: 'invalid', scoreAgrees: null});
    expect(compareEnds(a, {...b, laneVisitId: undefined}, oneEnd).status).toBe('invalid');
    expect(entryResult(entry, [a, b], oneEnd, 'single')).toMatchObject({total: 27, status: 'invalid'});
    expect(publicStandings([entry], [a, b], oneEnd, 'single')[0]).toMatchObject({total: null, rank: null, status: 'awaiting'});
    const reviewed = {...a, contextReview: {expectedVisitId: 'visit-2', reason: 'Movement recorded after this capture.'}};
    expect(entryResult(entry, [reviewed], oneEnd)).toMatchObject({total: 27, status: 'invalid'});
    expect(publicStandings([entry], [reviewed], oneEnd, 'single')[0].total).toBeNull();
    expect(latestScores([a, {...a, laneVisitId: 'visit-2'}])[0].conflict).toBe(true);
  });
  it('projects captured classification rather than later profile/default edits', () => {
    const changed = {...entry, bow: 'Compound', division: 'Senior', archerNumber: '99', distance: 30, face: '60 cm'}, records = [score(1), score(2)];
    expect(capturedEntryProjection(changed, records, [visit()])).toMatchObject({contextStatus: 'known', entry: {bow: 'Recurve', division: 'Junior', archerNumber: '7', distance: 18, face: '40 cm'}});
    expect(standings([changed], records, preset, 'single', undefined, [visit()])[0]).toMatchObject({rank: 1, contextStatus: 'known', entry: {division: 'Junior'}});
  });
  it('keeps complete legacy raw totals valid but unranked when historical classification is unknown', () => {
    const records = [score(1), score(2)], old = visit({setup: undefined});
    expect(standings([entry], records, preset, 'single', undefined, [old])[0]).toMatchObject({total: 54, status: 'valid', rank: null, contextStatus: 'unknown', entry: {division: '', bow: ''}});
    expect(publicStandings([entry], records, preset, 'single', undefined, [old])[0]).toMatchObject({total: 54, status: 'valid', rank: null});
    const changed = visit({id: 'visit-2', sequence: 2, previousVisitId: old.id, firstEnd: 2, distance: 30});
    expect(standings([entry], [score(1), score(2, undefined, {laneVisitId: changed.id})], preset, 'single', undefined, [visit(), changed])[0]).toMatchObject({total: 54, rank: null, contextStatus: 'mixed'});
  });
});

describe('analysis uses captured segments rather than mutable defaults', () => {
  it('ignores changed defaults and labels when comparing the same captured setup', () => {
    const records = [score(1), score(2)], laneVisits = [visit()];
    const historical = analyzeRound(records, preset, {laneVisits, bow: 'Compound', distance: 70, face: '122 cm'});
    const same = analyzeRound(records, preset, {laneVisits, bow: 'Recurve', distance: 18, face: '40 cm'});
    expect(historical).toMatchObject({total: 54, eligible: true, context: {status: 'known', comparable: true, segments: [{from: 1, to: 2, recordedEnds: 2, total: 54, knownArrows: 6, setup: {bow: 'Recurve', distance: 18}}]}});
    expect(historical.scopeKey).toBe(same.scopeKey);
    expect(compareRoundSets([historical], [same]).comparable).toBe(true);
    expect(compareRoundSets([historical], [analyzeRound(records, {...preset, version: 2}, {laneVisits})]).comparable).toBe(false);
  });
  it('splits mixed distances, retains raw totals and excludes unsupported whole-round comparisons', () => {
    const first = visit(), second = visit({id: 'visit-2', sequence: 2, previousVisitId: first.id, firstEnd: 2, distance: 30});
    const analysis = analyzeRound([score(1, ['8', '8', '6']), score(2, ['10', '9', '9'], {laneVisitId: second.id})], preset, {laneVisits: [first, second]});
    expect(analysis).toMatchObject({total: 50, complete: true, status: 'valid', eligible: false, context: {status: 'mixed', comparable: false}, halves: {difference: null}, pairedPosition: {pairs: 0, difference: null}, endRange: null, endStandardDeviation: null, recovery: {opportunities: 0}});
    expect(analysis.context.segments.map(segment => [segment.from, segment.to, segment.total, segment.setup?.distance])).toEqual([[1, 1, 22, 18], [2, 2, 28, 30]]);
    expect(aggregateRounds([analysis], {includeProvisional: true})).toMatchObject({rounds: 0, excludedRounds: 1, meanScore: null});
  });
  it('does not cross a return-visit boundary even when setup remains comparable', () => {
    const first = visit(), returned = visit({id: 'returned', sequence: 2, previousVisitId: first.id, firstEnd: 2});
    const records = [score(1, ['8', '8', '6']), score(2, ['10', '9', '9'], {laneVisitId: returned.id})];
    const analysis = analyzeRound(records, preset, {laneVisits: [first, returned]});
    expect(analysis).toMatchObject({eligible: true, context: {status: 'known', comparable: true}, recovery: {opportunities: 0}});
    expect(analysis.context.segments).toHaveLength(2);
  });
  it('does not reconstruct unknown historical context from current assignments or caller defaults', () => {
    const records = [score(1, undefined, {laneVisitId: undefined}), score(2, undefined, {laneVisitId: undefined})];
    const analysis = analyzeRound(records, preset, {laneVisits: [visit()], bow: 'Recurve', distance: 18, face: '40 cm'});
    expect(analysis).toMatchObject({total: 54, status: 'valid', eligible: false, context: {status: 'unknown'}, orderCoverage: {ends: 0}, recovery: {opportunities: 0}});
    expect(aggregateRounds([analysis], {includeProvisional: true})).toMatchObject({rounds: 0, meanScore: null});
    expect(analyzeRound(records, preset)).toMatchObject({eligible: true, context: {status: 'unchecked'}});
  });
  it('marks retroactive context review explicitly without discarding captured provenance', () => {
    const records = [score(1), score(2, undefined, {contextReview: {expectedVisitId: 'new', reason: 'Review the effective setup.'}})];
    const analysis = analyzeRound(records, preset, {laneVisits: [visit()]});
    expect(analysis).toMatchObject({total: 54, eligible: false, status: 'invalid', context: {status: 'review', comparable: false}});
    expect(analysis.context.segments[1]).toMatchObject({from: 2, visitId: 'visit-1', status: 'review', setup: {bow: 'Recurve'}});
  });
});
