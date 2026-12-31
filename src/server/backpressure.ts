import {HTTPException} from 'hono/http-exception';

export const projectionPressureReasons=['workspace-builds','isolate-builds','workspace-waiters','isolate-waiters','wait-timeout','build-unavailable'] as const;
export type ProjectionPressureReason=typeof projectionPressureReasons[number];
export class ProjectionBusy extends HTTPException {
  readonly retryAfterSeconds=2;
  constructor(readonly reason:ProjectionPressureReason,readonly accessTag?:string,readonly clearAudience=false){
    super(503,{message:'Results are busy updating. Your last received view is retained; refresh will retry shortly.'});
  }
}
export function projectionPressureMeasurement(value:string|null){
  return projectionPressureReasons.find(reason=>reason===value);
}
