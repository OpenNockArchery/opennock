import {createHash} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import type {AudienceResults} from '../src/domain/audiences';
import type {HoldAction,HoldNotice} from '../src/domain/event-hold';
import type {EventAction} from '../src/domain/event-management';
import type {LiveField} from '../src/domain/live-event';
import type {PublicationReviewView} from '../src/domain/publication-review';
import type {Entry,Event,Round,User} from '../src/domain/types';
import {get,hash,site} from '../src/server/db';
import {holdEvent} from '../src/server/event-hold';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';
import {eventReviewFixture} from './event-review-fixture';
import {clubId,compound,date,eventId,home,recurve,restoreTarget,visitingArcherFixture} from './visiting-archer-fixture';

const sorted=(value:unknown)=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a<b?-1:1)):item);
const base='event-management/'+eventId,path=base+'/operations/hold',newDate='2027-01-09',note='Lightning nearby. Wait in the clubhouse.';
type Journey=Awaited<ReturnType<typeof visitingArcherFixture>>;
type Detail={canRequest:boolean;canCreatePerson:boolean;allowedRegistrationStates:string[];guestProfile?:object;event:{date:string;version:number;hold?:HoldNotice}};
const detail=(f:Journey,user=f.admin)=>f.read<Detail>(user,base);
const eventRow=async(f:Journey)=>(await get<Event>(f.env.DB,f.generation,'events',eventId))!;
async function command(f:Journey,action:HoldAction,values:object={}){
 return {commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'event-hold',input:{action,expectedVersion:(await eventRow(f)).version,...(action==='cancel'||action==='restore'?{reason:'Range flooded'}:{}),...values}};
}
const hold=async(f:Journey,action:HoldAction,values:object={},user:User=f.admin)=>f.post<{result:{hold:HoldNotice|null;date:string;version:number}}>(user,path,await command(f,action,values));
const status=async(f:Journey,action:HoldAction,values:object={},user:User=f.admin)=>(await f.send(user,path,await command(f,action,values))).status;
const omar={id:'omar',name:'Omar Private Reed'};
/** The club member's place, with their own event number. */
function place(f:Journey,state:string,expectedVersion=0,changes:object={}){
 const value=f.registration(home,omar,state,'Open',expectedVersion),definition=value.definition as {setup:object};
 return {...value,definition:{...definition,setup:{...definition.setup,archerNumber:'12'},...changes}};
}
const states:[HoldAction,object][]=[['pause',{note}],['postpone',{newDate}],['cancel',{note}]];

describe('pausing, postponing and cancelling an event',()=>{
 it('moves through each state and back, with an attributed decision every time',async()=>{
  const f=await visitingArcherFixture(),original=(await eventRow(f)).body;
  expect((await detail(f)).event).not.toHaveProperty('hold');
  for(const action of ['resume','restore'] as const)expect(await status(f,action)).toBe(409);
  expect((await hold(f,'pause',{note:'  '+note+' '})).result).toEqual({hold:{state:'paused',note},date,version:2});
  expect((await eventRow(f)).body).toEqual({...original,hold:{state:'paused',note,at:expect.any(String),actorId:f.admin.id}});
  expect((await detail(f)).event.hold).toEqual({state:'paused',note});
  // Pausing again replaces the note.
  expect((await hold(f,'pause')).result.hold).toEqual({state:'paused'});
  expect(await status(f,'restore')).toBe(409);
  expect((await hold(f,'resume')).result.hold).toBeNull();
  expect((await eventRow(f)).body).toEqual(original);
  expect((await hold(f,'postpone',{note})).result).toEqual({hold:{state:'postponed',note},date,version:5});
  expect(await status(f,'pause')).toBe(409);
  expect((await hold(f,'postpone',{newDate})).result).toEqual({hold:{state:'postponed',newDate},date:newDate,version:6});
  // The note can change without choosing another date.
  expect((await hold(f,'postpone',{newDate,note})).result.hold).toEqual({state:'postponed',newDate,note});
  expect((await hold(f,'cancel',{note})).result).toEqual({hold:{state:'cancelled',note},date:newDate,version:8});
  for(const action of ['pause','postpone','resume','cancel'] as const)expect(await status(f,action)).toBe(409);
  expect((await hold(f,'restore')).result).toEqual({hold:null,date:newDate,version:9});
  expect((await eventRow(f)).body).toEqual({...original,date:newDate});
  const audit=f.sql.prepare("SELECT actor_id,before_json,after_json,reason FROM audit WHERE kind='event-hold-changed' ORDER BY rowid").all() as {actor_id:string;before_json:string;after_json:string;reason:string|null}[];
  expect(audit.map(row=>[row.actor_id,JSON.parse(row.before_json).hold?.state??null,JSON.parse(row.after_json).hold?.state??null,JSON.parse(row.after_json).date,row.reason])).toEqual([
   [null,'paused',date,null],['paused','paused',date,null],['paused',null,date,null],[null,'postponed',date,null],['postponed','postponed',newDate,null],
   ['postponed','postponed',newDate,null],['postponed','cancelled',newDate,'Range flooded'],['cancelled',null,newDate,'Range flooded'],
  ].map(row=>[f.admin.id,...row]));
  for(const secret of [note,'Range flooded'])expect(f.logs.join('\n')).not.toContain(secret);
 });

 it('refuses incomplete or unusable requests',async()=>{
  const f=await visitingArcherFixture(),before=await eventRow(f);
  for(const [action,values] of [['cancel',{reason:' '}],['cancel',{reason:undefined}],['pause',{newDate}],['cancel',{newDate}],['postpone',{newDate:'2027-02-30'}],['pause',{note:'x'.repeat(281)}],['pause',{actorId:'someone'}]] as [HoldAction,object][])
   expect(await status(f,action,values),JSON.stringify(values)).toBe(400);
  expect(await status(f,'postpone',{newDate:date})).toBe(409);
  expect((await f.send(f.admin,path,{...await command(f,'pause'),eventId:'another'})).status).toBe(403);
  await hold(f,'cancel');
  expect(await status(f,'restore',{reason:''})).toBe(400);
  expect((await eventRow(f)).version).toBe(before.version+1);
 });

 it('refuses a change prepared from an older version',async()=>{
  const f=await visitingArcherFixture(),first=await command(f,'cancel'),second=await command(f,'pause');
  await f.post(f.admin,path,second);
  const late=await f.send(f.admin,path,first);
  expect(late.status).toBe(409);
  expect((await detail(f)).event.hold).toEqual({state:'paused'});
 });

 it('cannot begin once results are published, and existing notices can still be lifted',async()=>{
  const f=await visitingArcherFixture();
  await f.enter('Open');await f.deliver(await f.operations(await f.assign()));
  await hold(f,'cancel',{note});
  // Completed rounds can still be published while the event is cancelled.
  await f.post(f.admin,'publish',{eventId,roundId:eventId});
  expect((await eventRow(f)).body).toMatchObject({status:'published',hold:{state:'cancelled',note}});
  expect(f.sql.prepare("SELECT json_array_length(body,'$.results') AS n FROM aggregates WHERE collection='publications'").get()).toEqual({n:3});
  await hold(f,'restore');
  for(const [action,values] of states)expect(await status(f,action,values),action).toBe(409);
 });
});

describe('scores and assignments during a hold',()=>{
 it.each(states)('%s: saves arrows captured before and after it, under the usual rules',async(action,values)=>{
  const f=await visitingArcherFixture();
  await f.enter('Open');const grant=await f.assign(),queued=await f.operations(grant),visits=(await f.boot()).laneVisits;
  const [before,after]=[queued.slice(0,3),queued.slice(3)];
  await f.deliver(before.slice(0,1));
  await hold(f,action,values);
  // The first of these arrived earlier, but the phone never heard back.
  expect((await f.deliver(before)).map(row=>row.status)).toEqual(['duplicate','received','received']);
  expect((await f.deliver(after.map(row=>({...row,clientAt:new Date().toISOString()})))).every(row=>row.status==='received')).toBe(true);
  // A second delivery of the same phone's work changes nothing.
  const saved=f.stored();await f.deliver(before);expect(f.stored()).toEqual(saved);
  const data=await f.boot(f.keeper);
  expect(data.scores).toHaveLength(6);
  expect(data.scores.filter(score=>score.clientAt===before[0].clientAt)).toHaveLength(3);
  expect(data.grants).toEqual([expect.objectContaining({id:grant.id,revoked:false,expiresAt:grant.expiresAt})]);
  expect((await f.boot()).laneVisits).toEqual(visits);
  expect(data.events[0].hold).toEqual({state:action==='pause'?'paused':action==='postpone'?'postponed':'cancelled',...values});
  const live=await f.read<LiveField>(f.admin,base+'/live');
  expect(live.hold).toEqual(data.events[0].hold);
  expect(live.rows.map(row=>[row.id,row.total]).sort()).toEqual([[compound.id,37],[recurve.id,30],[home.id,14]]);
 });

 it('keeps the round an older event had before it moved',async()=>{
  const f=await visitingArcherFixture();
  await f.post(f.admin,'admin/events',{item:{id:'older',name:'Older event',date,timezone:'UTC',presetId:'two-ends',presetVersion:1,recordPolicy:'single',status:'active',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'}});
  f.sql.prepare("DELETE FROM aggregates WHERE collection='rounds' AND id='older'").run();
  expect(await get(f.env.DB,f.generation,'rounds','older')).toBeNull();
  const {_version:_none,...round}=(await f.boot()).rounds!.find(row=>row.eventId==='older') as Round&{_version:number};
  await f.post(f.admin,'event-management/older/operations/hold',{commandId:crypto.randomUUID(),eventId:'older',expectedGeneration:f.generation,kind:'event-hold',input:{action:'postpone',expectedVersion:1,newDate}});
  expect(round.policyDeclarations[0].effectiveAt).toBe(date+'T00:00:00.000Z');
  expect((await get<Round>(f.env.DB,f.generation,'rounds','older'))!.body).toEqual(round);
  const older=(await get<Event>(f.env.DB,f.generation,'events','older'))!;expect(older.body.date).toBe(newDate);
  // The ordinary editor can neither move a postponed event nor drop or invent a notice.
  const item={...older.body,_version:older.version};
  expect((await f.send(f.admin,'admin/events',{item:{...item,date}})).status).toBe(409);
  const {hold:_hold,...without}=item;await f.post(f.admin,'admin/events',{item:{...without,name:'Renamed'}});
  expect((await get<Event>(f.env.DB,f.generation,'events','older'))!.body).toMatchObject({name:'Renamed',hold:{state:'postponed',newDate}});
  await f.post(f.admin,'admin/events',{item:{...without,id:'newer',hold:{state:'cancelled',at:new Date().toISOString(),actorId:f.admin.id}}});
  expect((await get<Event>(f.env.DB,f.generation,'events','newer'))!.body).not.toHaveProperty('hold');
 });
});

describe('entries during a hold',()=>{
 it('stops new requests and approvals only while cancelled',async()=>{
  const f=await visitingArcherFixture();
  const request=(card:typeof recurve)=>({...f.registration(card,f.nora,'requested',''),newPerson:{...f.nora,bowTypes:[card.bow]}});
  await hold(f,'pause');const first=request(recurve);await f.post(f.guest,'event-management/registration',first);
  await hold(f,'postpone',{newDate});await f.post(f.guest,'event-management/registration',request(compound));
  await f.post(f.admin,'event-management/registration',f.registration(recurve,f.nora,'accepted','Open',1));
  await hold(f,'cancel',{note});
  const cancelled=async(user:User,body:object)=>{const reply=await f.send(user,'event-management/registration',body);return [reply.status,await reply.text()];};
  const closed=[409,expect.stringContaining('This event is cancelled, so no new entries can be added.')];
  expect(await cancelled(f.admin,place(f,'accepted'))).toEqual(closed);
  expect(await cancelled(f.admin,place(f,'waitlisted'))).toEqual(closed);
  expect(await cancelled(f.admin,f.registration(compound,f.nora,'accepted','Open',1))).toEqual(closed);
  expect(await cancelled(f.guest,f.registration(compound,f.nora,'requested','',1))).toEqual(closed);
  // A request saved before the cancellation still gets its original answer.
  await f.post(f.guest,'event-management/registration',first);
  // The archer can still see the event, and what happened to it.
  const view=await detail(f,f.guest);
  expect(view).toMatchObject({canRequest:false,allowedRegistrationStates:['withdrawn'],event:{hold:{state:'cancelled',note}}});
  expect(view.guestProfile).toBeUndefined();
  expect(await detail(f)).toMatchObject({canCreatePerson:false,allowedRegistrationStates:['waitlisted','declined','withdrawn']});
  expect((await f.read<{events:{event:object;canRequest:boolean}[]}>(f.stranger,'event-management')).events).toEqual([{event:expect.objectContaining({hold:{state:'cancelled',note}}),actions:[],canRequest:false}]);
  await f.post(f.guest,'event-management/registration',f.registration(recurve,f.nora,'withdrawn','Open',2));
  expect(await cancelled(f.admin,f.registration(recurve,f.nora,'accepted','Open',3))).toEqual(closed);
  await f.post(f.admin,'event-management/registration',{...f.registration(compound,f.nora,'declined','',1),definition:{...f.registration(compound,f.nora,'declined','').definition as object,decisionReason:'Event cancelled'}});
  await hold(f,'restore');
  await f.post(f.admin,'event-management/registration',place(f,'accepted'));
  expect((await detail(f,f.guest)).canRequest).toBe(true);
 });

 it('stops them for an event without managed registration too',async()=>{
  const f=await visitingArcherFixture(),items=(id:string,archerId:string,extra:object={})=>({item:{id,eventId:'older',archerId,bow:'Recurve',name:'Omar Private Reed',archerNumber:'12',division:'Open',distance:18,groupId:null,laneId:null,status:'accepted',shootingOrder:false,...extra}});
  await f.post(f.admin,'admin/events',{item:{id:'older',name:'Older event',date,timezone:'UTC',presetId:'two-ends',presetVersion:1,recordPolicy:'single',status:'active',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'}});
  await f.post(f.admin,'admin/entries',items('kept','omar'));
  await f.post(f.admin,'event-management/older/operations/hold',{commandId:crypto.randomUUID(),eventId:'older',expectedGeneration:f.generation,kind:'event-hold',input:{action:'cancel',reason:'No range',expectedVersion:1}});
  expect((await f.send(f.admin,'admin/entries',items('late','omar',{bow:'Compound'}))).status).toBe(409);
  const kept=(await get<Entry>(f.env.DB,f.generation,'entries','kept'))!;
  await f.post(f.admin,'admin/entries',{item:{...kept.body,_version:kept.version,status:'withdrawn'}});
  expect((await f.send(f.admin,'admin/entries',{item:{...kept.body,_version:kept.version+1,status:'accepted'}})).status).toBe(409);
 });

 it('moves a postponed event only through Postpone',async()=>{
  const f=await visitingArcherFixture();
  const save=async(day:string,name='Winter open')=>f.send(f.admin,'event-management/configuration',{id:eventId,commandId:crypto.randomUUID(),expectedVersion:(await eventRow(f)).version,expectedGeneration:f.generation,reason:'Details',
   definition:{name,date:day,timezone:'UTC',presetId:'two-ends',presetVersion:1,recordPolicy:'single'},host:{kind:'club',clubId,clubVersion:1,name:'Harbor Archers'},registrationOpen:true,guestRequests:true});
  await hold(f,'postpone',{newDate});
  expect((await save('2027-03-01')).status).toBe(409);
  expect((await save(newDate,'Winter open, new name')).status).toBe(200);
  expect((await detail(f)).event).toMatchObject({name:'Winter open, new name',date:newDate,hold:{state:'postponed',newDate}});
  await hold(f,'resume');expect((await save('2027-03-01')).status).toBe(200);
  // Once entries are accepted, the date is fixed again until the event is postponed.
  await f.post(f.admin,'event-management/registration',place(f,'accepted',0,{hostRef:{id:eventId,version:3}}));
  expect((await save(date)).status).toBe(409);
  await hold(f,'postpone',{newDate:date});expect((await detail(f)).event.date).toBe(date);
 });
});

describe('who learns about it',()=>{
 it('moves an event with entries only through Postpone, wherever it is edited',async()=>{
  const locked='Entries are already accepted, so the date and time zone are fixed here. To move the event, postpone it and choose the new date.';
  const f=await visitingArcherFixture(),fields={timezone:'UTC',presetId:'two-ends',presetVersion:1,recordPolicy:'single',status:'draft',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'};
  const read=async()=>(await get<Event>(f.env.DB,f.generation,'events','older'))!;
  const save=async(changes:object)=>{const {body,version}=await read();return f.send(f.admin,'admin/events',{item:{...body,_version:version,...changes}});};
  const turn=async(action:HoldAction,values:object={})=>f.post(f.admin,'event-management/older/operations/hold',{commandId:crypto.randomUUID(),eventId:'older',expectedGeneration:f.generation,kind:'event-hold',input:{action,expectedVersion:(await read()).version,...values}});
  await f.post(f.admin,'admin/events',{item:{id:'older',name:'Older event',date,...fields}});
  // A draft without entries is still being planned.
  expect((await save({date:'2026-12-20',timezone:'America/New_York'})).status).toBe(200);expect((await save({date,timezone:'UTC'})).status).toBe(200);
  await f.post(f.admin,'admin/entries',{item:{id:'older-entry',eventId:'older',archerId:'omar',name:omar.name,archerNumber:'7',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false}});
  const refused=async(changes:object)=>{const before=await read(),reply=await save(changes);expect(reply.status).toBe(409);expect(await reply.text()).toContain(locked);expect(await read()).toEqual(before);};
  await refused({date:newDate});await refused({timezone:'America/New_York'});
  await turn('pause');await refused({date:newDate});await turn('resume');await refused({date:newDate});
  expect((await save({name:'Renamed'})).status).toBe(200);
  await turn('postpone',{newDate});expect((await read()).body.date).toBe(newDate);await turn('resume');await refused({date});
  // An event managed in Events gets the same answer.
  await f.enter('Open');const managed=await eventRow(f);
  const reply=await f.send(f.admin,'admin/events',{item:{...managed.body,_version:managed.version,date:newDate}});expect(reply.status).toBe(409);expect(await reply.text()).toContain(locked);
 });

 it('shows the public only the state, date and note, and only through a working link',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const settings={spectatorSharing:true,venueSharing:true,participantPublished:false,spectatorPublished:true,venuePublished:false,pageSize:10,dwellSeconds:15,reducedMotion:false};
  const audience=async(patch:object)=>f.post(f.admin,`events/${eventId}/audiences`,{commandId:crypto.randomUUID(),expectedVersion:(await eventRow(f)).version,reason:'Share',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',settings:{...settings,...patch}});
  await audience({});
  const {publicToken,venueToken}=(await eventRow(f)).body;
  const open=async(token?:string)=>f.read<AudienceResults>(f.stranger,'public/'+token);
  expect((await open(publicToken)).event).not.toHaveProperty('hold');
  for(const [action,values] of states){
   await hold(f,action,values);
   const row=(await eventRow(f)).body,shown={state:row.hold!.state,...values};
   // The same link and code keep working in every state, and give away no account or time.
   expect([row.publicToken,row.venueToken]).toEqual([publicToken,venueToken]);
   for(const token of [publicToken,venueToken])expect((await open(token)).event).toMatchObject({date:row.date,hold:shown});
   expect((await open(publicToken)).event.hold).toEqual(shown);
  }
  const text=JSON.stringify(await open(publicToken));
  for(const secret of ['Range flooded','actorId'])expect(text).not.toContain(secret);
  // An archer's own account sees the same notice, without who set it.
  expect((await f.boot(f.guest)).events[0].hold).toEqual({state:'cancelled',note});
  await audience({spectatorSharing:false});
  const refused=await f.get(f.stranger,'public/'+publicToken);
  expect(refused.status).toBe(404);expect(await refused.text()).not.toContain(note);
 });

 it('shows the notice with published results',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await f.deliver(await f.operations(await f.assign()));
  await f.post(f.admin,`events/${eventId}/audiences`,{commandId:crypto.randomUUID(),expectedVersion:(await eventRow(f)).version,reason:'Share',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',
   settings:{spectatorSharing:true,venueSharing:false,participantPublished:false,spectatorPublished:true,venuePublished:false,pageSize:10,dwellSeconds:15,reducedMotion:false}});
  await hold(f,'cancel',{note});await f.post(f.admin,'publish',{eventId,roundId:eventId});
  const view=await f.read<AudienceResults>(f.stranger,'public/'+(await eventRow(f)).body.publicToken);
  expect(view).toMatchObject({mode:'published',event:{hold:{state:'cancelled',note}}});expect(view.rows).toHaveLength(3);
 });

 it('publishes a completed round through the staged review while cancelled',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await f.deliver(await f.operations(await f.assign()));
  await f.post(f.admin,`events/${eventId}/audiences`,{commandId:crypto.randomUUID(),expectedVersion:(await eventRow(f)).version,reason:'Share',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',
   settings:{spectatorSharing:true,venueSharing:false,participantPublished:false,spectatorPublished:true,venuePublished:false,pageSize:10,dwellSeconds:15,reducedMotion:false}});
  await hold(f,'cancel',{note});
  const reviews=base+'/operations/publication-reviews',reviewId=crypto.randomUUID(),round=(await f.read<{rounds:{version:number}[]}>(f.admin,base+'/operations/review?kind=publish')).rounds[0];
  let review=await f.post<PublicationReviewView>(f.admin,reviews,{reviewId,roundId:eventId,expectedGeneration:f.generation,expectedVersion:round.version});
  while(review.status==='building')review=await f.post(f.admin,reviews+'/'+reviewId+'/advance',{expectedGeneration:f.generation,after:review.after});
  await f.post(f.admin,reviews+'/'+reviewId+'/publish',{commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind:'publish-reviewed',input:{reviewId,roundId:eventId,expectedVersion:round.version,sourceRevision:review.preview!.sourceRevision,digest:review.preview!.digest,reason:'Final results'}});
  const view=await f.read<AudienceResults>(f.stranger,'public/'+(await eventRow(f)).body.publicToken);
  expect(view).toMatchObject({mode:'published',event:{hold:{state:'cancelled',note}}});expect(view.rows).toHaveLength(3);
 });

 it('tells an unrelated account nothing',async()=>{
  const f=await visitingArcherFixture();await hold(f,'cancel',{note});
  for(const user of [f.keeper,f.stranger,f.guest]){
   const reply=await f.send(user,path,await command(f,'restore'));
   expect(reply.status).toBe(403);expect(await reply.text()).not.toContain('cancelled');
  }
  expect((await f.boot(f.keeper)).events).toEqual([]);
  const unknown=await f.get(f.keeper,base);expect(unknown.status).toBe(403);expect(await unknown.text()).not.toContain(note);
 });
});

/** An official whose permissions are set exactly, over a database that can lose a reply. */
async function official(actions:EventAction[]=['configure']){
 const f=await eventReviewFixture();
 const authority={...f.authority,actions,history:f.authority.history.map(row=>({...row,definition:{...row.definition,actions}}))};
 f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='eventAuthorities' AND id=?").run(JSON.stringify(authority),authority.id);
 const version=(await get<Event>(f.db,1,'events','north'))!.version;
 const request=(input:object={action:'pause',note})=>({commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:1,kind:'event-hold',input:{expectedVersion:version,...input}});
 return {...f,request,send:(body:object,user:User=f.manager)=>holdEvent(f.env,user,'north',body),saved:async()=>(await get<Event>(f.db,1,'events','north'))!.body};
}
describe('permission and retries',()=>{
 it('needs the permission that configures the event',async()=>{
  const allowed=await official();await allowed.send(allowed.request());expect((await allowed.saved()).hold).toMatchObject({state:'paused',actorId:allowed.manager.id});
  const refused=await official(['prepare','assign-tasks','register','correct','rule','publish','audience','monitor','manage-access']),before=refused.counts();
  await expect(refused.send(refused.request())).rejects.toMatchObject({status:403});
  await expect(refused.send(refused.request(),refused.other)).rejects.toMatchObject({status:403});
  await expect(holdEvent(refused.env,refused.manager,'south',{...refused.request(),eventId:'south'})).rejects.toMatchObject({status:403});
  expect(refused.counts()).toEqual(before);expect(await refused.saved()).not.toHaveProperty('hold');
 });
 it('returns the original receipt after a lost reply and applies it once',async()=>{
  const f=await official(),command=f.request();f.lose();
  const receipt=await f.send(command),after=f.counts();
  expect(receipt).toMatchObject({commandId:command.commandId,result:{hold:{state:'paused',note}}});
  expect(await f.send(command)).toEqual(receipt);
  // The retry still answers after the event has moved on.
  await f.send(f.request({action:'resume',expectedVersion:receipt.result.version}));
  expect((await f.send(command)).result).toEqual(receipt.result);
  expect(await f.saved()).not.toHaveProperty('hold');
  await expect(f.send({...command,input:{...command.input,note:'Different'}})).rejects.toMatchObject({status:409});
  await expect(f.send(command,f.owner)).rejects.toMatchObject({status:403});
  expect(f.counts()).not.toEqual(after);
 });
 it('lets one of two officials win',async()=>{
  const f=await official();f.before(async()=>{await f.send(f.request({action:'cancel',reason:'Storm'}),f.owner);});
  await expect(f.send(f.request())).rejects.toMatchObject({status:409});
  expect((await f.saved()).hold).toMatchObject({state:'cancelled',actorId:f.owner.id});
  expect(f.sql.prepare("SELECT actor_id FROM audit WHERE kind='event-hold-changed'").all()).toEqual([{actor_id:f.owner.id}]);
 });
});

describe('restoring a workspace',()=>{
 async function moved(){
  const f=await visitingArcherFixture();
  // An affiliation reviewed for the first date stays valid through the move and a later decision.
  const captured=place(f,'waitlisted'),member={...captured,definition:{...captured.definition as object,representation:{kind:'club',clubId,clubVersion:1,name:'Harbor Archers'},representationSource:{kind:'membership',membershipId:'omar-membership',membershipVersion:1,periodId:'joined',effectiveOn:date}}};
  await f.post(f.admin,'event-management/registration',member);
  await hold(f,'pause',{note});await hold(f,'postpone',{newDate});
  await f.post(f.admin,'event-management/registration',{...member,commandId:crypto.randomUUID(),expectedVersion:1,definition:{...member.definition,state:'accepted'}});
  await hold(f,'cancel');await hold(f,'restore');await hold(f,'cancel',{note});
  return f;
 }
 it('keeps the state and its history through two restores',async()=>{
  const f=await moved(),bundle=await exportBundle(f.env,f.admin),first=await restoreTarget(),second=await restoreTarget();
  await restoreBundle(first.env,first.admin,structuredClone(bundle));
  await restoreBundle(second.env,second.admin,structuredClone(await exportBundle(first.env,first.admin)));
  for(const target of [first,second]){
   const {generation}=await site(target.env.DB),event=(await get<Event>(target.env.DB,generation,'events',eventId))!;
   expect(event.body).toMatchObject({date:newDate,hold:{state:'cancelled',note,actorId:f.admin.id}});
   const command={commandId:crypto.randomUUID(),eventId,expectedGeneration:generation,kind:'event-hold',input:{action:'restore',reason:'Range reopened',expectedVersion:event.version}};
   if(target===second){await holdEvent(target.env,target.admin,eventId,command);expect((await get<Event>(target.env.DB,generation,'events',eventId))!.body).not.toHaveProperty('hold');}
  }
 });
 const edit=(row:{body:string},change:(body:any)=>void)=>{const body=JSON.parse(row.body);change(body);row.body=JSON.stringify(body);};
 // Rewrites what the official sent and gives it a matching fingerprint.
 const resend=(row:{body:string},change:(submitted:any)=>void)=>edit(row,({eventOperation})=>{change(eventOperation.submitted);eventOperation.requestHash=createHash('sha256').update(sorted(eventOperation.submitted)).digest('hex');});
 it('refuses a state that its history does not explain',async()=>{
  const f=await moved(),bundle=await exportBundle(f.env,f.admin);
  const last=(copy:Bundle)=>copy.journal.filter(row=>row.collection==='events').at(-1)!;
  const both=(copy:Bundle,change:(body:any)=>void)=>{edit(last(copy),change);for(const event of copy.collections.events)if((event as Event).id===eventId)change(event);};
  const decision=(copy:Bundle)=>copy.audit.filter(row=>row.kind==='event-hold-changed').at(-1)!;
  // Rewrites one earlier step and both decisions that describe it, so only the step itself is wrong.
  const step=(copy:Bundle,index:number,change:(event:any)=>void)=>{
   const decisions=copy.audit.filter(item=>item.kind==='event-hold-changed'),row=copy.journal.find(item=>item.collection==='events'&&item.mutation_id===decisions[index].mutation_id)!;
   edit(row,change);const {hold,date}=JSON.parse(row.body);
   decisions[index].after_json=decisions[index+1].before_json=JSON.stringify({eventId,hold:hold??null,date});
  };
  const decisions=(copy:Bundle)=>copy.audit.filter(row=>row.kind==='event-hold-changed');
  const request=(copy:Bundle)=>copy.journal.find(row=>row.collection==='_commits'&&row.mutation_id===decision(copy).mutation_id&&row.body.includes('eventOperation'))!;
  const forgeries:Record<string,(copy:Bundle)=>void>={
   'another state':copy=>both(copy,event=>{event.hold.state='paused';}),
   'another note':copy=>both(copy,event=>{event.hold.note='All clear';}),
   'an unusable notice':copy=>step(copy,0,event=>{event.hold.note='x'.repeat(281);}),
   'a cancelled event paused without being restored':copy=>step(copy,3,event=>{event.hold={state:'paused',at:'2026-12-01T10:00:00.000Z',actorId:f.admin.id};}),
   'another date':copy=>both(copy,event=>{event.date='2027-05-05';}),
   'another change hidden in the same step':copy=>both(copy,event=>{event.name='Other name';}),
   'another decision':copy=>{decision(copy).after_json=JSON.stringify({eventId,hold:null,date:newDate});},
   'another person':copy=>{decision(copy).actor_id=f.keeper.id;},
   'no reason':copy=>{decision(copy).reason=null;},
   'no decision':copy=>{copy.audit=copy.audit.filter(row=>row!==decision(copy));},
   'a decision without a change':copy=>{copy.audit.push({...decision(copy),id:'extra',mutation_id:copy.journal[0].mutation_id});},
   'a removed notice':copy=>both(copy,event=>{delete event.hold;}),
   // Each of these agrees with itself everywhere except the official's own retained command.
   'a cancellation credited to someone else':copy=>{both(copy,event=>{event.hold.actorId=f.keeper.id;});decision(copy).actor_id=f.keeper.id;
    decision(copy).after_json=JSON.stringify({eventId,hold:JSON.parse(last(copy).body).hold,date:newDate});},
   'another reason for cancelling':copy=>{decision(copy).reason='Not enough archers';},
   'a restoration credited to someone else':copy=>{decisions(copy)[3].actor_id=f.keeper.id;},
   'another reason for restoring':copy=>{decisions(copy)[3].reason='Someone asked';},
   'a public note nobody wrote':copy=>{both(copy,event=>{event.hold.note='All clear';});decision(copy).after_json=JSON.stringify({eventId,hold:JSON.parse(last(copy).body).hold,date:newDate});},
   'another action':copy=>step(copy,0,event=>{event.hold.state='postponed';}),
   'a new date nobody chose':copy=>{
    const moved='2027-02-02',shift=(event:any)=>{if(event?.date===newDate)event.date=moved;if(event?.hold?.newDate)event.hold.newDate=moved;};
    for(const row of copy.journal)if(row.collection==='events')edit(row,shift);
    for(const event of copy.collections.events)shift(event);
    for(const row of decisions(copy)){for(const key of ['before_json','after_json'] as const){const value=JSON.parse(row[key]!);shift(value);row[key]=JSON.stringify(value);}}},
   'a removed command':copy=>{copy.journal=copy.journal.filter(row=>row!==request(copy));},
   'a command changed without its fingerprint':copy=>{edit(request(copy),body=>{body.eventOperation.submitted.input.reason='Not enough archers';});decision(copy).reason='Not enough archers';},
   'a result the command never returned':copy=>edit(request(copy),body=>{body.eventOperation.result.version++;}),
   'a command without a change':copy=>{const other=copy.journal.find(row=>row.collection==='_commits'&&row.mutation_id===copy.journal[0].mutation_id)!;
    edit(other,body=>{body.kind='event-hold-changed';body.eventOperation=JSON.parse(request(copy).body).eventOperation;});},
'an earlier version':copy=>resend(request(copy),sent=>{sent.input.expectedVersion--;}),
   'another command':copy=>resend(request(copy),sent=>{sent.commandId=crypto.randomUUID();}),
   'a command for another event':copy=>resend(request(copy),sent=>{sent.eventId='older';}),
   'a command for another workspace history':copy=>resend(request(copy),sent=>{sent.expectedGeneration++;}),
  };
  // With the file's own checksum made right again, the history itself must give each one away.
  const answers=await Promise.all(Object.entries(forgeries).map(async([name,change])=>{
   const copy=structuredClone(bundle),target=await restoreTarget();change(copy);
   const {checksum:_checksum,...body}=copy;copy.checksum=await hash(JSON.stringify(body));
   return [name,await restoreBundle(target.env,target.admin,copy).then(()=>'restored',error=>error.message)];
  }));
  expect(answers).toEqual(Object.keys(forgeries).map(name=>[name,'A paused, postponed or cancelled event does not match its retained history.']));
 });
 it('refuses a command that could not have been given in that state',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');await hold(f,'pause',{note});await hold(f,'resume');
  const copy=structuredClone(await exportBundle(f.env,f.admin)),ended=copy.audit.filter(row=>row.kind==='event-hold-changed').at(-1)!;
  // Only a cancelled event is restored. This one was paused, so it was resumed.
  resend(copy.journal.find(row=>row.collection==='_commits'&&row.mutation_id===ended.mutation_id&&row.body.includes('eventOperation'))!,sent=>{sent.input={...sent.input,action:'restore',reason:'Range reopened'};});ended.reason='Range reopened';
  const {checksum:_checksum,...body}=copy,target=await restoreTarget();copy.checksum=await hash(JSON.stringify(body));
  await expect(restoreBundle(target.env,target.admin,copy)).rejects.toThrow('A paused, postponed or cancelled event does not match its retained history.');
 });
});
