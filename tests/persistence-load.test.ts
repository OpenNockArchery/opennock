import 'fake-indexeddb/auto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {scoreKey,type Bootstrap,type ScoreEnd,type ScoreOperation} from '../src/domain/types';

it('measures durable local saves with a tournament-size retained backlog',async()=>{
  const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),siteId:id,generation:1,revision:0,user:{id,email:`${id}@example.test`,name:'Synthetic load keeper',roles:['scorer']}},entry=data.entries[0],key=scoreKey(entry.id,id,1);
  const initial:ScoreEnd={id:key,eventId:entry.eventId,entryId:entry.id,keeperId:id,keeperName:data.user.name,slot:'A',end:1,marks:[],revision:0,lastOperationId:'',orderKnown:false,outOfOrder:false,source:'digital',actorId:id,clientAt:'',receivedAt:''};
  const context={siteId:id,generation:1,deviceId:'load-device',grantId:'load-grant',eventId:entry.eventId,entryId:entry.id,keeperId:id,keeperName:data.user.name,actorId:id,slot:'A' as const,end:1,source:'digital' as const};
  const vault=await Vault.unlock(data.user.email,'Local-load-test-passphrase',data);
  const operations=Array.from({length:28800},(_,n):ScoreOperation=>({...context,id:`backlog-${n}`,entryId:`other-entry-${n%200}`,end:Math.floor(n/200)%20+1,baseRevision:0,predecessorId:null,marks:[{id:`a-${n}`,symbol:'8'},{id:`b-${n}`,symbol:'9'},{id:`c-${n}`,symbol:'10'}],orderKnown:false,outOfOrder:false,kind:'marks',clientAt:'2026-11-21T12:00:00Z'}));
  await vault.mutate(s=>{s.outbox=operations.map(operation=>({operation,status:'pending'}));});
  const samples:number[]=[];
  for(let n=0;n<8;n++){const start=performance.now();await vault.capture(context,initial,s=>({...s,marks:[{id:'arrow',symbol:String(n%10)}]}));samples.push(performance.now()-start);}
  expect(vault.state.outbox).toHaveLength(28808);
  const sorted=[...samples].sort((a,b)=>a-b),report={environment:'Node WebCrypto + fake-indexeddb; diagnostic, not physical-device proof',backlog:operations.length,serializedBytes:JSON.stringify(vault.state).length,samplesMs:samples,p95Ms:sorted[Math.ceil(samples.length*.95)-1],targetMs:100};
  mkdirSync('.local/benchmarks',{recursive:true});writeFileSync('.local/benchmarks/offline-vault.json',JSON.stringify(report,null,2));
  console.info(JSON.stringify({backlog:report.backlog,serializedBytes:report.serializedBytes,p95Ms:report.p95Ms,targetMs:report.targetMs}));
  await vault.lock();
},30000);
