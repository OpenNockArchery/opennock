import {readFileSync} from 'node:fs';
import {DatabaseSync, type SQLInputValue} from 'node:sqlite';
import {afterEach, describe, expect, it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {Event, Evidence, Grant, Preset, Round, ScoreEnd, ScoreOperation, User} from '../src/domain/types';
import {scoreKey, scoreRecordKey} from '../src/domain/types';
import {roundPolicy} from '../src/domain/rounds';
import {entryResult} from '../src/domain/scoring';
import {changeRound, loadRound, pinRound, roundGuards, saveRound} from '../src/server/rounds';
import {receive} from '../src/server/operations';
import {commit, get, hash, list, site, type Env} from '../src/server/db';
import {operation} from '../src/server/validation';

const databases: DatabaseSync[] = [];
afterEach(() => {for (const sql of databases.splice(0)) sql.close();});

async function fixture({legacyGrant = true}: {legacyGrant?: boolean} = {}) {
  const sql = new DatabaseSync(':memory:'); databases.push(sql);
  for (const migration of ['0001_initial.sql', '0002_operation_journal.sql','0017_archer_profiles.sql']) sql.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
  let nextBatch: (() => Promise<void>) | undefined;
  class Statement {
    constructor(readonly query: string, readonly values: SQLInputValue[] = []) {}
    bind(...values: SQLInputValue[]) {if (values.length > 100) throw Error('D1 parameter limit exceeded'); return new Statement(this.query, values);}
    async first() {
      return sql.prepare(this.query).get(...this.values) ?? null;
    }
    async all() {return {results: sql.prepare(this.query).all(...this.values), success: true, meta: {}};}
    async run() {return {success: true, meta: {changes: Number(sql.prepare(this.query).run(...this.values).changes)}};}
  }
  const db = {prepare: (query: string) => new Statement(query), async batch(statements: Statement[]) {
    const before = nextBatch; nextBatch = undefined; if (before) await before();
    sql.exec('BEGIN');
    try {const results = statements.map(s => ({meta: {changes: Number(sql.prepare(s.query).run(...s.values).changes)}})); sql.exec('COMMIT'); return results;}
    catch (error) {sql.exec('ROLLBACK'); throw error;}
  }} as unknown as D1Database;
  const admin: User = {id: 'owner', name: 'Synthetic owner', email: 'owner@example.test', roles: ['admin']};
  const keeper: User = {id: 'keeper-a', name: 'Synthetic keeper A', email: 'a@example.test', roles: ['scorer']};
  const partner: User = {id: 'keeper-b', name: 'Synthetic keeper B', email: 'b@example.test', roles: ['scorer']};
  for (const user of [admin, keeper, partner]) sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id, JSON.stringify(user.roles));
  const sample = createSampleData('server-rounds'), event: Event = {...sample.events[0], status: 'active'};
  const entry = sample.entries[0], preset: Preset = {...sample.presets[0], ends: 1, openingEnds: 1, closingEnds: 1};
  const alternate: Preset = {...preset, id: 'two-arrow-format', version: 2, arrowsPerEnd: 2, marks: [{symbol: 'H', points: 5, tieOrder: 1}, {symbol: '0', points: 0, tieOrder: 0}]};
  const grant: Grant = {id: 'legacy-assignment', userId: keeper.id, keeperId: keeper.id, keeperName: keeper.name, eventId: event.id, entryIds: [entry.id], slot: 'A', expiresAt: '2099-01-01T00:00:00.000Z', revoked: false};
  expect(await commit(db, await site(db), admin, [
    {collection: 'presets', id: `${preset.id}@${preset.version}`, before: null, body: preset},
    {collection: 'presets', id: `${alternate.id}@${alternate.version}`, before: null, body: alternate},
    {collection: 'events', id: event.id, before: null, body: event},
    {collection: 'entries', id: entry.id, before: null, body: entry},
    ...(legacyGrant ? [{collection: 'grants', id: grant.id, before: null, body: grant}] : []),
  ])).toBe(true);
  const state = await site(db), env: Env = {DB: db, EVIDENCE: {} as R2Bucket, BETTER_AUTH_SECRET: 'synthetic-local-round-tests-only'.repeat(3)};
  const command = (changes: Partial<ScoreOperation> = {}): ScoreOperation => ({
    id: 'legacy-operation', siteId: state.site_id, generation: state.generation, deviceId: 'offline-device', grantId: grant.id, eventId: event.id, entryId: entry.id,
    keeperId: keeper.id, slot: 'A', end: 1, baseRevision: 0, predecessorId: null, marks: ['10', '9', '8'].map((symbol, i) => ({id: `arrow-${i}`, symbol})),
    orderKnown: true, outOfOrder: false, kind: 'marks', source: 'digital', clientAt: '1900-01-01T00:00:00.000Z', ...changes,
  });
  const row = (id: string) => sql.prepare('SELECT * FROM operations WHERE generation=1 AND id=?').get(id);
  const audits = (kind: string) => sql.prepare('SELECT * FROM audit WHERE kind=? ORDER BY rowid').all(kind);
  const counts = () => ['mutations', 'journal', 'audit', 'aggregates', 'operations'].map(table => Number(sql.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n));
  async function updateEvent(changes: Partial<Event>) {
    const before = await get<Event>(db, 1, 'events', event.id);
    expect(await commit(db, await site(db), admin, [{collection: 'events', id: event.id, before, body: {...before!.body, ...changes}}], {kind: 'event-defaults-changed'})).toBe(true);
  }
  async function createRound(id = 'round-2', rules = preset, policy: 'single' | 'double' = 'single') {
    return (await saveRound(env, admin, {id, eventId: event.id, name: id, presetId: rules.id, presetVersion: rules.version, recordPolicy: policy, expectedVersion: 0})).round;
  }
  async function prepare(roundId: string, user = keeper, slot: 'A' | 'B' = 'A') {
    const current = await site(db), context = await loadRound(db, current, {eventId: event.id, roundId});
    if (!context) throw Error('Fixture round must exist.');
    const prepared: Grant = {...grant, id: `${roundId}-${slot}`, roundId, policyDeclarationId: context.round.policyDeclarations.at(-1)!.id, userId: user.id, keeperId: user.id, keeperName: user.name, slot};
    expect(await commit(db, current, admin, [...pinRound(context, true), {collection: 'grants', id: prepared.id, before: await get(db, 1, 'grants', prepared.id), body: prepared}], {kind: 'grant-prepared'}, roundGuards(context), undefined, current.revision)).toBe(true);
    return prepared;
  }
  const forGrant = (prepared: Grant, changes: Partial<ScoreOperation> = {}) => command({id: `operation-${prepared.id}`, grantId: prepared.id, keeperId: prepared.keeperId, slot: prepared.slot, roundId: prepared.roundId, policyDeclarationId: prepared.policyDeclarationId, ...changes});
  return {sql, db, env, admin, keeper, partner, event, entry, preset, alternate, grant, command, forGrant, row, audits, counts, createRound, prepare, updateEvent, beforeNextCommit: (hook: () => Promise<void>) => {nextBatch = hook;}};
}

describe('round-scoped durable score commands', () => {
  it('retains legacy bytes, hashes, predecessors and Undo when a later round reuses the same entry, keeper and end', async () => {
    const f = await fixture(), original = f.command();
    expect(await receive(f.env, f.keeper, original)).toMatchObject({status: 'received', revision: 1});
    const stored = f.row(original.id), originalJSON = JSON.stringify(operation.parse(original));
    expect(stored).toMatchObject({body: originalJSON, payload_hash: await hash(originalJSON)});
    const undo = f.command({id: 'legacy-undo', baseRevision: 1, predecessorId: original.id, kind: 'undo', marks: original.marks.slice(0, 2)}), undoJSON = JSON.stringify(operation.parse(undo));
    const later = await f.createRound('round-2', f.alternate), prepared = await f.prepare(later.id);
    const next = f.forGrant(prepared, {marks: [{id: 'next-1', symbol: 'H'}, {id: 'next-2', symbol: '0'}]});
    expect(await receive(f.env, f.keeper, next)).toMatchObject({status: 'received', revision: 1});
    const beforeRetry = f.counts();
    expect(await receive(f.env, f.keeper, original)).toMatchObject({status: 'duplicate', revision: 1});
    expect(await receive(f.env, f.keeper, original)).toMatchObject({status: 'duplicate', revision: 1});
    expect(f.row(original.id)).toEqual(stored); expect(f.counts()).toEqual(beforeRetry);
    expect(await receive(f.env, f.keeper, undo)).toMatchObject({status: 'received', revision: 2});
    expect(f.row(undo.id)).toMatchObject({body: undoJSON, payload_hash: await hash(undoJSON)});
    expect(JSON.parse(String(f.row(undo.id)!.body))).toMatchObject({predecessorId: original.id, baseRevision: 1, kind: 'undo'});
    expect(JSON.parse(String(f.row(undo.id)!.body))).not.toHaveProperty('roundId');
    const scores = await list<ScoreEnd>(f.db, 1, 'scores'); expect(scores).toHaveLength(2);
    expect((await get<ScoreEnd>(f.db, 1, 'scores', scoreKey(f.entry.id, f.keeper.id, 1)))!.body).toMatchObject({revision: 2, lastOperationId: undo.id, marks: undo.marks});
    expect((await get<ScoreEnd>(f.db, 1, 'scores', scoreRecordKey(next)))!.body).toMatchObject({revision: 1, roundId: later.id, lastOperationId: next.id});
    expect(entryResult(f.entry, scores, f.preset, 'single')).toMatchObject({total: 19, status: 'partial'});
    expect(entryResult(f.entry, scores, f.alternate, 'single', later.id)).toMatchObject({total: 5, status: 'valid'});
    expect(f.audits('score-undo')).toHaveLength(1);
    expect(f.audits('score-marks')).toHaveLength(2);
  });
  it('rejects a wrong round, declaration or mark format without borrowing another round grant', async () => {
    const f = await fixture(), round = await f.createRound('round-2', f.alternate), prepared = await f.prepare(round.id);
    const wrongRound = f.command({id: 'wrong-round', roundId: round.id}), wrongDeclaration = f.forGrant(prepared, {id: 'wrong-declaration', policyDeclarationId: 'invented'}), wrongRules = f.forGrant(prepared, {id: 'wrong-rules'});
    for (const command of [wrongRound, wrongDeclaration, wrongRules]) {
      expect(await receive(f.env, f.keeper, command)).toMatchObject({operationId: command.id, status: 'rejected'});
      expect(f.row(command.id)).toMatchObject({status: 'rejected', actor_id: f.keeper.id});
    }
    expect(await list(f.db, 1, 'scores')).toEqual([]); expect(f.audits('score-quarantined')).toHaveLength(3);
    const valid = f.forGrant(prepared, {id: 'right-rules', marks: [{id: 'one', symbol: 'H'}, {id: 'two', symbol: '0'}]});
    expect(await receive(f.env, f.keeper, valid)).toMatchObject({status: 'received'});
  });
  it('returns one retained rejection receipt to concurrent retries of the same wrong-round command', async () => {
    const f = await fixture(), round = await f.createRound(), wrong = f.command({id: 'concurrent-wrong-round', roundId: round.id});
    let entered!: () => void, resume!: () => void;
    const paused = new Promise<void>(resolve => {entered = resolve;}), released = new Promise<void>(resolve => {resume = resolve;});
    f.beforeNextCommit(async () => {entered(); await released;});
    const delayed = receive(f.env, f.keeper, wrong); await paused;
    const received = await receive(f.env, f.keeper, wrong); resume();
    expect(await delayed).toEqual(received); expect(received.status).toBe('rejected');
    expect(f.audits('score-quarantined')).toHaveLength(1);
    expect(await list(f.db, 1, 'scores')).toEqual([]);
  });
  it.each(['stored','original'])('blocks a score when its event closes after reading the %s round and before commit', async kind => {
    const f = await fixture();
    const command = kind==='stored' ? f.forGrant(await f.prepare((await f.createRound()).id)) : f.command();
    // Event and stored round are read in one query. Close the event after
    // that snapshot and require the write guard to detect it.
    f.beforeNextCommit(async () => {await f.updateEvent({status: 'closed'});});
    const result = await receive(f.env, f.keeper, command);
    expect(result).toMatchObject({status:'blocked',retry:'concurrent-change'});
    expect(f.row(command.id)).toBeUndefined();
    expect(await receive(f.env,f.keeper,command)).toMatchObject({status:'rejected'});
    expect(await list(f.db, 1, 'scores')).toEqual([]); expect(f.audits('score-marks')).toHaveLength(0);
  });
  it('permits a paper page to belong to different keeper slots in separate rounds', async () => {
    const f = await fixture(), round = await f.createRound('paper-round', f.preset, 'double'), prepared = await f.prepare(round.id, f.partner, 'B');
    const grant = await get<Grant>(f.db, 1, 'grants', prepared.id);
    const paper: Evidence = {id: 'first-round-page', name: 'Multi-round scorecard', mimeType: 'application/pdf', bytes: 1000, hash: 'same-original-page-hash', eventId: f.event.id, entryId: f.entry.id, slot: 'A', kind: 'scorecard', pageCount: 1, pages: [{page: 1, status: 'bound', entryId: f.entry.id}], createdAt: '2026-11-21T12:00:00.000Z', expiresAt: null, hold: false, keep: false, jobStatus: 'complete', actorId: f.admin.id};
    const later: Evidence = {...paper, id: 'second-round-page', roundId: round.id, slot: 'B'};
    expect(await commit(f.db, await site(f.db), f.admin, [{collection: 'grants', id: prepared.id, before: grant, body: {...grant!.body, mode: 'paper'}}, {collection: 'evidence', id: paper.id, before: null, body: paper}, {collection: 'evidence', id: later.id, before: null, body: later}])).toBe(true);
    const command = f.forGrant(prepared, {source: 'paper', evidenceId: later.id, evidencePage: 1});
    expect(await receive(f.env, f.partner, command)).toMatchObject({status: 'received', revision: 1});
    expect((await get<ScoreEnd>(f.db, 1, 'scores', scoreRecordKey(command)))!.body).toMatchObject({roundId: round.id, evidenceId: later.id, evidencePage: 1});
  });
  it('keeps prepared round defaults pinned when future event defaults change', async () => {
    const f = await fixture(); await f.createRound();
    const initial = await loadRound(f.db, await site(f.db), {eventId: f.event.id});
    await f.updateEvent({presetId: f.alternate.id, presetVersion: f.alternate.version, recordPolicy: 'double'});
    const pinned = await loadRound(f.db, await site(f.db), {eventId: f.event.id});
    expect(pinned!.round).toEqual(initial!.round); expect(pinned!.round.legacyCaptureAmbiguous).not.toBe(true);
    expect(await receive(f.env, f.keeper, f.command())).toMatchObject({status: 'received', revision: 1});
    const scores = await list<ScoreEnd>(f.db, 1, 'scores');
    expect(entryResult(f.entry, scores, f.preset, roundPolicy(pinned!.round))).toMatchObject({total: 27, status: 'valid'});
  });
  it('quarantines ambiguous legacy work and retains its original payload for an official', async () => {
    const f = await fixture(), command = f.command();
    await f.updateEvent({recordPolicy: 'double'}); await f.updateEvent({recordPolicy: 'single'});
    const context = await loadRound(f.db, await site(f.db), {eventId: f.event.id});
    expect(context!.round).toMatchObject({legacyCaptureAmbiguous: true}); expect(context!.round.sealedAt).toBeTruthy();
    const result = await receive(f.env, f.keeper, command);
    expect(result).toMatchObject({status: 'rejected'}); expect(result.reason).toMatch(/ambiguous/i);
    const encoded = JSON.stringify(operation.parse(command));
    expect(f.row(command.id)).toMatchObject({body: encoded, payload_hash: await hash(encoded), status: 'rejected'});
    expect(await list(f.db, 1, 'scores')).toEqual([]);
    expect(f.audits('score-quarantined')).toHaveLength(1);
    const audit = f.audits('score-quarantined')[0]; expect(audit).toMatchObject({actor_id: f.keeper.id, entry_id: f.entry.id}); expect(JSON.parse(String(audit.after_json))).toEqual(command);
    expect(await receive(f.env, f.keeper, command)).toEqual(result); expect(f.audits('score-quarantined')).toHaveLength(1);
  });
  it('does not mistake a check-in-only historical grant for prepared scoring authority', async () => {
    const f = await fixture({legacyGrant: false});
    expect(await commit(f.db, await site(f.db), f.admin, [{collection: 'grants', id: 'check-only', before: null, body: {...f.grant, id: 'check-only', actions: ['check-in']}}])).toBe(true);
    await f.updateEvent({recordPolicy: 'double'});
    const context = await loadRound(f.db, await site(f.db), {eventId: f.event.id});
    expect(context!.round.legacyCaptureAmbiguous).toBeUndefined(); expect(context!.round.sealedAt).toBeUndefined();
  });
});

describe('reasoned round policy history and atomic sealing', () => {
  it('opens a draft already sealed by classification when a capture grant is prepared, without changing pinned rules', async () => {
    const f=await fixture({legacyGrant:false}),round=await f.createRound('classification-prepared');
    const before=await get<Round>(f.db,1,'rounds',round.id),sealed={...before!.body,sealedAt:'2026-11-21T09:00:00.000Z',classificationPolicy:{id:'fixed-scheme',version:1}};
    expect(await commit(f.db,await site(f.db),f.admin,[{collection:'rounds',id:round.id,before,body:sealed}])).toBe(true);
    const grant=await f.prepare(round.id),current=(await get<Round>(f.db,1,'rounds',round.id))!.body;
    expect(current).toEqual({...sealed,status:'open'});
    expect(await receive(f.env,f.keeper,f.forGrant(grant))).toMatchObject({status:'received',revision:1});
  });

  it('reserves each event ID for that event’s legacy round before materialization', async () => {
    const f = await fixture(), second: Event = {...f.event, id: 'second-event'};
    expect(await commit(f.db, await site(f.db), f.admin, [{collection: 'events', id: second.id, before: null, body: second}])).toBe(true);
    const before = f.counts();
    await expect(f.createRound(second.id)).rejects.toMatchObject({status: 400});
    expect(f.counts()).toEqual(before);
    expect((await loadRound(f.db, await site(f.db), {eventId: second.id}))!.round.eventId).toBe(second.id);
  });
  it('records draft overrides and keeps published declarations immutable across ordinary edits', async () => {
    const f = await fixture(), created = await f.createRound(), before = f.counts();
    await expect(changeRound(f.env, f.admin, created.id, 'policy', {expectedVersion: 1, policy: 'double'})).rejects.toMatchObject({status: 400});
    await expect(saveRound(f.env, f.admin, {id: created.id, eventId: f.event.id, name: 'Changed', presetId: f.preset.id, presetVersion: f.preset.version, recordPolicy: 'double', expectedVersion: 1})).rejects.toMatchObject({status: 400});
    expect(f.counts()).toEqual(before);
    const override = (await changeRound(f.env, f.admin, created.id, 'policy', {expectedVersion: 1, policy: 'double', reason: 'Two independent records for this round.'})).round;
    expect(override).toMatchObject({status: 'draft', _version: 2}); expect(override.sealedAt).toBeUndefined();
    expect(override.policyDeclarations).toHaveLength(2); expect(override.policyDeclarations[0]).toEqual(created.policyDeclarations[0]);
    expect(override.policyDeclarations[1]).toMatchObject({kind: 'override', policy: 'double', actorId: f.admin.id, scope: 'whole-round', reason: 'Two independent records for this round.'});
    const audit = f.audits('round-policy-override')[0]; expect(audit).toMatchObject({actor_id: f.admin.id, reason: 'Two independent records for this round.'});
    expect(JSON.parse(String(audit.before_json))).toMatchObject({policyDeclarations: created.policyDeclarations});
    expect(JSON.parse(String(audit.after_json))).toMatchObject({policyDeclarations: override.policyDeclarations});
    await changeRound(f.env, f.admin, created.id, 'open', {expectedVersion: 2});
    await expect(saveRound(f.env, f.admin, {id: created.id, eventId: f.event.id, name: 'Reinterpreted format', presetId: f.alternate.id, presetVersion: f.alternate.version, recordPolicy: 'double', expectedVersion: 3})).rejects.toMatchObject({status: 409});
    expect((await get<Round>(f.db, 1, 'rounds', created.id))!.body.presetId).toBe(f.preset.id);
  });
  it('allows exactly one winner when opening races a draft policy override', async () => {
    const f = await fixture(), round = await f.createRound();
    const results = await Promise.allSettled([
      changeRound(f.env, f.admin, round.id, 'open', {expectedVersion: 1}),
      changeRound(f.env, f.admin, round.id, 'policy', {expectedVersion: 1, policy: 'double', reason: 'Competing pre-start choice.'}),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({status: 409});
    const saved = await get<Round>(f.db, 1, 'rounds', round.id); expect(saved!.version).toBe(2);
    expect(f.audits('round-open').length + f.audits('round-policy-override').length).toBe(1);
    if (saved!.body.status === 'open') {expect(saved!.body.sealedAt).toBeTruthy(); expect(roundPolicy(saved!.body)).toBe('single');}
    else {expect(saved!.body.status).toBe('draft'); expect(saved!.body.sealedAt).toBeUndefined(); expect(roundPolicy(saved!.body)).toBe('double');}
  });
  it('seals the original declaration atomically when preparation wins a draft override race', async () => {
    const f = await fixture(), round = await f.createRound(); let prepared!: Grant;
    f.beforeNextCommit(async () => {prepared = await f.prepare(round.id);});
    await expect(changeRound(f.env, f.admin, round.id, 'policy', {expectedVersion: 1, policy: 'double', reason: 'Too late for a draft override.'})).rejects.toMatchObject({status: 409});
    const pinned = await get<Round>(f.db, 1, 'rounds', round.id); expect(pinned!.body).toMatchObject({status: 'open', policyDeclarations: round.policyDeclarations}); expect(pinned!.body.sealedAt).toBeTruthy();
    expect(prepared.policyDeclarationId).toBe(round.policyDeclarations[0].id); expect(f.audits('round-policy-override')).toHaveLength(0);
    expect(await receive(f.env, f.keeper, f.forGrant(prepared))).toMatchObject({status: 'received', revision: 1});
  });
  it('requires real independent evidence after an upgrade and retains disagreement after a downgrade', async () => {
    const f = await fixture(), round = await f.createRound(), preparedA = await f.prepare(round.id), a = f.forGrant(preparedA);
    expect(await receive(f.env, f.keeper, a)).toMatchObject({status: 'received'});
    let current = await get<Round>(f.db, 1, 'rounds', round.id);
    const upgraded = (await changeRound(f.env, f.admin, round.id, 'policy', {expectedVersion: current!.version, policy: 'double', reason: 'Require a real independent second record.'})).round;
    expect(upgraded.policyDeclarations.at(-1)).toMatchObject({kind: 'ruling', policy: 'double', reason: 'Require a real independent second record.'});
    expect(entryResult(f.entry, await list<ScoreEnd>(f.db, 1, 'scores'), f.preset, 'double', round.id).status).toBe('awaiting');
    const preparedB = await f.prepare(round.id, f.partner, 'B'), b = f.forGrant(preparedB, {marks: a.marks.map((mark, i) => ({...mark, symbol: i === 0 ? '9' : mark.symbol}))});
    expect(await receive(f.env, f.partner, b)).toMatchObject({status: 'received'});
    expect(entryResult(f.entry, await list<ScoreEnd>(f.db, 1, 'scores'), f.preset, 'double', round.id).status).toBe('disputed');
    const before = [f.row(a.id), f.row(b.id)]; current = await get<Round>(f.db, 1, 'rounds', round.id);
    const downgraded = (await changeRound(f.env, f.admin, round.id, 'policy', {expectedVersion: current!.version, policy: 'single', reason: 'Use the single-record policy; preserve the discrepancy.'})).round;
    expect(downgraded.policyDeclarations).toHaveLength(3); expect(downgraded.policyDeclarations.slice(0, 2)).toEqual(upgraded.policyDeclarations);
    expect([f.row(a.id), f.row(b.id)]).toEqual(before);
    expect(entryResult(f.entry, await list<ScoreEnd>(f.db, 1, 'scores'), f.preset, 'single', round.id).status).toBe('disputed');
    const late = f.forGrant(preparedB, {id: 'late-original-declaration', baseRevision: 1, predecessorId: b.id, marks: b.marks, clientAt: '2099-01-01T00:00:00.000Z'});
    expect(await receive(f.env, f.partner, late)).toMatchObject({status: 'received', revision: 2});
    expect(JSON.parse(String(f.row(late.id)!.body)).policyDeclarationId).toBe(preparedB.policyDeclarationId);
    expect(f.audits('round-policy-ruling')).toHaveLength(2);
    expect(f.audits('round-policy-ruling').every(audit => audit.actor_id === f.admin.id && !!audit.reason)).toBe(true);
  });
  it('retries an unchanged command against its pinned declaration when a ruling races receipt', async () => {
    const f = await fixture(), round = await f.createRound(), prepared = await f.prepare(round.id), command = f.forGrant(prepared), encoded = JSON.stringify(operation.parse(command));
    f.beforeNextCommit(async () => {
      const current = await get<Round>(f.db, 1, 'rounds', round.id);
      await changeRound(f.env, f.admin, round.id, 'policy', {expectedVersion: current!.version, policy: 'double', reason: 'Ruling concurrent with offline delivery.'});
    });
    expect(await receive(f.env, f.keeper, command)).toMatchObject({status: 'blocked'});
    expect(f.row(command.id)).toBeUndefined(); expect(await list(f.db, 1, 'scores')).toEqual([]); expect(f.audits('score-marks')).toHaveLength(0);
    expect(await receive(f.env, f.keeper, command)).toMatchObject({status: 'received', revision: 1});
    expect(f.row(command.id)).toMatchObject({body: encoded, payload_hash: await hash(encoded)});
    expect(entryResult(f.entry, await list<ScoreEnd>(f.db, 1, 'scores'), f.preset, 'double', round.id).status).toBe('awaiting');
  });
  it('requires an explicit reason to reopen a closed round without rewriting its declarations or snapshot', async () => {
    const f = await fixture(), round = await f.createRound(), prepared = await f.prepare(round.id); await receive(f.env, f.keeper, f.forGrant(prepared));
    const current = await get<Round>(f.db, 1, 'rounds', round.id), event = await get<Event>(f.db, 1, 'events', f.event.id), publication = {at: '2026-11-21T12:00:00.000Z', actorId: f.admin.id, revision: 3, snapshotId: 'reopen-snapshot'};
    expect(await commit(f.db, await site(f.db), f.admin, [{collection: 'rounds', id: round.id, before: current, body: {...current!.body, status: 'closed', publication}}, {collection: 'events', id: f.event.id, before: event, body: {...event!.body, status: 'published', publication}}, {collection: 'publications', id: publication.snapshotId, before: null, body: {id: publication.snapshotId, roundId: round.id, total: 27}}])).toBe(true);
    const expectedVersion = current!.version + 1, before = f.counts();
    for (const reason of [undefined, '', '   ', 'x'.repeat(2001)]) await expect(changeRound(f.env, f.admin, round.id, 'open', {expectedVersion, ...(reason === undefined ? {} : {reason})})).rejects.toMatchObject({status: 400});
    await expect(changeRound(f.env, f.keeper, round.id, 'open', {expectedVersion, reason: 'Unauthorized attempt.'})).rejects.toMatchObject({status: 403});
    expect(f.counts()).toEqual(before);
    const reopened = (await changeRound(f.env, f.admin, round.id, 'open', {expectedVersion, reason: 'Receive the retained original copy before republishing.'})).round;
    expect(reopened).toMatchObject({status: 'open', sealedAt: current!.body.sealedAt, policyDeclarations: current!.body.policyDeclarations}); expect(reopened.publication).toBeUndefined();
    const revisedEvent = (await get<Event>(f.db, 1, 'events', f.event.id))!.body;
    expect(revisedEvent.status).toBe('review'); expect(revisedEvent.publication).toBeUndefined();
    expect((await get(f.db, 1, 'publications', publication.snapshotId))!.body).toMatchObject({total: 27});
    expect(f.audits('round-reopened')).toHaveLength(1); expect(f.audits('round-reopened')[0]).toMatchObject({actor_id: f.admin.id, reason: 'Receive the retained original copy before republishing.'});
    await expect(changeRound(f.env, f.admin, round.id, 'open', {expectedVersion, reason: 'Stale retry.'})).rejects.toMatchObject({status: 409});
  });
  it('reopens a published round for a reasoned ruling without deleting its publication evidence', async () => {
    const f = await fixture(), round = await f.createRound(), prepared = await f.prepare(round.id); await receive(f.env, f.keeper, f.forGrant(prepared));
    const current = await get<Round>(f.db, 1, 'rounds', round.id), event = await get<Event>(f.db, 1, 'events', f.event.id), publication = {at: '2026-11-21T12:00:00.000Z', actorId: f.admin.id, revision: 3, snapshotId: 'published-snapshot'};
    expect(await commit(f.db, await site(f.db), f.admin, [{collection: 'rounds', id: round.id, before: current, body: {...current!.body, status: 'closed', publication}}, {collection: 'events', id: f.event.id, before: event, body: {...event!.body, status: 'published', publication: {at: publication.at, actorId: publication.actorId, revision: publication.revision}}}, {collection: 'publications', id: publication.snapshotId, before: null, body: {id: publication.snapshotId, eventId: f.event.id, roundId: round.id, total: 27}}])).toBe(true);
    const revised = (await changeRound(f.env, f.admin, round.id, 'policy', {expectedVersion: current!.version + 1, policy: 'double', reason: 'Review an independent copy before republishing.'})).round;
    expect(revised.status).toBe('open'); expect(revised.publication).toBeUndefined();
    const revisedEvent = (await get<Event>(f.db, 1, 'events', f.event.id))!.body;
    expect(revisedEvent.status).toBe('review'); expect(revisedEvent.publication).toBeUndefined();
    expect((await get(f.db, 1, 'publications', publication.snapshotId))!.body).toMatchObject({total: 27});
    expect(JSON.parse(String(f.audits('round-policy-ruling')[0].before_json))).toMatchObject({publication});
  });
  it('gives a retried round save its original receipt once, and none for other values, accounts or roles', async () => {
    const f = await fixture(), values = {id: 'round-retry', eventId: f.event.id, name: 'Afternoon', presetId: f.preset.id, presetVersion: f.preset.version, recordPolicy: 'single'};
    const created = await saveRound(f.env, f.admin, {...values, expectedVersion: 0}), renamed = await saveRound(f.env, f.admin, {...values, name: 'Evening', expectedVersion: 1});
    const ruled = await changeRound(f.env, f.admin, values.id, 'policy', {expectedVersion: 2, policy: 'double', reason: 'Two keepers today.'}), before = f.counts();
    expect(await saveRound(f.env, f.admin, {...values, expectedVersion: 0})).toEqual(created); expect(await saveRound(f.env, f.admin, {...values, name: 'Evening', expectedVersion: 1})).toEqual(renamed);
    expect(await changeRound(f.env, f.admin, values.id, 'policy', {expectedVersion: 2, policy: 'double', reason: 'Two keepers today.'})).toEqual(ruled);
    for (const refused of [saveRound(f.env, f.admin, {...values, name: 'Other', expectedVersion: 0}), changeRound(f.env, f.admin, values.id, 'policy', {expectedVersion: 2, policy: 'double', reason: 'Another reason.'}), saveRound(f.env, {...f.admin, id: 'another-owner'}, {...values, expectedVersion: 0})]) await expect(refused).rejects.toMatchObject({status: 409});
    await expect(saveRound(f.env, f.keeper, {...values, expectedVersion: 0})).rejects.toMatchObject({status: 403}); expect(f.counts()).toEqual(before);
  });
  it('gives a retried reopening its original receipt only for the same reason', async () => {
    const f = await fixture(), round = await f.createRound(); await changeRound(f.env, f.admin, round.id, 'open', {expectedVersion: 1}); await changeRound(f.env, f.admin, round.id, 'close', {expectedVersion: 2});
    const command = {expectedVersion: 3, reason: 'One card was missing.'}, reopened = await changeRound(f.env, f.admin, round.id, 'open', command), before = f.counts();
    expect(await changeRound(f.env, f.admin, round.id, 'open', command)).toEqual(reopened);
    await expect(changeRound(f.env, f.admin, round.id, 'open', {...command, reason: 'Another reason.'})).rejects.toMatchObject({status: 409}); expect(f.counts()).toEqual(before);
  });
});
