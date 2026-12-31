import {expect,request,type APIRequestContext} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {Entry,Event,Grant,Person,Preset,User} from '../../src/domain/types';

const uuid=()=>crypto.randomUUID();

// Provision only the practice and the two independent assignments via API.
// All marks, the correction and the offline unlock happen on the two devices.
export async function doubleKeeperFixture(owner:APIRequestContext,origin:string,{ends=3,coachA=false,organizer}:{ends?:number;coachA?:boolean;organizer?:{user:User;email:string;password:string}}={}){
 async function post<T>(path:string,data:object){
  const response=await owner.post('/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return response.json() as Promise<T>;
 }
 async function create<T>(collection:string,item:T){
  return (await post<{item:T}>('admin/'+collection,{item})).item;
 }
 async function enroll(name:string,slot:'A'|'B'){
  const email=uuid()+'@scorer.test',password=uuid()+'37Mf!';
  const {token}=await post<{token:string}>('admin/invites',{email,name,roles:coachA&&slot==='A'?['scorer','coach']:['scorer']});
  const signUp=await request.newContext({baseURL:origin});
  try{
   const response=await signUp.post('/api/invites/accept',{headers:{Origin:origin},data:{email,name,password,token}});
   expect(response.status()).toBe(200);
   const {user}=await response.json() as {user:User};
   return {user,slot,email,password};
  }finally{await signUp.dispose();}
 }
 const a=organizer?{...organizer,slot:'A' as const}:await enroll('Jamie King','A'),b=await enroll('Alex Park','B');
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor practice',ends,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'double'});
 const event=await create<Event>('events',{id:uuid(),name:'Winter indoor practice',date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'double',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const archer=await create<Person>('people',{id:uuid(),name:'Maya Reed',bowTypes:['Recurve'],fields:{},coachIds:coachA?[a.user.id]:[],guardianIds:[]});
 const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:archer.id,name:archer.name,archerNumber:'85',bow:'Recurve',division:'Open',
  distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false});
 async function assign(keeper:typeof a){
  const {user,slot}=keeper;
  const grant=await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,roundId:event.id,
   entryIds:[entry.id],slot,mode:'digital',actions:['score','correct'],revoked:false,expiresAt:new Date(Date.now()+86400000).toISOString()});
  return {...keeper,grant};
 }
 return {event,preset,entry,a:await assign(a),b:await assign(b)};
}
