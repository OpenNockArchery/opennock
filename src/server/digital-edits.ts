import {advanceLiveFields,liveEditRead} from './live-standings';
import type {OrderRecord} from '../domain/shooting-order';
import {HTTPException} from 'hono/http-exception';
import {roundIdOf,scoreRecordKey,type Entry,type Event,type Grant,type LaneVisit,type OperationReceipt,
  type Preset,type Round,type ScoreEnd,type ScoreOperation,type User} from '../domain/types';
import {id,mutationConditions,now,site,type Aggregate,type AuthorizationGuard,type Env,type Guard,type Site} from './db';
import {sessionExpiry} from './event-access';
import {validateScoringAccess} from './self-scoring';
import {operation} from './validation';

type Visit=LaneVisit&{_version:number};
export interface EditInputs {
  grant:Aggregate<Grant>; event:Aggregate<Event>; stored:Aggregate<Round>; entry:Aggregate<Entry>;
  preset:Aggregate<Preset>; prior:Aggregate<ScoreEnd>|null; missingPredecessor:false; orderRecord?:Aggregate<OrderRecord>;
  visits:Visit[]; access:AuthorizationGuard;
}
export interface Edit {
  op:ScoreOperation; fingerprint:string; receipt:OperationReceipt; score:ScoreEnd;
  prior:Aggregate<ScoreEnd>|null; guards:Guard[];
}

const encodedSize=(value:string)=>new TextEncoder().encode(value).byteLength;
const parse=<T>(row:Aggregate<string>):Aggregate<T>=>({...row,body:JSON.parse(row.body) as T});

// A moved paper card can own the same slot under another keeper's key.
// In that case leave the whole batch to the serial transfer checks. Recheck
// inside the write transaction so a transfer during validation cannot race us.
const noPaper=`NOT EXISTS(SELECT 1 FROM json_each(?) requested CROSS JOIN aggregates s
  WHERE s.generation=? AND s.collection='scores' AND s.entry_id=requested.value
    AND s.deleted=0 AND json_extract(s.body,'$.source')='paper')`;

// Batch only verifiable chains in request order. The first command for each
// end must match a stored head or a prepared, previously empty digital end.
// No receipt, rejection or conflict is ever saved from a speculative read.
export async function editInputs(env:Env,user:User,inputs:unknown[]){
  if(inputs.length<2||inputs.length>40)return;
  const commands:ScoreOperation[]=[],roots:ScoreOperation[]=[],ids=new Set<string>();
  const last=new Map<string,ScoreOperation>();
  for(const input of inputs){
    const parsed=operation.safeParse(input);
    if(!parsed.success)return;
    const op=parsed.data,first=commands[0],key=scoreRecordKey(op),previous=last.get(key);
    if(op.kind!=='marks'||op.source!=='digital'||op.sortedImport||op.keeperId!==user.id||ids.has(op.id))return;
    if(first&&(op.siteId!==first.siteId||op.generation!==first.generation||op.eventId!==first.eventId||
       op.grantId!==first.grantId||roundIdOf(op)!==roundIdOf(first)))return;
    if(previous){
      if(op.predecessorId!==previous.id||op.baseRevision!==previous.baseRevision+1)return;
    }else{
      if(op.baseRevision>0&&!op.predecessorId)return;
      if(!op.baseRevision&&(op.predecessorId!==null||!op.roundId||!op.orderDeclaration))return;
      roots.push(op);
    }
    // SQLite's JSON string extraction is unsuitable for embedded NULs.
    if([key,op.id,op.entryId,op.predecessorId,op.eventId,op.keeperId,op.orderDeclaration?.recordId]
      .some(value=>value&&/[\x00\ud800-\udfff]/u.test(value)))return;
    commands.push(op);last.set(key,op);ids.add(op.id);
  }
  if(roots.some(op=>op.predecessorId&&ids.has(op.predecessorId))||encodedSize(JSON.stringify(commands))>128*1024)return;
  const state=await site(env.DB),first=commands[0],round=roundIdOf(first);
  if(first.generation!==state.generation||first.siteId!==state.site_id)return;

  // Bound all multi-row reads. Keys come only from this request. A skewed read
  // cannot authorize a write: the transaction fences each version and set.
  const entries=JSON.stringify([...new Set(commands.map(op=>op.entryId))]);
  const {results}=await env.DB.prepare(`SELECT * FROM aggregates WHERE generation=? AND collection='grants' AND id=? AND deleted=0
    UNION ALL SELECT * FROM aggregates WHERE generation=? AND collection='events' AND id=? AND deleted=0
    UNION ALL SELECT * FROM aggregates WHERE generation=? AND collection='rounds' AND id=? AND deleted=0
    UNION ALL SELECT * FROM aggregates WHERE generation=? AND collection='entries' AND deleted=0
      AND id IN (SELECT value FROM json_each(?)) AND length(CAST(body AS BLOB))<=16384`)
    .bind(state.generation,first.grantId,state.generation,first.eventId,state.generation,round,state.generation,entries)
    .all<Aggregate<string>>();
  const one=<T>(collection:string)=>{
    const row=results.find(item=>item.collection===collection);
    return row&&parse<T>(row);
  };
  const grant=one<Grant>('grants'),event=one<Event>('events'),stored=one<Round>('rounds');
  if(!grant||grant.body.userId!==user.id||grant.body.selfScoring||grant.body.mode==='paper'||
     !event||!stored?.body.sealedAt||stored.body.status!=='open'||stored.body.eventId!==event.id)return;
  const byEntry=new Map(results.filter(row=>row.collection==='entries').map(row=>[row.id,parse<Entry>(row)]));
  if(commands.some(op=>!grant.body.entryIds.includes(op.entryId)||byEntry.get(op.entryId)?.body.id!==op.entryId))return;

  const fresh=roots.filter(op=>!op.baseRevision),existing=roots.filter(op=>op.baseRevision);
  let access:AuthorizationGuard;
  try{access=await validateScoringAccess(env,state,grant.body,[...byEntry.values()].map(entry=>entry.body));}
  catch(error){
    if(error instanceof HTTPException&&[400,403,409].includes(error.status))return;
    throw error;
  }
  const presetId=stored.body.presetId+'@'+stored.body.presetVersion;
  const freshEntries=JSON.stringify([...new Set(fresh.map(op=>op.entryId))]);
  const recordIds=JSON.stringify([...new Set(fresh.map(op=>op.orderDeclaration!.recordId))]);
  // Require the preset, no already-received command IDs, and true absence
  // for each new score, including tombstones left after a paper transfer.
  const heads=await env.DB.prepare(`SELECT s.* FROM json_each(?) request CROSS JOIN aggregates s
    WHERE s.generation=? AND s.collection='scores' AND s.id=json_extract(request.value,'$[0]')
      AND s.deleted=0 AND length(CAST(s.body AS BLOB))<=16384
      AND EXISTS(SELECT 1 FROM operations WHERE generation=s.generation AND id=json_extract(request.value,'$[1]'))
    UNION ALL SELECT * FROM aggregates WHERE generation=? AND collection='presets' AND id=? AND deleted=0
      AND NOT EXISTS(SELECT 1 FROM json_each(?) r CROSS JOIN operations o WHERE o.generation=? AND o.id=r.value)
      AND NOT EXISTS(SELECT 1 FROM json_each(?) r CROSS JOIN aggregates a
        WHERE a.generation=? AND a.collection='scores' AND a.id=r.value)
      AND ${noPaper}
    UNION ALL SELECT * FROM aggregates WHERE generation=? AND collection='orderRecords' AND deleted=0
      AND id IN (SELECT value FROM json_each(?)) AND event_id=? AND keeper_id=?
      AND entry_id=json_extract(body,'$.entryId') AND length(CAST(body AS BLOB))<=16384`)
    .bind(JSON.stringify(existing.map(op=>[scoreRecordKey(op),op.predecessorId])),state.generation,state.generation,presetId,
      JSON.stringify([...ids]),state.generation,JSON.stringify(fresh.map(scoreRecordKey)),state.generation,
      freshEntries,state.generation,state.generation,recordIds,first.eventId,user.id)
    .all<Aggregate<string>>();
  const rules=heads.results.find(row=>row.collection==='presets');
  if(!rules)return;
  const preset=parse<Preset>(rules);
  const scores=new Map(heads.results.filter(row=>row.collection==='scores').map(row=>[row.id,parse<ScoreEnd>(row)]));
  const orders=new Map(heads.results.filter(row=>row.collection==='orderRecords').map(row=>[row.id,parse<OrderRecord>(row)]));
  for(const op of existing){
    const prior=scores.get(scoreRecordKey(op));
    if(!prior||prior.body.source!=='digital'||prior.body.conflict||prior.body.id!==prior.id||
       prior.body.revision!==op.baseRevision||prior.body.lastOperationId!==op.predecessorId||
       prior.body.eventId!==op.eventId||roundIdOf(prior.body)!==round||prior.body.entryId!==op.entryId||
       prior.body.keeperId!==user.id||prior.body.slot!==op.slot||prior.body.end!==op.end)return;
  }
  const history=await env.DB.prepare(`SELECT id,entry_id,version,CASE WHEN length(CAST(body AS BLOB))<=8192 THEN body END AS body
    FROM aggregates WHERE generation=? AND collection='laneVisits' AND deleted=0
      AND event_id=? AND entry_id IN (SELECT value FROM json_each(?))
      AND COALESCE(json_extract(body,'$.roundId'),event_id) IN (?,?)
      AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=? LIMIT 101`)
    .bind(state.generation,first.eventId,entries,round,first.eventId,round)
    .all<{body:string|null;entry_id:string;id:string;version:number}>();
  if(history.results.length>100)return;
  const visits=new Map<string,Visit[]>();
  for(const row of history.results){
    if(!row.body)return;
    const visit={...JSON.parse(row.body),_version:row.version} as Visit;
    if(row.id!==visit.id||row.entry_id!==visit.entryId)return;
    const list=visits.get(row.entry_id)??[];list.push(visit);visits.set(row.entry_id,list);
  }
  const rows:EditInputs[]=[];
  for(const op of commands){
    const entry=byEntry.get(op.entryId);
    if(!entry)return;
    const orderRecord=op.orderDeclaration&&orders.get(op.orderDeclaration.recordId);
    if(!op.baseRevision&&(!orderRecord||orderRecord.body.id!==orderRecord.id))return;
    rows.push({entry,event,grant,stored,prior:scores.get(scoreRecordKey(op))??null,orderRecord,
      preset,visits:visits.get(op.entryId)??[],access,missingPredecessor:false});
  }
  return {commands,rows,state};
}

// Guard only the initial database version of each end. Write every link in
// order so publications, audits, history and exact retries see every arrow.
export async function commitEdits(env:Env,state:Site,user:User,inputs:EditInputs[],edits:Edit[]){
  const db=env.DB,at=now(),first=inputs[0],generation=state.generation;
  const distinctEntries=new Map(inputs.map(row=>[row.entry.id,row]));
  const sets=[...distinctEntries.values()].map(row=>({entryId:row.entry.id,eventId:row.event.id,roundId:row.stored.id,count:row.visits.length}));
  const guards=[...new Map(edits.flatMap(edit=>edit.guards).map(g=>[JSON.stringify(g),g])).values()];
  const initial=new Map<string,Edit>();
  for(const edit of edits)if(!initial.has(edit.score.id))initial.set(edit.score.id,edit);
  const changes=[...initial.values()].map(({prior,score})=>({collection:'scores',id:score.id,before:prior,body:score}));
  const {conditions,values}=mutationConditions(state,user,changes,guards,sets,first.access);
  const freshEntries=new Set(changes.filter(change=>!change.before).map(change=>change.body.entryId));
  if(freshEntries.size){
    conditions.push(noPaper);
    values.push(JSON.stringify([...freshEntries]),generation);
  }
  const session=(user as User&{sessionId?:string}).sessionId;
  if(session!==undefined){
    conditions.push(`EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`);
    values.push(session,user.id);
  }
  conditions.push("julianday(?)>julianday('now')",'EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=?)',
    'NOT EXISTS(SELECT 1 FROM json_each(?) r CROSS JOIN operations o WHERE o.generation=? AND o.id=r.value)');
  values.push(first.grant.body.expiresAt,state.site_id,JSON.stringify(edits.map(edit=>edit.op.id)),generation);
  const records=edits.map(({op,prior,score,receipt,fingerprint})=>({
    marker:id(),audit:id(),key:score.id,version:(prior?.version??0)+1,entry:op.entryId,
    before:prior?JSON.stringify(prior.body):null,after:JSON.stringify(score),
    operation:op.id,payload:JSON.stringify(op),fingerprint,receipt:JSON.stringify(receipt),received:receipt.receivedAt,
  }));
  // Send each score and operation body once. Read the exact score bytes back
  // from its new audit row inside this transaction, preserving request order
  // even for successive versions of the same end.
  const audit=JSON.stringify(records.map(({audit,marker,entry,before,after})=>({audit,marker,entry,before,after})));
  const commands=JSON.stringify(records.map(({operation,fingerprint,payload,receipt,entry,received,marker})=>
    ({operation,fingerprint,payload,receipt,entry,received,marker})));
  const changeset=JSON.stringify(records.map(({audit,key,version})=>({audit,key,version})));
  if(encodedSize(audit)+encodedSize(commands)+encodedSize(changeset)>256*1024)return;
  const ordered=`json_each(?) r CROSS JOIN audit a ON a.id=json_extract(r.value,'$.audit') AND a.generation=?`;
  const mark=records[0].marker;
  const saved='EXISTS(SELECT 1 FROM mutations WHERE id=?)';
  const live=liveEditRead(env,state,inputs);
  const statements=[
    db.prepare(`INSERT INTO mutations(id,generation,actor_id,at)
      SELECT r.value,?,?,? FROM json_each(?) r WHERE ${conditions.join(' AND ')}`)
      .bind(generation,user.id,at,JSON.stringify(records.map(r=>r.marker)),...values),
    db.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,entry_id,before_json,after_json,reason)
      SELECT json_extract(r.value,'$.audit'),json_extract(r.value,'$.marker'),?,'score-marks',?,?,
        json_extract(r.value,'$.entry'),json_extract(r.value,'$.before'),json_extract(r.value,'$.after'),NULL
      FROM json_each(?) r WHERE ${saved}`).bind(generation,user.id,at,audit,mark),
    db.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted)
      SELECT ?,'scores',json_extract(r.value,'$.key'),json_extract(r.value,'$.version'),?,a.entry_id,?,
        a.after_json,0 FROM ${ordered} WHERE ${saved} ORDER BY r.key
      ON CONFLICT(generation,collection,id) DO UPDATE SET version=excluded.version,event_id=excluded.event_id,
        entry_id=excluded.entry_id,keeper_id=excluded.keeper_id,body=excluded.body,deleted=0`)
      .bind(generation,first.event.id,user.id,changeset,generation,mark),
    db.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at)
      SELECT a.mutation_id,?,CASE n WHEN 0 THEN 'scores' ELSE '_commits' END,
        CASE n WHEN 0 THEN json_extract(r.value,'$.key') ELSE a.mutation_id END,
        CASE n WHEN 0 THEN json_extract(r.value,'$.version') ELSE 1 END,
        CASE n WHEN 0 THEN a.after_json ELSE ? END,0,?
      FROM ${ordered} CROSS JOIN (SELECT 0 n UNION ALL SELECT 1) WHERE ${saved} ORDER BY r.key,n`)
      .bind(generation,JSON.stringify({actorId:user.id,kind:'score-marks'}),at,changeset,generation,mark),
    db.prepare(`INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at,mutation_id)
      SELECT ?,json_extract(r.value,'$.operation'),json_extract(r.value,'$.fingerprint'),json_extract(r.value,'$.payload'),
        json_extract(r.value,'$.receipt'),'received',json_extract(r.value,'$.entry'),?,
        json_extract(r.value,'$.received'),json_extract(r.value,'$.marker')
      FROM json_each(?) r WHERE ${saved}`).bind(generation,user.id,commands,mark),
    db.prepare(`UPDATE site SET revision=(SELECT MAX(seq) FROM journal) WHERE id=1 AND ${saved}${live?.sql??''}`).bind(mark,...(live?.args??[])),
  ];
  const results=await db.batch(statements);
  if(results.length!==statements.length||results.some(r=>r.success!==true))throw Error('The score upload could not be confirmed.');
  const count=results[0].meta.changes;
  if(count===0)return false;
  if(count!==records.length)throw Error('The score upload could not be confirmed.');
  // A derived view must never change a durable scoring acknowledgment.
  if(live)try{advanceLiveFields(env,live,results.at(-1)?.results?.[0]);}catch{/* Read the complete standings on the next poll. */}
  return true;
}
