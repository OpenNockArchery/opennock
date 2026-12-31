import {describe,expect,it} from 'vitest';
import {Hono} from 'hono';
import {EVENT_ACTIONS,type EventAction} from '../src/domain/event-management';
import {scorersNeeded,summarizeRows,type EventOverview} from '../src/domain/event-overview';
import type {LiveRow} from '../src/domain/live-event';
import type {Arrival,Entry,Event,Grant,Round,ScoreEnd,User} from '../src/domain/types';
import {checkInItem,overviewComplete,overviewItems} from '../src/client/event-overview';
import {sensibleRound} from '../src/client/views/EventReviewOperations';
import type {AppEnv} from '../src/server/index';
import {get} from '../src/server/db';
import {saveEventAuthority} from '../src/server/event-management';
import {eventOverviewRoutes} from '../src/server/event-overview';
import {eventReviewFixture} from './event-review-fixture';

type Fixture=Awaited<ReturnType<typeof eventReviewFixture>>;
const later=()=>new Date(Date.now()+3600_000).toISOString();
async function read(f:Fixture,user:User=f.manager,eventId=f.event.id,query=''){
 const app=new Hono<AppEnv>();
 app.use('*',async(c,next)=>{c.set('user',user);await next();});eventOverviewRoutes(app);
 return app.request('/api/event-management/'+eventId+'/overview'+query,{},f.env);
}
const overview=async(...input:Parameters<typeof read>)=>{const response=await read(...input);expect(response.status).toBe(200);return await response.json() as EventOverview;};
async function authorize(f:Fixture,actions:EventAction[],revoked=false){
 const before=await get(f.db,1,'eventAuthorities',f.authority.id);
 await saveEventAuthority(f.env,f.owner,{commandId:crypto.randomUUID(),id:f.authority.id,expectedGeneration:1,expectedVersion:before!.version,
  definition:{eventId:f.event.id,userId:f.manager.id,actions,revoked,expiresAt:null},reason:'Review overview access.'});
}
async function changeScore(f:Fixture,slot:'A'|'B',patch:Partial<ScoreEnd>){
 const id='score-'+slot,before=await get<ScoreEnd>(f.db,1,'scores',id);
 await f.seed([{collection:'scores',id,before,body:{...before!.body,...patch,revision:before!.version+1}}]);
}
const grant=(f:Fixture,user:User,slot:'A'|'B',patch:Partial<Grant>={}):Grant=>({id:'grant-'+slot,eventId:f.event.id,roundId:f.round.id,userId:user.id,keeperId:user.id,
 keeperName:user.name,entryIds:[f.entry.id],slot,actions:['score'],mode:'digital',expiresAt:later(),revoked:false,...patch});

describe('event overview access',()=>{
 it.each([
  ['register',['registrations']],['prepare',['groups']],['assign-tasks',['groups','scorers']],['monitor',['scoring']],['correct',['scoring']],['publish',['publication']],
 ] as const)('gives %s only the parts it can already read',async(action,parts)=>{
  const f=await eventReviewFixture();await authorize(f,[action]);
  const response=await read(f),counts=f.counts(),value=await response.json() as EventOverview;
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(Object.keys(value).sort()).toEqual(['eventId','generation','revision','siteId',...parts].sort());
  expect(JSON.stringify(value)).not.toMatch(/private-public-token|email|keeper|helper|"marks"|symbol/i);
  expect(f.counts()).toEqual(counts);
 });
 it('refuses other actions, other events, unrelated accounts and revoked access',async()=>{
  const f=await eventReviewFixture();
  await authorize(f,['configure','audience','rule','manage-access']);expect((await read(f)).status).toBe(403);
  await authorize(f,[...EVENT_ACTIONS]);expect((await read(f)).status).toBe(200);
  expect((await read(f,f.other)).status).toBe(403);
  expect((await read(f,f.manager,'south')).status).toBe(403);expect((await read(f,f.manager,'unknown')).status).toBe(403);
  await authorize(f,[...EVENT_ACTIONS],true);expect((await read(f)).status).toBe(403);
 });
 it('discards the result if access ends while it is being read',async()=>{
  const f=await eventReviewFixture();
  f.afterRead(query=>query.startsWith('SELECT site_id,generation,revision,CASE WHEN'),async()=>{f.sql.prepare('DELETE FROM event_authority_activations WHERE authority_id=?').run(f.authority.id);});
  expect((await read(f)).status).toBe(403);
 });
 it('leaves out everything derived from scores when asked',async()=>{
  const f=await eventReviewFixture(),value=await overview(f,f.manager,f.event.id,'?scoring=no');
  expect(value).not.toHaveProperty('scoring');expect(value).not.toHaveProperty('publication');expect(value.registrations).toEqual({waiting:0});
 });
 it('counts only registrations still waiting in this event',async()=>{
  const f=await eventReviewFixture();
  await f.seed([['one','north','requested'],['two','north','requested'],['three','north','accepted'],['four','south','requested']]
   .map(([id,eventId,state])=>({collection:'eventRegistrations',id,before:null,body:{id,eventId,state}})));
  expect((await overview(f)).registrations).toEqual({waiting:2});
 });
});

describe('event overview scoring',()=>{
 it.each(['monitor','admin'] as const)('does not reveal a hidden partner record through counts to an overlapping %s',async role=>{
  const f=await eventReviewFixture(),user=role==='admin'?f.owner:f.manager;
  if(role==='monitor')await authorize(f,['monitor']);
  await f.seed([{collection:'grants',id:'grant-A',before:null,body:grant(f,user,'A')}]);
  await changeScore(f,'A',{keeperId:user.id,actorId:user.id,marks:[]});
  const cards=async()=>(await overview(f,user)).scoring!.rounds[0].cards;
  const observed=[];
  // Matching, different, incomplete and undelivered partner records look alike.
  for(const patch of [{marks:[{id:'b',symbol:'10'}]},{marks:[{id:'b',symbol:'7'}]},{marks:[]},{receivedAt:''}]){await changeScore(f,'B',patch);observed.push(await cards());}
  expect(new Set(observed.map(value=>JSON.stringify(value))).size).toBe(1);
  expect(observed[0]).toMatchObject({total:1,finished:0,review:0,reviewEntryId:null});
  // With nothing received from this person, a partner's record must not even show that scoring started.
  await changeScore(f,'A',{receivedAt:''});
  for(const patch of [{marks:[{id:'b',symbol:'7'}],receivedAt:new Date().toISOString()},{receivedAt:''}]){await changeScore(f,'B',patch);expect(await cards()).toMatchObject({started:0,finished:0,review:0});}
  await changeScore(f,'A',{receivedAt:new Date().toISOString()});
  // Once both are complete and received, the difference is theirs to see.
  await changeScore(f,'B',{marks:[{id:'b',symbol:'7'}],receivedAt:new Date().toISOString()});await changeScore(f,'A',{marks:[{id:'a',symbol:'10'}]});
  expect(await cards()).toMatchObject({finished:0,review:1,reviewEntryId:'entry'});
 });
 it('counts complete rounds, skips drafts and reports rounds it did not count',async()=>{
  const f=await eventReviewFixture();
  expect((await overview(f)).scoring).toEqual({more:0,rounds:[{roundId:'north',name:'Review round',status:'open',cards:{total:1,started:1,finished:1,review:0,assignment:0,reviewEntryId:null}}]});
  await f.seed([2,3,4,5,6].map(ordinal=>({collection:'rounds',id:'r'+ordinal,before:null,body:{...f.round,id:'r'+ordinal,name:'Round '+ordinal,ordinal,status:ordinal===2?'draft':'open'}})));
  const {scoring}=await overview(f);
  expect(scoring!.rounds.map(round=>round.roundId)).toEqual(['north','r3','r4','r5']);expect(scoring!.more).toBe(1);
 });
});

describe('archers without a scorer',()=>{
 it('needs both records under double scoring and ignores ended, revoked and unrelated access',async()=>{
  const f=await eventReviewFixture(),at=Date.now(),need=(grants:Grant[],round:Round=f.round,entries:Entry[]=[f.entry])=>scorersNeeded(entries,grants,round,at).missing;
  const a=grant(f,f.manager,'A'),b=grant(f,f.other,'B'),single:Round={...f.round,policyDeclarations:[{...f.round.policyDeclarations[0],policy:'single'}]};
  expect(need([])).toBe(1);expect(need([a])).toBe(1);expect(need([a,b])).toBe(0);expect(need([a],single)).toBe(0);
  for(const patch of [{revoked:true},{expiresAt:new Date(at-1).toISOString()},{roundId:'another'},{actions:['check-in' as const]}])expect(need([a,{...b,...patch}])).toBe(1);
  // Two bows are one archer; a withdrawn entry needs no scorer.
  const second={...f.entry,id:'second',bow:'Compound'};
  expect(scorersNeeded([f.entry,second],[a,b],f.round,at)).toEqual({archers:1,missing:1,names:['Synthetic Archer']});
  expect(need([a,b],f.round,[f.entry,{...second,status:'withdrawn'}])).toBe(0);
 });
 it('reports them from the server for the open round',async()=>{
  const f=await eventReviewFixture();
  expect((await overview(f)).scorers).toEqual([{roundId:'north',name:'Review round',archers:1,missing:1,names:['Synthetic Archer']}]);
  await f.seed([grant(f,f.manager,'A'),grant(f,f.other,'B')].map(body=>({collection:'grants',id:body.id,before:null,body})));
  expect((await overview(f)).scorers![0].missing).toBe(0);
 });
});

describe('event overview items',()=>{
 const scope={siteId:'s',generation:1,revision:1,eventId:'e'},cards={total:4,started:4,finished:4,review:0,assignment:0,reviewEntryId:null},round={roundId:'r',name:'Round 1',status:'open' as const};
 const needs=(value:Partial<EventOverview>,actions:readonly EventAction[]=EVENT_ACTIONS)=>overviewItems({...scope,...value},actions,'active').filter(item=>item.attention);
 it('asks for nothing when everything is settled',()=>{
  const value={...scope,registrations:{waiting:0},groups:{archers:4,groups:2,ungrouped:0},scorers:[{roundId:'r',name:'Round 1',archers:4,missing:0,names:[]}],
   scoring:{rounds:[{...round,cards:{...cards,finished:2}}],more:0},publication:[{...round,published:false}]};
  expect(needs(value)).toEqual([]);expect(overviewComplete(value)).toBe(true);
  expect(overviewItems(value,EVENT_ACTIONS,'active').map(item=>item.detail)).toEqual(['None waiting','4 archers in 2 groups','Every archer has a scorer','2 of 4 scorecards complete','Nothing to review','Not published']);
 });
 it('never calls an incomplete check settled',()=>{
  expect(overviewComplete({...scope,scoring:{rounds:[{...round,cards:null}],more:0}})).toBe(false);
  expect(overviewComplete({...scope,scoring:{rounds:[],more:1}})).toBe(false);
 });
 it('links each item to where this person can handle it',()=>{
  const value={scoring:{rounds:[{...round,cards:{...cards,finished:3,review:1,assignment:1,assignmentEntryIds:['y'],reviewEntryId:'x'}}],more:0}};
  expect(needs(value).map(item=>item.target)).toEqual([{section:'review',review:{kind:'correction',roundId:'r',entryId:'x'}},{section:'preparation',open:{part:'positions',roundId:'r',entryIds:['y']}}]);
  expect(needs(value,['monitor']).map(item=>item.target)).toEqual([{section:'live',roundId:'r'},{section:'live',roundId:'r'}]);
  expect(needs({registrations:{waiting:2},groups:{archers:4,groups:1,ungrouped:1}}).map(item=>[item.detail,item.target])).toEqual([
   ['2 waiting',{section:'registrations'}],['1 archer has no group',{section:'preparation',open:{part:'groups'}}]]);
 });
 it('opens the exact round and section each item names',()=>{
  const second={roundId:'s',name:'Second heat',status:'open' as const},rounds=[round,second],scorer=(row:{roundId:string;name:string})=>({...row,archers:4,missing:1,names:['A']});
  const value={groups:{archers:4,groups:1,ungrouped:1},scorers:rounds.map(scorer),lateScores:{waiting:2,more:false},publication:rounds.map(row=>({...row,published:false})),
   scoring:{rounds:rounds.map(row=>({...row,cards:{...cards,finished:3,review:2,assignment:1,assignmentEntryIds:['y']}})),more:0}};
  const targets=(actions:readonly EventAction[])=>Object.fromEntries(overviewItems({...scope,...value},actions,'active').map(item=>[item.title,item.target]));
  expect(targets(EVENT_ACTIONS)).toEqual({
   'Groups':{section:'preparation',open:{part:'groups'}},'Unaccepted scores':{section:'review',review:{kind:'submissions'}},
   ...Object.fromEntries(rounds.flatMap(({roundId,name})=>[
    ['Scorers · '+name,{section:'tasks',open:{part:'tasks',roundId}}],['Scoring · '+name,{section:'live',roundId}],
    ['Score review · '+name,{section:'review',review:{kind:'correction',roundId}}],['Positions · '+name,{section:'preparation',open:{part:'positions',roundId,entryIds:['y']}}],
    ['Results · '+name,{section:'review',review:{kind:'publish',roundId}}]]))});
  // Without live scoring, the same round opens in Corrections, even when it is too large to summarize.
  expect(targets(['correct'])).toMatchObject({'Scoring · Second heat':{section:'review',review:{kind:'correction',roundId:'s'}},'Positions · Second heat':{section:'review',review:{kind:'correction',roundId:'s'}}});
  expect(overviewItems({...scope,scoring:{rounds:[{...round,cards:null},{...second,cards:null}],more:0}},['correct'],'active').map(item=>item.target)).toEqual(rounds.map(({roundId})=>({section:'review',review:{kind:'correction',roundId}})));
  // Only someone who can change groups is sent there.
  expect(targets(['assign-tasks']).Groups).toBeNull();
  expect(overviewItems({...scope,scoring:{rounds:[],more:0}},EVENT_ACTIONS,'active').map(item=>item.target)).toEqual([{section:'preparation',open:{part:'rounds'}}]);
 });
 it('offers publication once scores are complete and stops asking for scorers',()=>{
  const value={scorers:[{roundId:'r',name:'Round 1',archers:4,missing:4,names:['A','B','C']}],scoring:{rounds:[{...round,cards}],more:0},publication:[{...round,published:false}]};
  expect(needs(value)).toMatchObject([{title:'Results',detail:'Ready to review and publish',target:{section:'review',review:{kind:'publish',roundId:'r'}}}]);
  expect(needs({...value,scoring:{rounds:[{...round,cards:{...cards,finished:0}}],more:0}})).toMatchObject([{detail:'A, B, C and 1 more need a scorer'}]);
  expect(needs({publication:[{...round,published:true}]})).toEqual([]);
 });
 it('limits check-in to archers this person can check in',()=>{
  const event={id:'e',name:'E',status:'active',checkIn:{required:true,checklist:[]}} as unknown as Event,person=(id:string)=>({id,eventId:'e',archerId:id,name:id,bow:'Recurve',status:'accepted'}) as Entry;
  const helper={id:'h',roles:['scorer']} as User,access={id:'g',eventId:'e',userId:'h',entryIds:['a'],actions:['check-in'],expiresAt:later(),revoked:false} as unknown as Grant;
  const data={events:[event],entries:[person('a'),person('b')],arrivals:[] as Arrival[],grants:[access],user:helper};
  expect(checkInItem(data,'e')).toMatchObject({detail:'0 of 1 ready',attention:true});
  expect(checkInItem({...data,grants:[]},'e')).toBeNull();
  expect(checkInItem({...data,events:[{...event,checkIn:{required:false,checklist:[]}}]},'e')).toMatchObject({detail:'0 of 1 ready · Optional',attention:false});
  expect(checkInItem({...data,events:[{...event,status:'draft'}]},'e')).toMatchObject({attention:false});
 });
 it('preselects a round only when there is one sensible choice',()=>{
  const r=(id:string,status:string)=>({id,status});
  expect(sensibleRound([r('a','draft')])).toBe('a');expect(sensibleRound([r('a','draft'),r('b','open')])).toBe('b');
  expect(sensibleRound([r('a','closed'),r('b','open')])).toBe('');expect(sensibleRound([])).toBe('');
 });
});
describe('whose position to check',()=>{
 it('names the archers with a position to check, and no more than a page of them',()=>{
  const row=(id:number,assignmentIssue:boolean)=>({id:'entry-'+id,state:assignmentIssue?'empty':'review',complete:0,ends:3,assignmentIssue}) as LiveRow;
  expect(summarizeRows([row(1,false),row(2,true)])).toMatchObject({review:1,assignment:1,reviewEntryId:'entry-1',assignmentEntryIds:['entry-2']});
  const many=summarizeRows(Array.from({length:25},(_,id)=>row(id,true)));expect(many.assignment).toBe(25);expect(many.assignmentEntryIds).toHaveLength(20);
  expect(summarizeRows([row(1,false)])).not.toHaveProperty('assignmentEntryIds');
 });
});
