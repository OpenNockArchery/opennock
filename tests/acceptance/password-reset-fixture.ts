import {expect,request} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset} from '../../src/domain/types';
import {withMobileOwner} from '../mobile/owner-fixture';

/** One archer, five ends, and a member who may score them. */
export async function roundOpening(origin:string){
 const uuid=()=>crypto.randomUUID(),headers={Origin:origin};
 return withMobileOwner(origin,async client=>{
  const post=async<T>(path:string,data:object)=>{const response=await client.post('/api/'+path,{headers,data});expect(response.status(),path).toBe(200);return await response.json() as T;};
  const create=async<T>(collection:string,item:T)=>(await post<{item:T}>('admin/'+collection,{item})).item;
  const person={name:'Robin Fletcher',email:'robin@example.test',password:uuid()+'-Old3!'};
  const {token}=await post<{token:string}>('admin/invites',{name:person.name,email:person.email,roles:['scorer']});
  const joining=await request.newContext({baseURL:origin});
  let id='';
  try{
   const joined=await joining.post('/api/invites/accept',{headers,data:{token,password:person.password}});expect(joined.status()).toBe(200);
   id=(await joined.json() as {user:{id:string}}).user.id;
  }finally{await joining.dispose();}
  const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Evening practice',ends:5,arrowsPerEnd:3,distance:18,unit:'m',face:'40 cm',recordPolicy:'single'});
  const event=await create<Event>('events',{id:uuid(),name:'Evening practice',date:new Date().toISOString().slice(0,10),timezone:'UTC',status:'active',presetId:preset.id,presetVersion:preset.version,
   recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const group=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group 1',laneId:null,entryIds:[]});
  const archer=await create<Person>('people',{id:uuid(),name:'Sam Reed',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
  const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:archer.id,name:archer.name,archerNumber:'1',bow:'Recurve',division:'Open',
   groupId:group.id,laneId:null,distance:18,unit:'m',face:'40 cm',status:'accepted',shootingOrder:false});
  await create<Grant>('grants',{id:uuid(),userId:id,keeperId:id,keeperName:person.name,eventId:event.id,roundId:event.id,entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],revoked:false,
   expiresAt:new Date(Date.now()+7*86400000).toISOString()});
  const data=await (await client.get('/api/bootstrap')).json() as Bootstrap;expect(data.scores).toHaveLength(0);
  return {member:{...person,id},entry,event};
 });
}
