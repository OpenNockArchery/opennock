import {HTTPException} from 'hono/http-exception';

/** Fixed-window work units shared by requests using the same workspace D1.
 * These are conservative admission defaults, not provider-capacity claims. */
export const OPTIONAL_WORK_BUDGET={
 windowMs:60_000,
 actorUnits:60,
 workspaceUnits:120,
 costs:{upload:1,archer:2,export:10,restore:20},
} as const;
export type OptionalWorkKind=keyof typeof OPTIONAL_WORK_BUDGET.costs;
export type OptionalWorkPressureReason='optional-work'|'optional-work-unavailable'|'optional-work-capacity';

export class OptionalWorkBusy extends HTTPException{
 constructor(readonly reason:OptionalWorkPressureReason,readonly retryAfterSeconds:number){
  super(reason==='optional-work'?429:503,{message:'Please try again shortly.'});
 }
}

export function optionalWorkPressureMeasurement(value:string|null):OptionalWorkPressureReason|undefined{
 return value==='optional-work'||value==='optional-work-unavailable'||value==='optional-work-capacity'?value:undefined;
}

function validate(actorId:string,kind:OptionalWorkKind,at:number){
 if(typeof actorId!=='string'||actorId.length<1||actorId.length>200||actorId.trim()!==actorId||/[\u0000-\u001f\u007f]/.test(actorId))throw new RangeError('Invalid optional-work actor ID.');
 if(kind!=='upload'&&kind!=='archer'&&kind!=='export'&&kind!=='restore')throw new RangeError('Invalid optional-work kind.');
 if(!Number.isSafeInteger(at)||at<0)throw new RangeError('Invalid optional-work time.');
}

function retryAfter(at:number,window:number,futureWindows:number[]){
 const nextWindow=Math.max(window,...futureWindows)+1;
 return Math.max(1,Math.ceil((nextWindow*OPTIONAL_WORK_BUDGET.windowMs-at)/1000));
}

/** Reserve weighted work in both the actor and selected-workspace budgets in
 * one D1 transaction. The temporary marker makes the two upserts all-or-none;
 * it is removed before the batch commits. A lost successful reply may charge
 * an exact retry again. This is workspace-shared, not account-global. */
export async function admitOptionalWork(db:D1Database,actorId:string,kind:OptionalWorkKind,at=Date.now()):Promise<void>{
 validate(actorId,kind,at);
 const {windowMs,actorUnits,workspaceUnits,costs}=OPTIONAL_WORK_BUDGET;
 const window=Math.floor(at/windowMs),cost=costs[kind];
 const actorKey=`optional-work:v1:actor:${actorId}`,workspaceKey='optional-work:v1:workspace',markerKey=`optional-work:v1:reservation:${crypto.randomUUID()}`;
 const unavailable=()=>new OptionalWorkBusy('optional-work-unavailable',2);
 let results:D1Result[];
 try{
  results=await db.batch([
   // Both capacities are checked before either counter is touched. A stored
   // later window also rejects a backwards clock instead of resetting it.
   db.prepare(`INSERT INTO rate_limits(key,window,count)
    SELECT ?,?,0
    WHERE COALESCE((SELECT CASE WHEN window>? THEN 0 WHEN window<? THEN 1 WHEN count<=? THEN 1 ELSE 0 END FROM rate_limits WHERE key=?),1)=1
      AND COALESCE((SELECT CASE WHEN window>? THEN 0 WHEN window<? THEN 1 WHEN count<=? THEN 1 ELSE 0 END FROM rate_limits WHERE key=?),1)=1`)
    .bind(markerKey,window,window,window,actorUnits-cost,actorKey,window,window,workspaceUnits-cost,workspaceKey),
   db.prepare(`INSERT INTO rate_limits(key,window,count)
    SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM rate_limits WHERE key=? AND window=? AND count=0)
    ON CONFLICT(key) DO UPDATE SET window=CASE WHEN rate_limits.window<excluded.window THEN excluded.window ELSE rate_limits.window END,
      count=CASE WHEN rate_limits.window<excluded.window THEN excluded.count ELSE rate_limits.count+excluded.count END`)
    .bind(actorKey,window,cost,markerKey,window),
   db.prepare(`INSERT INTO rate_limits(key,window,count)
    SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM rate_limits WHERE key=? AND window=? AND count=0)
    ON CONFLICT(key) DO UPDATE SET window=CASE WHEN rate_limits.window<excluded.window THEN excluded.window ELSE rate_limits.window END,
      count=CASE WHEN rate_limits.window<excluded.window THEN excluded.count ELSE rate_limits.count+excluded.count END`)
    .bind(workspaceKey,window,cost,markerKey,window),
   db.prepare('DELETE FROM rate_limits WHERE key=?').bind(markerKey),
  ]);
 }catch{throw unavailable();}
 if(results.length!==4)throw unavailable();
 const changes=results.map(result=>result.meta.changes??0);
 if(changes[0]===0){
  if(changes.some(value=>value!==0))throw unavailable();
  let futureWindows:number[]=[];
  try{
   const rows=await db.prepare('SELECT window FROM rate_limits WHERE key IN (?,?)').bind(actorKey,workspaceKey).all<{window:number}>();
   futureWindows=rows.results.map(row=>row.window).filter(value=>Number.isSafeInteger(value)&&value>window);
  }catch{throw unavailable();}
  throw new OptionalWorkBusy('optional-work',retryAfter(at,window,futureWindows));
 }
 if(changes.some(value=>value!==1))throw unavailable();
}

let optionalWorkActive=false;
/** One heavy optional task per Worker isolate, held through caller I/O and
 * finalization. This supplements workspace D1 budgets; it is not a global
 * in-flight limit and has no timer-based early release. */
export function acquireOptionalWorkSlot():()=>void{
 if(optionalWorkActive)throw new OptionalWorkBusy('optional-work-capacity',2);
 optionalWorkActive=true;let released=false;
 return ()=>{if(!released){released=true;optionalWorkActive=false;}};
}
