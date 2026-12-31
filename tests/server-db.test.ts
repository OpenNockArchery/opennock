import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { commit, get, site, type Change } from '../src/server/db';
import type { User } from '../src/domain/types';
import { createSampleData } from '../src/domain/seed';
import { aggregateKey } from '../src/server/validation';

// Execute the production statements against SQLite with D1's atomic batch contract.
const databases: DatabaseSync[] = [];
function fixture() {
  const sql = new DatabaseSync(':memory:');
  databases.push(sql);
  sql.exec(readFileSync(new URL('../migrations/0001_initial.sql', import.meta.url), 'utf8'));
  const actor: User = { id: 'admin', email: 'admin@example.test', name: 'Synthetic admin', roles: ['admin'] };
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(actor.id, JSON.stringify(actor.roles));
  sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(actor.id, actor.name, actor.email, 0, 0);
  sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run('synthetic-session', Date.now() + 60_000, 'synthetic-token', 0, 0, actor.id);
  Object.defineProperty(actor, 'sessionId', { value: 'synthetic-session' });
  class Statement {
    constructor(readonly query: string, readonly values: SQLInputValue[] = []) {}
    bind(...values: SQLInputValue[]) {
      if (values.length > 100) throw new Error('D1 permits at most 100 bound parameters per query.');
      return new Statement(this.query, values);
    }
    async first() { return sql.prepare(this.query).get(...this.values) ?? null; }
  }
  const db = {
    prepare(query: string) { return new Statement(query); },
    async batch(statements: Statement[]) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(statement => ({ meta: { changes: Number(sql.prepare(statement.query).run(...statement.values).changes) } }));
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return { sql, db, actor };
}
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

describe('site revision guard', () => {
  it('rejects a publication after another score commit, without any publication effects', async () => {
    const { sql, db, actor } = fixture(), reviewed = await site(db);
    const publication: Change = { collection: 'publications', id: 'publication', before: null, body: { sourceRevision: reviewed.revision } };
    expect(await commit(db, reviewed, actor, [{ collection: 'scores', id: 'new-score', before: null, body: { total: 27 } }])).toBe(true);
    const revisionAfterScore = (await site(db)).revision;
    const counts = () => ['mutations', 'journal', 'audit', 'aggregates'].map(table => sql.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count);
    const beforeCounts = counts();
    expect(await commit(db, reviewed, actor, [publication], { kind: 'results-published' }, [], undefined, reviewed.revision)).toBe(false);
    expect(await get(db, reviewed.generation, 'publications', publication.id)).toBeNull();
    expect(counts()).toEqual(beforeCounts);
    expect((await site(db)).revision).toBe(revisionAfterScore);
  });

  it('accepts a matching revision of zero and advances it with the committed journal', async () => {
    const { db, actor } = fixture(), reviewed = await site(db);
    expect(reviewed.revision).toBe(0);
    expect(await commit(db, reviewed, actor, [{ collection: 'publications', id: 'publication', before: null, body: { sourceRevision: 0 } }], { kind: 'results-published' }, [], undefined, 0)).toBe(true);
    expect((await get(db, reviewed.generation, 'publications', 'publication'))?.body).toEqual({ sourceRevision: 0 });
    expect((await site(db)).revision).toBeGreaterThan(0);
  });

  it('retains ordinary aggregate-level commits when no whole-site revision is required', async () => {
    const { db, actor } = fixture(), reviewed = await site(db);
    expect(await commit(db, reviewed, actor, [{ collection: 'scores', id: 'first', before: null, body: { total: 27 } }])).toBe(true);
    expect(await commit(db, reviewed, actor, [{ collection: 'scores', id: 'independent', before: null, body: { total: 28 } }])).toBe(true);
    expect((await get(db, reviewed.generation, 'scores', 'independent'))?.body).toEqual({ total: 28 });
  });
});

describe('bulk atomic guards', () => {
  const sampleChanges = (): Change[] => Object.entries(createSampleData('synthetic-site')).flatMap(([collection, items]) => items.map(body => ({ collection, id: aggregateKey(collection, body), before: null, body })));

  it('commits the full authenticated sample within D1 parameter limits', async () => {
    const { sql, db, actor } = fixture(), state = await site(db), changes = sampleChanges();
    expect(changes).toHaveLength(23);
    expect(await commit(db, state, actor, changes, { kind: 'sample-data-created' })).toBe(true);
    expect(sql.prepare('SELECT COUNT(*) AS count FROM aggregates').get()!.count).toBe(23);
  });

  it('rejects the entire bulk write when one expected version or required guard is stale', async () => {
    const { sql, db, actor } = fixture(), state = await site(db), changes = sampleChanges();
    const existing = changes[0];
    expect(await commit(db, state, actor, [existing])).toBe(true);
    expect(await commit(db, state, actor, changes)).toBe(false);
    expect(await commit(db, state, actor, changes.slice(1), undefined, [{ collection: existing.collection, id: existing.id, version: 2 }])).toBe(false);
    expect(sql.prepare('SELECT COUNT(*) AS count FROM aggregates').get()!.count).toBe(1);
    expect(await commit(db, state, actor, changes.slice(1), undefined, [{ collection: existing.collection, id: existing.id, version: 1 }])).toBe(true);
    expect(sql.prepare('SELECT COUNT(*) AS count FROM aggregates').get()!.count).toBe(23);
  });
});
