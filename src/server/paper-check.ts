import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {compareEnds} from '../domain/scoring';
import {PAPER_CHECK_AUDIT_BYTES,PAPER_CHECK_MAX_ENDS,paperCheckCurrent,type PaperCheck} from '../domain/paper-check';
import {findRound,roundPreset} from '../domain/rounds';
import {roundIdOf,type Bootstrap,type ScoreEnd,type User} from '../domain/types';
import {activeGrant,canCheckPaper,rawBootstrap} from './access';
import {commit,now,site,type Aggregate,type Env,type Guard} from './db';
import {sessionExpiry} from './event-access';

const positive=z.number().int().positive().safe(),key=z.string().min(1).max(200);
const command=z.object({id:z.uuid(),paperId:key,paperRevision:positive,otherId:key,otherRevision:positive,evidenceVersion:positive}).strict();
const cardCommand=z.object({checks:z.array(command).min(2).max(PAPER_CHECK_MAX_ENDS)}).strict();
type Request=z.infer<typeof command>;
type VersionedScore=ScoreEnd&{_version:number};
type Pair={request:Request;paper:VersionedScore;other:VersionedScore};
function reject(status:400|403|409|413,message:string):never{throw new HTTPException(status,{message});}
function stale():never{return reject(409,'The records changed. Review the scores again.');}
function denied():never{return reject(403,'You need access to both records and the original scorecard.');}

export async function savePaperCheck(env:Env,user:User,input:unknown){
 const parsed=command.safeParse(input);
 if(!parsed.success)reject(400,'Select the paper record and its matching digital score.');
 const [check]=await checkRecords(env,user,[parsed.data]);
 return {check};
}

export async function savePaperCardCheck(env:Env,user:User,input:unknown){
 const parsed=cardCommand.safeParse(input);
 if(!parsed.success)reject(400,'Select at least two matching ends on the same card.');
 return {checks:await checkRecords(env,user,parsed.data.checks)};
}

/** All selected ends must refer to one archer on one original page. Unselected
 * ends can stay pending. Never silently trim a stale or unauthorized selection. */
function selectPairs(data:Bootstrap,user:User,requests:Request[]):Pair[]{
 const scores=new Map(data.scores.map(row=>[row.id,row as VersionedScore]));
 const first=scores.get(requests[0].paperId);
 const original=data.evidence.find(item=>item.id===first?.evidenceId);
 if(!first||!original)denied();
 const round=findRound(data,first),preset=round&&roundPreset(data,round);
 const counts=new Map<number,number>(),ids=new Set<string>(),ends=new Set<number>();
 for(const row of scores.values()){
  if(row.entryId===first.entryId&&row.eventId===first.eventId&&roundIdOf(row)===roundIdOf(first))
   counts.set(row.end,(counts.get(row.end)??0)+1);
 }
 const pairs:Pair[]=[];
 for(const request of requests){
  const paper=scores.get(request.paperId),other=scores.get(request.otherId);
  if(!paper||!other||!canCheckPaper(user,data,paper,other,original))denied();
  if(paper.eventId!==first.eventId||roundIdOf(paper)!==roundIdOf(first)||paper.entryId!==first.entryId||
     paper.evidencePage!==first.evidencePage||paper.slot!==first.slot||paper.keeperId!==first.keeperId)
   reject(400,'Choose ends for one archer on the same card.');
  if(ids.has(request.id)||ends.has(paper.end))reject(400,'Choose each end once.');
  ids.add(request.id);ends.add(paper.end);
  if(counts.get(paper.end)!==2)reject(409,'Review the extra records for this end first.');
  if(!preset||paper.end>preset.ends||compareEnds(paper,other,preset).status!=='agreed')
   reject(409,'Resolve the differences before checking this card.');
  if(request.evidenceVersion!==(original as {_version?:number})._version||request.otherRevision!==other.revision)stale();
  if(paperCheckCurrent(paper,other)){
   const current=paper.paperCheck;
   if(!current||current.id!==request.id||current.actorId!==user.id||current.evidenceVersion!==request.evidenceVersion||
     request.paperRevision!==current.paperRevision-1)stale();
  }else if(request.paperRevision!==paper.revision||paper.paperCheck?.id===request.id)stale();
  pairs.push({paper,other,request});
 }
 return pairs.sort((a,b)=>a.paper.end-b.paper.end);
}

/** rawBootstrap reads the bodies, row versions and site watermark together.
 * Reuse those versions as commit guards instead of reading once per arrow end. */
function storedScore(score:VersionedScore,generation:number):Aggregate<ScoreEnd>{
 const {_version,...body}=score;
 return {generation,collection:'scores',id:score.id,version:_version,body,deleted:0};
}

async function checkRecords(env:Env,user:User,requests:Request[]):Promise<PaperCheck[]>{
 const siteState=await site(env.DB),data=await rawBootstrap(env.DB,siteState,user);
 const state={...siteState,revision:data.revision};
 const asOf=Date.now(),pairs=selectPairs(data,user,requests);
 const {paper,request}=pairs[0],card=pairs.length>1,kind=card?'paper-card-check':'paper-check';
 const checkIds=JSON.stringify(pairs.map(p=>p.request.id));
 const conditions:string[]=[],values:(number|string)[]=[];
 // The site watermark fences writes. Session and grant expiry can occur
 // without a write, so they must also be checked inside the transaction.
 const session=(user as User&{sessionId?:string}).sessionId;
 if(session!==undefined){
  conditions.push(`EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`);values.push(session,user.id);
 }
 const expiry=data.grants.filter(g=>g.userId===user.id&&g.eventId===paper.eventId&&roundIdOf(g)===roundIdOf(paper)&&activeGrant(g,asOf))
  .reduce((min,g)=>Math.min(min,Date.parse(g.expiresAt)),Infinity);
 if(Number.isFinite(expiry)){
  conditions.push("CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)<?");values.push(expiry);
 }
 const checked=pairs.filter(p=>paperCheckCurrent(p.paper,p.other));
 if(checked.length){
  if(checked.length!==pairs.length)stale();
  // The same selected set can be retried after a lost response. Combining
  // unrelated checks, or passing just part of a receipt, is not a retry.
  const ids=card?`(SELECT json_group_array(json_extract(r.value,'$.paperCheck.id')) FROM json_each(a.after_json) r)`
   :`json_array(json_extract(a.after_json,'$.paperCheck.id'))`;
  const allowed=await env.DB.prepare(`SELECT 1 AS ok FROM site WHERE id=1 AND generation=? AND revision=? AND
    EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=?) AND
    EXISTS(SELECT 1 FROM audit a WHERE a.generation=? AND a.entry_id=? AND a.actor_id=? AND a.kind=? AND ${ids}=?)
    ${conditions.map(c=>' AND '+c).join('')}`)
    .bind(state.generation,state.revision,user.id,JSON.stringify(user.roles),state.generation,paper.entryId,user.id,kind,checkIds,...values).first();
  if(!allowed)stale();
  return checked.map(p=>p.paper.paperCheck!);
 }
 // A correction removes the current check, but never frees its command ID.
 conditions.push(`NOT EXISTS(SELECT 1 FROM audit a WHERE a.generation=? AND
   ((a.kind='paper-check' AND json_extract(a.after_json,'$.paperCheck.id') IN (SELECT value FROM json_each(?)))
    OR (a.kind='paper-card-check' AND EXISTS(SELECT 1 FROM json_each(a.after_json) r
      WHERE json_extract(r.value,'$.paperCheck.id') IN (SELECT value FROM json_each(?))))))`);
 values.push(state.generation,checkIds,checkIds);
 const at=now(),guards:Guard[]=[{collection:'evidence',id:paper.evidenceId!,version:request.evidenceVersion}];
 const changes=pairs.map(({paper,other,request})=>{
  const before=storedScore(paper,state.generation);
  const paperCheck:PaperCheck={id:request.id,actorId:user.id,checkerName:user.name,at,paperRevision:paper.revision+1,
    otherId:other.id,otherRevision:other.revision,evidenceVersion:request.evidenceVersion};
  const body={...before.body,revision:paperCheck.paperRevision,paperCheck};
  guards.push({collection:'scores',id:other.id,version:other._version});
  return {collection:'scores',id:paper.id,before,body};
 });
 const before=card?changes.map(c=>c.before.body):changes[0].before.body;
 const after=card?changes.map(c=>c.body):changes[0].body;
 // Leave room in the audit row for the entry, actor and mutation metadata.
 if(card&&new TextEncoder().encode(JSON.stringify([before,after])).length>PAPER_CHECK_AUDIT_BYTES)
  reject(413,'Select fewer ends and check the rest separately.');
 const saved=await commit(env.DB,state,user,changes,{kind,entryId:paper.entryId,before,after},
  guards,undefined,state.revision,[],{conditions,values});
 if(!saved)stale();
 return changes.map(c=>c.body.paperCheck);
}
