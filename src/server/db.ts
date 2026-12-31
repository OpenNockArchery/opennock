import {HTTPException} from 'hono/http-exception';
import type { Evidence, User } from '../domain/types';

export interface Env {
  DB: D1Database; EVIDENCE: R2Bucket; ASSETS?: Fetcher;
  ENVIRONMENT?: string; APP_ENV?: string; APP_ORIGIN?: string; BETTER_AUTH_SECRET: string; BUILD_ID?: string;
  WORKSPACE_MANIFEST?: string; WORKSPACE_SITE_ID?: string;
  IDENTITY_ORIGIN?: string; IDENTITY_DB?: D1Database; IDENTITY_SECRET?: string; IDENTITY_MAILER?: Fetcher; LOCAL_MAILBOX_URL?: string;
  HOSTED_MAX_OWNED_WORKSPACES?: string;
  HOSTED_ISSUER?: string; HOSTED_CLIENT_ID?: string; HOSTED_CLIENT_SECRET?: string;
  HOSTED_WORKSPACE_ID?: string; HOSTED_WORKSPACE_NAME?: string;
  DEMO_MODE?: string;
}
export interface Site { id: number; site_id: string; generation: number; revision: number; initialized: number; setup_claim: string | null; last_export_at: string | null; last_restore_at: string | null }
export interface Aggregate<T = Record<string, unknown>> { generation: number; collection: string; id: string; version: number; body: T; deleted: number }
export interface Change { collection: string; id: string; before: Aggregate<unknown> | null; body: unknown; deleted?: boolean }
export interface Guard { collection: string; id: string; version: number }
/** Pair with version guards for every observed row to detect inserted/deleted
 * visit history without serializing unrelated score records. */
export interface LaneVisitSetGuard { eventId: string; roundId: string; entryId: string; count: number }
/** Trusted server-generated SQL predicates only; never populate from request fields. */
export interface AuthorizationGuard { conditions: readonly string[]; values: readonly (string | number)[] }
export interface AuditInput { kind: string; entryId?: string; before?: unknown; after?: unknown; reason?: string }

/** Something was saved between the parts of one read. Reading again gives a whole answer. */
export class ReadChanged extends HTTPException {constructor(message:string){super(503,{message});}}
export const id = () => crypto.randomUUID();
export const now = () => new Date().toISOString();
export async function hash(value: string | ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', typeof value === 'string' ? new TextEncoder().encode(value) : value);
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}
export async function site(db: D1Database): Promise<Site> {
  const result = await db.prepare('SELECT * FROM site WHERE id=1').first<Site>();
  if (!result) throw new Error('Database migrations are required.');
  return result;
}
/** SQL that holds while site `s` is still at a revision, or only arrows were entered since. An arrow
 * changes one score, so records read without scores are still right. It can change which scores one
 * of that entry's keepers may see, so only a page load that ends with stillCurrent may let arrows
 * land. Bind siteValues(revision). Without `arrows`, the site must be exactly at the revision. */
export const onlyArrowsSince=`(s.revision=? OR s.revision>? AND s.revision=(SELECT MAX(seq) FROM journal) AND NOT EXISTS(
  SELECT 1 FROM journal j WHERE j.seq>? AND (j.generation<>s.generation OR j.collection NOT IN ('scores','_commits') OR NOT EXISTS(
    SELECT 1 FROM journal c WHERE c.generation=j.generation AND c.collection='_commits' AND c.entity_id=j.mutation_id AND json_extract(c.body,'$.kind')='score-marks'))))`;
export const siteValues=(revision:number,arrows=false)=>[revision,arrows?revision:Number.MAX_SAFE_INTEGER,revision];
/** Whether what a person was shown at this revision is still right, apart from newer arrows. With two
 * keepers, each sees the other's end only while both are complete, so name every entry this person
 * scores. An arrow for one of those makes the read out of date, even their own. */
export async function stillCurrent(db:D1Database,read:{siteId:string;generation:number;revision:number},scoredEntries:readonly string[]):Promise<boolean>{
  return !!await db.prepare(`SELECT 1 AS ok FROM site s WHERE s.id=1 AND s.site_id=? AND s.generation=? AND ${onlyArrowsSince}
    AND NOT EXISTS(SELECT 1 FROM journal j WHERE j.seq>? AND j.collection='scores'
      AND json_extract(j.body,'$.entryId') IN (SELECT value FROM json_each(?)))`)
    .bind(read.siteId,read.generation,...siteValues(read.revision,true),read.revision,JSON.stringify(scoredEntries)).first();
}
export async function get<T>(db: D1Database, generation: number, collection: string, key: string): Promise<Aggregate<T> | null> {
  const row = await db.prepare('SELECT * FROM aggregates WHERE generation=? AND collection=? AND id=? AND deleted=0').bind(generation, collection, key).first<Omit<Aggregate<T>, 'body'> & {body: string}>();
  return row ? {...row, body: JSON.parse(row.body) as T} : null;
}
export async function list<T>(db: D1Database, generation: number, collection: string): Promise<T[]> {
  const rows = await db.prepare('SELECT body,version FROM aggregates WHERE generation=? AND collection=? AND deleted=0 ORDER BY id').bind(generation, collection).all<{body: string; version: number}>();
  return rows.results.map(row => ({...JSON.parse(row.body), _version: row.version}) as T);
}

/** All guards and all effects share one D1 transaction. A zero-row CAS creates no mutation marker. */
export async function commit(db: D1Database, state: Site, actor: User, changes: Change[], audit?: AuditInput,
  guards: Guard[] = [], extra: ((marker: string) => D1PreparedStatement[]) | undefined = undefined,
  expectedSiteRevision?: number, laneVisitSets: readonly LaneVisitSetGuard[] = [], authorization?: AuthorizationGuard): Promise<boolean> {
  return commitAsActor(db,state,actor,changes,audit,guards,extra,expectedSiteRevision,laneVisitSets,authorization,false);
}
/** Internal maintenance cannot be invoked as a user identity. It can only
 * append photo-expiry decisions; authorization is never skipped by commit(). */
export async function commitPhotoRetention(db:D1Database,state:Site,change:Change,audit:AuditInput):Promise<boolean>{
  const value=change.body as {kind?:string;deletion?:unknown};
  if(change.collection!=='evidence'||!change.before||value.kind!=='photo'||!value.deletion||!['photo-expiry-requested','photo-expired'].includes(audit.kind))throw Error('Invalid retention mutation.');
  return commitAsActor(db,state,{id:'system:photo-retention',name:'Photo retention',email:'',roles:[]},[change],audit,[],undefined,state.revision,[],undefined,true);
}
async function commitAsActor(db:D1Database,state:Site,actor:User,changes:Change[],audit:AuditInput|undefined,guards:Guard[],extra:((marker:string)=>D1PreparedStatement[])|undefined,expectedSiteRevision:number|undefined,laneVisitSets:readonly LaneVisitSetGuard[],authorization:AuthorizationGuard|undefined,system:boolean):Promise<boolean>{
  const marker = id(), at = now();
  // Stamp the sharing decision and its audit at the same instant as the durable change.
  if(audit?.kind==='card-copy-withdrawn'||audit?.kind==='paper-sharing-paused')for(const change of changes){
    if(change.collection!=='evidence')continue;
    const file=change.body as Evidence;
    const decision=audit.kind==='card-copy-withdrawn'?file.withdrawal:file.pauseSharing;
    if(decision)decision.at=at;
  }
  // Every round-closing path, including publication, receives the same server
  // timestamp as its journal mutation. A later reopen clears the current anchor.
  for(const change of changes)if(change.collection==='rounds'&&!change.deleted){
    const round=change.body as {status:string;closedAt?:string},before=change.before?.body as {status:string;closedAt?:string}|undefined;
    if(round.status==='closed'){
      if(before?.status!=='closed')round.closedAt=at;
      else if(before.closedAt)round.closedAt=before.closedAt;
      else delete round.closedAt; // Do not invent a close time for legacy data.
    }else delete round.closedAt;
  }
  const {conditions,values}=predicates(state,actor,changes,guards,laneVisitSets,authorization,expectedSiteRevision,system);
  const statements = [db.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE ${conditions.join(' AND ')}`).bind(marker, state.generation, actor.id, at, ...values)];
  for (const change of changes) {
    const body = JSON.stringify(change.body), obj = change.body as Record<string, unknown>;
    const version = (change.before?.version ?? 0) + 1;
    statements.push(db.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted)
      SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)
      ON CONFLICT(generation,collection,id) DO UPDATE SET version=excluded.version,event_id=excluded.event_id,
      entry_id=excluded.entry_id,keeper_id=excluded.keeper_id,body=excluded.body,deleted=excluded.deleted`)
      .bind(state.generation, change.collection, change.id, version, obj?.eventId ?? null, obj?.entryId ?? null, obj?.keeperId ?? null, body, change.deleted ? 1 : 0, marker));
    statements.push(db.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at)
      SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`)
      .bind(marker, state.generation, change.collection, change.id, version, body, change.deleted ? 1 : 0, at, marker));
  }
  if (audit) statements.push(db.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,entry_id,before_json,after_json,reason)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`)
    .bind(id(), marker, state.generation, audit.kind, actor.id, at, audit.entryId ?? null,
      audit.before === undefined ? null : JSON.stringify(audit.before), audit.after === undefined ? null : JSON.stringify(audit.after), audit.reason ?? null, marker));
  if (extra) statements.push(...extra(marker));
  statements.push(db.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at)
    SELECT ?,?,'_commits',?,1,?,0,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,state.generation,marker,JSON.stringify({actorId:actor.id,kind:audit?.kind??'mutation'}),at,marker));
  statements.push(db.prepare('UPDATE site SET revision=COALESCE((SELECT MAX(seq) FROM journal),revision) WHERE id=1 AND EXISTS(SELECT 1 FROM mutations WHERE id=?)').bind(marker));
  const results = await db.batch(statements);
  if(results.length!==statements.length||results.some(result=>(result as {success?:boolean}).success===false))throw new Error('The transaction response could not be confirmed.');
  return (results[0].meta.changes ?? 0) === 1;
}

/** A reply can be lost after its change commits. Find the change this account made
 * with the same kind of command from the same version, so a retry gets its receipt. */
export async function earlierSave<T>(db:D1Database,state:Site,actor:User,kind:string,change:{collection:string;id:string;expectedVersion:number},matches:(body:T,reason:string|null)=>boolean):Promise<(T&{_version:number})|null>{
  const row=await db.prepare(`SELECT saved.body,saved.version,made.body made,(SELECT reason FROM audit WHERE mutation_id=saved.mutation_id LIMIT 1) reason FROM journal saved JOIN journal made ON made.generation=saved.generation AND made.collection='_commits' AND made.entity_id=saved.mutation_id
    WHERE saved.generation=? AND saved.collection=? AND saved.entity_id=? AND saved.version=? AND saved.deleted=0`)
    .bind(state.generation,change.collection,change.id,change.expectedVersion+1).first<{body:string;version:number;made:string;reason:string|null}>();
  if(!row)return null;
  const made=JSON.parse(row.made) as {actorId:string;kind:string},body=JSON.parse(row.body) as T;
  return made.actorId===actor.id&&made.kind===kind&&matches(body,row.reason)?{...body,_version:row.version}:null;
}

export function versioned<T>(row: Aggregate<T>): T & { _version: number } { return {...row.body, _version: row.version}; }

// Both serial commits and independent score edits fence the same rows.
export function mutationConditions(state:Site,actor:User,changes:Change[],guards:Guard[],laneVisitSets:readonly LaneVisitSetGuard[],authorization:AuthorizationGuard){
  return predicates(state,actor,changes,guards,laneVisitSets,authorization,undefined,false);
}
function predicates(state:Site,actor:User,changes:Change[],guards:Guard[],laneVisitSets:readonly LaneVisitSetGuard[],authorization:AuthorizationGuard|undefined,expectedSiteRevision:number|undefined,system:boolean){
  const conditions = ['EXISTS(SELECT 1 FROM site WHERE id=1 AND generation=?)'];
  const values: (string | number)[] = [state.generation];
  if(!system){conditions.push('EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=?)');values.push(actor.id,JSON.stringify(actor.roles));}
  if (expectedSiteRevision !== undefined) {
    conditions.push('EXISTS(SELECT 1 FROM site WHERE id=1 AND revision=?)');
    values.push(expectedSiteRevision);
  }
  const sessionId = (actor as User & { sessionId?: string }).sessionId;
  if (sessionId) { conditions.push('EXISTS(SELECT 1 FROM "session" WHERE id=? AND userId=?)'); values.push(sessionId,actor.id); }
  if (changes.length) {
    // One JSON binding keeps bulk commits within D1's 100-parameter limit.
    conditions.push(`NOT EXISTS(SELECT 1 FROM json_each(?) AS expected
      WHERE COALESCE((SELECT version FROM aggregates WHERE generation=?
        AND collection=json_extract(expected.value,'$.collection')
        AND id=json_extract(expected.value,'$.id')),0)<>json_extract(expected.value,'$.version'))`);
    values.push(JSON.stringify(changes.map(change => ({ collection: change.collection, id: change.id, version: change.before?.version ?? 0 }))), state.generation);
  }
  if (guards.length) {
    conditions.push(`NOT EXISTS(SELECT 1 FROM json_each(?) AS expected
      WHERE NOT EXISTS(SELECT 1 FROM aggregates WHERE generation=?
        AND collection=json_extract(expected.value,'$.collection')
        AND id=json_extract(expected.value,'$.id')
        AND version=json_extract(expected.value,'$.version') AND deleted=0))`);
    values.push(JSON.stringify(guards), state.generation);
  }
  if (laneVisitSets.length) {
    if(laneVisitSets.some(scope=>!Number.isSafeInteger(scope.count)||scope.count<0))throw new Error('Invalid lane visit set guard.');
    // Match the indexed scope and body check used when receiving the score, including implicit rounds.
    conditions.push(`NOT EXISTS(SELECT 1 FROM json_each(?) AS expected
      WHERE (SELECT COUNT(*) FROM aggregates WHERE generation=? AND collection='laneVisits' AND deleted=0
        AND event_id=json_extract(expected.value,'$.eventId') AND entry_id=json_extract(expected.value,'$.entryId')
        AND COALESCE(json_extract(body,'$.roundId'),event_id) IN (json_extract(expected.value,'$.roundId'),json_extract(expected.value,'$.eventId'))
        AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=json_extract(expected.value,'$.roundId'))
        <>json_extract(expected.value,'$.count'))`);
    values.push(JSON.stringify(laneVisitSets),state.generation);
  }
  if (authorization) { conditions.push(...authorization.conditions.map(condition => `(${condition})`)); values.push(...authorization.values); }
  return {conditions,values};
}
