import {expect} from '@playwright/test';
import {audienceSettings} from '../../src/domain/audiences';
import {assignmentAt} from '../../src/domain/assignments';
import {roundPolicy,roundPreset} from '../../src/domain/rounds';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,User} from '../../src/domain/types';
import {withMobileOwner} from '../mobile/owner-fixture';

const uuid=()=>crypto.randomUUID();
type FieldDay={event:Event;group:Group;entries:Entry[];user:User};

/** Prepare the day online through the same API used by an organizer.
 * No score, browser session, workspace selection or local storage is seeded. */
export async function prepareFieldDay(origin:string,format:'practice'|'tournament'='practice'):Promise<FieldDay>{
 if(!/^http:\/\/localhost:\d+$/.test(origin))throw Error('Use an isolated local Worker for field day.');
 return withMobileOwner(origin,async client=>{
  async function snapshot():Promise<Bootstrap>{
   const response=await client.get('/api/bootstrap');
   expect(response.status(),'Field day workspace').toBe(200);
   return response.json();
  }
  async function create<T>(collection:string,item:T){
   const response=await client.post('/api/admin/'+collection,{headers:{Origin:origin},data:{item}});
   expect(response.status(),'Prepare '+collection).toBe(200);
   return (await response.json() as {item:T&{_version:number}}).item;
  }
  const initial=await snapshot(),{user}=initial;
  expect(initial.scores).toHaveLength(0);
  const tournament=format==='tournament',ends=tournament?20:5;
  const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Field day · '+ends*3+' arrows',
   ends,arrowsPerEnd:3,distance:30,unit:'m',face:'80 cm',recordPolicy:'single'});
  let event=await create<Event>('events',{id:uuid(),name:'Club field day',
   date:new Date().toISOString().slice(0,10),timezone:'UTC',status:'active',presetId:preset.id,presetVersion:preset.version,
   recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const eventId=event.id;
  if(tournament){
   const response=await client.post('/api/events/'+eventId+'/audiences',{headers:{Origin:origin},data:{
    commandId:uuid(),expectedVersion:event._version,reason:'Group scoring test',participantLive:false,
    spectatorLive:true,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',
    settings:{...audienceSettings(event),spectatorSharing:true},
   }});
   expect(response.status(),'Enable anonymous tournament standings').toBe(200);
   event=(await response.json()).event;
   if(!event.publicToken)throw Error('Missing local spectator link.');
  }
  // Bootstrap orders by ID. Allocate the IDs first so the displayed order
  // matches the grant, the two group rosters and every subsequent fetch.
  const [firstId,secondId]=[uuid(),uuid()].sort();
  const ids=Array.from({length:tournament?4:10},uuid).sort();
  await create<Group>('groups',{id:firstId,eventId,name:'Group 1',laneId:null,entryIds:[]});
  if(!tournament)await create<Group>('groups',{id:secondId,eventId,name:'Group 2',laneId:null,entryIds:[]});
  const groupFor=(i:number)=>i<8?firstId:i===8?secondId:null;
  const bowFor=(i:number)=>['Recurve','Compound','Barebow'][i%3];
  for(const [i,id] of ids.entries()){
   const name='Archer '+(i+1),bow=bowFor(i);
   const person=await create<Person>('people',{id:uuid(),name,bowTypes:[bow],fields:{},coachIds:[],guardianIds:[]});
   await create<Entry>('entries',{id,eventId,archerId:person.id,name,archerNumber:String(i+1),bow,division:'Open',
    groupId:groupFor(i),laneId:null,distance:preset.distance,unit:preset.unit,face:preset.face,status:'accepted',shootingOrder:false});
  }
  const expiresAt=new Date(Date.now()+7*86400000).toISOString();
  const grant=await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,
   eventId,roundId:eventId,entryIds:ids,slot:'A',mode:'digital',actions:['score'],revoked:false,expiresAt});

  // Use freshly returned summaries. Adding a member updates the group and
  // creates a starting visit, then scoring access opens the round.
  const data=await snapshot();
  expect(data.scores).toHaveLength(0);
  expect(data.lanes).toHaveLength(0);
  const round=data.rounds?.find(r=>r.id===eventId&&r.eventId===eventId);
  if(!round)throw Error('The field day round was not prepared.');
  expect(round.status).toBe('open');
  expect(roundPolicy(round)).toBe('single');
  const rules=roundPreset(data,round);
  expect(rules).toMatchObject({id:preset.id,ends,arrowsPerEnd:3});
  expect(rules!.marks.slice().sort((a,b)=>a.tieOrder-b.tieOrder).map(m=>m.symbol))
   .toEqual(['M','1','2','3','4','5','6','7','8','9','10','X']);
  expect(data.grants.filter(g=>g.eventId===eventId)).toMatchObject([{id:grant.id,roundId:eventId,userId:user.id,
   keeperId:user.id,slot:'A',mode:'digital',actions:['score'],entryIds:ids,revoked:false,expiresAt}]);
  const groups=data.groups.filter(g=>g.eventId===eventId);
  if(tournament)expect(groups).toMatchObject([{id:firstId,name:'Group 1',laneId:null,entryIds:ids}]);
  else expect(groups).toMatchObject([{id:firstId,name:'Group 1',laneId:null,entryIds:ids.slice(0,8)},
   {id:secondId,name:'Group 2',laneId:null,entryIds:[ids[8]]}]);
  const entries=data.entries.filter(e=>e.eventId===eventId);
  expect(entries.map(e=>e.id)).toEqual(ids);
  for(const [i,entry] of entries.entries()){
   expect(entry).toMatchObject({name:'Archer '+(i+1),bow:bowFor(i),status:'accepted',laneId:null,groupId:groupFor(i)});
   for(let end=1;end<=preset.ends;end++){
    const current=assignmentAt(data,{eventId,roundId:eventId,entryId:entry.id,end});
    expect(current).toMatchObject({status:'resolved',visit:{groupId:groupFor(i),laneId:null,distance:30,unit:'m',face:'80 cm'},
     setup:{bow:entry.bow,archerNumber:entry.archerNumber}});
   }
  }
  return {event,group:groups[0],entries,user};
 });
}
