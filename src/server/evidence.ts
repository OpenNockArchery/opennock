import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { AppEnv } from './index';
import {canScoreEntry,scoringParticipant} from '../domain/scoring-assignments';
import { roundIdOf } from '../domain/types';
import type { Bootstrap, Evidence, User } from '../domain/types';
import type { CardExtract } from '../domain/card-extract';
import { validateCardRaster } from '../domain/card-raster';
import { assigned, canAccessPhotoSource, canReviewEvidence, canSeeEvidence, mayConfirmExtract, rawBootstrap, unrestrictedEvidenceAdmin, visibleEvidence } from './access';
import {sessionExpiry} from './event-access';
import {overlappingAreas,withdrawalReason} from '../domain/card-areas';
import {canPauseSharing,replacesWithdrawnCopy,restrictedOriginal,sharingPaused} from './paper-source-privacy';
import {aliasIssue,evidencePageSchema} from '../domain/evidence-pages';
import {checkPageReview} from './page-review';
import {authorizePart} from './card-parts';
import {splitReviewIssue} from './validation';
import { hasRole } from './auth';
import {hostedBinding,hostedConfig} from './hosted-auth';
import { commit, get, now, site, type Env, type Guard } from './db';
import {loadRound,pinRound,roundGuards} from './rounds';
import {readJson} from './request';
import {evidenceType} from '../domain/club-archive';
import {evidenceUploadSchema,evidenceDigest,type EvidenceUploadCommand,type EvidenceUploadReceipt} from '../domain/evidence-upload';
import {photoContextSchema,photoSubjects,resolvePhotoContext} from '../domain/photo-evidence';
import {groupPhotoCopiesAgree} from './group-photo-access';
import {EvidenceUploadBusy,EvidenceUploadConflict,EvidenceUploadUnavailable,acquireEvidenceUploadSlot,getEvidenceUpload,newEvidenceIdentity,parseUploadReceipt,reservationAuthorization,reserveEvidenceUpload,receivedEvidenceUploadStatement,type StoredUploadEvidence,uploadCommandBelongsTo,uploadRequestHash} from './evidence-uploads';
import {OptionalWorkBusy,admitOptionalWork} from './optional-work-admission';
import {countForAccount} from './account-limits';
import {countPdfPages} from './pdf-pages';
import {settledSave} from './settled-read';

type StoredEvidence=Evidence&{objectKey:string};
function deny(message:string,status:400|403|404|409|413|429=400):never{throw new HTTPException(status,{message});}
const currentSession=`EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`;
// Membership and sign-out fences may change independently of the score journal.
const currentHostedSession=`EXISTS(SELECT 1 FROM "session" s
  JOIN members m ON m.user_id=s.userId AND m.hosted_epoch=s.hostedMembershipEpoch
  JOIN "user" u ON u.id=s.userId AND u.emailVerified=1
  JOIN hosted_identities h ON h.user_id=s.userId AND h.issuer=?
  LEFT JOIN hosted_logout_fences f ON f.issuer=h.issuer AND f.subject=h.subject
  WHERE s.id=? AND s.userId=? AND ${sessionExpiry}
    AND s.hostedGeneration=(SELECT generation FROM site WHERE id=1)
    AND s.hostedLogoutVersion>=COALESCE(f.minimum_version,0))`;
function readerSession(env:Env,user:User){
  const sessionId=(user as User&{sessionId?:string}).sessionId,hosted=hostedConfig(env);
  if(hosted&&!sessionId)deny('Evidence is not available.',404);
  return {sessionId,hosted,condition:hosted?currentHostedSession:currentSession,
    values:sessionId?[...(hosted?[hosted.issuer]:[]),sessionId,user.id]:[]};
}
function photoUploadLimit(data:Bootstrap,user:User,scope:{eventId:string;roundId:string},subjects:{entryId:string}[]){
  const scoped=data.grants.filter(g=>g.eventId===scope.eventId&&roundIdOf(g)===scope.roundId&&scoringParticipant(g,user));
  if(hasRole(user,'admin')&&!scoped.length)return Infinity;
  let until=Infinity;
  for(const subject of subjects){
    const grants=scoped.filter(g=>g.userId===user.id&&canScoreEntry(g,subject.entryId,data.grants));
    if(!grants.length)return null;
    until=Math.min(until,grants.reduce((latest,g)=>Math.max(latest,Date.parse(g.expiresAt)),0));
  }
  return until;
}
/** A session or role can change during R2 reads without a journal revision.
 * Fence the snapshot and reader together, then re-evaluate expiring grants. */
async function confirmEvidenceReader(env:Env,user:User,data:Bootstrap){
  const {sessionId,hosted,condition,values}=readerSession(env,user);
  if(hosted&&!await hostedBinding(env,hosted,user.id,undefined,undefined,sessionId))deny('Evidence is not available.',404);
  const current=await env.DB.prepare(`SELECT site_id,generation,revision,
    EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=?)${sessionId?' AND '+condition:''} AS allowed
    FROM site WHERE id=1`)
    .bind(user.id,JSON.stringify(user.roles),...values)
    .first<{site_id:string;generation:number;revision:number;allowed:number}>();
  if(!current?.allowed||current.site_id!==data.siteId||current.generation!==data.generation)deny('Evidence is not available.',404);
  if(current.revision!==data.revision)deny('Evidence access changed. Refresh before retrying.',409);
}
const pauseSharingSchema=z.object({_version:z.number().int().positive().safe(),reason:z.literal('wrong-archer')}).strict();
const stopSharingSchema=z.object({
  _version:z.number().int().positive().safe(),originalVersion:z.number().int().positive().safe(),reason:withdrawalReason,
}).strict();
const reviewSchema=z.object({entryId:z.string().nullable().optional(),slot:z.enum(['A','B']).nullable().optional(),hold:z.boolean().optional(),keep:z.boolean().optional(),_version:z.number().int().positive(),pages:z.array(evidencePageSchema).max(200).optional()}).strict();

/** Retained history is authoritative even if today's head was corrected or removed. */
async function retainedEvidencePages(db:D1Database,generation:number,evidenceId:string):Promise<number[]>{
  const rows=await db.prepare(`SELECT DISTINCT json_extract(body,'$.evidencePage') AS page FROM (
    SELECT body FROM journal WHERE generation=? AND collection='scores'
    UNION ALL SELECT body FROM aggregates WHERE generation=? AND collection='scores'
  ) WHERE json_extract(body,'$.evidenceId')=?`).bind(generation,generation,evidenceId).all<{page:number}>();
  return rows.results.map(row=>row.page);
}
export async function paperOriginWasUsed(db:D1Database,generation:number,evidence:Pick<Evidence,'id'|'hash'|'eventId'|'roundId'>,pages:readonly {entryId:string;page:number}[],slot:'A'|'B'){
  if(!pages.length)return false;
  const original=await db.prepare(`SELECT body FROM aggregates WHERE generation=? AND collection='evidence' AND id=? AND deleted=0`).bind(generation,evidence.id).first<{body:string}>();
  const target=original?JSON.parse(original.body) as Evidence:null,originHash=target?.extract?.originalHash??evidence.hash;
  const targetPages=pages.map(value=>({...value,page:target?.extract?.page??value.page}));
  const used=await db.prepare(`WITH evidence_candidates AS (
    SELECT e.entity_id AS id,json_extract(e.body,'$.eventId') AS eventId,COALESCE(json_extract(e.body,'$.roundId'),json_extract(e.body,'$.eventId')) AS roundId,json_extract(e.body,'$.hash') AS originHash,json_extract(page.value,'$.page') AS originPage,json_extract(page.value,'$.page') AS evidencePage
      FROM journal e JOIN json_each(e.body,'$.pages') page WHERE e.generation=? AND e.collection='evidence' AND e.deleted=0 AND json_extract(e.body,'$.hash')=? AND json_extract(e.body,'$.eventId')=? AND COALESCE(json_extract(e.body,'$.roundId'),json_extract(e.body,'$.eventId'))=?
    UNION ALL SELECT e.entity_id,json_extract(e.body,'$.eventId'),COALESCE(json_extract(e.body,'$.roundId'),json_extract(e.body,'$.eventId')),json_extract(e.body,'$.extract.originalHash'),json_extract(e.body,'$.extract.page'),1 FROM journal e WHERE e.generation=? AND e.collection='evidence' AND e.deleted=0 AND json_extract(e.body,'$.extract.originalHash')=? AND json_extract(e.body,'$.eventId')=? AND COALESCE(json_extract(e.body,'$.roundId'),json_extract(e.body,'$.eventId'))=?
    UNION ALL SELECT e.id,json_extract(e.body,'$.eventId'),COALESCE(json_extract(e.body,'$.roundId'),json_extract(e.body,'$.eventId')),json_extract(e.body,'$.hash'),json_extract(page.value,'$.page'),json_extract(page.value,'$.page')
      FROM aggregates e JOIN json_each(e.body,'$.pages') page WHERE e.generation=? AND e.collection='evidence' AND e.deleted=0 AND json_extract(e.body,'$.hash')=? AND json_extract(e.body,'$.eventId')=? AND COALESCE(json_extract(e.body,'$.roundId'),json_extract(e.body,'$.eventId'))=?
    UNION ALL SELECT e.id,json_extract(e.body,'$.eventId'),COALESCE(json_extract(e.body,'$.roundId'),json_extract(e.body,'$.eventId')),json_extract(e.body,'$.extract.originalHash'),json_extract(e.body,'$.extract.page'),1 FROM aggregates e WHERE e.generation=? AND e.collection='evidence' AND e.deleted=0 AND json_extract(e.body,'$.extract.originalHash')=? AND json_extract(e.body,'$.eventId')=? AND COALESCE(json_extract(e.body,'$.roundId'),json_extract(e.body,'$.eventId'))=?
  ), records AS (
    SELECT body FROM journal WHERE generation=? AND collection='scores'
    UNION ALL SELECT body FROM aggregates WHERE generation=? AND collection='scores'
  ) SELECT 1 AS found FROM records JOIN evidence_candidates source ON source.id=json_extract(records.body,'$.evidenceId') AND source.eventId=json_extract(records.body,'$.eventId') AND source.roundId=COALESCE(json_extract(records.body,'$.roundId'),json_extract(records.body,'$.eventId'))
    WHERE source.originHash=? AND json_extract(records.body,'$.eventId')=? AND COALESCE(json_extract(records.body,'$.roundId'),json_extract(records.body,'$.eventId'))=?
      AND json_extract(records.body,'$.slot')<>? AND EXISTS(SELECT 1 FROM json_each(?) AS candidate
        WHERE json_extract(candidate.value,'$.entryId')=json_extract(records.body,'$.entryId')
          AND json_extract(candidate.value,'$.page')=source.originPage
          AND source.evidencePage=json_extract(records.body,'$.evidencePage')) LIMIT 1`)
    .bind(generation,originHash,evidence.eventId,roundIdOf(evidence),generation,originHash,evidence.eventId,roundIdOf(evidence),generation,originHash,evidence.eventId,roundIdOf(evidence),generation,originHash,evidence.eventId,roundIdOf(evidence),generation,generation,originHash,evidence.eventId,roundIdOf(evidence),slot,JSON.stringify(targetPages)).first();
  return !!used;
}

// A stalled sender must not keep the isolate's one upload slot.
const QUIET_MS=10_000,SENDING_MS=90_000;
async function boundedForm(request:Request):Promise<FormData>{
  const reader=request.body?.getReader(),chunks:Uint8Array[]=[],ends=Date.now()+SENDING_MS;let size=0;
  const next=async(source:NonNullable<typeof reader>)=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    const late=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new OptionalWorkBusy('optional-work-capacity',2)),Math.max(0,Math.min(QUIET_MS,ends-Date.now())));});
    try{return await Promise.race([source.read(),late]);}
    catch(error){source.cancel().catch(()=>{});throw error;}
    finally{clearTimeout(timer);}
  };
  try{if(reader)while(true){const {value,done}=await next(reader);if(done)break;size+=value.length;if(size>10_100_000){await reader.cancel();deny('Evidence files must be at most 10 MB.',413);}chunks.push(value);}}
  finally{reader?.releaseLock();}
  const body=new Uint8Array(size);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.length;}
  try{return await new Response(body,{headers:{'Content-Type':request.headers.get('Content-Type')??''}}).formData();}
  catch{deny('Invalid evidence upload.');}
}
/** Every upload needs an assignment or an organizer. Anyone else is refused
 * before their request costs a slot, a budget or a body. */
async function mayUpload(db:D1Database,user:User){
  return hasRole(user,'admin')||!!await db.prepare(`SELECT 1 FROM aggregates a JOIN site s ON s.id=1 AND a.generation=s.generation
    WHERE a.collection='grants' AND json_extract(a.body,'$.userId')=? LIMIT 1`).bind(user.id).first();
}
const DAILY_UPLOAD_KB=2_000_000;
export function evidenceRoutes(app:Hono<AppEnv>){
  app.post('/api/evidence',async(c,next)=>{if(!await mayUpload(c.env.DB,c.get('user')))deny('Evidence must match your assigned record.',403);const release=acquireEvidenceUploadSlot();try{await admitOptionalWork(c.env.DB,c.get('user').id,'upload');await next();}finally{release();}},async c=>{
    const user=c.get('user'),initial=await site(c.env.DB),data=await rawBootstrap(c.env.DB,initial,user),state={...initial,revision:data.revision};
    if(Number(c.req.header('content-length')??0)>10_100_000)deny('Evidence files must be at most 10 MB.',413);
    const form=await boundedForm(c.req.raw),file=form.get('file');
    if(!(file instanceof File)||file.size===0||file.size>10_000_000)deny('Choose an evidence file up to 10 MB.',413);
    const bytes=new Uint8Array(await file.arrayBuffer()),actualHash=await evidenceDigest(bytes),name=file.name.replace(/[\r\n]/g,' ').slice(0,200)||'evidence';
    const encodedCommand=form.get('command');let command:EvidenceUploadCommand|undefined;
    if(encodedCommand!==null){
      if(typeof encodedCommand!=='string')deny('The upload command is invalid.');
      let value:unknown;try{value=JSON.parse(encodedCommand);}catch{deny('The upload command is invalid.');}
      const parsed=evidenceUploadSchema.safeParse(value);if(!parsed.success)deny('The upload command is invalid.');command=parsed.data;
    if(command.actorId!==user.id)deny('The upload command belongs to another account.',403);
      if(command.siteId!==state.site_id||command.generation!==state.generation)deny('The upload belongs to another workspace generation.',409);
      if(command.name!==name||command.bytes!==bytes.byteLength||command.hash!==actualHash)deny('The selected file does not match the saved upload command.',409);
    }
    const priorUpload=command?await getEvidenceUpload(c.env,command.id):null,receivedExtractReplay=!!command?.extract&&priorUpload?.status==='received';
    const eventId=command?command.eventId:String(form.get('eventId')??''),roundId=command?command.roundId:(String(form.get('roundId')??'')||undefined),entryId=command?command.entryId:(String(form.get('entryId')??'')||null),slot=command?command.slot:(String(form.get('slot')??'')||null),kind=command?command.kind:(form.get('kind')==='photo'?'photo':'scorecard');
    if(slot!==null&&slot!=='A'&&slot!=='B')deny('Choose a valid event, entry and record copy.');
    const event=data.events.find(e=>e.id===eventId),entry=data.entries.find(e=>e.id===entryId),context=await loadRound(c.env.DB,state,{eventId,roundId});
    if(!event||!context||entryId&&entry?.eventId!==eventId||slot&&slot!=='A'&&slot!=='B')deny('Choose a valid event, entry and record copy.');
    if(command&&command.roundId!==context.round.id)deny('The upload command belongs to another round.',409);
    let extractSource:StoredEvidence|undefined,extractGuard:Guard[]=[];
    if(command?.extract){
      const extract=command.extract;
      if(kind!=='scorecard'||!entryId||!slot)deny('A card extract needs one entry and record copy.');
      extractSource=data.evidence.find(value=>value.id===extract.originalId) as StoredEvidence|undefined;
      const sourcePage=extractSource?.pages.find(value=>value.page===extract.page);
      const sourceVersion=(extractSource as (StoredEvidence&{_version?:number})|undefined)?._version;
      const previous=receivedExtractReplay&&data.evidence.find(value=>value.id===priorUpload?.evidenceId);
      if(!extractSource||extractSource.extract||extractSource.kind!=='scorecard'||extractSource.deletion||extractSource.hash!==extract.originalHash||(!receivedExtractReplay&&sourceVersion!==extract.originalVersion)||(receivedExtractReplay&&sourceVersion! < extract.originalVersion)||extract.page>extractSource.pageCount||extractSource.eventId!==eventId||roundIdOf(extractSource)!==context.round.id||extractSource.slot&&extractSource.slot!==slot||!sourcePage||!['pending','bound','split'].includes(sourcePage.status)||
        !(previous&&mayConfirmExtract(user,extractSource,previous,data)||canSeeEvidence(user,extractSource,data)&&canReviewEvidence(user,extractSource,data)))deny('The original source is no longer available for this card extract.',403);
      try{await validateCardRaster(bytes,extract.width,extract.height);}catch{deny('The card extract is not a valid flattened image.',400);}
      if(data.evidence.some(value=>value.id!==extractSource!.id&&value.eventId===eventId&&roundIdOf(value)===context.round.id&&value.slot!==slot&&value.pages.some(page=>page.status==='bound'&&(value.extract?.originalHash??value.hash)===extract.originalHash&&(value.extract?.page??page.page)===extract.page&&page.entryId===entryId)))deny('The same original paper page cannot become both keeper records.');
      if(await paperOriginWasUsed(c.env.DB,state.generation,extractSource,[{entryId,page:extract.page}],slot as 'A'|'B'))deny('The same original paper page cannot become both keeper records.');
      extractGuard=[{collection:'evidence',id:extractSource.id,version:sourceVersion!}];
    }
    let legacyPhotoReplay=false,grantLimit=Infinity;
    if(kind==='photo'){
      if(command?.extract!==undefined)deny('A target photo cannot be a card extract.');
      if(command?.photoContext===undefined){
        legacyPhotoReplay=priorUpload?.status==='received';
        if(!legacyPhotoReplay)deny('Choose an end, visit, shared target or group for the photo.');
      }else{
        const parsedContext=photoContextSchema.safeParse(command.photoContext);
        if(!parsedContext.success||slot!==null)deny('A target photo needs a valid context and no scorecard copy.');
        const ref=parsedContext.data,scope={eventId,roundId:context.round.id};
        // Only a committed, identical command may use its original assignment
        // history after a move. Pending reservations still need a valid assignment.
        const replay=ref.kind==='group'&&priorUpload?.status==='received';
        if(replay&&priorUpload.requestHash!==await uploadRequestHash(command))throw new EvidenceUploadConflict();
        const subjects=replay?photoSubjects({...scope,photoContext:ref},data):resolvePhotoContext(ref,scope,data);
        if(!subjects?.length)deny('Check the photo selection for this round.');
        const primary=ref.kind==='target'||ref.kind==='group'?null:subjects[0].entryId;
        if(entryId!==primary)deny('The photo entry must match its selected context.');
        const until=photoUploadLimit(data,user,scope,subjects);
        if(until===null)deny('You need scoring access to every archer in the photo.',403);
        grantLimit=until;
      }
    }else{
      if(command?.photoContext!==undefined)deny('A scorecard upload cannot include target-photo context.');
      const ownsEvent=data.grants.some(g=>g.eventId===eventId&&roundIdOf(g)===context.round.id&&scoringParticipant(g,user));
      if(!hasRole(user,'admin')||ownsEvent){
        const grants=entry&&assigned(data.grants,user,entry).filter(g=>roundIdOf(g)===context.round.id&&g.slot===slot&&canScoreEntry(g,entry.id,data.grants));
        if(!grants?.length)deny('Evidence must match your assigned record.',403);
        grantLimit=grants.reduce((latest,g)=>Math.max(latest,Date.parse(g.expiresAt)),0);
      }
    }
    const mimeType=evidenceType(bytes);let pageCount=1;
    if(!mimeType)deny('Use an original PDF, PNG, JPEG or WebP file.');
    if(mimeType==='application/pdf'){try{pageCount=await countPdfPages(bytes,200);}catch{deny('This PDF is encrypted or unreadable.');}}
    if(kind==='photo'&&!mimeType.startsWith('image/')&&!legacyPhotoReplay)deny('Target photos must be JPEG, PNG or WebP images.');
    if(pageCount<1||pageCount>200)deny('Upload at most 200 pages per file.');
    const normalized:EvidenceUploadCommand=command??{
      id:'legacy-'+await evidenceDigest(new TextEncoder().encode(JSON.stringify([state.site_id,state.generation,user.id,eventId,context.round.id,entryId,slot,kind,name,file.size,actualHash]))),
      siteId:state.site_id,generation:state.generation,actorId:user.id,eventId,roundId:context.round.id,entryId,slot:slot as 'A'|'B'|null,kind,name,bytes:file.size,hash:actualHash,
    };
    if(!uploadCommandBelongsTo(normalized,user,state.site_id,state.generation))deny('The upload command belongs to another account or workspace.',403);
    const proposedId=newEvidenceIdentity(),objectKey=`${state.site_id}/${state.generation}/${proposedId}`,at=now();
    const extract=command?.extract as CardExtract|undefined;
    const proposed:StoredUploadEvidence={id:proposedId,name:extract?'Card extract.png':name,mimeType:extract?'image/png':mimeType,bytes:file.size,hash:actualHash,eventId,roundId:context.round.id,entryId,slot:kind==='photo'?null:slot as 'A'|'B'|null,kind,...(extract?{extract}:{}),...(command?.cardPart?{cardPart:command.cardPart}:{}),...(command?.photoContext?{photoContext:command.photoContext}:{}),pageCount:kind==='photo'?0:extract?1:pageCount,pages:kind==='photo'?[]:extract?[{page:1,status:'bound',entryId:entryId!}]:Array.from({length:pageCount},(_,i)=>({page:i+1,status:'pending'})),createdAt:at,expiresAt:null,hold:false,keep:false,jobStatus:kind==='photo'||extract?'complete':'review',actorId:user.id,objectKey};
    const aliases=data.evidence.filter(item=>item.hash===proposed.hash);
    if(aliases.length&&(!groupPhotoCopiesAgree([proposed,...aliases],data)||!canAccessPhotoSource(user,proposed,data)))deny('Evidence is not available.',404);
    if(sharingPaused(proposed,data.evidence)||restrictedOriginal(proposed,data.evidence)&&!unrestrictedEvidenceAdmin(user,proposed,data))deny('Evidence is not available.',404);
    if(extract&&!receivedExtractReplay&&aliasIssue(proposed,data.evidence))deny('This page cannot be separated. Ask an organizer to review it.',409);
    if(extract&&!receivedExtractReplay){
      for(const other of data.evidence){
        if(other.withdrawal){
          if(other.hash===proposed.hash&&(!unrestrictedEvidenceAdmin(user,proposed,data)||!replacesWithdrawnCopy(proposed,other)))
            deny('Choose the area again on the original page.',409);
          continue;
        }
        if(other.extract&&overlappingAreas(other.extract,extract))
          deny('This area overlaps a saved copy. Check both cards before sharing.',409);
        if(other.hash===proposed.hash&&other.extract&&other.entryId!==entryId)
          deny('This image is already shared. Check the archer first.',409);
      }
    }
    const securePart=proposed.cardPart&&!receivedExtractReplay?await authorizePart(c.env,data,user,proposed):undefined;
    if(!(priorUpload??await getEvidenceUpload(c.env,normalized.id))&&!await countForAccount(c.env.DB,'evidence-day:'+user.id,Math.floor(Date.now()/86_400_000),DAILY_UPLOAD_KB,Math.ceil(file.size/1000)))
      deny('You’ve reached today’s upload limit. This file is still saved on this device.',429);
    const reservation=await reserveEvidenceUpload(c.env,normalized,proposed),evidence=JSON.parse(reservation.evidenceBody) as StoredUploadEvidence;
    const response=async()=>{
      const current=await site(c.env.DB);
      if(current.site_id!==normalized.siteId||current.generation!==normalized.generation)deny('The workspace changed while the upload was being confirmed. Refresh before retrying.',409);
      const currentData=await rawBootstrap(c.env.DB,current,user),currentReservation=await getEvidenceUpload(c.env,normalized.id);if(!currentReservation)throw new EvidenceUploadUnavailable();
      const saved=await get<StoredUploadEvidence>(c.env.DB,current.generation,'evidence',reservation.evidenceId);
      if(!saved)throw new EvidenceUploadUnavailable();
      if(saved.body.extract){const source=currentData.evidence.find(value=>value.id===saved.body.extract!.originalId);if(!source||!mayConfirmExtract(user,source,saved.body,currentData))deny('The original source is no longer available for this card extract.',403);}
      await confirmEvidenceReader(c.env,user,currentData);
      // A pending uploader can confirm their own reviewable metadata without
      // receiving the bytes of an original whose pages are not yet bound.
      const visible=visibleEvidence(user,saved.body,currentData);if(!visible)deny('Evidence is not available.',404);
      const receipt=parseUploadReceipt(currentReservation,normalized);
      return c.json({evidence:{...visible,_version:saved.version},receipt});
    };
    if(reservation.status==='received')return response();
    const authority=reservationAuthorization(reservation),session=readerSession(c.env,user);
    if(session.sessionId){authority.conditions.push(session.condition);authority.values.push(...session.values);}
    if(Number.isFinite(grantLimit)){authority.conditions.push("julianday(?)>julianday('now')");authority.values.push(new Date(grantLimit).toISOString());}
    if(evidence.id!==reservation.evidenceId||evidence.objectKey!==reservation.objectKey||evidence.hash!==actualHash||evidence.bytes!==file.size)throw new EvidenceUploadUnavailable();
    try{
      const existing=await c.env.EVIDENCE.get(reservation.objectKey);
      if(existing){
        if(existing.size!==file.size||existing.customMetadata?.sha256!==actualHash||existing.customMetadata?.commandId!==normalized.id)throw new EvidenceUploadUnavailable();
      }else await c.env.EVIDENCE.put(reservation.objectKey,bytes,{httpMetadata:{contentType:evidence.mimeType},customMetadata:{sha256:actualHash,commandId:normalized.id}});
    }catch(error){if(error instanceof HTTPException)throw error;throw new EvidenceUploadUnavailable();}
    const receipt:EvidenceUploadReceipt={commandId:normalized.id,siteId:normalized.siteId,generation:normalized.generation,actorId:normalized.actorId,evidenceId:reservation.evidenceId,hash:normalized.hash,bytes:normalized.bytes};
    try{
      const saved=await commit(c.env.DB,state,user,[...pinRound(context),{collection:'evidence',id:reservation.evidenceId,before:null,body:evidence}],{kind:extract?'card-extract-created':'evidence-received',entryId:entryId??undefined,after:{id:reservation.evidenceId,eventId,roundId:context.round.id,hash:evidence.hash,pageCount,...(evidence.photoContext?.kind==='group'?{photoContext:evidence.photoContext}:{}),...(extract?{sourceId:extract.originalId,sourceHash:extract.originalHash,sourceVersion:extract.originalVersion,page:extract.page,rotation:extract.rotation,sourceWidth:extract.sourceWidth,sourceHeight:extract.sourceHeight,region:[extract.x,extract.y,extract.width,extract.height],...(evidence.cardPart?{cardPart:evidence.cardPart}:{})}:{})}},[...roundGuards(context),...extractGuard],marker=>[receivedEvidenceUploadStatement(c.env,reservation,receipt,marker)],state.revision,[],securePart?securePart(authority):authority);
      if(!saved){
        const latest=await getEvidenceUpload(c.env,reservation.commandId);if(latest?.status==='received')return response();
        // A changed authority snapshot is definitive; keep the saved command
        // queued, but let the caller refresh permissions instead of retrying
        // this now-stale commit as transient capacity pressure.
        const current=await site(c.env.DB);
        if(current.generation!==state.generation)deny('The workspace changed during this upload. Refresh before retrying.',409);
        if(current.revision===state.revision)deny('Upload access changed. Refresh before retrying.',409);
        const latestData=await rawBootstrap(c.env.DB,current,user),latestContext=await loadRound(c.env.DB,{...current,revision:latestData.revision},{eventId,roundId:context.round.id});
        if(evidence.photoContext?.kind==='group'){
          // Another score may have arrived during storage. Only retry a
          // still-authorized group selection against the newer revision.
          const scope={eventId,roundId:context.round.id},subjects=resolvePhotoContext(evidence.photoContext,scope,latestData);
          if(!latestContext||!subjects||photoUploadLimit(latestData,user,scope,subjects)===null)
            deny('Refresh and check the group before trying again.',409);
          throw new EvidenceUploadBusy();
        }
        const latestOwnsEvent=latestData.grants.some(g=>g.eventId===eventId&&roundIdOf(g)===context.round.id&&scoringParticipant(g,user));
        const latestEntry=latestData.entries.find(e=>e.id===entryId);
        if(!latestData.events.some(e=>e.id===eventId)||!latestContext||entryId&&latestEntry?.eventId!==eventId||((!hasRole(user,'admin')||latestOwnsEvent)&&(!latestEntry||!assigned(latestData.grants,user,latestEntry).some(g=>roundIdOf(g)===context.round.id&&g.slot===slot&&canScoreEntry(g,latestEntry.id,latestData.grants)))))deny('Upload authority changed while the file was being received. Refresh before retrying.',409);
        throw new EvidenceUploadBusy();
      }
    }catch(error){
      const latest=await getEvidenceUpload(c.env,reservation.commandId);
      if(latest?.status==='received')return response();
      if(error instanceof HTTPException&&error.status===409)throw error;
      if(error instanceof EvidenceUploadBusy)throw error;
      throw new EvidenceUploadUnavailable();
    }
    return response();
  });
  app.get('/api/evidence/:id/file',async c=>{
    const user=c.get('user'),state=await site(c.env.DB),data=await rawBootstrap(c.env.DB,state,user),evidence=data.evidence.find(item=>item.id===c.req.param('id')) as StoredEvidence|undefined;
    if(!evidence||evidence.deletion||!canSeeEvidence(user,evidence,data))deny('Evidence is not available.',404);
    const object=await c.env.EVIDENCE.get(evidence.objectKey);if(!object)deny('Evidence bytes are unavailable.',404);
    await confirmEvidenceReader(c.env,user,data);
    if(!canSeeEvidence(user,evidence,data))deny('Evidence is not available.',404);
    return new Response(object.body,{headers:{'Content-Type':evidence.mimeType,'Content-Disposition':`inline; filename*=UTF-8''${encodeURIComponent(evidence.name)}`,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"}});
  });
  app.post('/api/evidence/:id/pause-sharing',settledSave(async c=>{
    const user=c.get('user'),sessionId=(user as User&{sessionId?:string}).sessionId;
    if(!hasRole(user,'admin')||!sessionId)deny('An administrator needs to pause sharing.',403);
    const parsed=pauseSharingSchema.safeParse(await readJson(c.req.raw,4096));
    if(!parsed.success)deny('Check the scan before pausing sharing.');
    const input=parsed.data,db=c.env.DB,initial=await site(db),data=await rawBootstrap(db,initial,user);
    const state={...initial,revision:data.revision},fileId=c.req.param('id')!;
    const before=await get<StoredEvidence>(db,state.generation,'evidence',fileId);
    if(!before||before.body.kind!=='scorecard'||before.body.extract||before.body.deletion||!unrestrictedEvidenceAdmin(user,before.body,data))
      deny('This scan is unavailable.',404);
    const prior=before.body.pauseSharing;
    if(!prior){
      if(before.version!==input._version||sharingPaused(before.body,data.evidence))deny('This scan changed. Refresh and check it again.',409);
      if(!await canPauseSharing(db,state,before.body,user.id))deny('This scan is unavailable.',404);
      const item={...before.body,pauseSharing:{reason:input.reason,actorId:user.id,at:now(),originalVersion:before.version}};
      const saved=await commit(db,state,user,[{collection:'evidence',id:fileId,before,body:item}],
        {kind:'paper-sharing-paused',entryId:item.entryId??undefined,before:before.body,after:item,reason:input.reason},
        [],undefined,state.revision,[],{conditions:[currentSession],values:[sessionId,user.id]});
      if(!saved)deny('This scan changed. Refresh and check it again.',409);
    }else if(prior.actorId!==user.id||prior.originalVersion!==input._version||before.version!==input._version+1){
      deny('This scan changed. Refresh and check it again.',409);
    }
    // An interrupted response may be retried. Re-check the current principal
    // and snapshot before returning any original file metadata.
    const head=await site(db);
    if(head.site_id!==state.site_id||head.generation!==state.generation)deny('This scan is unavailable.',404);
    const latest=await rawBootstrap(db,head,user),file=latest.evidence.find(item=>item.id===fileId);
    if(!file?.pauseSharing||!unrestrictedEvidenceAdmin(user,file,latest))deny('This scan is unavailable.',404);
    await confirmEvidenceReader(c.env,user,latest);
    if(!canSeeEvidence(user,file,latest))deny('This scan is unavailable.',404);
    c.header('Cache-Control','private, no-store');
    return c.json({evidence:visibleEvidence(user,file,latest)});
  }));
  app.post('/api/evidence/:id/withdraw-copy',settledSave(async c=>{
    const user=c.get('user'),sessionId=(user as typeof user&{sessionId?:string}).sessionId;
    if(!hasRole(user,'admin')||!sessionId)deny('An organizer needs to stop sharing this copy.',403);
    const parsed=stopSharingSchema.safeParse(await readJson(c.req.raw,4096));
    if(!parsed.success)deny('Choose why you want to stop sharing this copy.');
    const input=parsed.data,db=c.env.DB,initial=await site(db),data=await rawBootstrap(db,initial,user);
    const state={...initial,revision:data.revision};
    const sessionSQL=`SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry}`;
    if(!await db.prepare(sessionSQL).bind(sessionId,user.id).first())deny('Sign in again to stop sharing.',403);
    const before=await get<StoredEvidence>(db,state.generation,'evidence',c.req.param('id')!);
    if(!before||!before.body.extract||sharingPaused(before.body,data.evidence)||!unrestrictedEvidenceAdmin(user,before.body,data))deny('This copy is unavailable.',404);
    const old=before.body,extract=before.body.extract;
    const source=await get<StoredEvidence>(db,state.generation,'evidence',extract.originalId);
    if(!source||source.body.hash!==extract.originalHash||source.body.kind!=='scorecard'||source.body.extract||
      source.body.eventId!==old.eventId||roundIdOf(source.body)!==roundIdOf(old)||!unrestrictedEvidenceAdmin(user,source.body,data))
      deny('This copy is unavailable.',404);
    const response=(copy:StoredEvidence,version:number)=>c.json({evidence:{...visibleEvidence(user,copy,data),_version:version}});
    if(old.withdrawal&&old.withdrawal.actorId===user.id&&old.withdrawal.reason===input.reason&&
       old.withdrawal.originalVersion===input.originalVersion&&before.version===input._version+1)return response(old,before.version);
    if(old.withdrawal||before.version!==input._version||source.version!==input.originalVersion)
      deny('This copy changed. Refresh and check it again.',409);
    const item={...old,withdrawal:{reason:input.reason,actorId:user.id,at:now(),originalVersion:source.version}};
    // Move the source version forward without rewriting the review or bytes.
    // A queued crop prepared before this correction must be checked again.
    if(!await commit(db,state,user,[
      {collection:'evidence',id:old.id,before,body:item},
      {collection:'evidence',id:source.id,before:source,body:source.body},
    ],{kind:'card-copy-withdrawn',entryId:old.entryId??undefined,before:old,after:item,reason:input.reason},
    [],undefined,state.revision,[],{conditions:['EXISTS('+sessionSQL+')'],values:[sessionId,user.id]}))
      deny('This copy changed. Refresh and check it again.',409);
    return response(item,before.version+1);
  }));
  app.post('/api/evidence/:id',settledSave(async c=>{
    const user=c.get('user'),initial=await site(c.env.DB),data=await rawBootstrap(c.env.DB,initial,user),state={...initial,revision:data.revision},before=await get<StoredEvidence>(c.env.DB,state.generation,'evidence',c.req.param('id')!);
    if(!before)deny('Evidence is not available.',404);
    if(before.body.withdrawal)deny('Sharing has stopped for this copy.',404);
    if(!canReviewEvidence(user,before.body,data))deny('An active record assignment or administrator review authority is required.',403);
    const context=await loadRound(c.env.DB,state,before.body);if(!context)deny('The evidence round is unavailable.',409);
    const parsed=reviewSchema.safeParse(await readJson(c.req.raw,500_000));if(!parsed.success)deny('Invalid evidence review.');const input=parsed.data;
    if(input._version!==before.version)deny('This evidence changed; refresh before reviewing.',409);
    if(before.body.kind==='photo'){
      if(before.body.deletion)deny('This photo is pending deletion and cannot be changed.',409);
      if(input.entryId!==undefined&&input.entryId!==before.body.entryId||input.slot!==undefined&&input.slot!==before.body.slot||input.pages!==undefined&&JSON.stringify(input.pages)!==JSON.stringify(before.body.pages))deny('Photo context is immutable after upload.',409);
    }
    const item:StoredEvidence={...before.body,...input};delete (item as StoredEvidence&{_version?:number})._version;
    // Hidden review metadata is omitted, not erased, by a scoped editor's projection.
    if(!canSeeEvidence(user,before.body,data))item.pages=item.pages.map(page=>{const old=before.body.pages.find(p=>p.page===page.page);return page.status!=='bound'&&old?{...page,...(page.entryId===undefined&&old.entryId?{entryId:old.entryId}:{}),...(page.note===undefined&&old.note!==undefined?{note:old.note}:{})}:page;});
    if(item.pages.length!==item.pageCount||new Set(item.pages.map(p=>p.page)).size!==item.pageCount||item.pages.some(p=>p.page>item.pageCount))deny('Account for every original page exactly once.');
    if(item.entryId&&!data.entries.some(e=>e.id===item.entryId&&e.eventId===item.eventId))deny('Entry does not belong to the evidence event.');
    if(item.pages.some(p=>p.status==='bound'&&(!p.entryId||!data.entries.some(e=>e.id===p.entryId&&e.eventId===item.eventId))))deny('Bind each page to an entry in this event.');
    if(item.pages.some(p=>p.status==='split')||before.body.pages.some(p=>p.status==='split')){
      if(!unrestrictedEvidenceAdmin(user,before.body,data))deny('An administrator must review the shared original.',403);
      const issue=splitReviewIssue(before.body,item,before.version,data.evidence,new Map(data.entries.map(entry=>[entry.id,entry.eventId])));
      if(issue)deny(issue,409);
    }
    if(!canReviewEvidence(user,item,data))deny('The review would move evidence outside your assignment.',403);
    if(!hasRole(user,'admin')&&(input.hold!==undefined||input.keep!==undefined)&& (item.hold!==before.body.hold||item.keep!==before.body.keep))deny('Only an administrator can change retention.',403);
    const authorization=await checkPageReview(c.env.DB,data,user,before.body,item,before.version+1);
    const referenced=await retainedEvidencePages(c.env.DB,state.generation,item.id);
    if(referenced.length&&(item.entryId!==before.body.entryId||item.slot!==before.body.slot||referenced.some(page=>{
      const old=before.body.pages.find(p=>p.page===page),next=item.pages.find(p=>p.page===page);
      return !old||!next||old.status!==next.status||old.entryId!==next.entryId;
    })))deny('A received record retains this original association. An attributable association correction is required.',409);
    if(item.kind==='scorecard'&&!item.extract&&item.entryId!==null&&(input.entryId!==undefined||input.pages!==undefined)
      &&item.pages.some(page=>page.status==='bound'&&page.entryId!==item.entryId)){
      deny('Match each page to the file’s archer or choose “Shared or unassigned”.',409);
    }
    if(item.slot&&await paperOriginWasUsed(c.env.DB,state.generation,item,item.pages.filter(p=>p.status==='bound').map(p=>({entryId:p.entryId!,page:p.page})),item.slot))deny('The same original paper page cannot become both keeper records.');
    if(before.body.extract&&(input.entryId!==undefined&&input.entryId!==before.body.entryId||input.slot!==undefined&&input.slot!==before.body.slot||input.pages!==undefined&&JSON.stringify(input.pages)!==JSON.stringify(before.body.pages)))deny('A card extract keeps its original entry and record copy.',409);
    if(data.evidence.some(e=>e.id!==item.id&&e.eventId===item.eventId&&roundIdOf(e)===roundIdOf(item)&&e.slot!==item.slot&&e.pages.some(p=>{
      if(p.status!=='bound')return false;
      const ep=e.extract?.page??p.page,eh=e.extract?.originalHash??e.hash;
      return item.pages.some(q=>{if(q.status!=='bound'||q.entryId!==p.entryId)return false;const qp=item.extract?.page??q.page,qh=item.extract?.originalHash??item.hash;return qp===ep&&qh===eh;});
    })))deny('The same original paper page cannot become both keeper records.');
    item.jobStatus=item.pages.some(p=>p.status==='pending')?'review':'complete';
    if(!await commit(c.env.DB,state,user,[...pinRound(context),{collection:'evidence',id:item.id,before,body:item}],{kind:'evidence-reviewed',entryId:item.entryId??undefined,before:before.body,after:item},roundGuards(context),undefined,state.revision,[],authorization))deny('This review changed. Refresh and try again.',409);
    return c.json({evidence:{...visibleEvidence(user,item,data),_version:before.version+1}});
  }));
}
