import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {isClubKey} from '../domain/clubs';
import {liveRows,type LiveField,type LiveRecord,type LiveVisit} from '../domain/live-event';
import type {Arrival,Bootstrap,Group,Lane,Preset,Round,ScoreEnd,User} from '../domain/types';
import type {ClassificationAssignment,ClassificationScheme} from '../domain/classification';
import {canScoreEntry} from '../domain/scoring-assignments';
import {roundIdOf} from '../domain/types';
import {entryResult,sortMarks,validateScore} from '../domain/scoring';
import {roundPolicy} from '../domain/rounds';
import {publicHold} from '../domain/event-hold';
import {originalPageMatches,verifiedCardOrder} from '../domain/paper-order';
import type {AppEnv} from './index';
import {site,get,type Env} from './db';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {scoringRoles,canCorrectScore,canReviewEvidence,canSeeEvidence,canSeeScore} from './access';
import {liveFieldInputs,reviewData,reviewReadBytes,reviewRounds,rows} from './event-review';
import {readScoreHistory} from './score-history';
import {settledRead} from './settled-read';

const key=z.string().refine(isClubKey);
const selection=z.object({
 roundId:key.optional(),entryId:key.optional(),since:z.coerce.number().int().safe().nonnegative().optional(),
 scoreId:key.optional(),before:z.coerce.number().int().safe().positive().optional()
}).strict();
function unavailable():never{throw new HTTPException(404,{message:'This record is unavailable.'});}

// Score inspection cannot grant access to the original upload or to a second
// keeper's history. Even a completed comparison only opens their current end.
function mayInspect(data:Bootstrap,score:ScoreEnd){
 const entry=data.entries.find(e=>e.id===score.entryId)!;
 const assignments=scoringRoles(data.grants,data.user,entry,roundIdOf(score));
 return !assignments.length||assignments.some(g=>g.keeperId===score.keeperId&&g.slot===score.slot&&canScoreEntry(g,entry.id,data.grants));
}
function selectedEntry(data:Bootstrap,id:string,preset:Preset,round:Round,correct:boolean){
 const entry=data.entries.find(e=>e.id===id&&e.status==='accepted');
 if(!entry)unavailable();
 const result=entryResult(entry,data.scores,preset,roundPolicy(round),round.id);
 const records:LiveRecord[]=[];
 for(const end of result.ends)for(const score of [end.score,end.partner]){
  if(!score)continue;
  const validation=validateScore(score,preset);
  const item=data.evidence.find(item=>item.id===score.evidenceId);
  const original=originalPageMatches(score,item)&&canSeeEvidence(data.user,item,data)?item:undefined;
  const card=original&&verifiedCardOrder(score,original);
  records.push({
   id:score.id,keeper:score.keeperName,slot:score.slot,source:score.source,revision:score.revision,end:score.end,
   ...(score.sortedImport?{sortedImport:true}:{}),
   symbols:score.marks.map(m=>m.symbol),ordered:sortMarks(score.marks,preset).map(m=>m.symbol),
   total:validation.knownCount?validation.total:null,receivedAt:score.receivedAt,visitId:score.laneVisitId??null,
   ...(score.source==='paper'&&end.comparison.status==='awaiting'&&end.comparison.scoreAgrees===true?{paperPending:true}:{}),
   compare:end.comparison.status,canInspect:mayInspect(data,score),
   canCorrect:correct&&canCorrectScore(data.user,score,data,true),
   ...(original?{evidence:{id:original.id,page:score.evidencePage!}}:{}),
   ...(card?{card:{symbols:card.marks.map(m=>m.symbol),at:card.at}}:{})
  });
 }
 const history=data.laneVisits.filter(v=>v.entryId===id);
 const successor=new Map(history.filter(v=>v.previousVisitId).map(v=>[v.previousVisitId,v.firstEnd]));
 const visits:LiveVisit[]=history.sort((a,b)=>a.firstEnd-b.firstEnd||a.at.localeCompare(b.at)).map(v=>{
  const next=successor.get(v.id);
  const last=next===undefined?v.lastEnd:Math.min(next-1,v.lastEnd??preset.ends);
  return {
   id:v.id,first:v.firstEnd,last,lane:data.lanes.find(l=>l.id===v.laneId)?.name??null,
   group:data.groups.find(g=>g.id===v.groupId)?.name??null,bow:v.setup?.bow??null,
   distance:v.distance+' '+v.unit,at:v.at,replaced:!!v.supersededAt||last!==null&&last<v.firstEnd
  };
 });
 return {id,records,visits};
}

async function lanes(env:Env,generation:number,data:Bootstrap){
 const ids=new Set([...data.laneVisits,...data.groups,...data.entries].map(v=>v.laneId).filter(Boolean));
 if(ids.size===0)return [];
 const result=await env.DB.prepare(`SELECT body FROM aggregates WHERE generation=? AND collection='lanes'
  AND deleted=0 AND id IN (SELECT value FROM json_each(?)) LIMIT 501`).bind(generation,JSON.stringify([...ids])).all<{body:string}>();
 if(result.results.length>500)throw new HTTPException(413,{message:'This round has too many lanes to display.'});
 return result.results.map(({body})=>JSON.parse(body) as Lane);
}
// Plan with sizes only. Keep both keepers and every end of an entry on the
// same page. rows() checks the byte limit again in the payload query, so
// growth between planning and reading cannot produce an oversized response.
const maxRecords=20_000,maxPages=32;
async function fieldPages(env:Env,ctx:EventAccessContext,round:Round,data:Bootstrap){
 const sizes=await env.DB.prepare(`SELECT entry_id,COUNT(*) AS n,SUM(cost) AS bytes FROM (
  SELECT entry_id,length(CAST(body AS BLOB))*2 AS cost FROM aggregates
  WHERE generation=? AND collection='scores' AND event_id=? AND deleted=0
   AND COALESCE(json_extract(body,'$.roundId'),event_id)=?
  ORDER BY entry_id,id LIMIT ?
 ) GROUP BY entry_id LIMIT ?`).bind(ctx.state.generation,ctx.event.id,round.id,maxRecords+1,2001)
  .all<{entry_id:string;n:number;bytes:number}>();
 const byEntry=new Map(sizes.results.map(s=>[s.entry_id,s]));
 if(byEntry.size>2000||sizes.results.reduce((n,s)=>n+s.n,0)>maxRecords)
  throw new HTTPException(413,{message:'This round is too large to display.'});
 const pages:{entries:Bootstrap['entries'];bytes:number;count:number}[]=[];
 for(const entry of data.entries){
  if(entry.status!=='accepted')continue;
  const size=byEntry.get(entry.id),bytes=size?.bytes??0;
  if(bytes>reviewReadBytes)throw new HTTPException(413,{message:'An entry is too large to display.'});
  let page=pages.at(-1);
  if(!page||page.bytes+bytes>reviewReadBytes||page.entries.length>=100){
   if(pages.length>=maxPages)throw new HTTPException(413,{message:'This round is too large to display.'});
   page={entries:[],count:0,bytes:0};pages.push(page);
  }
  page.entries.push(entry);page.bytes+=bytes;page.count+=size?.n??0;
 }
 return pages;
}

async function fillField(env:Env,ctx:EventAccessContext,data:Bootstrap,round:Round,preset:Preset,field:Pick<LiveField,'rows'|'selected'>,entryId?:string){
 const pages=await fieldPages(env,ctx,round,data);
 for(const page of pages){
  const entryIds=page.entries.map(entry=>entry.id);
  const scores=page.count?await rows<ScoreEnd>(env,ctx,'scores',maxRecords,{roundId:round.id,entryIds}):[];
  if(scores.length!==page.count||scores.some(score=>!entryIds.includes(score.entryId)||score.eventId!==ctx.event.id||roundIdOf(score)!==round.id))
   throw new HTTPException(409,{message:'Scores changed. Refresh to try again.'});
  // Apply blind scoring before any counts, alerts or totals. Keep the full
  // event grant and evidence scope when checking access to shared originals.
  const scoped={...data,entries:page.entries,scores};
  scoped.scores=scores.filter(score=>score.receivedAt&&canSeeScore(ctx.user,score,scoped,true));
  field.rows.push(...liveRows(scoped,round,preset));
  if(entryId&&entryIds.includes(entryId)){
   field.selected=selectedEntry({...data,scores:scoped.scores},entryId,preset,round,ctx.actions.includes('correct'));
  }
 }
}

async function fieldInputs(env:Env,ctx:EventAccessContext,round:Round,rounds:Round[],inspect:boolean){
 const {data,preset}=await liveFieldInputs(env,ctx,round.id,rounds,inspect);
 const [groups,arrivals]=await Promise.all([rows<Group>(env,ctx,'groups',2000),rows<Arrival>(env,ctx,'arrivals',2000)]);
 data.groups=groups;data.arrivals=arrivals;
 data.lanes=await lanes(env,ctx.state.generation,data);
 if(round.classificationPolicy){
  const ref=round.classificationPolicy;
  data.classificationAssignments=await rows<ClassificationAssignment>(env,ctx,'classificationAssignments',4000,{roundId:round.id});
  const scheme=await get<ClassificationScheme>(env.DB,ctx.state.generation,'classificationSchemes',ref.id+'@'+ref.version);
  data.classificationSchemes=scheme?[scheme.body]:[];
 }
 return {data,preset,arrivals};
}
/** The same rows as the live table, without an inspected entry. The caller
 * authorizes the event before and after this read. */
export async function readRoundRows(env:Env,ctx:EventAccessContext,round:Round,rounds:Round[]){
 const {data,preset}=await fieldInputs(env,ctx,round,rounds,false),field:Pick<LiveField,'rows'|'selected'>={rows:[],selected:null};
 await fillField(env,ctx,data,round,preset,field);
 return field.rows;
}

export async function readLiveEvent(env:Env,user:User,eventId:string,input:unknown){
 const parsed=selection.safeParse(input);
 if(!parsed.success||parsed.data.before&&!parsed.data.scoreId||parsed.data.scoreId&&(!parsed.data.entryId||!parsed.data.roundId))throw new HTTPException(400,{message:'Choose a round and an entry.'});
 const {entryId,scoreId,before,since}=parsed.data;
 const state=await site(env.DB),ctx=await authorizeEventAction(env.DB,state,user,eventId,'monitor');
 const scope={siteId:state.site_id,generation:state.generation,eventId,revision:state.revision};
 if(!scoreId&&since===state.revision)return {...scope,unchanged:true};
 const rounds=await reviewRounds(env,ctx);
 const round=parsed.data.roundId?rounds.find(r=>r.id===parsed.data.roundId):rounds.find(r=>r.status==='open')??rounds[0];
 if(!round)unavailable();
 if(scoreId){
  const {data}=await reviewData(env,ctx,round.id,entryId);
  data.scores=data.scores.filter(s=>s.receivedAt&&canSeeScore(user,s,data,true));
  const score=data.scores.find(s=>s.id===scoreId&&s.entryId===entryId);
  if(!score||!mayInspect(data,score)||data.entries[0]?.status!=='accepted')unavailable();
  const original=data.evidence.find(item=>item.id===score.evidenceId);
  const page=await readScoreHistory(env.DB,state.generation,score,before,
   originalPageMatches(score,original)&&canSeeEvidence(user,original,data)&&canReviewEvidence(user,original,data)&&canCorrectScore(user,score,data,ctx.actions.includes('correct')));
  await authorizeEventAction(env.DB,state,user,eventId,'monitor');
  return {...scope,roundId:round.id,entryId,scoreId,history:page};
 }
 const {data,preset,arrivals}=await fieldInputs(env,ctx,round,rounds,!!entryId);
 const field:LiveField={
  ...scope,...publicHold(ctx.event.body),roundId:round.id,rounds:rounds.map(({id,name,status})=>({id,name,status})),
  trackArrivals:!!ctx.event.body.checkIn?.required||arrivals.length>0||data.entries.some(e=>e.checkIn?.arrived),
  rows:[],selected:null
 };
 await fillField(env,ctx,data,round,preset,field,entryId);
 // A concurrent edit, revoked event authority or expired session invalidates the read.
 await authorizeEventAction(env.DB,state,user,eventId,'monitor');
 return field;
}
export function liveEventRoutes(app:Hono<AppEnv>){
 app.get('/api/event-management/:eventId/live',async c=>{
  c.header('Cache-Control','private, no-store');
  return c.json(await settledRead(c,user=>readLiveEvent(c.env,user,c.req.param('eventId'),c.req.query())));
 });
}
