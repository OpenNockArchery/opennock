import {HTTPException} from 'hono/http-exception';

const scoreUnitsPerMinute=600;
const windowMs=60_000;
export class ScoreAdmissionBusy extends HTTPException {
  constructor(readonly reason:'score-operations'|'score-admission-unavailable',readonly retryAfterSeconds:number){
    super(reason==='score-operations'?429:503,{message:'Scoring delivery is busy. Saved device work is retained and will retry shortly.'});
  }
}
export function scorePressureMeasurement(value:string|null){
  return value==='score-operations'||value==='score-admission-unavailable'?value:undefined;
}

/** Reserve the whole request before any score work. Replays still cost work;
 * denial is temporary, never an operation receipt or a changed command ID.
 * The selected workspace D1 shares this counter across Worker instances.
 */
export async function admitScoreOperations(db:D1Database,userId:string,batchSize:number,at=Date.now()){
  if(!Number.isInteger(batchSize)||batchSize<0||batchSize>100)throw new RangeError('Invalid score batch size.');
  if(!Number.isSafeInteger(at)||at<0)throw new RangeError('Invalid admission time.');
  const cost=Math.max(1,batchSize),window=Math.floor(at/windowMs);
  let row:{count:number;window:number}|null;
  try{
    // A different key prevents legacy per-POST counts being interpreted as
    // operations. A denied reservation neither increments nor extends a window.
    row=await db.prepare(`INSERT INTO rate_limits(key,window,count) VALUES(?,?,?) ON CONFLICT(key)
      DO UPDATE SET count=CASE WHEN rate_limits.window<excluded.window THEN excluded.count ELSE rate_limits.count+excluded.count END,
        window=excluded.window
      WHERE rate_limits.window<excluded.window OR (rate_limits.window=excluded.window AND rate_limits.count<=?)
      RETURNING count,window`).bind(`score-operations:${userId}`,window,cost,scoreUnitsPerMinute-cost).first<{count:number;window:number}>();
  }catch{
    throw new ScoreAdmissionBusy('score-admission-unavailable',2);
  }
  if(!row)throw new ScoreAdmissionBusy('score-operations',Math.max(1,Math.ceil(((window+1)*windowMs-at)/1000)));
  if(!Number.isInteger(row.count)||row.count<cost||row.count>scoreUnitsPerMinute||row.window!==window)
    throw new ScoreAdmissionBusy('score-admission-unavailable',2);
}
