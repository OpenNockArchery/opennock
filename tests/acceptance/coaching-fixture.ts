import {expect} from '@playwright/test';
import {workspace} from './progress-fixture';
import {defaultPreset} from '../../src/domain/seed';
import {assignmentAt} from '../../src/domain/assignments';
import type {Entry,Event,Grant,Person,Preset,Round,ScoreOperation} from '../../src/domain/types';

type Tools=Awaited<ReturnType<typeof workspace>>;
/** Two archers, one with two bows. Three finished rounds, one end note, one round note and one goal. */
export async function coachingFixture({boot,uuid,create,send,snapshot}:Tools){
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor 30'});
 const event=await create<Event>('events',{id:uuid(),name:'Thursday indoor training',date:'2026-11-05',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const person=(name:string,bowTypes:string[])=>create<Person>('people',{id:uuid(),name,bowTypes,fields:{},coachIds:[boot.user.id],guardianIds:[]});
 const enter=(who:Person,archerNumber:string,bow:string)=>create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:who.id,name:who.name,archerNumber,bow,division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:true});
 const first=await person('Annabelle Featherstone',['Recurve','Traditional longbow']),second=await person('Ben Oakes',['Recurve']);
 const recurve=await enter(first,'104','Recurve'),longbow=await enter(first,'104','Traditional longbow'),ben=await enter(second,'105','Recurve');
 const rounds:string[]=[];
 for(const [index,[date,name,environment,total]] of ([['05','Round 1','practice',251],['12','Second practice','practice',241],['19','Club league','competition',244]] as const).entries()){
  const roundId=index?(await send<{round:Round}>('/rounds',{id:uuid(),eventId:event.id,name,presetId:preset.id,presetVersion:1,recordPolicy:'single',expectedVersion:0})).round.id:event.id;
  rounds.push(roundId);
  await send('/coaching/activity',{id:uuid(),eventId:event.id,roundId,environment,occurredOn:'2026-11-'+date,expectedPreviousId:null,reason:'Club calendar',expectedRevision:(await snapshot()).revision});
  const grant=(entryIds:string[])=>create<Grant>('grants',{id:uuid(),userId:boot.user.id,keeperId:boot.user.id,keeperName:boot.user.name,eventId:event.id,roundId,entryIds,slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
  const grants=[await grant([recurve.id]),await grant([ben.id]),await grant([longbow.id])];
  const state=await snapshot(),operations:ScoreOperation[]=[recurve,ben].flatMap((entry,who)=>Array.from({length:10},(_,n)=>{
   const visit=assignmentAt(state,{eventId:event.id,roundId,entryId:entry.id,end:n+1});
   if(visit.status!=='resolved')throw Error('Expected prepared visit.');
   return {id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'coaching',grantId:grants[who].id,eventId:event.id,roundId,entryId:entry.id,keeperId:boot.user.id,slot:'A' as const,end:n+1,baseRevision:0,predecessorId:null,laneVisitId:visit.visit.id,policyDeclarationId:grants[who].policyDeclarationId,
    marks:[0,1,2].map(k=>({id:uuid(),symbol:String(Math.floor(total/30)+Number(n*3+k<total%30)-who)})),orderKnown:true,outOfOrder:false,kind:'marks' as const,source:'digital' as const,clientAt:new Date().toISOString()};
  }));
  const {receipts}=await send<{receipts:{status:string}[]}>('/operations',{operations});
  expect(receipts.map(r=>r.status)).toEqual(operations.map(()=>'received'));
 }
 const note={expectedVersion:0,eventId:event.id,entryId:recurve.id,roundId:rounds[2],kind:'observation'};
 await send('/notes',{...note,id:uuid(),commandId:uuid(),end:3,text:'Bow hand dropped on the last arrow.'});
 await send('/notes',{...note,id:uuid(),commandId:uuid(),end:null,text:'Steady pace all evening.'});
 const goalId=uuid();
 await send('/goals',{id:goalId,commandId:uuid(),archerId:first.id,expectedVersion:0,startsOn:'2026-09-01',due:'2027-06-30',type:'score',target:270,text:'Reach 270 indoors',unit:'points',
  criteria:{presetId:preset.id,presetVersion:1,bow:'Recurve',distance:18,unit:'m',face:'40 cm',environments:['practice','competition'],doubleOnly:false}});
 return {preset,event,first,second,recurve,longbow,ben,rounds,goalId};
}
