import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {setTimeout as pause} from 'node:timers/promises';
import {expect,request,type APIRequestContext} from '@playwright/test';
import {PDFDocument} from 'pdf-lib';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,ScoreOperation,User} from '../../src/domain/types';

// Neither end of a restore may share the suite's Worker. Each e2e-server
// creates its own temporary D1/R2 store. Ports default to OS allocation.
export async function withRestoreSite(index:0|1,run:(origin:string)=>Promise<void>){
 const ports=process.env.OPENNOCK_RESTORE_PORTS?.split(',').map(Number);
 if(ports&&(ports.length!==2||ports[0]===ports[1]||ports.some(n=>!Number.isInteger(n)||n<1024||n>65535)))throw Error('Use two distinct local restore ports.');
 const socket=createServer();
 socket.listen(ports?.[index]??0,'127.0.0.1');
 await once(socket,'listening');
 const address=socket.address();
 await new Promise<void>((resolve,reject)=>socket.close(error=>error?reject(error):resolve()));
 if(!address||typeof address==='string')throw Error('No local restore port.');
 const origin='http://localhost:'+address.port;
 const worker=spawn(process.execPath,['scripts/e2e-server.mjs'],{env:{...process.env,OPENNOCK_TEST_PORT:String(address.port)},stdio:'ignore'});
 const exited=once(worker,'exit');
 try{
  const deadline=Date.now()+60_000;
  while(true){
   if(worker.exitCode!==null||worker.signalCode!==null)throw Error('Restore Worker exited during startup.');
   if(Date.now()>deadline)throw Error('Restore Worker did not start.');
   if((await fetch(origin+'/api/ready',{redirect:'error',signal:AbortSignal.timeout(1500)}).catch(()=>null))?.ok)break;
   await pause(150);
  }
  const session=await fetch(origin+'/api/session',{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!session.ok||(await session.json() as {initialized?:boolean}).initialized!==false)throw Error('Restore requires a fresh local Worker.');
  await run(origin);
 }finally{
  if(worker.exitCode===null&&worker.signalCode===null)worker.kill('SIGTERM');
  await exited;
 }
}

const uuid=()=>crypto.randomUUID();
export async function snapshot(client:APIRequestContext){
 const response=await client.get('/api/bootstrap');
 expect(response.status()).toBe(200);
 return response.json() as Promise<Bootstrap>;
}
async function post<T>(client:APIRequestContext,origin:string,path:string,data:object){
 const response=await client.post('/api/'+path,{headers:{Origin:origin},data});
 expect(response.status(),path).toBe(200);
 return response.json() as Promise<T>;
}
export async function enroll(owner:APIRequestContext,origin:string,name:string){
 const email=uuid()+'@scorer.test',password=uuid()+'37Mf!';
 const {token}=await post<{token:string}>(owner,origin,'admin/invites',{email,name,roles:['scorer']});
 const client=await request.newContext({baseURL:origin});
 try{
  const {user}=await post<{user:User}>(client,origin,'invites/accept',{email,name,password,token});
  return {user,email,password};
 }finally{await client.dispose();}
}
export async function prepareGroup(owner:APIRequestContext,origin:string){
 async function create<T>(collection:string,item:T){
  return (await post<{item:T}>(owner,origin,'admin/'+collection,{item})).item;
 }
 const a=await enroll(owner,origin,'Jamie King'),b=await enroll(owner,origin,'Alex Park');
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor practice',ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'double'});
 const event=await create<Event>('events',{id:uuid(),name:'Saturday practice',date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'double',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const group=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group 6',laneId:null,entryIds:[]});
 const entries:Entry[]=[],prefix=uuid().slice(0,-1);
 for(const name of ['Ali Hall','Blair Moss','Casey Hart']){
  const bow=entries.length%2?'Compound':'Recurve';
  const archer=await create<Person>('people',{id:uuid(),name,bowTypes:[bow],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:prefix+entries.length,eventId:event.id,archerId:archer.id,name,archerNumber:String(101+entries.length),bow,
   division:'Open',distance:18,unit:'m',face:'40 cm',groupId:group.id,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const original=await create<Person>('people',{id:uuid(),name:'Kim West',bowTypes:[],fields:{},coachIds:[],guardianIds:[]});
 const context={eventId:event.id,roundId:event.id};
 const assignment={...context,revoked:false,expiresAt:new Date(Date.now()+86400000).toISOString()};
 const grantA=await create<Grant>('grants',{...assignment,id:uuid(),userId:a.user.id,keeperId:a.user.id,keeperName:a.user.name,slot:'A',mode:'digital',entryIds:entries.map(e=>e.id),actions:['score','correct']});
 await create<Grant>('grants',{...assignment,id:uuid(),userId:b.user.id,keeperId:b.user.id,keeperName:b.user.name,slot:'B',mode:'digital',entryIds:[entries[0].id],actions:['score','correct']});
 const grant=await create<Grant>('grants',{...assignment,id:uuid(),userId:b.user.id,keeperId:original.id,keeperName:original.name,slot:'B',mode:'paper',entryIds:[entries[1].id],actions:['score','correct']});

 // Include an independent original page, deliberately transcribed in a
 // different order. Neither is a declaration of the order actually shot.
 async function transcribe(client:APIRequestContext){
  const pdf=await PDFDocument.create(),sheet=pdf.addPage([260,148]);
  sheet.drawText('Blair Moss     18 m     Compound',{x:14,y:120,size:14});
  sheet.drawText('End           Arrows                Total',{x:14,y:92,size:12});
  sheet.drawText(' 1        8   10   9        27',{x:15,y:54,size:19});
  sheet.drawText(original.name,{x:16,y:16,size:12});
  const buffer=Buffer.from(await pdf.save()),entryId=entries[1].id;
  const upload=await owner.post('/api/evidence',{headers:{Origin:origin},multipart:{file:{name:'page.pdf',mimeType:'application/pdf',buffer},...context,entryId,slot:'B',kind:'scorecard'}});
  expect(upload.status()).toBe(200);
  const {evidence}=await upload.json() as {evidence:{id:string;_version:number}};
  const binding={entryId,slot:'B',pages:[{page:1,status:'bound',entryId}],hold:false,keep:true,_version:evidence._version};
  const {evidence:source}=await post<{evidence:{_version:number}}>(owner,origin,'evidence/'+evidence.id,binding);
  const boot=await snapshot(owner),scope={...context,entryId,end:1},visit=assignmentAt(boot,scope);
  if(visit.status!=='resolved')throw Error('Missing group visit.');
  const op:ScoreOperation={...scope,id:uuid(),siteId:boot.siteId,generation:boot.generation,deviceId:uuid(),grantId:grant.id,
   policyDeclarationId:grant.policyDeclarationId,keeperId:original.id,slot:'B',baseRevision:0,predecessorId:null,
   laneVisitId:visit.visit.id,marks:['9','8','10'].map(symbol=>({id:uuid(),symbol})),orderKnown:false,outOfOrder:false,
   kind:'marks',source:'paper',clientAt:new Date().toISOString(),writtenTotal:27,evidenceId:evidence.id,evidencePage:1};
  const result=await post<{receipts:{status:string}[]}>(client,origin,'operations',{operations:[op]});
  expect(result.receipts[0].status).toBe('received');
  const record=(await snapshot(owner)).scores.find(s=>s.lastOperationId===op.id)!;
  await post(client,origin,'corrections',{operationId:uuid(),scoreId:record.id,expectedRevision:1,marks:op.marks,orderKnown:false,outOfOrder:false,
   reason:'Checked the order on the original page.',cardOrder:{symbols:['8','10','9'],evidenceVersion:source._version}});
  return {id:evidence.id,buffer};
 }
 return {a,b,event,group,entries,original,grantA,transcribe};
}
