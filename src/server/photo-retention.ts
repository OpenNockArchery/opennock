import {purgeExpiredRestores} from './restore-target';
import {purgeShootJoins} from './shoot-join';
import {purgePractices} from './quick-practice';
import type {Bootstrap,Evidence,LaneVisit} from '../domain/types';
import {roundIdOf} from '../domain/types';
import {PHOTO_RETENTION_MS,photoRetention,type PhotoRetentionData} from '../domain/photo-retention';
import {commitPhotoRetention,get,id,now,site,type Aggregate,type Env,type Site} from './db';
import {loadRound} from './rounds';
import {resolveWorkspaceEnv,type WorkspaceManifest} from './workspaces';

type StoredPhoto=Evidence&{objectKey:string};
export const PHOTO_BATCH_SIZE=5,PHOTO_CONTEXT_ROWS=2000,PHOTO_WORKSPACES_PER_TICK=8;
const task='photo-retention';
export interface RetentionResult {checked:number;deleted:number;held:number;pending:number;errors:number}

/** Read only this photo's entries/visits/scores, with a hard row cap. All these
 * reads are guarded by the same site revision when deletion is claimed. */
async function retentionData(env:Env,state:Site,photo:StoredPhoto):Promise<PhotoRetentionData|null>{
 const context=await loadRound(env.DB,state,photo);if(!context)return null;
 const preset=await get<Bootstrap['presets'][number]>(env.DB,state.generation,'presets',`${context.round.presetId}@${context.round.presetVersion}`);if(!preset)return null;
 const ref=photo.photoContext;if(!ref)return null;
 const visitIds=ref.kind==='group'?ref.assignmentIds:ref.kind==='target'?ref.visitIds:ref.kind==='visit'?[ref.visitId]:ref.visitId?[ref.visitId]:[];
 const visits=visitIds.length?await env.DB.prepare("SELECT body FROM aggregates WHERE generation=? AND collection='laneVisits' AND deleted=0 AND id IN(SELECT value FROM json_each(?)) LIMIT 101").bind(state.generation,JSON.stringify(visitIds)).all<{body:string}>():{results:[]};
 const laneVisits:LaneVisit[]=visits.results.map(row=>JSON.parse(row.body));
 const entryIds=[...new Set(ref.kind==='end'?[ref.entryId]:laneVisits.map(visit=>visit.entryId))];
 if(!entryIds.length||entryIds.length>100)return null;
 const laneIds=[...new Set(laneVisits.flatMap(visit=>visit.laneId?[visit.laneId]:[]))];
 const rows=await env.DB.prepare(`SELECT collection,body FROM aggregates WHERE generation=? AND deleted=0 AND (
  collection='entries' AND id IN(SELECT value FROM json_each(?)) OR
  collection='lanes' AND id IN(SELECT value FROM json_each(?)) OR
  collection='groups' AND id=? OR
  collection='laneVisits' AND event_id=? AND entry_id IN(SELECT value FROM json_each(?))
    AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=? OR
  collection='scores' AND event_id=? AND entry_id IN(SELECT value FROM json_each(?))
    AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=?
    AND (? IS NULL OR json_extract(body,'$.end')=?)
 ) LIMIT ?`).bind(state.generation,JSON.stringify(entryIds),JSON.stringify(laneIds),ref.kind==='group'?ref.groupId:null,photo.eventId,JSON.stringify(visitIds.length?entryIds:[]),roundIdOf(photo),photo.eventId,JSON.stringify(entryIds),roundIdOf(photo),ref.kind==='visit'?null:ref.end,ref.kind==='visit'?null:ref.end,PHOTO_CONTEXT_ROWS+1).all<{collection:'entries'|'lanes'|'groups'|'laneVisits'|'scores';body:string}>();
 if(rows.results.length>PHOTO_CONTEXT_ROWS)return null;
 const data:PhotoRetentionData={events:[context.event.body],rounds:[context.round],presets:[preset.body],entries:[],lanes:[],groups:[],laneVisits:[],scores:[]};
 for(const row of rows.results)(data[row.collection] as unknown[]).push(JSON.parse(row.body));
 return data;
}

/** The durable tombstone is the race boundary. Once it exists, bytes can no
 * longer be served or retained. Unknown R2 replies remain retryable tombstones. */
async function finishDeletion(env:Env,photo:Aggregate<StoredPhoto>,expected:Site):Promise<boolean>{
 if(!photo.body.deletion||photo.body.deletion.deletedAt)return false;
 // Never use a source installation's object key after restore/generation change.
 if(!photo.body.objectKey.startsWith(`${expected.site_id}/${expected.generation}/`))throw Error('Photo object scope is invalid.');
 const current=await site(env.DB);if(current.site_id!==expected.site_id||current.generation!==expected.generation)return false;
 await env.EVIDENCE.delete(photo.body.objectKey);
 const remaining=await env.EVIDENCE.head(photo.body.objectKey);if(remaining)return false;
 const state=await site(env.DB);if(state.site_id!==expected.site_id||state.generation!==expected.generation)return false;
 const before=await get<StoredPhoto>(env.DB,state.generation,'evidence',photo.id);
 if(!before||before.body.deletion?.id!==photo.body.deletion.id)return false;
 if(before.body.deletion.deletedAt)return true;
 const after:StoredPhoto={...before.body,deletion:{...before.body.deletion,deletedAt:now()}};
 return commitPhotoRetention(env.DB,state,{collection:'evidence',id:before.id,before,body:after},{kind:'photo-expired',entryId:after.entryId??undefined,before:before.body,after});
}

export async function runPhotoRetention(env:Env):Promise<RetentionResult>{
 const result:RetentionResult={checked:0,deleted:0,held:0,pending:0,errors:0},initial=await site(env.DB),at=now();
 if(env.WORKSPACE_SITE_ID&&initial.site_id!==env.WORKSPACE_SITE_ID)throw Error('Retention workspace mismatch.');
 const position=await env.DB.prepare('SELECT generation,cursor FROM maintenance_cursors WHERE task=?').bind(task).first<{generation:number;cursor:string}>();
 const cursor=position?.generation===initial.generation?position.cursor:'',cutoff=new Date(Date.now()-PHOTO_RETENTION_MS).toISOString();
 const select=(after:string)=>env.DB.prepare(`SELECT p.* FROM aggregates p WHERE p.generation=? AND p.collection='evidence' AND p.deleted=0
  AND json_extract(p.body,'$.kind')='photo' AND json_extract(p.body,'$.deletion.deletedAt') IS NULL AND p.id>?
  AND (json_extract(p.body,'$.deletion') IS NOT NULL OR EXISTS(SELECT 1 FROM aggregates r WHERE r.generation=p.generation AND r.collection='rounds'
   AND r.id=COALESCE(json_extract(p.body,'$.roundId'),p.event_id) AND r.deleted=0
   AND json_extract(r.body,'$.status')='closed' AND json_extract(r.body,'$.closedAt')<=?))
  ORDER BY p.id LIMIT ?`).bind(initial.generation,after,cutoff,PHOTO_BATCH_SIZE).all<Omit<Aggregate<StoredPhoto>,'body'>&{body:string}>();
 let selected=await select(cursor);if(!selected.results.length&&cursor)selected=await select('');
 for(const row of selected.results){
  result.checked++;
  try{
   let photo:Aggregate<StoredPhoto>={...row,body:JSON.parse(row.body)},state=await site(env.DB);
   if(state.generation!==initial.generation||state.site_id!==initial.site_id)break;
   // Refresh the selected head before evaluating a current, version-fenced view.
   const current=await get<StoredPhoto>(env.DB,state.generation,'evidence',photo.id);if(!current)continue;photo=current;
   if(photo.body.deletion?.deletedAt)continue;
   if(!photo.body.deletion){
    const data=await retentionData(env,state,photo.body),policy=data?photoRetention(photo.body,data):null;
    if(!policy||photo.body.keep||policy.holdReason||!policy.expiresAt||Date.parse(policy.expiresAt)>Date.now()){result.held++;continue;}
    const after:StoredPhoto={...photo.body,expiresAt:policy.expiresAt,deletion:{id:id(),requestedAt:now()}};
    const accepted=await commitPhotoRetention(env.DB,state,{collection:'evidence',id:photo.id,before:photo,body:after},{kind:'photo-expiry-requested',entryId:photo.body.entryId??undefined,before:photo.body,after});
    if(!accepted){result.pending++;continue;}
    photo={...photo,body:after,version:photo.version+1};
   }
   if(await finishDeletion(env,photo,state))result.deleted++;else result.pending++;
  }catch{result.errors++;} // No identifiers, scores, object keys or provider errors in logs.
 }
 const current=await site(env.DB);
 if(current.generation===initial.generation&&current.site_id===initial.site_id)await env.DB.prepare(`INSERT INTO maintenance_cursors(task,generation,cursor,last_run_at,last_error_at,checked,deleted,held)
  SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM site WHERE id=1 AND generation=?)
  ON CONFLICT(task) DO UPDATE SET generation=excluded.generation,cursor=excluded.cursor,last_run_at=excluded.last_run_at,
   last_error_at=CASE WHEN excluded.last_error_at IS NULL THEN maintenance_cursors.last_error_at ELSE excluded.last_error_at END,
   checked=excluded.checked,deleted=excluded.deleted,held=excluded.held`).bind(task,initial.generation,selected.results.at(-1)?.id??'',at,result.errors?at:null,result.checked,result.deleted,result.held,initial.generation).run();
 return result;
}

/** Fair, bounded manifest rotation: at most eight workspaces and five photos
 * each per minute. A large workspace cannot consume another workspace's turn. */
export async function scheduledPhotoRetention(controller:Pick<ScheduledController,'scheduledTime'>,env:Env):Promise<void>{
 let origins:string[];
 if(env.WORKSPACE_MANIFEST!==undefined){
  const manifest=JSON.parse(env.WORKSPACE_MANIFEST) as WorkspaceManifest;
  if(!Array.isArray(manifest.workspaces)||manifest.workspaces.length<1||manifest.workspaces.length>1000)throw Error('Invalid maintenance manifest.');
  origins=manifest.workspaces.map(workspace=>workspace.origin);
 }else origins=[env.APP_ORIGIN??'http://localhost:5173'];
 const partitions=Math.ceil(origins.length/PHOTO_WORKSPACES_PER_TICK),start=(Math.floor(controller.scheduledTime/60000)%partitions)*PHOTO_WORKSPACES_PER_TICK;
 let failed=false;
 for(const origin of origins.slice(start,start+PHOTO_WORKSPACES_PER_TICK)){
  try{
   const selected=await resolveWorkspaceEnv(new Request(new URL('/api/maintenance',origin)),env);
   try{await purgePractices(selected.DB);await purgeShootJoins(selected.DB);}catch{failed=true;console.warn(JSON.stringify({event:'practice_retention',status:'unavailable'}));}
   try{await purgeExpiredRestores(selected);}catch{failed=true;console.warn(JSON.stringify({event:'restore_retention',status:'unavailable'}));}
   const result=await runPhotoRetention(selected);
   console.info(JSON.stringify({event:'photo_retention',...result}));if(result.errors)failed=true;
  }catch{failed=true;console.warn(JSON.stringify({event:'photo_retention',status:'unavailable'}));}
 }
 if(failed)throw Error('Scheduled retention needs attention.');
}
