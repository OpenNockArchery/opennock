import {describe,expect,it} from 'vitest';
import {eventReviewFixture} from './event-review-fixture';
import {readEventReview} from '../src/server/event-review';
import {readEventPreparation} from '../src/server/event-preparation';
import {get,type Env} from '../src/server/db';
import {roundSchema} from '../src/server/validation';
import type {Round} from '../src/domain/types';

/** Observe actual values returned by SQLite, not only the eventual HTTP error. */
function observed(env:Env,beforePayload?:()=>void){
 const reads:{query:string;values:unknown[];results:Record<string,unknown>[]}[]=[];let before=beforePayload;
 const wrap=(statement:D1PreparedStatement,query:string,values:unknown[]):D1PreparedStatement=>({
  bind(...bound:unknown[]){return wrap(statement.bind(...bound),query,bound);},
  first:statement.first.bind(statement),run:statement.run?.bind(statement),raw:statement.raw?.bind(statement),
  async all(){if(query.includes('WITH selected AS MATERIALIZED')&&before){const action=before;before=undefined;action();}const result=await statement.all<Record<string,unknown>>();reads.push({query,values,results:result.results});return result;},
 } as D1PreparedStatement);
 const db={prepare:(query:string)=>wrap(env.DB.prepare(query),query,[]),batch:env.DB.batch.bind(env.DB)} as D1Database;
 return {env:{...env,DB:db},reads};
}
function largeRound(round:Round,unicode=false):Round {
 const body={...round,policyDeclarations:[round.policyDeclarations[0],...Array.from({length:unicode?350:600},(_,n)=>({id:'declaration-'+n,policy:n%2?'single' as const:'double' as const,kind:'ruling' as const,effectiveAt:'2026-11-22T00:00:00.000Z',actorId:'owner',reason:(unicode?'é':'x').repeat(unicode?1500:2000),scope:'whole-round' as const}))]};
 expect(roundSchema.safeParse(body).success).toBe(true);return body;
}
function payloadReads(reads:ReturnType<typeof observed>['reads']){return reads.filter(read=>read.query.includes('WITH selected AS MATERIALIZED'));}
describe('SQL-gated event operation resources',()=>{
 it.each(['review','preparation'] as const)('rejects a valid oversized round before delivering its body to %s code',async mode=>{
  const f=await eventReviewFixture(),body=largeRound(f.round);f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='rounds' AND id='north'").run(JSON.stringify(body));
  const tracked=observed(f.env);await expect(mode==='review'?readEventReview(tracked.env,f.manager,'north',{kind:'correction'}):readEventPreparation(tracked.env,f.manager,'north')).rejects.toMatchObject({status:413});
  const reads=payloadReads(tracked.reads);expect(reads).toHaveLength(1);expect(reads[0].results).toHaveLength(1);expect(reads[0].results[0]).toMatchObject({row_count:1,body:null});expect(Number(reads[0].results[0].charged_bytes)).toBeGreaterThan(2*1024*1024);
  const selected=reads[0].query.split('), budget AS')[0];expect(selected).toContain('SELECT id,version,length(CAST(body AS BLOB))*2 AS charged_bytes');expect(selected).not.toMatch(/SELECT\s+(?:\*|body[,\s])/);
 });
 it('charges multibyte storage conservatively instead of treating character count as bytes',async()=>{
  const f=await eventReviewFixture(),body=JSON.stringify(largeRound(f.round,true));expect(body.length*2).toBeLessThan(2*1024*1024);expect(new TextEncoder().encode(body).byteLength*2).toBeGreaterThan(2*1024*1024);
  f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='rounds' AND id='north'").run(body);const tracked=observed(f.env);await expect(readEventReview(tracked.env,f.manager,'north',{kind:'publish'})).rejects.toMatchObject({status:413});expect(payloadReads(tracked.reads)[0].results[0].body).toBeNull();
 });
 it.each(['review','preparation'] as const)('uses one snapshot for %s budget and body when data grows immediately before the read',async mode=>{
  const f=await eventReviewFixture(),tracked=observed(f.env,()=>f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='rounds' AND id='north'").run(JSON.stringify(largeRound(f.round))));
  await expect(mode==='review'?readEventReview(tracked.env,f.manager,'north',{kind:'correction'}):readEventPreparation(tracked.env,f.manager,'north')).rejects.toMatchObject({status:413});const payload=payloadReads(tracked.reads);expect(payload).toHaveLength(1);expect(payload[0].results.every(row=>row.body===null)).toBe(true);
 });
 it('rejects a bounded over-count sentinel without loading any of the excess round bodies',async()=>{
  const f=await eventReviewFixture();for(let n=0;n<200;n++){const id='extra-'+String(n).padStart(3,'0'),body={...f.round,id,ordinal:n+2};f.sql.prepare("INSERT INTO aggregates(generation,collection,id,version,event_id,body) VALUES(1,'rounds',?,1,'north',?)").run(id,JSON.stringify(body));}
  const tracked=observed(f.env);await expect(readEventReview(tracked.env,f.manager,'north',{kind:'correction'})).rejects.toMatchObject({status:413});expect(payloadReads(tracked.reads)[0].results).toEqual([{row_count:201,charged_bytes:expect.any(Number),body:null,version:null}]);
 });
 it('retains normal and empty collection projections under the exact same SQL gate',async()=>{
  const f=await eventReviewFixture(),tracked=observed(f.env),review=await readEventReview(tracked.env,f.manager,'north',{kind:'correction',roundId:'north',entryId:'entry'});expect(review.kind==='correction'&&review.records).toHaveLength(2);
  const preparation=await readEventPreparation(tracked.env,f.manager,'north');expect(preparation.groups).toEqual([]);expect(preparation.grants).toEqual([]);expect(preparation.entries).toHaveLength(1);
  const empty=payloadReads(tracked.reads).filter(read=>read.results[0].row_count===0);expect(empty.length).toBeGreaterThan(0);expect(empty.every(read=>read.results.length===1&&read.results[0].body===null)).toBe(true);expect((await get<Round>(f.db,1,'rounds','north'))!.body).toEqual(f.round);
 });
});
