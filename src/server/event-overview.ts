import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {EventAction} from '../domain/event-management';
import {scorersNeeded,summarizeRows,type EventOverview,type OverviewScoring} from '../domain/event-overview';
import type {Entry,Grant,Group,Round,User} from '../domain/types';
import type {AppEnv} from './index';
import {site,type Env,type Site} from './db';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {reviewRounds,rows} from './event-review';
import {readRoundRows} from './live-event';
import {countSubmissions} from './submission-review';
import {settledRead} from './settled-read';

const actions=['register','prepare','assign-tasks','monitor','correct','publish'] as const satisfies readonly EventAction[];
// Each scored round needs its own bounded read. Say when more were not counted.
const maxScoredRounds=4;
async function access(env:Env,state:Site,user:User,eventId:string){
 for(const action of actions)try{return await authorizeEventAction(env.DB,state,user,eventId,action);}
 catch(cause){if(!(cause instanceof HTTPException)||cause.status!==403)throw cause;}
 throw new HTTPException(403,{message:'Current permission is required for this event action.'});
}
async function scoring(env:Env,ctx:EventAccessContext,rounds:Round[]):Promise<NonNullable<EventOverview['scoring']>>{
 const active=rounds.filter(round=>round.status!=='draft'&&!round.publication)
  .sort((a,b)=>Number(b.status==='open')-Number(a.status==='open')||a.ordinal-b.ordinal);
 const result:OverviewScoring[]=[];
 for(const round of active.slice(0,maxScoredRounds)){
  let cards:OverviewScoring['cards']=null;
  try{cards=summarizeRows(await readRoundRows(env,ctx,round,rounds));}
  catch(cause){if(!(cause instanceof HTTPException)||cause.status!==413)throw cause;}
  result.push({roundId:round.id,name:round.name,status:round.status,cards});
 }
 return {rounds:result,more:Math.max(0,active.length-maxScoredRounds)};
}
export async function readEventOverview(env:Env,user:User,eventId:string,includeScoring=true):Promise<EventOverview>{
 const state=await site(env.DB),ctx=await access(env,state,user,eventId),can=(...wanted:EventAction[])=>wanted.some(action=>ctx.actions.includes(action));
 const overview:EventOverview={siteId:state.site_id,generation:state.generation,revision:state.revision,eventId};
 if(can('register')){
  const row=await env.DB.prepare(`SELECT COUNT(*) AS n FROM aggregates WHERE generation=? AND collection='eventRegistrations'
   AND event_id=? AND deleted=0 AND json_extract(body,'$.state')='requested'`).bind(state.generation,eventId).first<{n:number}>();
  overview.registrations={waiting:row?.n??0};
 }
 const reviewing=includeScoring&&can('monitor','correct','publish');
 const rounds=reviewing||can('assign-tasks')?await reviewRounds(env,ctx):[];
 if(can('prepare','assign-tasks')){
  const [entries,groups]=await Promise.all([rows<Entry>(env,ctx,'entries',2000),rows<Group>(env,ctx,'groups',2000)]);
  const accepted=entries.filter(entry=>entry.status==='accepted'),known=new Set(groups.map(group=>group.id)),archers=(list:Entry[])=>new Set(list.map(entry=>entry.archerId)).size;
  overview.groups={archers:archers(accepted),groups:groups.length,ungrouped:archers(accepted.filter(entry=>!entry.groupId||!known.has(entry.groupId)))};
  if(can('assign-tasks')){
   const open=rounds.filter(round=>round.status==='open'),next=rounds.find(round=>round.status==='draft');
   const grants=await rows<Grant>(env,ctx,'grants',2000);
   overview.scorers=(open.length?open:next?[next]:[]).map(round=>({roundId:round.id,name:round.name,...scorersNeeded(entries,grants,round)}));
  }
 }
 if(includeScoring&&can('monitor','correct'))overview.scoring=await scoring(env,ctx,rounds);
 if(includeScoring&&can('correct')){
  const late=await countSubmissions(env,ctx);if(late.waiting)overview.lateScores=late;
 }
 if(includeScoring&&can('publish'))overview.publication=rounds.filter(round=>round.status!=='draft').map(round=>({roundId:round.id,name:round.name,status:round.status,published:!!round.publication}));
 // An expired session, a revoked permission or a concurrent change discards the result.
 const final=await authorizeEventAction(env.DB,state,user,eventId,ctx.required);
 if(JSON.stringify(final.actions)!==JSON.stringify(ctx.actions))throw new HTTPException(409,{message:'Event permissions changed. Refresh to try again.'});
 return overview;
}
export function eventOverviewRoutes(app:Hono<AppEnv>){
 app.get('/api/event-management/:eventId/overview',async c=>{
  c.header('Cache-Control','private, no-store');
  return c.json(await settledRead(c,user=>readEventOverview(c.env,user,c.req.param('eventId'),c.req.query('scoring')!=='no')));
 });
}
