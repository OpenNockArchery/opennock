// Spread out bursts of uploads from offline devices so spectator and scorer
// reads can still progress. This is best effort within a Worker isolate.
// A ticket holds no user data, timers or cross-request promises. Admission,
// authorization, ordering and commit still belong to the score handler.
type Ticket={expires:number};
const queues=new WeakMap<D1Database,Ticket[]>();
const waitLimit=6_000;

export async function scheduleUpload<T>(db:D1Database,count:number,signal:AbortSignal|undefined,work:()=>Promise<T>):Promise<T>{
  signal?.throwIfAborted();
  if(count<10||count>40)return work();
  const start=Date.now(),line=queues.get(db)??[];
  // An interrupted Worker request might not have released its place.
  while(line[0]?.expires<=start)line.shift();
  if(line.length>=96)return work();

  const ticket={expires:start+2*waitLimit};
  line.push(ticket);
  queues.set(db,line);
  try{
    for(;;){
      const position=line.indexOf(ticket),remaining=start+waitLimit-Date.now();
      if(position<3||remaining<=0)break;
      await new Promise<void>(resolve=>setTimeout(resolve,Math.min(remaining,100,position*4)));
      signal?.throwIfAborted();
    }
    return await work();
  }finally{
    const position=line.indexOf(ticket);
    if(position!==-1)line.splice(position,1);
    if(!line.length&&queues.get(db)===line)queues.delete(db);
  }
}
