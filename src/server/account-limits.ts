import {HTTPException} from 'hono/http-exception';

/** A counter in fixed windows for one account. False when it is spent. */
export async function countForAccount(db:D1Database,key:string,window:number,max:number,cost=1):Promise<boolean>{
 if(cost>max)return false;
 return !!await db.prepare(`INSERT INTO rate_limits(key,window,count) VALUES(?,?,?)
  ON CONFLICT(key) DO UPDATE SET count=CASE WHEN rate_limits.window<excluded.window THEN excluded.count ELSE rate_limits.count+excluded.count END,
  window=excluded.window WHERE rate_limits.window<excluded.window OR (rate_limits.window=excluded.window AND rate_limits.count<=?) RETURNING count`)
  .bind(key,window,cost,max-cost).first();
}
export async function limitAccount(db:D1Database,key:string,max:number,message='Please wait a minute before trying again.'){
 if(!await countForAccount(db,key,Math.floor(Date.now()/60_000),max))throw new HTTPException(429,{message});
}
