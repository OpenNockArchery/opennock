import {expect,it} from 'vitest';
import type {Bootstrap,User} from '../src/domain/types';
import {clubId,date,eventId,home,recurve,savesArriving,visitingArcherFixture} from './visiting-archer-fixture';

type Versioned<T>=T&{_version:number};
type Command={user:User;path:string;body:object;done?:(reply:any)=>void};
async function workspace(){
 const f=await visitingArcherFixture();await f.enter('Open');const grant=await f.assign(),operations=await f.operations(grant);await f.deliver(operations.slice(0,2));
 const id=()=>crypto.randomUUID(),event='event-management/'+eventId;let turn=0,activity:string|null=null;
 // Each call makes a new, valid command from what a screen would show now.
 const now=async()=>{turn++;return await f.boot() as Bootstrap;},version=(row:unknown)=>(row as Versioned<object>|undefined)?._version??0;
 const admin=(path:string,body:object,done?:Command['done']):Command=>({user:f.admin,path,body,done});
 const envelope=(kind:string,input:object)=>({commandId:id(),eventId,expectedGeneration:f.generation,kind,input});
 const score=(data:Bootstrap)=>data.scores.find(row=>row.entryId===recurve.id&&row.end===1)!;
 const commands:Record<string,()=>Promise<Command>>={
  'a new archer':async()=>{await now();return admin('admin/people',{item:{id:id(),name:'New '+turn,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]}});},
  'an archer’s details':async()=>{const person=(await now()).people.find(row=>row.id==='omar')!;return admin('admin/people',{item:{...person,name:'Omar '+turn}});},
  'a lane':async()=>{await now();return admin('admin/lanes',{item:{id:id(),name:'Lane '+turn,distance:18,unit:'m',face:'40 cm'}});},
  'a group':async()=>{await now();return admin('admin/groups',{item:{id:id(),eventId,name:'Group '+turn,laneId:null,entryIds:[]}});},
  'a check-in assignment':async()=>admin('admin/grants',{item:{...grant,_version:undefined,id:id(),actions:['check-in'],entryIds:[home.id]}}),
  'a round':async()=>{await now();return admin('rounds',{id:id(),eventId,name:'Round '+turn,presetId:'two-ends',presetVersion:1,recordPolicy:'single'});},
  'an arrival':async()=>{const row=(await now()).arrivals?.find(item=>item.archerId==='omar');return admin('arrivals',{eventId,archerId:'omar',arrived:true,notes:'Note '+turn,expectedVersion:version(row)});},
  'equipment':async()=>{const entry=(await now()).entries.find(row=>row.id===home.id);return admin('check-in',{entryId:home.id,expectedVersion:version(entry),bow:'Recurve',arrowsBrought:turn,ready:true,checks:{},notes:''});},
  'a score':async()=>{
   const data=await now(),operation=operations[4],row=data.scores.find(item=>item.entryId===operation.entryId&&item.end===operation.end);
   return {user:f.keeper,path:'operations',body:{operations:[{...operation,id:id(),laneVisitId:data.laneVisits.find(visit=>visit.entryId===operation.entryId)!.id,baseRevision:row?.revision??0,predecessorId:row?.lastOperationId??null,
    marks:[{id:'a',symbol:String(1+turn%9)},{id:'b',symbol:'5'}]}]},done:reply=>expect(reply.receipts[0].status).toBe('received')};
  },
  'a correction':async()=>{const row=score(await now());return admin('corrections',{operationId:id(),scoreId:row.id,expectedRevision:row.revision,marks:row.marks.map(mark=>({...mark,symbol:String(1+turn%9)})),orderKnown:false,outOfOrder:false,reason:'Checked the card'});},
  'a coach note':async()=>{await now();return admin('notes',{id:id(),commandId:id(),expectedVersion:0,entryId:recurve.id,eventId,roundId:eventId,end:1,kind:'observation',text:'Note '+turn});},
  'a goal':async()=>{await now();return admin('goals',{id:id(),commandId:id(),expectedVersion:0,archerId:'omar',type:'process',target:3,startsOn:'2026-12-01',due:'2026-12-31',text:'Goal '+turn,activitySource:'declared',unit:'routines'});},
  'a round’s activity':async()=>admin('coaching/activity',{id:id(),eventId,roundId:eventId,environment:'practice',occurredOn:date,expectedPreviousId:activity,reason:'Practice',expectedRevision:(await now()).revision},reply=>{activity=reply.declaration.id;}),
  'a club':async()=>{await now();return admin('clubs',{id:id(),commandId:id(),expectedVersion:0,expectedGeneration:f.generation,reason:'New club',definition:{name:'Club '+turn,active:true}});},
  'a club’s name':async()=>{await now();const row=f.sql.prepare("SELECT version AS _version FROM aggregates WHERE collection='clubs' AND id=?").get(clubId);return admin('clubs',{id:clubId,commandId:id(),expectedVersion:version(row),expectedGeneration:f.generation,reason:'New name',definition:{name:'Harbor '+turn,active:true}});},
  'a pause':async()=>{const row=(await now()).events.find(item=>item.id===eventId);return admin(event+'/operations/hold',envelope('event-hold',{action:'pause',expectedVersion:version(row),note:'Rain '+turn}));},
 };
 return {f,commands,during:savesArriving(f),score};
}
it('saves while other people are saving, once each',async()=>{
 const {f,commands,during}=await workspace(),refused:string[]=[];
 const saves=()=>(f.sql.prepare('SELECT count(*) AS n FROM mutations').get() as {n:number}).n;
 for(const [name,make] of Object.entries(commands)){
  const send=async(index?:number)=>{
   const {user,path,body,done}=await make(),before=saves(),{reply,statements}=await during(()=>f.send(user,path,body),index),text=await reply.text();
   if(reply.status===200){done?.(JSON.parse(text));expect(saves()-before,name).toBe(1);}
   return {statements,status:reply.status,text};
  };
  const quiet=await send();expect(quiet.status,name+' '+quiet.text).toBe(200);
  for(let index=0;index<quiet.statements;index++){const busy=await send(index);if(busy.status!==200)refused.push(`${name}, statement ${index}: ${busy.status} ${busy.text}`);}
 }
 expect(refused).toEqual([]);
},30_000);
it('still refuses a save when the same record changed, whenever that change lands',async()=>{
 const {f,commands,during}=await workspace();
 const change=(collection:string,id:string)=>()=>{
  f.sql.prepare(`UPDATE aggregates SET version=version+1,body=CASE WHEN collection='scores' THEN json_set(body,'$.revision',json_extract(body,'$.revision')+1) ELSE body END WHERE collection=? AND id=?`).run(collection,id);
  f.sql.exec('UPDATE site SET revision=revision+1');
 };
 const score=(await f.boot()).scores.find(row=>row.entryId===recurve.id&&row.end===1)!.id;
 for(const [name,collection,id] of [['an archer’s details','people','omar'],['a correction','scores',score],['a pause','events',eventId],['equipment','entries',home.id]]){
  const make=commands[name],quiet=await make(),{reply,statements}=await during(()=>f.send(quiet.user,quiet.path,quiet.body));expect(reply.status,name).toBe(200);
  // The last statements run after the save, so stop when the command has gone through.
  let refused=0;
  for(let index=0;index<statements;index++){
   const {user,path,body}=await make(),before=f.sql.prepare('SELECT body FROM aggregates WHERE collection=? AND id=?').get(collection,id);
   const {reply:busy}=await during(()=>f.send(user,path,body),index,change(collection,id));
   if(busy.status===200)continue;
   refused++;expect(busy.status,name).toBe(409);
   const strip=(row:any)=>({...JSON.parse(row.body),revision:0});
   expect(strip(f.sql.prepare('SELECT body FROM aggregates WHERE collection=? AND id=?').get(collection,id))).toEqual(strip(before));
  }
  expect(refused,name).toBeGreaterThan(3);
 }
},30_000);
it('stops when the person’s access ends during the save',async()=>{
 const {f,commands,during}=await workspace(),{user,path,body}=await commands['an archer’s details']();
 const {reply}=await during(()=>f.send(user,path,body),4,()=>{f.sql.exec("UPDATE members SET active=0 WHERE user_id='organizer';UPDATE site SET revision=revision+1");});
 expect(reply.status).toBeGreaterThanOrEqual(400);
 expect((f.sql.prepare("SELECT json_extract(body,'$.name') AS name FROM aggregates WHERE collection='people' AND id='omar'").get() as {name:string}).name).not.toMatch(/^Omar \d/);
});
