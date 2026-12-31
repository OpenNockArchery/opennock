import {HTTPException} from 'hono/http-exception';
import {cardExtractSchema} from '../domain/card-extract';
import {validateCardRaster} from '../domain/card-raster';
import {isClubKey} from '../domain/clubs';
import {scoringParticipant} from '../domain/scoring-assignments';
import {roundIdOf,type Bootstrap,type Evidence,type User} from '../domain/types';
import {canReadCoachingScope,canSeeEvidence,rawBootstrap} from './access';
import {hash,ReadChanged,site,stillCurrent,type Env} from './db';
import {sessionExpiry} from './event-access';
import {hostedBinding,hostedConfig} from './hosted-auth';
import {restrictedOriginal} from './paper-source-privacy';
import {listCardParts} from './card-parts';

type Stored=Evidence&{objectKey?:string;_version?:number};
type Copies=NonNullable<Bootstrap['cardCopies']>;
const unavailable=()=>new HTTPException(404,{message:'This card is unavailable.'});

/** Null means ambiguous. A repeated crop can only share a hash within the
 * same entry and record. Originals and photos always veto their own bytes. */
function indexFiles(files:Stored[]){
  const sources=new Map<string,Stored|null>(),objects=new Map<string,Stored|null>(),byHash=new Map<string,Stored|null>();
  for(const file of files){
    sources.set(file.id,sources.has(file.id)?null:file);
    if(file.objectKey)objects.set(file.objectKey,objects.has(file.objectKey)?null:file);
    if(file.withdrawal)continue;
    const prior=byHash.get(file.hash);
    if(!file.extract||prior===null||prior&&(prior.eventId!==file.eventId||roundIdOf(prior)!==roundIdOf(file)||
      prior.entryId!==file.entryId||prior.slot!==file.slot))byHash.set(file.hash,null);
    else byHash.set(file.hash,file);
  }
  return {sources,objects,byHash};
}

/** Return only the immutable, single-entry crop. A shared original can later
 * be labeled for another archer without transferring or removing this copy. */
export function projectCardCopies(data:Bootstrap,user:User,onlyId?:string):Copies{
  return candidates(data,user,onlyId,false);
}
function candidates(data:Bootstrap,user:User,onlyId:string|undefined,parts:boolean):Copies{
  const files:Stored[]=data.evidence;
  if(!files.some(file=>file.extract))return [];
  const {sources,objects,byHash}=indexFiles(files);
  const entries=new Map(data.entries.map(entry=>[entry.id,entry]));
  const people=new Map(data.people.map(person=>[person.id,person]));
  const scoring=data.grants.filter(g=>scoringParticipant(g,user));
  const copies:Copies=[];
  for(const file of files){
    if(file.withdrawal||!file.extract||!!file.cardPart!==parts||onlyId!==undefined&&file.id!==onlyId)continue;
    const {id,eventId,entryId,slot}=file,roundId=roundIdOf(file);
    if(!isClubKey(id)||!isClubKey(entryId)||!isClubKey(roundId)||!isClubKey(eventId)||slot!=='A'&&slot!=='B'||
      file.kind!=='scorecard'||file.mimeType!=='image/png'||file.deletion||file.photoContext||file.jobStatus!=='complete'||
      file.pageCount!==1||file.pages.length!==1||file.pages[0].page!==1||file.pages[0].status!=='bound'||
      file.pages[0].entryId!==entryId||!Number.isSafeInteger(file.bytes)||file.bytes<1||file.bytes>10_000_000||
      !/^[a-f0-9]{64}$/.test(file.hash)||!byHash.get(file.hash)||sources.get(id)!==file||
      !file.objectKey||objects.get(file.objectKey)!==file||restrictedOriginal(file,data.evidence))continue;
    const entry=entries.get(entryId),person=entry&&people.get(entry.archerId);
    if(!entry||!person||entry.status!=='accepted'||entry.eventId!==eventId)continue;
    // A crop has exactly one subject. Keep the complete grant, score and
    // evidence sets for independent-record and source restrictions.
    const scoped={...data,entries:[entry],people:[person]};
    if(!canReadCoachingScope(user,scoped,{archerId:person.id,eventId,entryId,roundId}))continue;
    if(scoring.some(g=>g.eventId===eventId&&roundIdOf(g)===roundId)&&!canSeeEvidence(user,file,scoped))continue;
    const extract=cardExtractSchema.safeParse(file.extract).data;
    if(!extract)continue;
    const original=sources.get(extract.originalId);
    if(!original||original.extract||original.kind!=='scorecard'||original.deletion||
      original.hash!==extract.originalHash||!Number.isSafeInteger(original._version)||(original._version??0)<extract.originalVersion||
      original.eventId!==eventId||roundIdOf(original)!==roundId||extract.page>original.pageCount||
      !original.pages.some(page=>page.page===extract.page))continue;
    copies.push({id,eventId,roundId,entryId,slot,page:extract.page});
  }
  return copies;
}

/** Recheck both the snapshot and the account after any asynchronous I/O.
 * Membership and session revocation do not require a new journal revision. A file
 * must match the snapshot exactly. A page load names the entries this person scores
 * instead, and may miss newer arrows for anyone else. */
export async function stillAllowed(env:Env,user:User,data:Bootstrap,scored?:readonly string[]){
  const session=(user as User&{sessionId?:string}).sessionId,hosted=hostedConfig(env);
  if(!isClubKey(session)||hosted&&!await hostedBinding(env,hosted,user.id,undefined,undefined,session))return false;
  const row=await env.DB.prepare(`SELECT 1 FROM site
    JOIN members m ON m.user_id=? AND m.active=1 AND m.roles=?
    JOIN "user" u ON u.id=m.user_id${hosted?' AND u.emailVerified=1':''}
    JOIN "session" s ON s.id=? AND s.userId=u.id AND ${sessionExpiry}
    WHERE site.id=1 AND site.site_id=? AND site.generation=?${scored?'':' AND site.revision=?'}`)
    .bind(user.id,JSON.stringify(user.roles),session,data.siteId,data.generation,...(scored?[]:[data.revision])).first();
  return !!row&&(!scored||await stillCurrent(env.DB,data,scored));
}

export async function finishCardListing(env:Env,user:User,data:Bootstrap,view:Bootstrap,grantsNarrowed:boolean,scored:readonly string[]){
  const parts=await listCardParts(env,user,data,candidates(data,user,undefined,true));
  if(!view.cardCopies?.length&&!parts.length)return;
  // Removing a stale grant from the task picker cannot remove a privacy veto.
  if(grantsNarrowed){
    const permitted=new Set(projectCardCopies(data,user).map(copy=>copy.id));
    view.cardCopies=view.cardCopies?.filter(copy=>permitted.has(copy.id));
  }
  if(parts.length)view.cardCopies=[...view.cardCopies??[],...parts];
  if(!await stillAllowed(env,user,data,scored))throw new ReadChanged('Shared cards changed during refresh. Retry to load their current state.');
}

export async function readCardCopy(env:Env,user:User,id:string){
  if(!isClubKey(id))throw unavailable();
  const data=await rawBootstrap(env.DB,await site(env.DB),user);
  const file=data.evidence.find(candidate=>candidate.id===id) as Stored|undefined;
  if(!file)throw unavailable();
  let version:string|undefined;
  if(file.cardPart){
    const parts=await listCardParts(env,user,data,candidates(data,user,undefined,true),id);
    const visible=parts.find(copy=>copy.id===id||copy.parts?.some(part=>part.id===id));
    if(!visible)throw unavailable();
    version=visible.version;
  }else if(!projectCardCopies(data,user,id).length)throw unavailable();
  const object=await env.EVIDENCE.get(file.objectKey!);
  if(!object||object.size!==file.bytes)throw unavailable();
  const bytes=await object.arrayBuffer();
  if(bytes.byteLength!==file.bytes||await hash(bytes)!==file.hash)throw unavailable();
  try{await validateCardRaster(new Uint8Array(bytes),file.extract!.width,file.extract!.height);}
  catch{throw unavailable();}
  if(!await stillAllowed(env,user,data))throw unavailable();
  return new Response(bytes,{headers:{
    ...(version?{'X-OpenNock-Card-Version':version}:{}),
    'Content-Type':'image/png','Content-Disposition':'inline; filename="scorecard.png"',
    'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; sandbox",
  }});
}
