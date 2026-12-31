import { describe, expect, it } from 'vitest';
import type { Entry, Mark, Preset, ScoreEnd } from '../src/domain/types';
import { compareEnds, entryResult, latestScores, markValue, scoreTotal, sortMarks, standings, validateMarks, validatePreset, validateScore } from '../src/domain/scoring';
import { createSampleData, defaultPreset } from '../src/domain/seed';
const marks = (...symbols: string[]): Mark[] => symbols.map((symbol, index) => ({ id: `arrow-${index}`, symbol }));
const preset: Preset = { ...defaultPreset, ends: 2, openingEnds: 1, closingEnds: 1 };
const score = (symbols: string[], changes: Partial<ScoreEnd> = {}): ScoreEnd => ({ id: 'score-a', eventId: 'event', entryId: 'entry', keeperId: 'keeper-a', keeperName: 'Keeper A', slot: 'A', end: 1, marks: marks(...symbols), revision: 1, lastOperationId: 'op', orderKnown: true, outOfOrder: false, source: 'digital', actorId: 'adult', clientAt: '2000-01-01T00:00:00Z', receivedAt: '2026-11-21T12:00:00Z', ...changes });
const partner = (symbols: string[], changes: Partial<ScoreEnd> = {}) => score(symbols, { id: 'score-b', keeperId: 'keeper-b', keeperName: 'Keeper B', slot: 'B', ...changes });
const entry = (id = 'entry', changes: Partial<Entry> = {}): Entry => ({ id, eventId: 'event', archerId: id, name: id, archerNumber: id, bow: 'Recurve', division: 'Open', groupId: null, laneId: null, distance: 18, status: 'accepted', shootingOrder: true, ...changes });

describe('configurable marks and validation', () => {
  it('treats missing, blank and unreadable values as unknown rather than zero', () => {
    expect(markValue('M', preset)).toBe(0);
    expect(markValue('?', preset)).toBeNull();
    expect(validateMarks(marks('10', '?', ''), preset)).toEqual({ valid: true, complete: false, errors: [], total: 10, knownCount: 1, unknownCount: 2 });
    expect(validateMarks(marks('10'), preset).unknownCount).toBe(2);
    expect(validateMarks(marks('10', 'M', 'M'), preset).complete).toBe(true);
  });
  it('rejects undeclared marks, extra marks and duplicate arrow identity', () => {
    expect(validateMarks(marks('10', '11', 'M'), preset).valid).toBe(false);
    expect(validateMarks(marks('10', '9', '8', '7'), preset).valid).toBe(false);
    expect(validateMarks([{ id: 'a', symbol: '10' }, { id: 'a', symbol: '9' }], preset).valid).toBe(false);
  });
  it('uses the selected configurable values and arrow count, including an explicit zero', () => {
    const custom: Preset = { ...preset, arrowsPerEnd: 2, marks: [{ symbol: 'H', points: 5, tieOrder: 1 }, { symbol: '0', points: 0, tieOrder: 0 }] };
    expect(validateMarks(marks('H', '0'), custom)).toMatchObject({ valid: true, complete: true, total: 5, knownCount: 2 });
    expect(scoreTotal(marks('H', '?'), custom)).toBe(5);
    expect(validateMarks(marks('10', '0'), custom).valid).toBe(false);
  });
  it('validates editable presets without assuming ten ends or three arrows', () => {
    expect(validatePreset({ ...preset, ends: 7, arrowsPerEnd: 6 })).toEqual([]);
    expect(validatePreset({ ...preset, ends: 0 })).not.toEqual([]);
    expect(validatePreset({ ...preset, marks: [...preset.marks, { symbol: 'X', points: 10, tieOrder: 1 }] })).not.toEqual([]);
    expect(validatePreset({ ...preset, closingEnds: 3 })).not.toEqual([]);
    expect(validatePreset({ ...preset, arrowsPerEnd: 2.5 })).not.toEqual([]);
  });
  it('sorts without changing identities, equal-mark order or source sequence', () => {
    const original = marks('10', 'M', '10', 'X');
    const sorted = sortMarks(original, preset);
    expect(sorted.map(mark => mark.id)).toEqual(['arrow-1', 'arrow-0', 'arrow-2', 'arrow-3']);
    expect(original.map(mark => mark.symbol)).toEqual(['10', 'M', '10', 'X']);
    expect(sortMarks(original, preset, 'entered')).toEqual(original);
  });
});

describe('independent keeper comparison', () => {
  it('compares exact multisets independent of all six input permutations', () => {
    const permutations = [['X', '9', 'M'], ['X', 'M', '9'], ['9', 'X', 'M'], ['9', 'M', 'X'], ['M', 'X', '9'], ['M', '9', 'X']];
    for (const a of permutations) for (const b of permutations) {
      const compared = compareEnds(score(a), partner(b), preset);
      expect(compared.status).toBe('agreed');
      expect(compared.orderAgrees).toBe(JSON.stringify(a) === JSON.stringify(b));
    }
  });
  it('does not mistake equal totals or X versus 10 for equal records', () => {
    expect(compareEnds(score(['10', '8', '7']), partner(['9', '9', '7']), preset).status).toBe('disputed');
    expect(compareEnds(score(['X', '9', '8']), partner(['10', '9', '8']), preset).status).toBe('disputed');
  });
  it('waits for complete received current records, regardless of device clock', () => {
    expect(compareEnds(score(['10', '9']), partner(['10', '9', '8']), preset).status).toBe('awaiting');
    expect(compareEnds(score(['10', '9', '8'], { receivedAt: '' }), partner(['10', '9', '8']), preset).status).toBe('awaiting');
    expect(compareEnds(score(['10', '9', '8'], { clientAt: '2099-01-01' }), partner(['10', '9', '8'], { clientAt: '1900-01-01' }), preset).status).toBe('agreed');
  });
  it('rejects one keeper posing as both independent records and mismatched scopes', () => {
    expect(compareEnds(score(['10', '9', '8']), partner(['10', '9', '8'], { keeperId: 'keeper-a' }), preset).status).toBe('invalid');
    expect(compareEnds(score(['10', '9', '8']), partner(['10', '9', '8'], { entryId: 'other' }), preset).status).toBe('invalid');
  });
  it('flags two matching arithmetic errors while retaining recomputed totals', () => {
    const a = score(['10', '9', '8'], { writtenTotal: 28 }), b = partner(['10', '9', '8'], { writtenTotal: 28 });
    expect(validateScore(a, preset)).toMatchObject({ total: 27, valid: false });
    expect(compareEnds(a, b, preset).status).toBe('invalid');
    expect(a.writtenTotal).toBe(28);
  });
  it('keeps valid score agreement separate from an order exception', () => {
    expect(compareEnds(score(['10', '9', '8'], { outOfOrder: true }), partner(['8', '9', '10']), preset)).toMatchObject({ status: 'agreed', orderAgrees: null });
  });
});

describe('canonical results and standings', () => {
  it('deduplicates revisions without using receipt time or summing independent copies', () => {
    const a1 = score(['10', '9', '8']), a2 = score(['10', '10', '8'], { revision: 2, receivedAt: '1900-01-01' });
    const end2 = score(['9', '9', '9'], { id: 'end2', end: 2 });
    expect(latestScores([a1, a2, a1, a2])).toHaveLength(1);
    const result = entryResult(entry(), [a1, a2, a1, partner(['10', '10', '8']), end2], preset);
    expect(result).toMatchObject({ total: 55, completeEnds: 2, status: 'valid', xCount: 0, topRingCount: 2 });
    expect(entryResult(entry(), [a1, a2, end2], preset, 'double').status).toBe('awaiting');
  });
  it('retains conflicting equal revisions as a conflict instead of silently choosing one', () => {
    const first = score(['10', '9', '8']), second = score(['10', '10', '8']);
    expect(entryResult(entry(), [first, second], preset).status).toBe('invalid');
  });
  it('refuses ambiguous slot occupancy and out-of-range ends', () => {
    expect(entryResult(entry(), [score(['10', '9', '8']), score(['10', '9', '8'], { keeperId: 'another-keeper' })], preset).status).toBe('invalid');
    expect(entryResult(entry(), [score(['10', '9', '8'], { end: 3 })], preset).status).toBe('invalid');
  });
  it('ranks divisions independently, retains all entries, and makes ties explicit', () => {
    const p = { ...preset, ends: 1 }, people = [entry('a'), entry('b'), entry('c', { division: 'Junior' }), entry('d'), entry('e', { division: '' }), entry('f', { status: 'withdrawn' })];
    const records = [score(['10', '9', '8'], { entryId: 'a' }), score(['X', '9', '8'], { entryId: 'b' }), score(['8', '8', '8'], { entryId: 'c' })];
    const rows = standings(people, records, p);
    expect(rows).toHaveLength(6);
    expect(rows.find(row => row.entry.id === 'a')).toMatchObject({ rank: 1, total: 27, tied: true, gap: 0 });
    expect(rows.find(row => row.entry.id === 'b')).toMatchObject({ rank: 1, tied: true });
    expect(rows.find(row => row.entry.id === 'c')).toMatchObject({ rank: 1, gap: 0 });
    for (const id of ['d', 'e', 'f']) expect(rows.find(row => row.entry.id === id)?.rank).toBeNull();
  });
  it('creates opt-in synthetic samples without accounts, grants or fabricated scores', () => {
    const sample = createSampleData('test');
    expect(sample.people).toHaveLength(9);
    expect(sample.groups[0].entryIds).toHaveLength(8);
    expect(sample.entries.filter(entry => !entry.groupId)).toHaveLength(1);
    expect(sample.presets.map(preset => [preset.ends, preset.arrowsPerEnd])).toEqual([[10, 3], [6, 6]]);
    expect(sample.grants).toEqual([]);
    expect(sample.scores).toEqual([]);
    sample.presets[0].marks[0].points = 99;
    expect(defaultPreset.marks[0].points).toBe(10);
  });
});
