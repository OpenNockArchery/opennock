import {expect,type APIRequestContext,type Page} from '@playwright/test';
import {owner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {assignmentAt} from '../../src/domain/assignments';
import {audienceSettings} from '../../src/domain/audiences';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,ScoreOperation} from '../../src/domain/types';

const uuid=()=>crypto.randomUUID();

/** One small synthetic event with a single keeper, created through the real API. */
export async function smallEvent(client:APIRequestContext,origin:string,options:{
 name:string;ends:number;arrowsPerEnd:number;archers:{name:string;bow:string;division:string}[];
}){
 async function send<T>(path:string,data?:unknown){
  const response=data?await client.post('/api'+path,{headers:{Origin:origin},data}):await client.get('/api'+path);
  expect(response.ok(),path+' returned HTTP '+response.status()).toBeTruthy();
  return response.json() as Promise<T>;
 }
 const create=async<T>(collection:string,item:T)=>(await send<{item:T&{_version:number}}>('/admin/'+collection,{item})).item;
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor 18 m',ends:options.ends,arrowsPerEnd:options.arrowsPerEnd,openingEnds:1,closingEnds:1});
 const event=await create<Event>('events',{id:uuid(),name:options.name,date:'2026-11-07',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const group=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group 1',laneId:null,entryIds:[]});
 const entries:Entry[]=[];
 for(const [i,archer] of options.archers.entries()){
  const person=await create<Person>('people',{id:uuid(),name:archer.name,fields:{},bowTypes:[archer.bow],coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:archer.name,archerNumber:String(301+i),bow:archer.bow,
   division:archer.division,distance:18,unit:'m',face:'40 cm',groupId:group.id,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const {user}=await send<Bootstrap>('/bootstrap');
 const grant=await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,entryIds:entries.map(e=>e.id),slot:'A',mode:'digital',
  actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
 // Scoring lists archers in the server's order, not the order they were added.
 const roster=(await send<Bootstrap>('/bootstrap')).entries.filter(e=>e.eventId===event.id).map(e=>e.name);
 return {event,group,entries,roster,
  scores:async()=>(await send<Bootstrap>('/bootstrap')).scores.filter(s=>s.eventId===event.id),
  /** Opens every audience, live and with a link. */
  share:async()=>(await send<{event:Event&{_version:number}}>('/events/'+event.id+'/audiences',{commandId:uuid(),expectedVersion:event._version,reason:'Open every view',
   participantLive:true,spectatorLive:true,venueLive:true,spectatorIdentity:'numbers',venueIdentity:'numbers',
   settings:{...audienceSettings(event),venueSharing:true,spectatorSharing:true,pageSize:10,dwellSeconds:120}})).event,
  async record(index:number,end:number,symbols:string[]){
   const state=await send<Bootstrap>('/bootstrap'),entry=entries[index];
   const visit=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end});
   if(visit.status!=='resolved')throw Error('Missing fixture assignment');
   const operation:ScoreOperation={id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'small-event',grantId:grant.id,eventId:event.id,entryId:entry.id,keeperId:user.id,slot:'A',end,
    baseRevision:0,predecessorId:null,marks:symbols.map(symbol=>({id:uuid(),symbol})),source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),
    laneVisitId:visit.visit.id,policyDeclarationId:grant.policyDeclarationId};
   const {receipts}=await send<{receipts:{status:string}[]}>('/operations',{operations:[operation]});
   expect(receipts.map(r=>r.status)).toEqual(['received']);
  },
 };
}

export async function signInOwner(page:Page,origin:string,touch:boolean){
 await page.goto(origin);
 await page.getByLabel('Email',{exact:true}).fill(owner.email);
 await page.getByLabel('Password',{exact:true}).fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,touch);
}
