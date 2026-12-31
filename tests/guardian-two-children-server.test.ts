import {describe,expect,it} from 'vitest';
import {progressRecords} from '../src/domain/coaching';
import type {EventRegistration} from '../src/domain/event-management';
import type {PracticeLibrary} from '../src/domain/quick-practice';
import type {Bootstrap,Grant,Person,User} from '../src/domain/types';
import {eventId,memberName,visitingArcherFixture,type Card} from './visiting-archer-fixture';

// Two children, each with one bow and arrows that total differently:
// June 10+10+9+8 = 37, Theo 5+4+3+2 = 14.
const june:Card={id:'june-recurve',bow:'Recurve',ends:[['10','10'],['9','8']]};
const theo:Card={id:'theo-recurve',bow:'Recurve',ends:[['5','4'],['3','2']]};
const children=[
 {id:'june',name:'June Private Hale',card:june,number:'21',total:37},
 {id:'theo',name:'Theo Private Hale',card:theo,number:'22',total:14},
] as const;
type Child=typeof children[number];

async function family(){
 const f=await visitingArcherFixture(),parent=f.account('parent','Pat Hale','participant');
 for(const child of children)await f.post(f.admin,'admin/people',{item:{id:child.id,name:child.name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[parent.id]} satisfies Person});
 const command=async(child:Child,state:EventRegistration['state'],expectedVersion=0,personId:string=child.id)=>({
  id:'registration-'+child.card.id,commandId:crypto.randomUUID(),expectedVersion,expectedGeneration:f.generation,reason:'Family entry',
  definition:{eventId,entryId:child.card.id,personId,bow:'Recurve',state,hostRef:{id:eventId,version:1},
   representation:{kind:'independent'},representationSource:{kind:'declared'},decisionReason:null,
   // Only the organizer sets a division, when accepting.
   setup:{name:child.name,archerNumber:child.number,division:state==='requested'?'':'Open',distance:18,unit:'m',face:'40 cm',shootingOrder:false}},
 });
 /** The guardian asks for a place and the organizer accepts it. */
 async function enter(child:Child){
  await f.post(parent,'event-management/registration',await command(child,'requested'));
  await f.post(f.admin,'event-management/registration',await command(child,'accepted',1));
 }
 async function score(){
  const {item:grant}=await f.post<{item:Grant}>(f.admin,'admin/grants',{item:{id:'family-keeper',userId:f.keeper.id,keeperId:f.keeper.id,
   keeperName:f.keeper.name,eventId,roundId:eventId,entryIds:[june.id,theo.id],slot:'A',mode:'digital',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}});
  const receipts=await f.deliver(await f.operations(grant,[june,theo]));
  expect(receipts.map(receipt=>receipt.status)).toEqual(['received','received','received','received']);
 }
 /** Recorded practice rounds count towards progress once both ends are in. */
 const practised=async()=>f.post(f.admin,'coaching/activity',{id:crypto.randomUUID(),eventId,roundId:eventId,environment:'practice',occurredOn:'2026-12-12',
  expectedPreviousId:null,reason:'Family practice',expectedRevision:(await f.boot()).revision});
 const note=(child:Child,text:string,commandId:string=crypto.randomUUID())=>({id:'note-'+commandId,commandId,expectedVersion:0,entryId:child.card.id,eventId,roundId:eventId,end:1,kind:'reflection',text});
 const goal=(child:Child,target:number)=>({id:'goal-'+child.id,commandId:crypto.randomUUID(),expectedVersion:0,archerId:child.id,type:'score',target,
  startsOn:'2026-12-01',due:'2026-12-31',text:'Goal for '+child.id,criteria:{presetId:'two-ends',presetVersion:1,bow:'Recurve',distance:18,unit:'m',face:'40 cm',environments:['practice'],doubleOnly:false}});
 /** The person editor in Administration, which is how a link is changed. */
 async function link(personId:string,guardianIds:string[]){
  const person=(await f.boot()).people.find(row=>row.id===personId) as Person&{_version:number};
  await f.post(f.admin,'admin/people',{item:{...person,guardianIds}});
 }
 /** Everything the workspace holds that belongs to one child. */
 const held=(child:Child)=>f.sql.prepare(`SELECT collection,id,version,body FROM aggregates WHERE
   collection='people' AND id=? OR collection IN ('entries','scores','notes','laneVisits') AND (id=? OR json_extract(body,'$.entryId')=?)
   OR collection='eventRegistrations' AND json_extract(body,'$.personId')=? OR collection='goals' AND json_extract(body,'$.archerId')=?
   ORDER BY collection,id`).all(child.id,child.card.id,child.card.id,child.id,child.id);
 return {...f,parent,command,enter,score,practised,note,goal,link,held};
}
type Family=Awaited<ReturnType<typeof family>>;
/** What the guardian's own workspace copy holds, grouped by child. */
function seen(data:Bootstrap){
 return {
  people:data.people.map(row=>row.id).sort(),
  entries:data.entries.map(row=>row.id+':'+row.archerId).sort(),
  scores:data.scores.map(row=>row.entryId+' '+row.end+' '+row.marks.map(mark=>mark.symbol).join(',')).sort(),
  notes:data.notes.map(row=>row.entryId+' '+row.text).sort(),
  goals:data.goals.map(row=>row.archerId+' '+row.target).sort(),
 };
}
const progress=(data:Bootstrap,id:string)=>progressRecords(data,id).filter(row=>row.achievement).map(row=>[row.entryId,row.achievement!.value]);
async function refused(response:Response|Promise<Response>,status:number){const reply=await response;expect(reply.status,(await reply.text()).slice(0,200)).toBe(status);}

/** A scorer hands the guardian one temporary card for one child. */
async function practiceCard(f:Family,child:Child,value:'7'|'6'){
 const quick=async<T,>(user:User,body:object)=>f.post<T>(user,'quick-practice',{siteId:f.siteId,generation:f.generation,actor:user.id,...body});
 const now=Date.now(),id=crypto.randomUUID(),code='A3C4';
 await quick(f.keeper,{action:'save',practice:{id,created:now,ends:1,perEnd:1,distance:18,unit:'m',guests:[{name:child.name,code}],
  changes:[{id:crypto.randomUUID(),at:now,code,end:1,values:[value],kind:'enter'}],finished:true}});
 const {token}=await quick<{token:string}>(f.keeper,{action:'share',id,guest:code});
 return {token,redeem:(person:string)=>f.send(f.parent,'quick-practice',{siteId:f.siteId,generation:f.generation,actor:f.parent.id,action:'redeem',token,person})};
}
const library=async(f:Family)=>(await f.post<PracticeLibrary>(f.parent,'quick-practice',{siteId:f.siteId,generation:f.generation,actor:f.parent.id,action:'library',offset:0}))
 .cards.map(row=>row.person+' '+row.card.round.flat().join(',')).sort();

describe('one guardian with two children',()=>{
 it('sees and registers both children and no one else',async()=>{
  const f=await family();
  expect((await f.boot(f.parent)).people.map(row=>row.id).sort()).toEqual(['june','theo']);
  const detail=await f.read<{people:{id:string}[];registrations:unknown[];canRequest:boolean}>(f.parent,'event-management/'+eventId);
  expect(detail.people.map(row=>row.id).sort()).toEqual(['june','theo']);
  expect(detail).toMatchObject({canRequest:true,registrations:[]});

  // Another member's child, and an account with no link, are both refused.
  await refused(f.send(f.parent,'event-management/registration',await f.command(children[0],'requested',0,'omar')),403);
  await refused(f.send(f.stranger,'event-management/registration',await f.command(children[0],'requested')),403);
  for(const child of children)await f.enter(child);
  const after=await f.read<{registrations:{personId:string;state:string}[]}>(f.parent,'event-management/'+eventId);
  expect(after.registrations.map(row=>[row.personId,row.state]).sort()).toEqual([['june','accepted'],['theo','accepted']]);
  expect((await f.boot(f.parent)).entries.map(row=>row.id+':'+row.archerId).sort()).toEqual([june.id+':june',theo.id+':theo']);
  // A guardian registers and follows. The link gives no scoring right.
  expect((await f.boot(f.parent)).grants).toEqual([]);
 });

 it('keeps each child’s scores, notes and progress under that child',async()=>{
  const f=await family();
  for(const child of children)await f.enter(child);
  await f.score();await f.practised();
  await f.post(f.parent,'notes',f.note(children[0],'June held the sight still.'));
  const theoBefore=f.held(children[1]);
  await f.post(f.parent,'goals',f.goal(children[0],36));
  expect(f.held(children[1])).toEqual(theoBefore);
  const juneBefore=f.held(children[0]);
  await f.post(f.parent,'notes',f.note(children[1],'Theo stopped early.'));
  await f.post(f.parent,'goals',f.goal(children[1],20));
  expect(f.held(children[0])).toEqual(juneBefore);

  const data=await f.boot(f.parent);
  expect(seen(data)).toEqual({
   people:['june','theo'],entries:[june.id+':june',theo.id+':theo'],
   scores:[june.id+' 1 10,10',june.id+' 2 9,8',theo.id+' 1 5,4',theo.id+' 2 3,2'],
   notes:[june.id+' June held the sight still.',theo.id+' Theo stopped early.'],
   goals:['june 36','theo 20'],
  });
  for(const child of children)expect(progress(data,child.id)).toEqual([[child.card.id,child.total]]);
  // Each note captured the end it was written about: June's 10+10 and Theo's 5+4.
  expect([june,theo].map(card=>data.notes.find(row=>row.entryId===card.id)!.history![0].context.total)).toEqual([20,9]);
  expect(JSON.stringify(data)).not.toContain(memberName);
  // A note filed against one child's entry and the other child's card is not accepted.
  await refused(f.send(f.parent,'notes',{...f.note(children[0],'Wrong child'),id:'note-'+data.notes.find(row=>row.entryId===theo.id)!.history![0].id,expectedVersion:1}),403);
 });

 it('ends access to one child only when that link is removed',async()=>{
  const f=await family();
  for(const child of children)await f.enter(child);
  await f.score();await f.practised();
  for(const child of children){
   await f.post(f.parent,'notes',f.note(child,'Note for '+child.id,'first-'+child.id));
   await f.post(f.parent,'goals',f.goal(child,child.total));
  }
  const june1=await practiceCard(f,children[0],'7'),theo1=await practiceCard(f,children[1],'6');
  expect((await june1.redeem('june')).status).toBe(200);expect((await theo1.redeem('theo')).status).toBe(200);
  expect(await library(f)).toEqual(['june 7','theo 6']);
  const withBoth=await f.boot(f.parent),theoStored=f.held(children[1]),juneStored=f.held(children[0]);

  await f.link('june',[]);

  // Removing the link changes the profile and nothing the children recorded.
  expect(f.held(children[0]).filter(row=>row.collection!=='people')).toEqual(juneStored.filter(row=>row.collection!=='people'));
  expect(f.held(children[1])).toEqual(theoStored);
  const data=await f.boot(f.parent);
  expect(seen(data)).toEqual({people:['theo'],entries:[theo.id+':theo'],scores:[theo.id+' 1 5,4',theo.id+' 2 3,2'],
   notes:[theo.id+' Note for theo'],goals:['theo 14']});
  expect(progress(data,'theo')).toEqual(progress(withBoth,'theo'));
  expect(JSON.stringify(data)).not.toContain('June Private Hale');
  expect(await library(f)).toEqual(['theo 6']);

  const detail=await f.read<{people:{id:string}[];registrations:{personId:string}[]}>(f.parent,'event-management/'+eventId);
  expect([detail.people.map(row=>row.id),detail.registrations.map(row=>row.personId)]).toEqual([['theo'],['theo']]);
  await refused(f.get(f.parent,'event-management/'+eventId+'/relationship?kind=registration&targetId=june&bow=Recurve'),403);
  await refused(f.get(f.parent,'event-management/'+eventId+'/history?kind=registration&id=registration-'+june.id),403);
  await refused(f.send(f.parent,'event-management/registration',await f.command(children[0],'withdrawn',2)),403);
  await refused(f.send(f.parent,'notes',f.note(children[0],'After removal')),403);
  // An identical retry of an earlier note must not hand June's note back.
  await refused(f.send(f.parent,'notes',f.note(children[0],'Note for june','first-june')),403);
  await refused(f.send(f.parent,'goals',{...f.goal(children[0],30),id:'goal-june-2'}),403);
  const late=await practiceCard(f,children[0],'7');
  expect((await late.redeem('june')).status).toBe(404);

  // The other child still works, and doing so leaves June's records alone.
  const juneAfter=f.held(children[0]);
  await f.post(f.parent,'notes',f.note(children[1],'Theo again'));
  await f.post(f.parent,'event-management/registration',await f.command(children[1],'withdrawn',2));
  expect(f.held(children[0])).toEqual(juneAfter);
  expect((await f.read<{registrations:{state:string}[]}>(f.parent,'event-management/'+eventId)).registrations.map(row=>row.state)).toEqual(['withdrawn']);
 });
});
