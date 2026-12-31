import type {SQLInputValue} from 'node:sqlite';
import {describe,expect,it} from 'vitest';
import {scoreRecordKey,type Grant,type Group,type ScoreEnd} from '../src/domain/types';
import {accountBootstrap,filterBootstrap,rawBootstrap} from '../src/server/access';
import {get,site,type Change} from '../src/server/db';
import {readLiveEvent} from '../src/server/live-event';
import {eventReviewFixture} from './event-review-fixture';
import {publicationInputs} from './publications-fixture';

// Observe the SQL and the actual UTF-8 score bodies returned to the worker.
// Only retain counts, bytes and query plans, not a second copy of the field.
function observeScores(f:Awaited<ReturnType<typeof eventReviewFixture>>,afterFirstPage?:()=>Promise<void>){
 const pages:{bytes:number;count:number}[]=[],plans:{sizes:string[];payload:string[]}={sizes:[],payload:[]};
 const wrap=(statement:D1PreparedStatement,query:string,values:unknown[]):D1PreparedStatement=>({
  bind(...bound:unknown[]){return wrap(statement.bind(...bound),query,bound);},
  first:statement.first.bind(statement),run:statement.run?.bind(statement),raw:statement.raw?.bind(statement),
  async all(){
   const result=await statement.all<{collection?:string;body?:string|null}>();
   if(query.includes("collection='scores'")||values.includes('scores')||result.results.some(row=>row.collection==='scores')){
    // Bootstrap also selects other collections in the same statement.
    const bodies=result.results.filter(row=>(!row.collection||row.collection==='scores')&&typeof row.body==='string');
    const plan=bodies.length?plans.payload:plans.sizes;
    if(!plan.length){
     const steps=f.sql.prepare('EXPLAIN QUERY PLAN '+query).all(...values as SQLInputValue[]);
     plan.push(...steps.map(step=>String(step.detail)));
    }
    if(bodies.length){
     const bytes=bodies.reduce((sum,row)=>sum+Buffer.byteLength(row.body??''),0);
     pages.push({bytes,count:bodies.length});
     if(pages.length===1)await afterFirstPage?.();
    }
   }
   return result;
  }
 } as D1PreparedStatement);
 const DB={prepare:(query:string)=>wrap(f.db.prepare(query),query,[]),batch:f.db.batch.bind(f.db)} as D1Database;
 return {env:{...f.env,DB},pages,plans};
}

async function tournament(){
 const f=await eventReviewFixture(),source=publicationInputs(200,20);
 const eventId=f.event.id,round={...source.round,eventId},roundId=round.id;
 const preset={...source.preset,name:'60 arrows',arrowsPerEnd:3};
 const changes:Change[]=[
  {collection:'presets',id:preset.id+'@1',before:null,body:preset},
  {collection:'rounds',id:roundId,before:null,body:round},
  // The original fixture still has another round with scores. Neither its
  // withdrawn entry nor those records belong in the selected field.
  {collection:'entries',id:f.entry.id,before:await get(f.db,1,'entries',f.entry.id),body:{...f.entry,status:'withdrawn'}}
 ];
 const groups:Group[]=Array.from({length:50},(_,i)=>({
  id:'group-'+(i+1),eventId,name:String(i+1),laneId:null,entryIds:[]
 }));
 for(const [i,entry] of source.entries.entries()){
  const group=groups[Math.floor(i/4)],groupId=group.id,visit=source.laneVisits[i];
  group.entryIds.push(entry.id);
  changes.push(
   {collection:'entries',id:entry.id,before:null,body:{...entry,eventId,archerId:'archer-'+i,groupId}},
   {collection:'laneVisits',id:visit.id,before:null,body:{...visit,eventId,groupId}}
  );
 }
 for(const group of groups)changes.push({collection:'groups',id:group.id,before:null,body:group});
 const target=groups.at(-1)!;
 const grant:Grant={id:'score-final-group',eventId,roundId,entryIds:target.entryIds,userId:f.manager.id,
  keeperId:f.manager.id,keeperName:f.manager.name,actions:['score'],slot:'A',mode:'digital',
  expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false};
 changes.push({collection:'grants',id:grant.id,before:null,body:grant});
 const entryId=target.entryIds.at(-1)!,selected:ScoreEnd[]=[];
 for(const score of source.scores){
  const assigned=target.entryIds.includes(score.entryId)&&score.slot==='A';
  const keeperId=assigned?f.manager.id:score.keeperId;
  const marks=[score.marks[0].symbol,'8','7'].map((symbol,i)=>({symbol,id:score.lastOperationId+'-'+i}));
  const body={...score,eventId,keeperId,keeperName:assigned?f.manager.name:score.keeperName,actorId:keeperId,marks};
  body.id=scoreRecordKey(body);
  changes.push({collection:'scores',id:body.id,before:null,body});
  if(body.entryId===entryId)selected.push(body);
 }
 await f.seed(changes);
 return {...f,roundId,entryId,selected,entries:source.entries,grant};
}

describe('live tournament monitor',()=>{
 it('summarizes 8,000 scores, expands only the chosen entry and refreshes without revealing an unpaired end',async()=>{
  const f=await tournament(),{roundId,entryId,selected}=f,[own,partner]=selected.slice(-2);
  const probe=observeScores(f);
  const scope={roundId,entryId},read=(since?:number)=>readLiveEvent(probe.env,f.manager,f.event.id,{...scope,since});
  const count=f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection='scores' AND event_id=? AND json_extract(body,'$.roundId')=? AND deleted=0").get(f.event.id,roundId);
  expect(count?.n).toBe(8000);
  const field=await read();
  if(!('rows' in field))throw Error('Expected the live field');
  const batches=probe.pages.length;
  expect(batches).toBeGreaterThan(1);
  expect(probe.pages.reduce((sum,page)=>sum+page.count,0)).toBe(8000);
  expect(Math.max(...probe.pages.map(page=>page.bytes))).toBeLessThanOrEqual(1024*1024);
  for(const [step,steps] of Object.entries(probe.plans)){
   const seek='SEARCH aggregates USING INDEX aggregate_publication_entry_inputs (generation=? AND collection=? AND event_id=? AND <expr>=?';
   expect(steps.join('\n')).toContain(seek+(step==='payload'?' AND entry_id=?':'')+')');
   expect(steps.join('\n')).not.toContain('SCAN aggregates');
  }
  expect(field.rows).toHaveLength(200);
  const rows=new Map(field.rows.map(row=>[row.id,row]));
  for(const [i,entry] of f.entries.entries()){
   expect(rows.get(entry.id)).toMatchObject({group:String(Math.floor(i/4)+1),lane:null,assignmentIssue:false,
    complete:20,end:20,ends:20,state:'matched',total:i%2?480:500});
  }
  expect(field.selected?.id).toBe(entryId);
  expect(field.selected?.visits).toMatchObject([{id:'visit-'+entryId,group:'50',lane:null}]);
  expect(field.selected?.records.map(record=>record.id)).toEqual(selected.map(score=>score.id));
  expect(JSON.stringify(field.rows)).not.toMatch(/"records"|"symbols"|"marks"|"keeper"/);
  expect(JSON.stringify(field)).not.toMatch(/private-public-token|"email"|"actorId"|"keeperId"|"lastOperationId"/);
  expect(field.selected?.records.slice(-2)).toMatchObject([
   {id:own.id,slot:'A',end:20,total:24,symbols:['9','8','7'],compare:'agreed',canInspect:true},
   {id:partner.id,slot:'B',end:20,total:24,symbols:['9','8','7'],compare:'agreed',canInspect:false,canCorrect:false}
  ]);
  expect(await read(field.revision)).toEqual({siteId:field.siteId,generation:1,eventId:f.event.id,revision:field.revision,unchanged:true});
  expect(probe.pages).toHaveLength(batches);

  // A new incomplete head must hide its partner again, including timestamps,
  // even when the scorer also has event-wide monitoring and correction rights.
  const ownAt='2026-11-22T12:45:00.000Z',privateAt='2026-11-22T12:58:00.000Z';
  const race=observeScores(f,async()=>f.seed([
   {collection:'scores',id:own.id,before:await get(f.db,1,'scores',own.id),
    body:{...own,revision:2,lastOperationId:'new-A',marks:own.marks.slice(0,1),receivedAt:ownAt}},
   {collection:'scores',id:partner.id,before:await get(f.db,1,'scores',partner.id),
    body:{...partner,revision:2,lastOperationId:'new-B',receivedAt:privateAt}}
  ]));
  await expect(readLiveEvent(race.env,f.manager,f.event.id,scope)).rejects.toMatchObject({status:409});
  expect(race.pages.length).toBeGreaterThan(0);
  const changed=await read(field.revision);
  if(!('rows' in changed))throw Error('Expected a changed field');
  expect(changed.revision).toBe((await site(f.db)).revision);
  expect(changed.revision).toBeGreaterThan(field.revision);
  expect(changed.rows.filter(row=>row.id!==entryId)).toEqual(field.rows.filter(row=>row.id!==entryId));
  expect(changed.rows.find(row=>row.id===entryId)).toMatchObject({
   state:'partial',end:20,complete:19,total:465,receivedAt:ownAt
  });
  expect(changed.selected?.records.map(record=>record.id)).toEqual(selected.slice(0,-1).map(score=>score.id));
  expect(changed.selected?.records.at(-1)).toMatchObject({id:own.id,revision:2,total:9,compare:'awaiting',symbols:['9']});
  expect(JSON.stringify(changed)).not.toContain(privateAt);
  await expect(readLiveEvent(f.env,f.manager,f.event.id,{...scope,scoreId:partner.id})).rejects.toMatchObject({status:404});
 },30000);

 it('loads only assigned score heads at sign-in and preserves the filtered view',async()=>{
  const f=await tournament(),own=f.selected.at(-2)!;
  // Both heads are inputs to comparison, but the unfinished pair must keep
  // the second keeper's result out of the response.
  await f.seed([{collection:'scores',id:own.id,before:await get(f.db,1,'scores',own.id),
   body:{...own,revision:2,lastOperationId:'partial-A',marks:own.marks.slice(0,1)}}]);
  const state=await site(f.db);
  for(const user of [f.manager,f.other]){
   const baseline=observeScores(f),probe=observeScores(f);
   const full=await rawBootstrap(baseline.env.DB,state,user);
   expect(baseline.pages.reduce((sum,page)=>sum+page.count,0)).toBe(8002);
   const account=await accountBootstrap(probe.env.DB,state,user);
   const assigned=user===f.manager?f.grant.entryIds:[];
   const expected=full.scores.filter(s=>s.roundId===f.roundId&&assigned.includes(s.entryId));
   expect(expected).toHaveLength(user===f.manager?160:0);
   expect(probe.pages.reduce((sum,page)=>sum+page.count,0)).toBe(expected.length);
   const budget=f.sql.prepare(`SELECT COALESCE(SUM(length(CAST(body AS BLOB))),0) AS bytes
    FROM aggregates WHERE generation=? AND collection='scores' AND deleted=0
     AND entry_id IN (SELECT value FROM json_each(?))`).get(state.generation,JSON.stringify(assigned));
   expect(probe.pages.reduce((sum,page)=>sum+page.bytes,0)).toBe(budget?.bytes);
   if(assigned.length)expect(probe.plans.payload.join(' ')).toContain('aggregate_account_score_heads (generation=? AND entry_id=?)');
   expect(account.scores).toEqual(expected);
   const view=filterBootstrap(account,user);
   expect(view.scores).toHaveLength(user===f.manager?159:0);
   expect(view).toEqual(filterBootstrap(full,user));
  }
 },30000);

 it('refuses a single oversized entry instead of returning partial totals',async()=>{
  const f=await eventReviewFixture(),id='score-A',before=await get<ScoreEnd>(f.db,1,'scores',id);
  // A single malformed stored record exceeds the entire review byte budget.
  await f.seed([{collection:'scores',id,before,body:{...before!.body,revision:2,marks:[{id:'m'.repeat(1024*1024),symbol:'10'}]}}]);
  const probe=observeScores(f);
  await expect(readLiveEvent(probe.env,f.manager,f.event.id,{roundId:f.round.id,entryId:f.entry.id})).rejects.toMatchObject({status:413});
  expect(probe.pages).toEqual([]);
 });
});
