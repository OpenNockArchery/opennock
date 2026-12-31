import {test as base} from '@playwright/test';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as pause} from 'node:timers/promises';

// Tests requiring a fresh account or no prior grants must avoid the shared Worker. Allocate
// a loopback-only Worker per case and leave the scoring database untouched.
async function localPort(){
 const socket=createServer();
 socket.listen(0,'127.0.0.1');
 await once(socket,'listening');
 const address=socket.address();
 await new Promise<void>((resolve,reject)=>socket.close(error=>error?reject(error):resolve()));
 if(!address||typeof address==='string')throw Error('No local test port.');
 return address.port;
}

export const test=base.extend<{mailboxUrl:string;emptyOrigin:string}>({
 mailboxUrl:['',{option:true}],
 emptyOrigin:async({mailboxUrl},use)=>{
  const port=await localPort(),origin='http://localhost:'+port;
  const worker=spawn(process.execPath,['scripts/e2e-server.mjs'],{
   env:{...process.env,OPENNOCK_TEST_PORT:String(port),OPENNOCK_MAILBOX_URL:mailboxUrl},stdio:'ignore',
  });
  const exited=once(worker,'exit');
  try{
   const timeout=Date.now()+60_000;
   while(true){
    if(worker.exitCode!==null||worker.signalCode!==null)throw Error('Isolated test Worker exited during startup.');
    if(Date.now()>timeout)throw Error('Timed out starting the isolated test Worker.');
    const response=await fetch(origin+'/api/ready',{redirect:'error',signal:AbortSignal.timeout(1500)}).catch(()=>null);
    if(response?.ok)break;
    await pause(150);
   }
   const session=await fetch(origin+'/api/session',{redirect:'error',signal:AbortSignal.timeout(5000)});
   if(!session.ok||(await session.json() as {initialized?:boolean}).initialized!==false)
    throw Error('The test Worker must have an empty database.');
   await use(origin);
  }finally{
   if(worker.exitCode===null&&worker.signalCode===null)worker.kill('SIGTERM');
   await exited;
  }
 },
});
