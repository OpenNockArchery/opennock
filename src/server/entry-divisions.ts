import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {isClubKey} from '../domain/clubs';
import {DIVISION_CHANGES,DIVISION_PAGE,addDivisionInputSchema,capturedDivisions,divisionGap,plainOpenRounds,type AddDivisionInput,type AddDivisionResult,type AddedDivision,type DivisionChange,type MissingDivision,type MissingDivisions} from '../domain/entry-divisions';
import type {EventAction} from '../domain/event-management';
import {roundIdOf,type Bootstrap,type Entry,type Grant,type LaneVisit,type Preset,type Round,type ScoreEnd,type User} from '../domain/types';
import {canReviewPublication,scoringRoles} from './access';
import {get,id,now,site,type Aggregate,type Env} from './db';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {commitEventCommand,replayEventCommand,type EventCommand} from './event-command';
import {reviewRounds,rows} from './event-review';
import type {AppEnv} from './index';
import {readJson} from './request';
import {settledRead,settledSave} from './settled-read';

const READ_PAGE=25,BLIND_PAGE=5;
const key=z.string().refine(isClubKey);
const envelope=z.object({commandId:z.uuid(),eventId:key,expectedGeneration:z.number().int().positive().safe(),kind:z.enum(['add-division','correct-division']),input:addDivisionInputSchema}).strict();
function deny(message:string,status:400|403|409=409):never{throw new HTTPException(status,{message});}
const pages=<T,>(values:readonly T[],size:number)=>Array.from({length:Math.ceil(values.length/size)},(_,index)=>values.slice(index*size,(index+1)*size));
type StoredEntry=Aggregate<Entry>;
/** `fixed` says why an added division can no longer change. */
type Fixed='captured'|'published'|'rules'|null;
type Checked={entry:StoredEntry;gap:{known:string[]}|null;scored:boolean;fixed:Fixed};

/** Entries whose division stays as it is: one named at registration, or one in results that are official now.
 * The Results page ranks a published round from current entries, so changing one would change what it shows. */
async function settled(env:Env,ctx:EventAccessContext,rounds:readonly Round[],ids:readonly string[]){
 const snapshots=rounds.flatMap(round=>!round.classificationPolicy&&round.publication?[round.publication.snapshotId]:[]),list=JSON.stringify(ids);
 const [blank,published]=await Promise.all([
  env.DB.prepare(`SELECT entry_id AS id FROM audit WHERE generation=? AND kind='division-added' AND entry_id IN (SELECT value FROM json_each(?)) AND trim(json_extract(before_json,'$.division'))=''`)
   .bind(ctx.state.generation,list).all<{id:string}>(),
  snapshots.length?env.DB.prepare(`SELECT DISTINCT coalesce(json_extract(r.value,'$.entryId'),json_extract(r.value,'$.entry.id')) AS id FROM aggregates p,json_each(p.body,'$.results') r
   WHERE p.generation=? AND p.collection='publications' AND p.event_id=? AND p.id IN (SELECT value FROM json_each(?)) AND p.deleted=0 AND coalesce(json_extract(r.value,'$.entryId'),json_extract(r.value,'$.entry.id')) IN (SELECT value FROM json_each(?))`)
   .bind(ctx.state.generation,ctx.event.id,JSON.stringify(snapshots),list).all<{id:string}>():{results:[]},
 ]);
 return {blank:new Set(blank.results.map(row=>row.id)),published:new Set(published.results.map(row=>row.id))};
}
async function entriesById(env:Env,ctx:EventAccessContext,ids:readonly string[]):Promise<StoredEntry[]>{
 const found=await env.DB.prepare(`SELECT generation,collection,id,version,body,deleted FROM aggregates WHERE generation=? AND collection='entries' AND event_id=? AND deleted=0 AND id IN (SELECT value FROM json_each(?)) ORDER BY id`)
  .bind(ctx.state.generation,ctx.event.id,JSON.stringify(ids)).all<Omit<StoredEntry,'body'>&{body:string}>();
 return found.results.map(row=>({...row,body:JSON.parse(row.body) as Entry}));
}
/** Which captured setups the scores used. Marks, totals and keepers are never read here. */
async function check(env:Env,ctx:EventAccessContext,rounds:readonly Round[],entries:readonly StoredEntry[]):Promise<Checked[]>{
 const checked:Checked[]=[],added=entries.filter(entry=>entry.body.divisionAdded).map(entry=>entry.id);
 const {blank,published}=added.length?await settled(env,ctx,rounds,added):{blank:new Set<string>(),published:new Set<string>()},open=plainOpenRounds(rounds).length>0;
 for(const page of pages(entries,READ_PAGE)){
  const entryIds=page.map(entry=>entry.id);
  const [visits,used]=await Promise.all([
   rows<LaneVisit>(env,ctx,'laneVisits',2000,{entryIds}),
   env.DB.prepare(`SELECT DISTINCT entry_id AS entryId,json_extract(body,'$.laneVisitId') AS visitId FROM aggregates WHERE generation=? AND collection='scores' AND event_id=? AND deleted=0 AND entry_id IN (SELECT value FROM json_each(?))`)
    .bind(ctx.state.generation,ctx.event.id,JSON.stringify(entryIds)).all<{entryId:string;visitId:string|null}>(),
  ]);
  const usedVisits=new Set(used.results.flatMap(row=>row.visitId?[row.visitId]:[])),scored=new Set(used.results.map(row=>row.entryId));
  for(const entry of page){
   const fixed:Fixed=!entry.body.divisionAdded?null:published.has(entry.id)?'published':!open?rounds.some(round=>!round.publication)?'rules':'published'
    :!blank.has(entry.id)||capturedDivisions(entry.body,rounds,visits,usedVisits).length?'captured':null;
   checked.push({entry,gap:divisionGap(entry.body,rounds,visits,usedVisits),scored:scored.has(entry.id),fixed});
  }
 }
 return checked;
}
/** The publication rule, one entry at a time: an independent keeper finishes their own record first. */
async function withheld(env:Env,ctx:EventAccessContext,rounds:readonly Round[],entries:readonly StoredEntry[]):Promise<Set<string>>{
 const hidden=new Set<string>(),grants=await rows<Grant>(env,ctx,'grants',2000,{scorer:ctx.user});
 if(!grants.length)return hidden;
 for(const round of plainOpenRounds(rounds)){
  const own=entries.filter(entry=>!hidden.has(entry.id)&&scoringRoles(grants,ctx.user,entry.body,round.id).length);
  if(!own.length)continue;
  const preset=await get<Preset>(env.DB,ctx.state.generation,'presets',round.presetId+'@'+round.presetVersion);
  for(const page of pages(own,BLIND_PAGE)){
   const scores=await rows<ScoreEnd>(env,ctx,'scores',10_000,{roundId:round.id,entryIds:page.map(entry=>entry.id)});
   for(const entry of page){
    const data:Bootstrap={siteId:ctx.state.site_id,generation:ctx.state.generation,revision:ctx.state.revision,user:ctx.user,people:[],presets:preset?[preset.body]:[],events:[ctx.event.body],
     rounds:[...rounds],entries:[entry.body],grants:grants.filter(grant=>roundIdOf(grant)===round.id),scores:scores.filter(score=>score.entryId===entry.id),laneVisits:[],cohorts:[],groups:[],lanes:[],notes:[],goals:[],evidence:[]};
    if(!canReviewPublication(ctx.user,data,round,true))hidden.add(entry.id);
   }
  }
 }
 return hidden;
}
async function anyAccess(env:Env,user:User,eventId:string){
 const state=await site(env.DB);
 for(const action of ['register','correct','publish'] as const){
  try{return await authorizeEventAction(env.DB,state,user,eventId,action);}
  catch(error){if(!(error instanceof HTTPException)||error.status!==403)throw error;}
 }
 return deny('Current permission is required for this event action.',403);
}
export async function readMissingDivisions(env:Env,user:User,eventId:string,input:unknown):Promise<MissingDivisions>{
 const query=z.object({entryId:key.optional()}).strict().safeParse(input);if(!query.success)deny('Choose a valid entry.',400);
 const ctx=await anyAccess(env,user,eventId),{entryId}=query.data,rounds=await reviewRounds(env,ctx);
 let found:Checked[]=[],added:Checked[]=[];
 if(entryId){
  const selected=await entriesById(env,ctx,[entryId]);if(!selected.length)deny('This entry is unavailable.',403);
  found=await check(env,ctx,rounds,selected);
  added=found.filter(row=>row.entry.body.divisionAdded&&row.entry.body.status==='accepted');
 }else if(plainOpenRounds(rounds).length){
  const filled=await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='entries' AND event_id=? AND deleted=0
   AND json_extract(body,'$.status')='accepted' AND json_extract(body,'$.divisionAdded')=1 ORDER BY id LIMIT ?`).bind(ctx.state.generation,eventId,DIVISION_PAGE+1).all<{id:string}>();
  if(filled.results.length)added=await check(env,ctx,rounds,await entriesById(env,ctx,filled.results.map(row=>row.id)));
  for(let after='';found.length<=DIVISION_PAGE;){
   // An entry without any blank division can never need one.
   const candidates=await env.DB.prepare(`SELECT id FROM aggregates e WHERE generation=? AND collection='entries' AND event_id=? AND deleted=0 AND id>?
    AND json_extract(body,'$.status')='accepted' AND json_extract(body,'$.divisionAdded') IS NULL
    AND (trim(json_extract(body,'$.division'))='' OR EXISTS(SELECT 1 FROM aggregates v WHERE v.generation=e.generation AND v.collection='laneVisits' AND v.event_id=e.event_id AND v.entry_id=e.id AND v.deleted=0 AND trim(json_extract(v.body,'$.setup.division'))=''))
    ORDER BY id LIMIT ?`).bind(ctx.state.generation,eventId,after,DIVISION_PAGE+1).all<{id:string}>();
   const ids=candidates.results.map(row=>row.id);if(!ids.length)break;
   found.push(...await check(env,ctx,rounds,await entriesById(env,ctx,ids)));
   found=found.filter(row=>row.gap);
   if(ids.length<=DIVISION_PAGE)break;
   after=ids.at(-1)!;
  }
 }
 const missing=found.filter(row=>row.gap),shown=missing.slice(0,DIVISION_PAGE),changed=added.slice(0,DIVISION_PAGE),hidden=await withheld(env,ctx,rounds,[...shown,...changed].map(row=>row.entry));
 const allowed=(scored:boolean)=>ctx.actions.includes('register')&&(!scored||ctx.actions.includes('correct'));
 const names=await env.DB.prepare(`SELECT DISTINCT trim(json_extract(body,'$.division')) AS division FROM aggregates WHERE generation=? AND collection='entries' AND event_id=? AND deleted=0 AND trim(json_extract(body,'$.division'))<>'' ORDER BY 1 LIMIT 200`).bind(ctx.state.generation,eventId).all<{division:string}>();
 await authorizeEventAction(env.DB,ctx.state,user,eventId,ctx.required);
 return {siteId:ctx.state.site_id,generation:ctx.state.generation,revision:ctx.state.revision,eventId,more:missing.length>shown.length,divisions:names.results.map(row=>row.division),moreAdded:added.length>changed.length,
  added:changed.map(({entry,scored,fixed}):AddedDivision=>{
   const {name,archerNumber,bow,division}=entry.body,base={id:entry.id,name,archerNumber,bow,version:entry.version,division};
   if(hidden.has(entry.id))return {...base,scored:false,status:'withheld'};
   return {...base,scored,status:fixed??(allowed(scored)?'ready':'ask')};
  }),
  entries:shown.map(({entry,gap,scored}):MissingDivision=>{
   const {name,archerNumber,bow}=entry.body,base={id:entry.id,name,archerNumber,bow,version:entry.version};
   // Whether another keeper has scored is itself part of the independent record.
   if(hidden.has(entry.id))return {...base,known:null,scored:false,status:'withheld'};
   if(gap!.known.length>1)return {...base,known:null,scored,status:'mixed'};
   return {...base,known:gap!.known[0]??null,scored,status:allowed(scored)?'ready':'ask'};
  })};
}
/** Fills a blank, or corrects what was filled. Captured setups never change. */
export async function saveDivisions(env:Env,user:User,eventId:string,input:unknown){
 const parsed=envelope.safeParse(input);if(!parsed.success)deny('Choose a division for each entry and give a reason.',400);
 const command=parsed.data as EventCommand<AddDivisionInput>&{kind:DivisionChange},fields=command.input,correcting=command.kind==='correct-division';if(command.eventId!==eventId)deny('This command belongs to another event.',403);
 // The command states whether scoring has started, so an exact retry always needs the same permission.
 const required:EventAction[]=fields.afterScoring?['register','correct']:['register'];
 const ctx=await authorizeEventAction(env.DB,await site(env.DB),user,eventId,required);
 const entries=await entriesById(env,ctx,fields.entries.map(row=>row.entryId));if(entries.length!==fields.entries.length)deny('An entry is unavailable.',403);
 const rounds=await reviewRounds(env,ctx);
 if((await withheld(env,ctx,rounds,entries)).size)deny('Finish your own scorecard before you set this division.',403);
 const replay=await replayEventCommand<AddDivisionInput,AddDivisionResult>(env,ctx,command);if(replay)return replay;
 if(!plainOpenRounds(rounds).length)deny(rounds.some(round=>!round.publication)?'This event uses division rules. Set the division there.':'These results are already published.');
 const checked=new Map((await check(env,ctx,rounds,entries)).map(row=>[row.entry.id,row]));
 for(const {entryId,division,expectedVersion} of fields.entries){
  const {entry,gap,fixed}=checked.get(entryId)!;
  if(correcting){
   if(entry.body.status!=='accepted')deny('An entry is no longer accepted. Review the current list.');
   if(!entry.body.divisionAdded)deny('Only a division added after acceptance can be changed here.');
   if(entry.version!==expectedVersion)deny('An entry changed. Review the current list.');
   if(fixed)deny(fixed==='published'?'Published results use this division, so it can’t be changed.':fixed==='rules'?'This event uses division rules. Set the division there.':'The recorded setup already names this division, so it can’t be changed.');
   if(entry.body.division===division)deny('This is already the division.');
   continue;
  }
  if(!gap)deny(entry.body.status==='accepted'?'An entry already has a division. Review the current list.':'An entry is no longer accepted. Review the current list.');
  if(entry.version!==expectedVersion)deny('An entry changed. Review the current list.');
  if(gap.known.length>1)deny('An entry was shot under more than one division. Review its setup first.');
  if(gap.known.length&&gap.known[0]!==division)deny('Part of this round already has a division. Use the same one.');
 }
 if([...checked.values()].some(row=>row.scored)!==fields.afterScoring)deny(fields.afterScoring?'Scoring has not started for these entries. Review the current list.':'Scoring has started for an entry. Review the current list.');
 const at=now(),changes=fields.entries.map(({entryId,division})=>{
  const before=checked.get(entryId)!.entry;
  return {collection:'entries',id:entryId,before,body:{...before.body,division,divisionAdded:true} satisfies Entry};
 });
 return commitEventCommand<AddDivisionInput,AddDivisionResult>(env,ctx,command,{changes,
  result:{entries:fields.entries.map(({entryId,division})=>({entryId,division,version:checked.get(entryId)!.entry.version+1}))},
  extra:marker=>changes.map(change=>env.DB.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,entry_id,before_json,after_json,reason) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`)
   .bind(id(),marker,ctx.state.generation,DIVISION_CHANGES[command.kind],user.id,at,change.id,JSON.stringify({division:change.before.body.division}),JSON.stringify({eventId,division:change.body.division}),fields.reason,marker))});
}
export function entryDivisionRoutes(app:Hono<AppEnv>){
 const path='/api/event-management/:eventId/operations/divisions';
 app.get(path,async c=>c.json(await settledRead(c,user=>readMissingDivisions(c.env,user,c.req.param('eventId')!,c.req.query()))));
 app.post(path,settledSave(async c=>c.json(await saveDivisions(c.env,c.get('user'),c.req.param('eventId')!,await readJson(c.req.raw,50_000)))));
}
