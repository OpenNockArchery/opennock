import {describe,expect,it} from 'vitest';
import type {Entry,Person} from '../src/domain/types';
import {app} from '../src/server/index';
import {compound,eventId,home,recurve,visitingArcherFixture} from './visiting-archer-fixture';

type Fixture=Awaited<ReturnType<typeof visitingArcherFixture>>;
/** Refused with this status, and no record, audit or revision changed. */
async function refused(f:Fixture,response:Response|Promise<Response>,status:number,message:string){
 const saved=()=>['site','aggregates','journal','audit','operations'].map(table=>f.sql.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
 const before=saved(),reply=await response,text=await reply.text();
 expect(reply.status,text).toBe(status);expect(text).toContain(message);
 expect(saved()).toEqual(before);
}
const person=async(f:Fixture)=>(await f.boot()).people.find(row=>row.id==='omar') as Person&{_version:number};
const entry=async(f:Fixture,id:string)=>(await f.boot()).entries.find(row=>row.id===id) as Entry&{_version:number};

describe('records the general editor may not replace',()=>{
 it('leaves a managed registration to the registration command',async()=>{
  const f=await visitingArcherFixture();
  await f.post(f.guest,'event-management/registration',{...f.registration(compound,f.nora,'requested',''),newPerson:{...f.nora,bowTypes:[compound.bow]}});
  const item:Entry={id:compound.id,eventId,archerId:f.nora.id,name:f.nora.name,archerNumber:'41',bow:compound.bow,division:'',distance:18,unit:'m',face:'40 cm',status:'accepted',groupId:null,laneId:null,shootingOrder:false};
  // A requested entry ID is not permission to create the entry, under that ID or another.
  for(const attempt of [item,{...item,id:'second-id'}])await refused(f,f.send(f.admin,'admin/entries',{item:attempt}),409,'registration');
  await f.post(f.admin,'event-management/registration',f.registration(compound,f.nora,'accepted','Open',1));
  const accepted=await entry(f,compound.id);
  for(const attempt of [{...accepted,name:'Silent replacement'},{...accepted,status:'disqualified'}])
   await refused(f,f.send(f.admin,'admin/entries',{item:attempt}),409,'registration');
  const event=(await f.boot()).events.find(row=>row.id===eventId)!;
  await refused(f,f.send(f.admin,'admin/events',{item:{...event,name:'Silent replacement'}}),409,'Use Event details');
 });

 it('refuses evidence, which only an upload and review may write',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const item={id:'typed-in',name:'card.png',eventId,entryId:recurve.id,slot:'A',kind:'scorecard'};
  await refused(f,f.send(f.admin,'admin/evidence',{item}),409,'Use evidence upload');
 });

 it('never gives guardian or coach access to an unknown, inactive or unqualified account',async()=>{
  const f=await visitingArcherFixture(),omar=await person(f),gone=f.account('former-coach','Former coach','coach');
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(gone.id);
  for(const change of [{guardianIds:['joins-later']},{coachIds:['joins-later']},{guardianIds:[gone.id]},{coachIds:[gone.id]},
   {coachIds:[f.stranger.id]},{guardianIds:[f.guest.id,'joins-later']}])
   await refused(f,f.send(f.admin,'admin/people',{item:{...omar,...change}}),409,'account or coaching role changed');
  // The same edit is accepted for accounts that qualify.
  const coach=f.account('coach','Robin Coach','coach');
  await f.post(f.admin,'admin/people',{item:{...omar,guardianIds:[f.stranger.id],coachIds:[coach.id]}});
  expect(await person(f)).toMatchObject({guardianIds:[f.stranger.id],coachIds:[coach.id]});
 });
});

describe('saved score work',()=>{
 it('is not uploaded while the browser is signed in as another account',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  const operations=await f.operations(await f.assign(),[recurve]);
  await f.boot(f.keeper);
  const upload=(expected:string)=>Promise.resolve(app.request('/api/operations',{method:'POST',
   headers:{Origin:f.env.APP_ORIGIN!,'Content-Type':'application/json','X-OpenNock-User':expected},body:JSON.stringify({operations})},f.env));
  await refused(f,upload(f.admin.id),401,'signed in with a different account');
  const reply=await upload(f.keeper.id);
  expect(reply.status).toBe(200);
  expect(await reply.json()).toMatchObject({receipts:operations.map(op=>({operationId:op.id,status:'received'}))});
 });

 it('never gives a sorted import a shooting order through a correction',async()=>{
  const f=await visitingArcherFixture();await f.enter('Open');
  await f.deliver(await f.operations(await f.assign(),[recurve]));
  f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.sortedImport',json('true'),'$.source','paper') WHERE collection='scores'").run();
  const score=(await f.boot()).scores.find(row=>row.end===1)!;
  const correct=(changes:object)=>f.send(f.admin,'corrections',{operationId:crypto.randomUUID(),scoreId:score.id,expectedRevision:1,
   marks:score.marks,orderKnown:false,outOfOrder:false,reason:'Checked against the card',...changes});
  for(const changes of [{orderKnown:true},{outOfOrder:true}])await refused(f,correct(changes),400,'Sorted scores have no recorded shooting order');
  expect((await correct({})).status).toBe(200);
 });
});

describe('a starting lane',()=>{
 async function lanes(){
  const f=await visitingArcherFixture();await f.enter('Open');
  await f.post(f.admin,'admin/lanes',{item:{id:'lane-one',name:'1',distance:18,unit:'m',face:'40 cm'}});
  const move=async(entryId:string)=>f.send(f.admin,'starting-lane',{entryId,expectedVersion:(await entry(f,entryId))._version,laneId:'lane-one',reason:'Move on the line'});
  return {...f,move};
 }

 it('is set through the group for a grouped entry',async()=>{
  const f=await lanes();
  await f.post(f.admin,'admin/groups',{item:{id:'group-a',eventId,name:'A',laneId:null,entryIds:[home.id]},expectedAssignments:[{entryId:home.id,groupId:null,laneId:null}]});
  await refused(f,f.move(home.id),409,'lane comes from their group');
  expect((await f.move(recurve.id)).status).toBe(200);
 });

 it('stays put once scoring is assigned, and after scores arrive',async()=>{
  const f=await lanes(),grant=await f.assign();
  await refused(f,f.move(recurve.id),409,'Scoring is already set up');
  await f.deliver(await f.operations(grant,[recurve]));
  await refused(f,f.move(recurve.id),409,'Scoring has started');
 });
});
