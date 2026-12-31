import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {EncryptJWT,jwtDecrypt} from 'jose';
import type {AppEnv} from './index';
import type {Bootstrap,Entry,Event,Evidence,Grant,Person,Round,User} from '../domain/types';
import {canScoreEntry,scopedPaperAssignment,scoringParticipant} from '../domain/scoring-assignments';
import {changesSource,movedCard,paperPageKey,protectsScoredPage,referencedCardMessage} from '../domain/paper-card-scores';
import {grantAllows,roundIdOf} from '../domain/types';
import {applyPaperCardCommand,canonicalPaperJSON,paperCardCommandSchema,paperCardReceiptSchema,paperCardSchema,paperCaptureSchema,type PaperCard,type PaperCardCommand,type PaperCardReceipt,type PaperCapture} from '../domain/paper-card';
import {activeGrant,canReviewEvidence,canSeeEvidence} from './access';
import {cardSharingPaused,fileSharingPaused,paperSources,type PaperSources} from './paper-source-privacy';
import {hasRole} from './auth';
import {ReadChanged,commit,get,hash,now,site,type AuthorizationGuard,type Change,type Env,type Site} from './db';
import {readJson} from './request';
import {schemas} from './validation';
import {settled,settledSave} from './settled-read';

function deny(message:string,status:400|403|404|409|413|503=409):never{throw new HTTPException(status,{message});}
async function member(env:Env,user:User):Promise<AuthorizationGuard>{
 const sid=(user as User&{sessionId?:string}).sessionId;if(!sid)deny('Sign in to review paper cards.',403);
 const guard:AuthorizationGuard={conditions:[`EXISTS(SELECT 1 FROM members m JOIN "session" s ON s.userId=m.user_id WHERE m.user_id=? AND m.active=1 AND m.roles=? AND s.id=? AND
 CASE WHEN typeof(s.expiresAt) IN ('integer','real') THEN s.expiresAt>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) ELSE julianday(s.expiresAt)>julianday('now') END)`],values:[user.id,JSON.stringify(user.roles),sid]};
 const row=await env.DB.prepare(`SELECT 1 AS allowed WHERE ${guard.conditions[0]}`).bind(...guard.values).first();
 if(!row)deny('Sign in with a current club membership.',403);
 return guard;
}
async function stable(env:Env,state:Site,user:User,authority:AuthorizationGuard[]=[]){
 await member(env,user);
 const conditions=authority.flatMap(guard=>guard.conditions),values=authority.flatMap(guard=>guard.values);
 if(conditions.length&&!await env.DB.prepare(`SELECT 1 AS allowed WHERE ${conditions.map(condition=>`(${condition})`).join(' AND ')}`).bind(...values).first())deny('Current access to this paper record is required.',403);
 const final=await site(env.DB);
 if(final.site_id!==state.site_id||final.generation!==state.generation||final.revision!==state.revision)throw new ReadChanged('Paper review changed. Please retry.');
}
function checkedCapture(card:PaperCard,version:number|null,body:unknown):PaperCapture{
 const parsed=paperCaptureSchema.safeParse(body);
 if(version!==1||!parsed.success||parsed.data.id!==card.captureId||parsed.data.cardId!==card.id||parsed.data.eventId!==card.eventId||parsed.data.roundId!==card.roundId)deny('The original paper capture is unavailable.',503);
 return parsed.data;
}
async function capture(env:Env,state:Site,card:PaperCard):Promise<PaperCapture>{
 const row=await get(env.DB,state.generation,'paperCaptures',card.captureId);
 return checkedCapture(card,row?.version??null,row?.body);
}
function scopedGrants(env:Env,state:Site,user:User,eventId:string,roundId:string){
 return env.DB.prepare(`SELECT id,body FROM aggregates WHERE generation=? AND collection='grants' AND deleted=0 AND event_id=? AND COALESCE(json_extract(body,'$.roundId'),event_id)=? AND (json_extract(body,'$.userId')=? OR keeper_id=?) LIMIT 1001`).bind(state.generation,eventId,roundId,user.id,user.id).all<{id:string;body:string}>();
}
type Reference={card:PaperCard;capture:PaperCapture};
/** A list window reads each referenced source and entry once. Missing rows
 * still fail the individual card's checks without identifying it to others. */
async function readSources(env:Env,state:Site,eventId:string,sourceIds:string[],entryIds:Set<string>,listed:boolean){
 const sources=await env.DB.prepare(`SELECT id,version,body FROM aggregates WHERE generation=? AND collection='evidence' AND deleted=0 AND id IN (SELECT value FROM json_each(?))`).bind(state.generation,JSON.stringify(sourceIds)).all<{id:string;version:number;body:string}>();
 if(!sources.success)deny('Paper review is temporarily unavailable.',503);
 const originals=new Map(sources.results.map(row=>{
  const body=JSON.parse(row.body),evidence:Evidence=listed?schemas.evidence.parse(body):body;
  if(listed&&evidence.id!==row.id)deny('The paper source could not be verified.',503);
  if(evidence.entryId)entryIds.add(evidence.entryId);
  for(const page of evidence.pages)if(page.entryId)entryIds.add(page.entryId);
  return [row.id,{version:row.version,evidence}];
 }));
 if(entryIds.size>2000)deny('Review a smaller group of paper sources.',413);
 const entries=await env.DB.prepare(`SELECT id,body FROM aggregates WHERE generation=? AND collection='entries' AND deleted=0 AND event_id=? AND id IN (SELECT value FROM json_each(?))`).bind(state.generation,eventId,JSON.stringify([...entryIds])).all<{id:string;body:string}>();
 if(!entries.success)deny('Paper review is temporarily unavailable.',503);
 return {originals,entries:entries.results.map(row=>{
  const body=JSON.parse(row.body),entry:Entry=listed?schemas.entries.parse(body):body;
  if(listed&&(entry.id!==row.id||entry.eventId!==eventId))deny('The paper entry could not be verified.',503);
  return entry;
 })};
}
interface ListWindow {scope:Grant[];privacy:PaperSources;documents:Awaited<ReturnType<typeof readSources>>}
/** An original keeper's identity can limit access, never grant it.
 * Neither arbitrary source metadata nor the entire workspace enters bootstrap. */
async function authorize(env:Env,state:Site,user:User,card:PaperCard,parts:PaperCapture['parts'],exactSourceVersion:boolean,checkBinding=exactSourceVersion,window?:ListWindow,viewOnly=false){
 const sourceIds=[...new Set(parts.map(part=>part.originalId))];
 let scope=window?.scope;
 if(!scope){
  const [grants,round,event]=await Promise.all([scopedGrants(env,state,user,card.eventId,card.roundId),get<Round>(env.DB,state.generation,'rounds',card.roundId),get(env.DB,state.generation,'events',card.eventId)]);
  if(!event||!round||round.body.eventId!==card.eventId)deny('Choose a paper card in an existing round.',400);
  if(!grants.success||grants.results.length>1000)deny('Paper review is temporarily unavailable for this assignment.',503);
  scope=grants.results.map(row=>JSON.parse(row.body) as Grant);
 }
 const own=scope.filter(g=>g.userId===user.id);
 const scoring=scope.filter(g=>scoringParticipant(g,user));
 const unrestricted=hasRole(user,'admin')&&!scoring.length;
 const eligible=own.filter(g=>activeGrant(g)&&g.slot===card.slot&&g.keeperId===card.keeperId&&
  (scoring.length?canScoreEntry(g,card.entryId??'',scope):grantAllows(g,'correct')&&g.entryIds.includes(card.entryId??'')));
 if(!unrestricted&&!eligible.length)deny('Current access to this paper record is required.',403);
 const {originals,entries}=window?.documents??await readSources(env,state,card.eventId,sourceIds,new Set(card.entryId?[card.entryId]:[]),false);
 if(sourceIds.some(id=>!originals.has(id)))deny('A paper source is unavailable.',403);
 const adminView=unrestricted&&(!!window||viewOnly);
 const privacy=window?.privacy??await paperSources(env.DB,state,card,adminView?user.id:undefined);
 if(cardSharingPaused(privacy,card.id,adminView?user.id:undefined))deny('A paper source is unavailable.',403);
 // canReviewEvidence requires an explicit record grant; empty coaching lists
 // cannot grant access. These helpers only consume these fields for scorecards.
 const data={grants:scope,entries,people:[],cohorts:[]} as unknown as Bootstrap;
 if(card.entryId&&!data.entries.some(entry=>entry.id===card.entryId))deny('Choose an archer entered in this event.',400);
 for(const part of parts){
  const source=originals.get(part.originalId)!,evidence=source.evidence,page=evidence.pages.find(page=>page.page===part.page);
  if(evidence.kind!=='scorecard'||evidence.extract||evidence.eventId!==card.eventId||roundIdOf(evidence)!==card.roundId||evidence.hash!==part.originalHash||part.page>evidence.pageCount||!page)deny('The paper source does not match this card.');
  if(evidence.deletion)deny('A paper source is unavailable.',window?403:409);
  if(exactSourceVersion&&source.version!==part.originalVersion)deny('The paper source changed. Reload it before saving.');
  if(fileSharingPaused(privacy,evidence,adminView?user.id:undefined))deny('A paper source is unavailable.',403);
  const subject=unrestricted?undefined:privacy.get(evidence.hash);
  if(!adminView&&(subject===null||subject!==undefined&&subject!==card.entryId||!canSeeEvidence(user,evidence,data)||!canReviewEvidence(user,evidence,data)))deny('Current access to every original page is required.',403);
  if(checkBinding&&(!['pending','bound','split'].includes(page.status)||evidence.entryId!==null&&evidence.entryId!==card.entryId||evidence.slot!==null&&evidence.slot!==card.slot||page.entryId!==undefined&&page.entryId!==card.entryId))deny('The paper page belongs to a different record.');
 }
 // The site fence catches edited grants; time can advance without a mutation.
 return unrestricted?{conditions:[],values:[]} as AuthorizationGuard:{conditions:[`EXISTS(SELECT 1 FROM aggregates WHERE generation=? AND collection='grants' AND deleted=0 AND id IN (SELECT value FROM json_each(?)) AND json_extract(body,'$.revoked')=0 AND julianday(json_extract(body,'$.expiresAt'))>julianday('now'))`],values:[state.generation,JSON.stringify(eligible.map(g=>g.id))]} as AuthorizationGuard;
}
async function localReceipt(env:Env,state:Site,user:User,command:PaperCardCommand){
 const row=await env.DB.prepare(`SELECT a.body,m.actor_id,EXISTS(SELECT 1 FROM journal marker WHERE marker.generation=j.generation AND marker.mutation_id=j.mutation_id AND marker.collection='_commits' AND marker.entity_id=j.mutation_id) AS local_commit
 FROM aggregates a JOIN journal j ON j.generation=a.generation AND j.collection=a.collection AND j.entity_id=a.id AND j.version=a.version JOIN mutations m ON m.generation=j.generation AND m.id=j.mutation_id
 WHERE a.generation=? AND a.collection='paperCardChanges' AND a.id=? AND a.deleted=0 ORDER BY j.seq DESC LIMIT 1`).bind(state.generation,command.commandId).first<{body:string;actor_id:string;local_commit:number}>();
 if(!row)return null;
 const parsed=paperCardReceiptSchema.safeParse(JSON.parse(row.body));
 if(!parsed.success||row.local_commit!==1)deny('The paper receipt could not be verified.',503);
 const receipt=parsed.data;
 if(row.actor_id!==user.id||receipt.actorId!==user.id)deny('This paper change belongs to another account.',403);
 if(receipt.siteId!==state.site_id||receipt.generation!==state.generation||receipt.id!==command.commandId||receipt.requestHash!==await hash(canonicalPaperJSON(command))||canonicalPaperJSON(receipt.submitted)!==canonicalPaperJSON(command))deny('This paper change already identifies different content.');
 return receipt;
}
/** Replacements retain the old source. Match all previously scored pages,
 * including other uploads of the same bytes and crops of the original. */
async function protectSource(env:Env,state:Site,before:PaperCard,after:PaperCard,target?:PaperCard,original?:PaperCapture){
 if(!changesSource(before,after))return;
 const incoming=await env.DB.prepare(`SELECT 1 AS found FROM aggregates WHERE generation=? AND collection='paperCards'
  AND deleted=0 AND json_extract(body,'$.duplicateOf.cardId')=? LIMIT 1`).bind(state.generation,before.id).first();
 if(incoming)deny(referencedCardMessage);
 const rows=await env.DB.prepare(`WITH parts AS (
   SELECT DISTINCT json_extract(part.value,'$.originalHash') AS hash,json_extract(part.value,'$.page') AS page
   FROM aggregates c JOIN json_each(c.body,'$.parts') part
   WHERE c.generation=? AND c.collection='paperCaptures' AND c.deleted=0 AND json_extract(c.body,'$.cardId')=?
  )
  SELECT DISTINCT parts.hash,parts.page,json_extract(s.body,'$.entryId') AS entryId,
    json_extract(s.body,'$.keeperId') AS keeperId,json_extract(s.body,'$.slot') AS slot
  FROM journal s JOIN aggregates e ON e.generation=s.generation AND e.collection='evidence' AND e.id=json_extract(s.body,'$.evidenceId')
  JOIN parts ON parts.hash=COALESCE(json_extract(e.body,'$.extract.originalHash'),json_extract(e.body,'$.hash'))
    AND parts.page=COALESCE(json_extract(e.body,'$.extract.page'),json_extract(s.body,'$.evidencePage'))
  WHERE s.generation=? AND s.collection='scores' AND s.deleted=0 AND json_extract(s.body,'$.source')='paper'
    AND json_extract(s.body,'$.eventId')=? AND COALESCE(json_extract(s.body,'$.roundId'),json_extract(s.body,'$.eventId'))=?
    AND json_extract(s.body,'$.entryId') IN (?,?)`)
  .bind(state.generation,before.id,state.generation,before.eventId,before.roundId,before.entryId,after.entryId)
  .all<{hash:string;page:number;entryId:string;slot:'A'|'B';keeperId:string}>();
 if(!rows.success)deny('Could not check the original scores. Try again.',503);
 if(rows.results.some(score=>protectsScoredPage(before,after,score,paperPageKey(before.eventId,before.roundId,score.hash,score.page),target,original)))
  deny(movedCard(before,after)?'This card already has scores. Keep it with its original archer and scorer.':'This card already has scores and can’t be skipped.');
}
async function historicalBinding(env:Env,state:Site,card:PaperCard,parts:PaperCapture['parts']){
 const rows=await env.DB.prepare(`SELECT entity_id,version,body FROM journal WHERE generation=? AND collection='evidence' AND deleted=0 AND EXISTS(SELECT 1 FROM json_each(?) p WHERE json_extract(p.value,'$.originalId')=entity_id AND json_extract(p.value,'$.originalVersion')=version)`).bind(state.generation,JSON.stringify(parts.map(({originalId,originalVersion})=>({originalId,originalVersion})))).all<{entity_id:string;version:number;body:string}>();
 const sources=new Map(rows.results.map(row=>[JSON.stringify([row.entity_id,row.version]),JSON.parse(row.body) as Evidence]));
 for(const part of parts){
  const source=sources.get(JSON.stringify([part.originalId,part.originalVersion])),page=source?.pages.find(page=>page.page===part.page);
  if(!source||source.hash!==part.originalHash||!page||source.entryId!==null&&source.entryId!==card.entryId||source.slot!==null&&source.slot!==card.slot||page.entryId!==undefined&&page.entryId!==card.entryId)deny('The original paper association must be retained.');
 }
}
export interface PaperCardListFilter {eventId:string;roundId:string;sourceId?:string;cursor?:string}
export interface PaperCardListPage {cards:Array<{card:PaperCard;capture:PaperCapture}>;nextCursor?:string}
const PAPER_CARD_LIST_PAGE_SIZE=20,PAPER_CARD_CURSOR_ISSUER='opennock-paper-card-list',PAPER_CARD_CURSOR_AUDIENCE='paper-card-list';
function listKey(value:unknown,label:string):string{
 if(typeof value!=='string'||value!==value.trim()||!value||value.length>200)deny(`Choose a valid ${label}.`,400);
 return value;
}
async function paperCardCursorKey(env:Env):Promise<Uint8Array>{
 const secret=env.BETTER_AUTH_SECRET;
 if(typeof secret!=='string'||secret.trim().length<32)deny('Paper review is temporarily unavailable.',503);
 return new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`${PAPER_CARD_CURSOR_ISSUER}\0${secret}`)));
}
async function decodePaperCardCursor(key:Uint8Array,token:string,user:User,state:Site,filter:Omit<PaperCardListFilter,'cursor'>):Promise<string>{
 if(typeof token!=='string'||!token||token.length>4096)deny('The paper-card cursor is invalid. Restart the list.',400);
 try{
  const {payload}=await jwtDecrypt(token,key,{issuer:PAPER_CARD_CURSOR_ISSUER,audience:PAPER_CARD_CURSOR_AUDIENCE,requiredClaims:['exp'],keyManagementAlgorithms:['dir'],contentEncryptionAlgorithms:['A256GCM']});
  const sourceId=filter.sourceId??null;
  if(payload.sub!==user.id||payload.siteId!==state.site_id||payload.generation!==state.generation||payload.eventId!==filter.eventId||payload.roundId!==filter.roundId||payload.sourceId!==sourceId||typeof payload.lastId!=='string'||!payload.lastId||payload.lastId.length>200)deny('The paper-card cursor does not match this list. Restart the list.',400);
  return payload.lastId;
 }catch(error){if(error instanceof HTTPException)throw error;deny('The paper-card cursor is invalid or expired. Restart the list.',400);}
}
async function encodePaperCardCursor(key:Uint8Array,user:User,state:Site,filter:Omit<PaperCardListFilter,'cursor'>,lastId:string):Promise<string>{
 return new EncryptJWT({siteId:state.site_id,generation:state.generation,eventId:filter.eventId,roundId:filter.roundId,sourceId:filter.sourceId??null,lastId})
  .setProtectedHeader({alg:'dir',enc:'A256GCM',typ:'JWT'}).setIssuer(PAPER_CARD_CURSOR_ISSUER).setAudience(PAPER_CARD_CURSOR_AUDIENCE).setSubject(user.id).setIssuedAt().setExpirationTime('5m').encrypt(key);
}
async function roundListAuthority(env:Env,state:Site,user:User,eventId:string,roundId:string){
 const rows=await scopedGrants(env,state,user,eventId,roundId);
 if(!rows.success||rows.results.length>1000)deny('Paper review is temporarily unavailable for this assignment.',503);
 const scope:Grant[]=rows.results.map(row=>{
  const grant=schemas.grants.parse(JSON.parse(row.body));
  if(grant.id!==row.id||(grant.userId!==user.id&&grant.keeperId!==user.id)||grant.eventId!==eventId||roundIdOf(grant)!==roundId)deny('The paper assignment could not be verified.',503);
  return grant;
 });
 const at=Date.now(),active=scope.filter(grant=>grant.userId===user.id&&activeGrant(grant,at)),scoring=scope.filter(grant=>scoringParticipant(grant,user,at));
 if(hasRole(user,'admin')&&!scoring.length)return {scope,active,eligible:undefined};
 const eligible=active.filter(grant=>scoring.length?grantAllows(grant,'score'):grantAllows(grant,'score')||grantAllows(grant,'correct'));
 if(!eligible.length)deny('Current access to this paper round is required.',403);
 return {scope,active,eligible:eligible.map(grant=>{
  const allowed=scopedPaperAssignment(grant,scope,at);
  // Only partially restricted assignments need an entry list in the query.
  return allowed===grant?{id:grant.id}:{id:grant.id,entryIds:allowed.entryIds};
 })};
}
function paperCardCandidateSql(scoped:boolean,hidden:boolean){
 // Apply assignment scope before the page boundary: the cursor must not
 // indicate that there are more cards belonging to a different keeper.
 const grantFilter=scoped?`AND EXISTS(SELECT 1 FROM json_each(?) allowed
  JOIN aggregates g ON g.generation=c.generation AND g.collection='grants' AND g.deleted=0 AND g.id=json_extract(allowed.value,'$.id')
  JOIN json_each(COALESCE(json_extract(allowed.value,'$.entryIds'),json_extract(g.body,'$.entryIds'))) e
  WHERE e.value=c.entry_id AND json_extract(g.body,'$.keeperId')=c.keeper_id
  AND (json_extract(g.body,'$.slot')=json_extract(c.body,'$.slot') OR json_extract(c.body,'$.slot') IS NULL))`:'';
 const sourceFilter=hidden?`AND NOT EXISTS(SELECT 1 FROM aggregates src JOIN json_each(src.body,'$.parts') p
  WHERE src.generation=c.generation AND src.collection='paperCaptures' AND src.id=json_extract(c.body,'$.captureId')
  AND json_extract(p.value,'$.originalHash') IN (SELECT value FROM json_each(?)))`:'';
 const scope=`FROM aggregates c WHERE c.generation=? AND c.collection='paperCards' AND c.deleted=0 AND c.event_id=?
  AND (json_extract(c.body,'$.roundId')=? OR json_type(c.body,'$.roundId') IS NOT 'text') AND c.id>? ${grantFilter} ${sourceFilter}`;
 return {sql:`WITH window AS (SELECT c.id,c.version,c.entry_id,c.keeper_id,c.body ${scope} ORDER BY c.id LIMIT ${PAPER_CARD_LIST_PAGE_SIZE})
  SELECT w.*,cap.version AS capture_version,cap.body AS capture_body FROM window w LEFT JOIN aggregates cap
  ON cap.generation=? AND cap.collection='paperCaptures' AND cap.deleted=0 AND cap.id=json_extract(w.body,'$.captureId') ORDER BY w.id`,
  hasMoreSql:`SELECT 1 AS found ${scope} LIMIT 1`};
}
async function stablePaperList(env:Env,state:Site,membership:AuthorizationGuard,active:Grant[]){
 // Besides a card's own keeper grant, its original's whole-file access may
 // rely on other grants. Fence their expiry and the site in the same read.
 const current=await env.DB.prepare(`SELECT s.site_id,s.generation,s.revision,
  (${membership.conditions[0]}) AS member_allowed,
  ((SELECT COUNT(*) FROM aggregates g WHERE g.generation=s.generation AND g.collection='grants' AND g.deleted=0
   AND g.id IN (SELECT value FROM json_each(?)) AND json_extract(g.body,'$.revoked')=0
   AND julianday(json_extract(g.body,'$.expiresAt'))>julianday('now'))=?) AS grants_current
  FROM site s WHERE s.id=1`).bind(...membership.values,JSON.stringify(active.map(grant=>grant.id)),active.length).first<Site&{member_allowed:number;grants_current:number}>();
 if(!current)deny('Paper review is temporarily unavailable.',503);
 if(!current.member_allowed)deny('Sign in with a current club membership.',403);
 if(current.site_id!==state.site_id||current.generation!==state.generation||current.revision!==state.revision)throw new ReadChanged('Paper review changed. Please retry.');
 if(!current.grants_current)deny('Paper review access changed. Please retry.',403);
}
/** Return only currently readable cards; the encrypted cursor advances across inaccessible candidates without exposing their IDs. */
export async function listPaperCards(env:Env,user:User,input:PaperCardListFilter):Promise<PaperCardListPage>{
 const eventId=listKey(input?.eventId,'event'),roundId=listKey(input?.roundId,'round'),sourceId=input?.sourceId===undefined?undefined:listKey(input.sourceId,'source'),filter={eventId,roundId,...(sourceId?{sourceId}:{})};
 try{
  const membership=await member(env,user),state=await site(env.DB),key=await paperCardCursorKey(env);
  const [event,round]=await Promise.all([get<Event>(env.DB,state.generation,'events',eventId),get<Round>(env.DB,state.generation,'rounds',roundId)]);
  if(!event||!round)deny('Choose an existing event round.',400);
  if(event.body?.id!==eventId||round.body?.id!==roundId||typeof round.body.eventId!=='string'||!round.body.eventId)deny('The paper round could not be verified.',503);
  if(round.body.eventId!==eventId)deny('Choose an existing event round.',400);
  const authority=await roundListAuthority(env,state,user,eventId,roundId);
  const after=input.cursor===undefined?'':await decodePaperCardCursor(key,input.cursor,user,state,filter);
  const privacy=await paperSources(env.DB,state,filter,authority.eligible?undefined:user.id);
  const hidden=authority.eligible?[...privacy].filter(([,entry])=>entry===null).map(([hash])=>hash):[];
  const query=paperCardCandidateSql(!!authority.eligible,!!hidden.length),grantParams=authority.eligible?[JSON.stringify(authority.eligible)]:[];
  if(hidden.length)grantParams.push(JSON.stringify(hidden));
  const params=[state.generation,eventId,roundId];
  const rows=await env.DB.prepare(query.sql).bind(...params,after,...grantParams,state.generation).all<{id:string;version:number;entry_id:string|null;keeper_id:string|null;body:string;capture_version:number|null;capture_body:string|null}>();
  if(!rows.success)deny('Paper review is temporarily unavailable.',503);
  const cards:PaperCardListPage['cards']=[],candidates:Reference[]=[];
  for(const row of rows.results){
   const card=paperCardSchema.parse(JSON.parse(row.body));
   if(card.id!==row.id||card.revision!==row.version||card.eventId!==eventId||card.roundId!==roundId||card.entryId!==row.entry_id||card.keeperId!==row.keeper_id)deny('The paper card could not be verified.',503);
   const captureValue=checkedCapture(card,row.capture_version,row.capture_body===null?null:JSON.parse(row.capture_body));
   // A source-filtered page can be empty and still have a continuation.
   if(sourceId&&!captureValue.parts.some(part=>part.originalId===sourceId))continue;
   candidates.push({card,capture:captureValue});
  }
  if(candidates.length){
   const ids=[...new Set(candidates.flatMap(item=>item.capture.parts.map(part=>part.originalId)))];
   const entryIds=new Set(candidates.flatMap(({card})=>card.entryId?[card.entryId]:[]));
   const window:ListWindow={scope:authority.scope,privacy,documents:await readSources(env,state,eventId,ids,entryIds,true)};
   for(const {card,capture:captureValue} of candidates){
    try{await authorize(env,state,user,card,captureValue.parts,false,false,window);}
    catch(error){
     if(error instanceof HTTPException&&(error.status===403||error.status===404))continue;
     deny('The paper card or its original could not be verified. Please retry.',503);
    }
    cards.push({card,capture:captureValue});
   }
  }
  const lastId=rows.results.at(-1)?.id;
  let nextCursor:string|undefined;
  if(lastId&&rows.results.length===PAPER_CARD_LIST_PAGE_SIZE){
   const more=await env.DB.prepare(query.hasMoreSql).bind(...params,lastId,...grantParams).first();
   if(more)nextCursor=await encodePaperCardCursor(key,user,state,filter,lastId);
  }
  await stablePaperList(env,state,membership,authority.active);
  return {cards,...(nextCursor?{nextCursor}:{})};
 }catch(error){
  if(error instanceof HTTPException)throw error;
  deny('Paper review is temporarily unavailable. Please retry.',503);
 }
}
export async function savePaperCard(env:Env,user:User,input:unknown):Promise<PaperCardReceipt>{
 const parsed=paperCardCommandSchema.safeParse(input);if(!parsed.success)deny('Review the paper card details.',400);
 const command=parsed.data,authorization=await member(env,user),state=await site(env.DB),authority:AuthorizationGuard[]=[authorization];
 if(command.siteId!==state.site_id||command.generation!==state.generation)deny('This paper change belongs to a different workspace.');
 const before=await get<PaperCard>(env.DB,state.generation,'paperCards',command.cardId),prior=await localReceipt(env,state,user,command);
 if(prior){
  if(!before)deny('The paper card is unavailable.',403);
  authority.push(await authorize(env,state,user,paperCardSchema.parse(before.body),(await capture(env,state,before.body)).parts,false));
  authority.push(await authorize(env,state,user,prior.card,(prior.capture??await capture(env,state,prior.card)).parts,false));
  await stable(env,state,user,authority);return prior;
 }
 // A restored receipt is historical evidence, never authorization to replay.
 if(await get(env.DB,state.generation,'paperCardChanges',command.commandId))deny('This change belongs to retained paper history.');
 if((command.kind==='create'||command.kind==='associate')&&command.keeperId&&command.keeperId!==before?.body.keeperId){
  const person=await get<Person>(env.DB,state.generation,'people',command.keeperId),account=await env.DB.prepare('SELECT id FROM "user" WHERE id=?').bind(command.keeperId).first();
  // Original authorship does not require a currently active login or membership.
  if(!person&&!account)deny('Choose a known paper scorer.',400);
 }
 if(before){paperCardSchema.parse(before.body);authority.push(await authorize(env,state,user,before.body,(await capture(env,state,before.body)).parts,false));}
 let target:PaperCard|undefined,targetCapture:PaperCapture|undefined;
 if(command.kind==='duplicate'){
  const row=await get<PaperCard>(env.DB,state.generation,'paperCards',command.targetCardId);if(!row)deny('Choose an existing paper card.');
  target=paperCardSchema.parse(row.body);targetCapture=await capture(env,state,target);
  authority.push(await authorize(env,state,user,target,targetCapture.parts,false));
 }
 let result:ReturnType<typeof applyPaperCardCommand>;
 const at=now();try{result=applyPaperCardCommand(command,before?.body??null,user.id,at,target);}catch(error){deny(error instanceof Error?error.message:'The paper card changed.');}
 const parts=result.capture?.parts??(await capture(env,state,result.card)).parts;
 const restoring=before?.body.status==='excluded'&&command.kind==='review'&&result.card.status!=='excluded';
 authority.push(await authorize(env,state,user,result.card,parts,!!result.capture,!!result.capture||command.kind==='associate'||restoring));
 if(before)await protectSource(env,state,before.body,result.card,target,targetCapture);
 if(command.kind==='associate')await historicalBinding(env,state,result.card,parts);
 if(result.capture&&await get(env.DB,state.generation,'paperCaptures',result.capture.id))deny('This capture already belongs to a paper card.');
 const receipt=paperCardReceiptSchema.parse({id:command.commandId,siteId:state.site_id,generation:state.generation,actorId:user.id,requestHash:await hash(canonicalPaperJSON(command)),submitted:command,...result,at});
 const changes:Change[]=[{collection:'paperCards',id:result.card.id,before,body:result.card},...(result.capture?[{collection:'paperCaptures',id:result.capture.id,before:null,body:result.capture}]:[]),{collection:'paperCardChanges',id:command.commandId,before:null,body:receipt}];
 if(!await commit(env.DB,state,user,changes,{kind:`paper-card-${command.kind}`,entryId:result.card.entryId??undefined,before:before?.body??null,after:{commandId:command.commandId,...result},reason:command.note??'Paper card updated.'},[],undefined,state.revision,[],{conditions:authority.flatMap(guard=>guard.conditions),values:authority.flatMap(guard=>guard.values)}))deny('Paper review changed. Retry the saved change.');
 return receipt;
}
export async function readPaperCard(env:Env,user:User,cardId:string){
 if(!cardId||cardId.length>200)deny('Choose a paper card.',400);
 await member(env,user);const state=await site(env.DB),row=await get<PaperCard>(env.DB,state.generation,'paperCards',cardId);
 if(!row)deny('Paper card not found.',404);
 const card=paperCardSchema.parse(row.body),original=await capture(env,state,card);
 const authority=await authorize(env,state,user,card,original.parts,false,false,undefined,true);await stable(env,state,user,[authority]);
 return {card,capture:original};
}
export function paperCardRoutes(app:Hono<AppEnv>){
 app.post('/api/paper-cards',settledSave(async c=>c.json(await savePaperCard(c.env,c.get('user'),await readJson(c.req.raw,262_144)))));
 app.get('/api/paper-cards',settled(async c=>{c.header('Cache-Control','no-store');return c.json(await listPaperCards(c.env,c.get('user'),{eventId:c.req.query('eventId')??'',roundId:c.req.query('roundId')??'',...(c.req.query('sourceId')!==undefined?{sourceId:c.req.query('sourceId')}:{}),...(c.req.query('cursor')!==undefined?{cursor:c.req.query('cursor')}: {})}));}));
 app.get('/api/paper-cards/:id',settled(async c=>{c.header('Cache-Control','no-store');return c.json(await readPaperCard(c.env,c.get('user'),c.req.param('id')!));}));
}
