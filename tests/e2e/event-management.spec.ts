import {test,expect,type APIRequestContext} from '@playwright/test';
import {postFixtureLogin} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap} from '../../src/domain/types';
const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4173}`,password='Local-test-password-18349';
async function json<T=any>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{const response=body===undefined?await client.get('/api'+path):path==='/login'?await postFixtureLogin(client,{data:body}):await client.post('/api'+path,{data:body});expect(response.status(),path+': '+await response.text()).toBe(200);return response.json();}

test('managed events require explicit acceptance and protect registration capture from generic edits',async({playwright})=>{
 const client=await playwright.request.newContext({baseURL:origin,extraHTTPHeaders:{Origin:origin}});
 try{
  const initialized=(await json(client,'/session')).initialized;await json(client,initialized?'/login':'/setup',{name:'Local Test Owner',email:'owner@local-club.test',password});
  const boot=await json<Bootstrap>(client,'/bootstrap'),id=crypto.randomUUID(),preset={...defaultPreset,id:'managed-format-'+id};await json(client,'/admin/presets',{item:preset});
  const command={commandId:crypto.randomUUID(),id:'managed-event-'+id,expectedGeneration:boot.generation,expectedVersion:0,reason:'Create the reviewed event.',definition:{name:'Managed event '+id,date:'2026-11-22',timezone:'UTC',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single'},host:{kind:'independent',name:'Synthetic independent organizer'},registrationOpen:true};
  const created=await json(client,'/event-management/configuration',command);
  const person={id:'managed-person-'+id,name:'Synthetic pending archer',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]};await json(client,'/admin/people',{item:person});
  const setup={name:person.name,archerNumber:'809',division:'',distance:18,unit:'m',face:'40cm',shootingOrder:false};
  const registration={commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedGeneration:boot.generation,expectedVersion:0,reason:'Record a request for organizer review.',definition:{eventId:command.id,entryId:crypto.randomUUID(),personId:person.id,bow:'Recurve',state:'requested',hostRef:{id:created.record.host.id,version:created.record.host.revision},representation:{kind:'independent'},representationSource:{kind:'declared'},setup,decisionReason:null}};
  await json(client,'/event-management/registration',registration);
  const entry={id:registration.definition.entryId,eventId:command.id,archerId:person.id,bow:'Recurve',...setup,status:'accepted',groupId:null,laneId:null};
  const before=await json<Bootstrap>(client,'/bootstrap');
  for(const item of [entry,{...entry,id:crypto.randomUUID()}]){const denied=await client.post('/api/admin/entries',{data:{item}});expect(denied.status()).toBe(409);expect(await denied.text()).toContain('registration');}
  const untouched=await json<Bootstrap>(client,'/bootstrap');expect(untouched.revision).toBe(before.revision);expect(untouched.entries.some(row=>row.eventId===command.id)).toBe(false);
  const accepted=await json(client,'/event-management/registration',{...registration,commandId:crypto.randomUUID(),expectedVersion:1,reason:'Accept the reviewed request.',definition:{...registration.definition,state:'accepted'}});
  expect(accepted.record.revision).toBe(2);const received=await json<Bootstrap>(client,'/bootstrap'),captured=received.entries.find(row=>row.id===entry.id)!;expect(captured.status).toBe('accepted');
  for(const item of [{...captured,name:'Silent replacement'},{...captured,status:'disqualified'}]){const denied=await client.post('/api/admin/entries',{data:{item}});expect(denied.status()).toBe(409);}
  const event=received.events.find(row=>row.id===command.id)!;expect((await client.post('/api/admin/events',{data:{item:{...event,name:'Silent configuration replacement'}}})).status()).toBe(409);
  expect((await json<Bootstrap>(client,'/bootstrap')).revision).toBe(received.revision);
  // Legacy unhosted events remain writable, but moving their entry into a managed event is blocked.
  const legacy={...event,id:'legacy-event-'+id};await json(client,'/admin/events',{item:legacy});const legacyEntry=(await json(client,'/admin/entries',{item:{...entry,id:crypto.randomUUID(),eventId:legacy.id}})).item;
  expect((await client.post('/api/admin/entries',{data:{item:{...legacyEntry,eventId:command.id}}})).status()).toBe(409);
  const final=await json<Bootstrap>(client,'/bootstrap');expect(final.entries.filter(row=>row.eventId===command.id)).toHaveLength(1);expect(final.entries.find(row=>row.id===legacyEntry.id)?.eventId).toBe(legacy.id);
 }finally{await client.dispose();}
});
