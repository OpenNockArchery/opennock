import {archiveDigest,copyHistory,projectionWriter,recordCompletion,uploadGuard,type RestoreUpload} from './restore-commit';
import {restoreTarget} from './restore-target';
import {sourceSequenceMap,verifySourceSequenceMap} from './restore-sequence';
import {orderSchemas} from '../domain/shooting-order';
import {restoredPageVersions} from '../domain/paper-order';
import {paperSchemas,type PaperCard,type PaperCapture} from '../domain/paper-card';
import {aliasIssue,isPageReview,keptPageIssue,originalKey,pageLinkIssue,type VersionedFile} from '../domain/evidence-pages';
import {cardPageIssue} from './page-review';
import {cardPartId,issuedFrom,matchesPart,samePart} from '../domain/card-parts';
import {cardPartSchema} from '../domain/card-extract';
import {withdrawalSchema} from '../domain/card-areas';
import {replacesWithdrawnCopy,SharingPauses} from './paper-source-privacy';
import {validatePaperCardHistory} from './paper-card-portability';
import {selfOnly} from './self-scoring';
import {validateShootingOrderHistory,validateScoreOrderHistory} from './shooting-order-portability';
import {validateEventManagementHistory} from './event-management-portability';
import {validateEntryDivisionHistory} from './entry-division-portability';
import {validateScoreDecisions} from './submission-portability';
import {validateEventHoldHistory} from './event-hold-portability';
import {validatePaperCheckHistory} from './paper-check-portability';
import {validatePaperSourceChanges,validateScoreSources} from './paper-source-change-portability';
import {validatePaperReassignments} from './paper-reassignment-portability';
import {validateSortedImportHistory} from './sorted-import-portability';
import {validatePaperTotalHistory} from './paper-total-portability';
import {validateClubHistory} from './clubs-portability';
import { HTTPException } from 'hono/http-exception';
import type { Evidence, Grant, User,Round,Event,LaneVisit,Movement,ScoreEnd,Preset,Note,Goal,ActivityDeclaration,GoalEvidence } from '../domain/types';
import {grantAllows,roundIdOf,scoreRecordKey} from '../domain/types';
import {roundPolicy,roundsForEvent} from '../domain/rounds';
import {entryResult,standings} from '../domain/scoring';
import {canonicalPublicationJSON,publicationPartDigest,rankPublicationSummaries,summarizePublicationStanding,type PublicationPart,type PublicationV2} from '../domain/publications';
import {validateCohortHistory} from './cohort-portability';
import {validateReviewSettingsHistory} from './review-settings-portability';
import {latestActivity,latestGoalEvidence} from '../domain/coaching';
import {assignmentAt,isEmptyLegacyVisit} from '../domain/assignments';
import {divisionPath,evaluateClassification,latestClassification,validateClassificationScheme,validateFieldDefinition,validateFieldValue,type ClassificationAssignment,type ClassificationScheme,type FieldDefinition,type ProfileFieldValue} from '../domain/classification';
import { aggregateKey, collections, schemas,splitReviewIssue,scoreSchema,classificationSchemas,coachingSchemas,cohortSchemas,clubSchemas,eventManagementSchemas,publicationSchemas,publicationV2Schema,publicationPartSchema,roundSchema,visitSchema,movementSchema } from './validation';
import {photoSubjects,resolvePhotoContext} from '../domain/photo-evidence';
import {groupPhotoCopiesAgree} from './group-photo-access';
import {photoRetention,type PhotoRetentionData} from '../domain/photo-retention';
import {validateCardRaster} from '../domain/card-raster';
import {archivedFiles,CLUB_ARCHIVE_VERSION,evidenceTypes,type ArchivedFile} from '../domain/club-archive';
import {uploadedFiles} from './restore-files';
import { hash, id, now, site, type Env } from './db';
import {clubReader,finishAdminRead,type AdminSnapshot} from './admin-read';

type Row={seq:number;mutation_id:string;collection:string;entity_id:string;version:number;body:string;deleted:number;at:string};
type AuditRow={id:string;mutation_id?:string;kind:string;actor_id:string;at:string;entry_id:string|null;before_json:string|null;after_json:string|null;reason:string|null};
type OperationRow={id:string;mutation_id?:string;payload_hash:string;body:string;receipt:string;status:string;entry_id:string;actor_id:string;received_at:string};
interface FileData {id:string;hash:string;base64:string}
interface FileExclusion {id:string;reason:'photo-expired';deletedAt:string}
interface BundleBody {schema:'opennock-site';version:1|2|3|4;siteId:string;generation:number;revision:number;createdAt:string;collections:Record<string,any[]>;journal:Row[];audit:AuditRow[];operations:OperationRow[];evidenceFiles:FileData[];evidenceFileExclusions?:FileExclusion[]}
export interface Bundle extends BundleBody {checksum:string}
/** Format 4. Same records and checksum rule, with files listed instead of embedded. */
export type ClubRecords=Omit<Bundle,'version'|'evidenceFiles'>&{version:4;evidenceFiles:ArchivedFile[];evidenceFileExclusions:FileExclusion[]};
function fail(message:string,status:400|409|413|503=400):never{throw new HTTPException(status,{message});}
function base64(bytes:ArrayBuffer){let value='';for(const byte of new Uint8Array(bytes))value+=String.fromCharCode(byte);return btoa(value);}
function decode(value:string){try{return Uint8Array.from(atob(value),c=>c.charCodeAt(0));}catch{return fail('An evidence file has invalid encoding.');}}

const parsedAudit=(row:AuditRow)=>{try{return {before:row.before_json?JSON.parse(row.before_json):null,after:row.after_json?JSON.parse(row.after_json):null};}catch{fail('Evidence audit history is invalid.');}};
function validateEvidenceRetentionHistory(journal:readonly Row[],audit:readonly AuditRow[]){
 const evidence=new Map<string,any>(),rounds=new Map<string,Round>(),scope=new Map<string,Map<string,any>>(),auditByMutation=new Map<string,AuditRow[]>();
 const scopedCollections=new Set(['events','presets','entries','groups','laneVisits','lanes','scores']);
 const photoAssignments=new Map<string,string>();
 const heads=(collection:string)=>[...(scope.get(collection)?.values()??[])];
 const photoData=()=>({events:heads('events'),rounds:[...rounds.values()],presets:heads('presets'),entries:heads('entries'),
   groups:heads('groups'),laneVisits:heads('laneVisits'),lanes:heads('lanes')});
 for(const row of audit){if(row.mutation_id){const list=auditByMutation.get(row.mutation_id)??[];list.push(row);auditByMutation.set(row.mutation_id,list);}}
 const equal=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
 for(const row of journal){
  if(scopedCollections.has(row.collection)){
   const records=scope.get(row.collection)??new Map<string,any>(),record=row.deleted?undefined:JSON.parse(row.body);
   if(row.collection==='laneVisits'&&photoAssignments.has(row.entity_id)&&photoAssignments.get(row.entity_id)!==record?.entryId)
    fail('A saved group photo cannot be moved to another entry.');
   if(row.deleted)records.delete(row.entity_id);else records.set(row.entity_id,record);
   scope.set(row.collection,records);
  }
  if(row.collection==='rounds'){
   if(row.deleted){rounds.delete(row.entity_id);continue;}
   const r=JSON.parse(row.body),old=rounds.get(r.id);
   if(roundSchema.safeParse(r).success){
    if(r.status!=='closed'&&r.closedAt!==undefined||old?.status==='closed'&&r.status==='closed'&&r.closedAt!==old.closedAt||old?.status!=='closed'&&r.status==='closed'&&r.closedAt!==undefined&&r.closedAt!==row.at)fail('A round close timestamp does not match its immutable journal transition.');
    rounds.set(r.id,r);
   }
  }
  if(row.collection!=='evidence')continue;
  if(row.deleted)fail('Evidence history cannot discard its durable metadata.');
  const item=JSON.parse(row.body);if(!schemas.evidence.safeParse(item).success)fail('An evidence history record is invalid.');
  const old=evidence.get(item.id);
  if(item.photoContext?.kind==='group'&&(item.kind!=='photo'||item.entryId!==null||item.slot!==null||!item.roundId||
   item.extract||item.pageCount!==0||item.pages.length||!['image/jpeg','image/png','image/webp'].includes(item.mimeType)))
   fail('A group photo cannot be assigned to one archer or scorecard.');
  if(!old){
   const receipts=(auditByMutation.get(row.mutation_id)??[]).filter(a=>a.kind==='evidence-received'&&parsedAudit(a).after?.photoContext?.kind==='group');
   if(item.photoContext?.kind==='group'||receipts.length){
    // Resolve from the heads at receipt, before any move or correction with
    // the same effective end. Subsequent reads retain those exact subjects.
    const audit=receipts[0],receipt=audit&&parsedAudit(audit).after;
    if(receipts.length!==1||audit.entry_id!==null||audit.actor_id!==item.actorId||audit.at!==row.at||
     receipt.id!==item.id||receipt.eventId!==item.eventId||receipt.roundId!==item.roundId||receipt.hash!==item.hash||
     !equal(receipt.photoContext,item.photoContext))fail('The group photo does not match its upload receipt.');
    const subjects=resolvePhotoContext(item.photoContext,item,photoData());
    if(!subjects)fail('A group photo references assignments that did not apply at upload.');
    subjects.forEach((subject,index)=>photoAssignments.set(item.photoContext.assignmentIds[index],subject.entryId));
   }
  }
  if(old){
   // Entry and slot are deliberately mutable during paper page review and can
   // be bound after receipt; upload identity and any original photo context stay fixed.
   if(old.kind!==item.kind||old.eventId!==item.eventId||old.roundId!==item.roundId||old.actorId!==item.actorId||old.hash!==item.hash||old.bytes!==item.bytes||old.createdAt!==item.createdAt||!equal(old.photoContext,item.photoContext))fail('Evidence identity or photo context was rewritten.');
   const before=old.deletion,after=item.deletion;
   if(before&&!after)fail('Evidence deletion history cannot be removed.');
   if(before&&after&&(before.id!==after.id||before.requestedAt!==after.requestedAt||before.deletedAt&&before.deletedAt!==after.deletedAt||!before.deletedAt&&after.deletedAt&&Date.parse(after.deletedAt)<Date.parse(before.requestedAt)))fail('Evidence deletion history is not monotonic.');
   if(!before&&after){
    if(item.kind!=='photo'||after.deletedAt||old.hold||old.keep||item.hold!==old.hold||item.keep!==old.keep||item.jobStatus!=='complete')fail('Only reviewed, unheld photos can enter expiry.');
    const round=typeof item.roundId==='string'?rounds.get(item.roundId):undefined;if(!round||round.status!=='closed'||!round.closedAt||Date.parse(after.requestedAt)<Date.parse(round.closedAt)+30*24*60*60*1000)fail('Photo expiry is not anchored to a verified round close.');
    const data:PhotoRetentionData={...photoData(),scores:heads('scores')};
    const policy=photoRetention(old,data),claimed={...old,expiresAt:item.expiresAt,deletion:item.deletion};
    if(policy.holdReason||!policy.expiresAt||item.expiresAt!==policy.expiresAt||Date.parse(after.requestedAt)<Date.parse(policy.expiresAt)||!equal(claimed,item))fail('Photo expiry was claimed while review was required or its retention anchor changed.');
    const matches=(auditByMutation.get(row.mutation_id)??[]).filter(a=>a.kind==='photo-expiry-requested'&&equal(parsedAudit(a).before,old)&&equal(parsedAudit(a).after,item));
    if(matches.length!==1)fail('Photo expiry request is missing its paired audit.');
   }
   if(before&&!before.deletedAt&&after?.deletedAt){
    const confirmed={...old,deletion:{...old.deletion,deletedAt:after.deletedAt}};
    if(!equal(confirmed,item))fail('Confirmed photo deletion changed retained metadata.');
    const matches=(auditByMutation.get(row.mutation_id)??[]).filter(a=>a.kind==='photo-expired'&&equal(parsedAudit(a).before,old)&&equal(parsedAudit(a).after,item));
    if(matches.length!==1)fail('Photo deletion confirmation is missing its paired audit.');
   }else if(before)fail('A tombstoned photo may only receive a deletion confirmation.');
  }else if(item.deletion)fail('Evidence deletion history has no preceding live photo.');
  evidence.set(item.id,item);
 }
}

/** Restore markers follow their copied history. Work backwards to recover
 * the destination of each restore, including older hops in the same export.
 * A normal page review is never allowed to change an object's storage key. */
function paperReviewMarkers(bundle:BundleBody){
 const stops=new Map<string,{actorId:string;at:string;seq:number}>();
 const pauses=new Map<string,{actorId:string;at:string;seq:number}>();
 const reviews=new Map<string,{actorId:string;at:string;seq:number}>(),restores=new Map<string,{prefix:string;at:string;seq:number}>();
 let siteId=bundle.siteId,generation=bundle.generation;
 for(let i=bundle.journal.length-1;i>=0;i--){
  const row=bundle.journal[i];if(row.collection!=='_commits')continue;
  const marker=JSON.parse(row.body);
  if(marker?.kind==='paper-sharing-paused'){
   if(!marker.actorId||row.deleted||row.version!==1||row.entity_id!==row.mutation_id.split(':').at(-1)||
      Object.keys(marker).length!==2||pauses.has(row.mutation_id))fail('A scan pause has an invalid commit.');
   pauses.set(row.mutation_id,{actorId:marker.actorId,seq:row.seq,at:row.at});
  }
  if(marker?.kind==='card-copy-withdrawn')stops.set(row.mutation_id,{actorId:marker.actorId,seq:row.seq,at:row.at});
  if(marker?.kind==='evidence-reviewed')reviews.set(row.mutation_id,{actorId:marker.actorId,seq:row.seq,at:row.at});
  if(marker?.kind!=='site-restored')continue;
  if(row.entity_id!==row.mutation_id.split(':').at(-1)||!marker.sourceSiteId||!Number.isSafeInteger(marker.sourceGeneration)||
     !marker.actorId||!marker.checksum)fail('An evidence restore marker is invalid.');
  restores.set(row.mutation_id,{prefix:`${siteId}/${generation}/${row.entity_id}/`,at:row.at,seq:row.seq});
  siteId=marker.sourceSiteId;generation=marker.sourceGeneration;
 }
 return {reviews,restores,stops,pauses};
}
function validateCardExtractHistory(bundle:BundleBody,reassignments:ReadonlySet<string>){
 const {journal,audit}=bundle,{reviews,restores,stops,pauses}=paperReviewMarkers(bundle);
 const pauseAudits=new Map<string,AuditRow>();
 for(const a of audit)if(a.kind==='paper-sharing-paused'||a.mutation_id&&pauses.has(a.mutation_id)){
  if(!a.mutation_id||a.kind!=='paper-sharing-paused'||!pauses.has(a.mutation_id)||pauseAudits.has(a.mutation_id))
   fail('A scan pause needs one matching audit.');
  pauseAudits.set(a.mutation_id,a);
 }
 const privacy=pauses.size?new SharingPauses():undefined;
 if(privacy){
  const counts=new Map<string,number>();
  for(const r of journal)if(pauses.has(r.mutation_id))counts.set(r.mutation_id,(counts.get(r.mutation_id)??0)+1);
  if([...counts.values()].some(n=>n!==2)||bundle.operations.some(o=>o.mutation_id&&pauses.has(o.mutation_id)))
   fail('A scan pause cannot change other records.');
 }
 const pendingStops=new Map<string,{sourceId:string;version:number}>();
 const retired=new Map<string,Evidence[]>();
 const stopAudits=new Map<string,AuditRow>();
 for(const a of audit)if(a.kind==='card-copy-withdrawn'){
  if(!a.mutation_id||!stops.has(a.mutation_id)||stopAudits.has(a.mutation_id))fail('A stopped copy needs one recorded decision.');
  stopAudits.set(a.mutation_id,a);
 }
 const originals=new Map<string,VersionedFile>(),references=new Map<string,Set<string>>();
 const byOriginal=new Map<string,Map<string,Evidence>>();
 const captures=new Map<string,PaperCapture>(),issuedParts=new Set<string>();
 const selected=new Map<string,PaperCard>(),parts=new Map<string,Array<{page:number;cardId:string;captureId:string}>>();
 const reviewRows=new Map<string,AuditRow[]>();
 for(const entry of audit)if(entry.kind==='evidence-reviewed'&&entry.mutation_id){
  const group=reviewRows.get(entry.mutation_id)??[];group.push(entry);reviewRows.set(entry.mutation_id,group);
 }
 type Stored=Evidence&{objectKey?:string};
 const heads=new Map<string,Map<number,Stored>>(),entries=new Map<string,string>(),grants=new Map<string,Grant>();
 const copies=new Map<string,{mutation:string;copy:Evidence}[]>(),usedPages=new Map<string,Set<number>>();
 const same=(a:unknown,b:unknown)=>canonicalPublicationJSON(a)===canonicalPublicationJSON(b);
 for(const row of journal){
  if(row.collection==='entries'){
   if(row.deleted)entries.delete(row.entity_id);else entries.set(row.entity_id,JSON.parse(row.body).eventId);
  }
  if(row.collection==='grants'){
   if(row.deleted)grants.delete(row.entity_id);else grants.set(row.entity_id,JSON.parse(row.body));
  }
  if(row.collection==='scores'){
   const score=JSON.parse(row.body) as ScoreEnd;
   if(score.evidenceId&&score.evidencePage){
    const source=heads.get(score.evidenceId);
    const file=source?.get(source.size);
    if(file&&privacy?.file(file)&&!reassignments.has(row.mutation_id))fail('A paused scan cannot receive score changes.');
    if(source?.get(source.size)?.cardPart)fail('A private copy cannot be used as a scoring original.');
    if(source?.get(source.size)?.pages.some(page=>page.page===score.evidencePage&&page.status==='split'))fail('A separated page cannot be scored as an individual original.');
    const pages=usedPages.get(score.evidenceId)??new Set<number>();pages.add(score.evidencePage);usedPages.set(score.evidenceId,pages);
   }
  }
  if(row.collection==='paperCards'){
   const card=JSON.parse(row.body) as PaperCard;
   if(privacy?.card(card.id)||card.duplicateOf&&privacy?.card(card.duplicateOf.cardId))
    fail('A paused scan cannot receive card changes.');
   if(card.duplicateOf)privacy?.link('card:'+card.duplicateOf.cardId,'card:'+card.id);
   selected.set(row.entity_id,card);
  }
  if(row.collection==='paperCaptures'){
   const capture=JSON.parse(row.body) as PaperCapture;
   captures.set(capture.id,capture);
   for(const part of capture.parts){
    if(privacy?.card(capture.cardId)||privacy?.blocked.has(part.originalHash))fail('A paused scan cannot be attached to another card.');
    privacy?.link(part.originalHash,'card:'+capture.cardId);
    const list=parts.get(part.originalId)??[];
    list.push({cardId:capture.cardId,captureId:capture.id,page:part.page});
    parts.set(part.originalId,list);
   }
  }
  if(row.collection!=='evidence')continue;
  if(row.deleted)fail('Evidence history cannot discard its durable metadata.');
  const item=JSON.parse(row.body) as Stored,history=heads.get(item.id)??new Map<number,Stored>(),previous=history.get(row.version-1);
  const restore=restores.get(row.mutation_id);
  const stop=stops.get(row.mutation_id);
  const pause=pauses.get(row.mutation_id);
  if(pause){
   const decision=item.pauseSharing,note=pauseAudits.get(row.mutation_id);
   if(!previous||!decision||!note||previous.pauseSharing||privacy?.blocked.has(item.hash)||
      row.version!==history.size+1||row.version!==decision.originalVersion+1||row.seq+1!==pause.seq||
      decision.at!==row.at||pause.at!==row.at||note.at!==row.at||decision.actorId!==pause.actorId||
      note.actor_id!==pause.actorId||note.reason!==decision.reason||note.entry_id!==previous.entryId||
      !same(item,{...previous,pauseSharing:decision})||!same(parsedAudit(note).before,previous)||!same(parsedAudit(note).after,item))
    fail('The scan pause does not match the organizer’s decision.');
   const scope=(record:Evidence|Grant)=>JSON.stringify([record.eventId,roundIdOf(record)]);
   const assigned=new Set([...grants.values()].filter(g=>g.userId===pause.actorId&&!g.revoked&&
    Date.parse(g.expiresAt)>Date.parse(row.at)&&grantAllows(g,'score')).map(scope));
   if(assigned.size&&privacy){
    privacy.pause(item.hash);
    const hashes=[...originals.values()].filter(file=>assigned.has(scope(file))).map(file=>file.hash);
    if(privacy.keeperFiles(hashes).blocked.has(item.hash))fail('The scan pause was made by a keeper of this record.');
   }
   pauses.delete(row.mutation_id);pauseAudits.delete(row.mutation_id);
  }else{
   if(!same(item.pauseSharing??null,previous?.pauseSharing??null))fail('A scan pause cannot be changed or removed.');
   // Retention can still expire a photo with identical bytes. Its audited
   // transition is checked separately before the paper history is replayed.
   const expiry=previous&&item.kind==='photo'&&item.deletion;
   if(privacy?.file(item)&&!(restore&&previous)&&!expiry&&!reassignments.has(row.mutation_id))fail('A paused scan cannot be changed or shared.');
  }
  privacy?.remember(item);
  if(stop){
   if(!previous||row.version!==history.size+1||row.seq>=stop.seq||row.at!==stop.at||!stop.actorId)
    fail('The copy withdrawal history is incomplete.');
   if(item.extract){
    const source=originals.get(item.extract.originalId),note=stopAudits.get(row.mutation_id);
    const decision=withdrawalSchema.safeParse(item.withdrawal).data;
    if(!note||!decision||previous.withdrawal||!source||source._version!==decision.originalVersion||
       decision.at!==row.at||decision.actorId!==stop.actorId||note.actor_id!==stop.actorId||note.at!==row.at||
       note.reason!==decision.reason||note.entry_id!==previous.entryId||!same(item,{...previous,withdrawal:decision})||
       !same(parsedAudit(note).before,previous)||!same(parsedAudit(note).after,item)||
       [...grants.values()].some(g=>g.userId===stop.actorId&&g.eventId===item.eventId&&roundIdOf(g)===roundIdOf(item)&&
        !g.revoked&&Date.parse(g.expiresAt)>Date.parse(row.at)&&grantAllows(g,'score')))
     fail('The stopped copy does not match the organizer’s decision.');
    pendingStops.set(row.mutation_id,{sourceId:source.id,version:decision.originalVersion+1});
    stopAudits.delete(row.mutation_id);
    const saved=copies.get(source.id)?.find(saved=>saved.copy.id===item.id);
    if(!saved)fail('A stopped copy needs the original approval.');
    saved.copy=item;
    if(item.cardPart)issuedParts.delete(cardPartId(item));
    const group=retired.get(item.hash)??[];group.push(item);retired.set(item.hash,group);
   }else{
    const next=pendingStops.get(row.mutation_id);
    if(!next||next.sourceId!==item.id||next.version!==row.version||!same(item,previous))
     fail('The original scan changed when sharing stopped.');
    pendingStops.delete(row.mutation_id);stops.delete(row.mutation_id);
   }
  }else if(!same(item.withdrawal??null,previous?.withdrawal??null)||previous?.withdrawal&&!restore)
    fail('Sharing can only stop through an attributed withdrawal.');
  if(previous&&!samePart(previous.cardPart,item.cardPart))fail('A shared card part cannot change its association.');
  if(item.cardPart&&row.version===1){
   const link=cardPartSchema.safeParse(item.cardPart).data;
   const source=item.extract&&originals.get(item.extract.originalId);
   if(!link||!item.extract||!source||source._version!==item.extract.originalVersion||
      !issuedFrom(source,item)||!matchesPart(item,selected.get(link.cardId),captures.get(link.captureId),true)||
      issuedParts.has(cardPartId(item))||!item.entryId||entries.get(item.entryId)!==item.eventId||
      [...grants.values()].some(g=>g.userId===item.actorId&&g.eventId===item.eventId&&roundIdOf(g)===roundIdOf(item)&&!g.revoked&&
        Date.parse(g.expiresAt)>Date.parse(row.at)&&grantAllows(g,'score')))
      fail('A shared card part does not match the original card and its approved area.');
   issuedParts.add(cardPartId(item));
  }
  // An old scan remains part of the score history after a replacement. A
  // page review may still add a note, but cannot move it to another archer.
  const used=usedPages.get(item.id);
  if(used&&!reassignments.has(row.mutation_id)&&(!previous||row.version!==history.size+1||previous.entryId!==item.entryId||previous.slot!==item.slot||
    [...used].some(page=>{
      const old=previous.pages.find(p=>p.page===page),next=item.pages.filter(p=>p.page===page);
      return !old||next.length!==1||old.status!==next[0].status||old.entryId!==next[0].entryId;
    })))fail('A retained scorecard page was reassigned without its original score history.');
  if(previous&&item.kind==='scorecard'&&(restore||previous.objectKey!==item.objectKey)){
   const expected={...previous,objectKey:item.objectKey};
   if(item.restoredPageVersions&&!same(previous.restoredPageVersions??null,item.restoredPageVersions))expected.restoredPageVersions=restoredPageVersions(previous,row.version-1);
   if(!restore||row.at!==restore.at||row.seq>=restore.seq||item.objectKey!==restore.prefix+item.id||!same(item,expected))
    fail('The scorecard or storage key does not match its restore audit.');
  }
  const split=item.pages.some(p=>p.status==='split')||previous?.pages.some(p=>p.status==='split');
  const linked=isPageReview(item)||previous&&isPageReview(previous);
  if(item.kind==='scorecard'&&!item.extract){
   const incoming=[...(references.get(item.id)??[])].map(id=>originals.get(id)!);
   const incomingIssue=keptPageIssue(item,incoming);
   if(incomingIssue)fail(incomingIssue);
   // A historic narrowing of a shared sheet cannot expose a combined original.
   // Its immutable capture history still restricts access after restore.
   if(previous&&!restore&&!stop&&!pause&&(linked||item.pages.some(p=>p.status==='excluded'))){
    const active=(parts.get(item.id)??[]).flatMap(part=>{
     const card=selected.get(part.cardId);
     return card?.captureId===part.captureId?[{page:part.page,slot:card.slot,entryId:card.entryId,status:card.status}]:[];
    });
    const issue=cardPageIssue(item,active,(copies.get(item.id)??[]).map(saved=>saved.copy));
    if(issue)fail(issue);
   }
  }
  if(!stop&&!pause&&(linked||split)){
   if(!previous||row.version!==history.size+1||item.jobStatus!==(item.pages.some(p=>p.status==='pending')?'review':'complete'))fail('Invalid page review in the evidence history.');
   if(split&&!restore){
    const prior=(copies.get(item.id)??[]).filter(saved=>saved.mutation!==row.mutation_id).map(saved=>saved.copy);
    const issue=splitReviewIssue(previous,item,row.version-1,prior,entries,true);
    if(issue)fail(issue);
   }
   if(linked){
    const issue=pageLinkIssue(previous,item,row.version,id=>originals.get(id),entries);
    if(issue)fail(issue);
    for(const page of previous.pages)if(page.linkedPage)references.get(page.linkedPage.evidenceId)?.delete(item.id);
    for(const page of item.pages)if(page.linkedPage){
     const id=page.linkedPage.evidenceId,sources=references.get(id)??new Set<string>();
     sources.add(item.id);references.set(id,sources);
    }
   }
   if(!restore){
    const marker=reviews.get(row.mutation_id),matches=reviewRows.get(row.mutation_id)??[];
    let before,after;
    try{before=JSON.parse(matches[0]?.before_json??'null');after=JSON.parse(matches[0]?.after_json??'null');}catch{fail('Invalid separated page audit.');}
    if(!marker||!marker.actorId||marker.seq<=row.seq||marker.at!==row.at||matches.length!==1||matches[0].actor_id!==marker.actorId||
       matches[0].entry_id!==item.entryId||matches[0].at!==row.at||!same(before,previous)||!same(after,item)||
       [...grants.values()].some(g=>g.userId===marker.actorId&&g.eventId===item.eventId&&roundIdOf(g)===roundIdOf(item)&&!g.revoked&&
        Date.parse(g.expiresAt)>Date.parse(row.at)&&grantAllows(g,'score')))fail(split?'A separated page needs its original administrator review.':'A linked page needs its original administrator review.');
   }
  }
  if(item.extract){
   const source=heads.get(item.extract.originalId)?.get(item.extract.originalVersion),page=source?.pages.find(value=>value.page===item.extract!.page);
   if(row.version===1){
    if(!source||source.extract||source.kind!=='scorecard'||source.hash!==item.extract.originalHash||source.eventId!==item.eventId||roundIdOf(source)!==roundIdOf(item)||source.slot&&source.slot!==item.slot||!page||!['pending','bound','split'].includes(page.status)||item.kind!=='scorecard'||item.mimeType!=='image/png'||item.entryId===null||item.pageCount!==1||item.pages.length!==1||item.pages[0].page!==1||item.pages[0].status!=='bound'||item.pages[0].entryId!==item.entryId||item.slot===null)fail('A card extract has no valid prior source record or bound scope.');
    if(retired.get(item.hash)?.some(old=>!replacesWithdrawnCopy(item,old)))fail('A corrected copy needs a new approval of the original area.');
    const prior=copies.get(item.extract.originalId)??[];
    prior.push({mutation:row.mutation_id,copy:item});copies.set(item.extract.originalId,prior);
    const matches=audit.filter(value=>value.mutation_id===row.mutation_id&&value.kind==='card-extract-created');
    let provenance:any;try{provenance=matches.length===1&&matches[0]!.after_json?JSON.parse(matches[0]!.after_json!):null;}catch{provenance=null;}
    if(!provenance||!same(provenance.cardPart??null,item.cardPart??null)||matches[0]!.actor_id!==item.actorId||matches[0]!.entry_id!==item.entryId||matches[0]!.at!==row.at||provenance.id!==item.id||provenance.eventId!==item.eventId||provenance.roundId!==roundIdOf(item)||provenance.hash!==item.hash||provenance.sourceId!==item.extract.originalId||provenance.sourceHash!==item.extract.originalHash||provenance.sourceVersion!==item.extract.originalVersion||provenance.page!==item.extract.page||provenance.rotation!==item.extract.rotation||provenance.sourceWidth!==item.extract.sourceWidth||provenance.sourceHeight!==item.extract.sourceHeight||JSON.stringify(provenance.region)!==JSON.stringify([item.extract.x,item.extract.y,item.extract.width,item.extract.height]))fail('A card extract is missing its attributed source and region audit.');
   }else if(!previous||JSON.stringify(previous.extract)!==JSON.stringify(item.extract)||previous.hash!==item.hash||previous.bytes!==item.bytes||previous.mimeType!==item.mimeType||previous.kind!==item.kind||previous.eventId!==item.eventId||previous.roundId!==item.roundId||previous.entryId!==item.entryId||previous.slot!==item.slot||previous.name!==item.name||previous.pageCount!==item.pageCount||JSON.stringify(previous.pages)!==JSON.stringify(item.pages)||previous.actorId!==item.actorId||previous.createdAt!==item.createdAt)fail('A card extract or its entry/record association was rewritten.');
  }else if(previous?.extract)fail('A card extract cannot lose its source provenance.');
  if(item.kind==='scorecard'){
   const key=originalKey(item),group=byOriginal.get(key)??new Map<string,Evidence>();
   const conflict=aliasIssue(item,group.values());
   if(conflict)fail(conflict);
   group.set(item.id,item);byOriginal.set(key,group);
  }
  originals.set(item.id,{...item,_version:row.version});
  history.set(row.version,item);heads.set(item.id,history);
 }
 if(stops.size||stopAudits.size||pendingStops.size)fail('A copy withdrawal needs its original and its decision.');
 if(pauses.size||pauseAudits.size)fail('A scan pause needs its original record and its decision.');
}

/** Validate frozen evidence against domain heads before its activation mutation.
 * Restores relocate journal sequences; sourceRevision remains an original-site
 * watermark, so provenance uses preserved mutation boundaries, not new clocks. */
async function validatePublicationHistory(journal:readonly Row[]){
 const same=(a:unknown,b:unknown)=>canonicalPublicationJSON(a)===canonicalPublicationJSON(b);
 const manifests=new Map<string,{value:PublicationV2;mutation:string}>(),parts=new Map<string,{value:PublicationPart;mutation:string}>(),seen=new Set<string>();
 const published=new Map<string,Set<string>>();
 for(const row of journal)if(row.collection==='publications'){
  const events=published.get(row.mutation_id)??new Set();
  events.add(JSON.parse(row.body).eventId);published.set(row.mutation_id,events);
 }
 // Keep only what a publication is checked against: its own event and the shared
 // rules. Copying the whole club for each one would run out of memory.
 const shared=new Set(['presets','classificationSchemes']),scoped=new Set(['rounds','entries','scores','laneVisits','classificationAssignments']);
 const capture=(events:Set<string>)=>new Map([...heads].filter(([key,item])=>{
  const [collection,id]=JSON.parse(key);
  return shared.has(collection)||collection==='events'&&events.has(id)||scoped.has(collection)&&events.has(item.eventId);
 }));
 const heads=new Map<string,any>(),captures=new Map<string,Map<string,any>>();
 for(const row of journal){
  const events=published.get(row.mutation_id);
  if(events&&!captures.has(row.mutation_id))captures.set(row.mutation_id,capture(events));
  const item=JSON.parse(row.body),key=JSON.stringify([row.collection,row.entity_id]);
  if(row.collection==='publications'||row.collection==='publicationParts'){
   if(row.deleted||row.version!==1||seen.has(key))fail('Immutable publication history was rewritten, repeated or deleted.');
   seen.add(key);
   if(row.collection==='publicationParts'){
    if(!publicationPartSchema.safeParse(item).success)fail('A publication evidence part is invalid or exceeds its byte budget.');
    parts.set(item.id,{value:item,mutation:row.mutation_id});
   }else if(item.schemaVersion!==undefined){
    if(!publicationV2Schema.safeParse(item).success)fail('A publication manifest is invalid or exceeds its byte budget.');
    manifests.set(item.id,{value:item,mutation:row.mutation_id});
   }else{
    // Older snapshots hold copies directly in each end, without a separate
    // evidence part. Preserve sorted provenance here as well as in live scores.
    const sorted=new Map<string,ScoreEnd>();
    for(const [sourceKey,score] of captures.get(row.mutation_id)!){
     if(score.sortedImport&&score.eventId===item.eventId&&roundIdOf(score)===(item.roundId??item.eventId)&&
       sourceKey===JSON.stringify(['scores',score.id]))sorted.set(score.id,score);
    }
    for(const result of Array.isArray(item.results)?item.results:[]){
     for(const end of Array.isArray(result?.ends)?result.ends:[]){
      for(const copy of [end?.score,end?.partner]){
       if(!copy||copy.sortedImport===undefined&&!sorted.has(copy.id))continue;
       const {_version,...body}=copy,source=sorted.get(copy.id);
       if(!source||!same(source,body)||source.entryId!==result.entry?.id||source.end!==end.end)fail('A published sorted paper import does not match the original score.');
       sorted.delete(copy.id);
      }
     }
    }
    if(sorted.size)fail('A published sorted paper import is missing.');
   }
  }
  if(row.deleted)heads.delete(key);else heads.set(key,item);
 }
 const used=new Set<string>();
 for(const {value:manifest,mutation} of manifests.values()){
  const capture=captures.get(mutation)!;
  const values=(collection:string)=>[...capture].filter(([key])=>JSON.parse(key)[0]===collection).map(([,value])=>value);
  const event=values('events').find(event=>event.id===manifest.eventId);
  const originalRound=event&&roundsForEvent({rounds:values('rounds')},event).find(round=>round.id===manifest.roundId);
  const originalPreset=originalRound&&values('presets').find(preset=>preset.id===originalRound.presetId&&preset.version===originalRound.presetVersion);
  const stripRound=(round:Round)=>{const {publication,status,sealedAt,closedAt,...pinned}=round;return pinned;};
  if(!originalRound||!originalPreset||!same(stripRound(originalRound),stripRound(manifest.round))||!same(originalPreset,manifest.preset)||!same(originalRound.policyDeclarations,manifest.policyDeclarations)||originalRound.sealedAt&&originalRound.sealedAt!==manifest.round.sealedAt)fail('A publication references unavailable or rewritten pinned round rules.');
  if(manifest.round.id!==manifest.roundId||manifest.round.eventId!==manifest.eventId||manifest.round.publication?.snapshotId!==manifest.id||manifest.round.publication.at!==manifest.at||manifest.round.publication.actorId!==manifest.actorId||manifest.round.publication.revision!==manifest.sourceRevision||manifest.round.status!=='closed')fail('A publication manifest has an inconsistent activated round.');
  const entries=values('entries').filter(entry=>entry.eventId===manifest.eventId),entryIds=new Set(entries.map(entry=>entry.id));
  if(!entries.length||manifest.parts.length!==entries.length||manifest.results.length!==entries.length||new Set(manifest.parts.map(part=>part.id)).size!==entries.length||new Set(manifest.parts.map(part=>part.entryId)).size!==entries.length||new Set(manifest.results.map(result=>result.entryId)).size!==entries.length)fail('A publication has missing or duplicate entry evidence.');
  const classification={round:manifest.round,assignments:values('classificationAssignments'),schemes:values('classificationSchemes')};
  const summaries=[];
  for(const ref of manifest.parts){
   const stored=parts.get(ref.id),part=stored?.value;
   if(!part||stored?.mutation!==mutation||used.has(ref.id)||!entryIds.has(ref.entryId)||part.publicationId!==manifest.id||part.eventId!==manifest.eventId||part.roundId!==manifest.roundId||part.entryId!==ref.entryId||part.sourceRevision!==manifest.sourceRevision||await publicationPartDigest(part)!==ref.hash)fail('A publication contains missing, foreign, repeated or tampered evidence parts.');
   used.add(ref.id);
   const entry=entries.find(entry=>entry.id===part.entryId),scope=(item:any)=>item.eventId===part.eventId&&roundIdOf(item)===part.roundId&&item.entryId===part.entryId;
   const scores=values('scores').filter(scope),visits=values('laneVisits').filter(scope),assignments=values('classificationAssignments').filter(scope);
   const ordered=(items:any[])=>[...items].sort((a,b)=>a.id.localeCompare(b.id));
   if(!same(entry,part.entry)||!same(ordered(scores),ordered(part.scores))||!same(ordered(visits),ordered(part.laneVisits))||!same(ordered(assignments),ordered(part.classificationAssignments)))fail('Publication evidence does not match the complete captured source records.');
   const evaluated={...standings([part.entry],part.scores,manifest.preset,roundPolicy(manifest.round),manifest.roundId,part.laneVisits,{...classification,assignments:part.classificationAssignments})[0],rank:null,gap:null,tied:false};
   if(!same(evaluated,part.result))fail('A publication calculation does not match its pinned evidence and rules.');
   if(entry.status==='accepted'&&(evaluated.status!=='valid'||evaluated.contextStatus!=='known'||!['legacy','eligible'].includes(evaluated.classificationStatus)))fail('A publication contains an unresolved accepted entry.');
   summaries.push(summarizePublicationStanding(evaluated,manifest.preset,manifest.round));
  }
  if(!entries.some(entry=>entry.status==='accepted')||!same(rankPublicationSummaries(summaries,classification),manifest.results))fail('Publication standings or visibility do not match their recomputed evidence.');
 }
 if(used.size!==parts.size)fail('The export contains orphaned publication evidence parts.');
}

type ScoreHistory=Pick<ScoreEnd,'id'|'eventId'|'roundId'|'entryId'|'end'|'laneVisitId'|'contextReview'|'sortedImport'>;
function validateAssignmentHistory(current:Record<string,any[]>,scoreHistory:ScoreHistory[],rounds:Map<string,Round>){
  const visits=current.laneVisits as LaneVisit[],movements=current.movements as Movement[];
  const byVisit=new Map(visits.map(visit=>[visit.id,visit])),byMovement=new Map(movements.map(movement=>[movement.id,movement]));
  const sameScope=(a:{eventId:string;roundId?:string;entryId:string},b:{eventId:string;roundId?:string;entryId:string})=>a.eventId===b.eventId&&roundIdOf(a)===roundIdOf(b)&&a.entryId===b.entryId;
  const histories=new Map<string,LaneVisit[]>();
  for(const visit of visits){
    const round=rounds.get(roundIdOf(visit)),preset=round&&current.presets.find(p=>p.id===round.presetId&&p.version===round.presetVersion);
    if(!visitSchema.safeParse(visit).success||!preset||visit.firstEnd>preset.ends||visit.lastEnd!==null&&(!isEmptyLegacyVisit(visit)&&visit.lastEnd<visit.firstEnd||visit.lastEnd>preset.ends))fail('A restored assignment range or setup is invalid.');
    const key=JSON.stringify([visit.eventId,roundIdOf(visit),visit.entryId]),history=histories.get(key)??[];history.push(visit);histories.set(key,history);
    if(visit.movementId&&!byMovement.get(visit.movementId)?.visitIds.includes(visit.id))fail('An assignment references a missing or unrelated movement.');
  }
  for(const history of histories.values()){
    // Older unsequenced overlaps retain their original uncertainty. New chains
    // must be interpretable without sorting clocks or replacing earlier bounds.
    if(history.some(visit=>visit.sequence!==undefined||visit.previousVisitId)){
      for(const visit of history.filter(visit=>visit.sequence!==undefined||visit.previousVisitId)){
        if(visit.previousVisitId&&!sameScope(visit,byVisit.get(visit.previousVisitId)??{eventId:'',entryId:''}))fail('An assignment predecessor belongs to another entry or round.');
        const resolved=assignmentAt({laneVisits:history},{...visit,end:visit.firstEnd});
        if(resolved.status==='ambiguous')fail('The restored assignment chain is broken, forked or overlapping.');
      }
    }
  }
  for(const movement of movements){
    if(!movementSchema.safeParse(movement).success||new Set(movement.visitIds).size!==movement.visitIds.length)fail('A restored movement is invalid.');
    const moved=movement.visitIds.map(visitId=>byVisit.get(visitId));
    if(moved.some(visit=>!visit)||new Set(moved.map(visit=>visit!.entryId)).size!==moved.length)fail('A movement references missing or duplicate entry visits.');
    if(movement.kind==='group-move'? !movement.groupId||!!movement.entryId : !movement.entryId||moved.length!==1)fail('A movement has an invalid group or individual scope.');
    for(const visit of moved as LaneVisit[]){
      if(visit.movementId!==movement.id||visit.sequence===undefined||visit.eventId!==movement.eventId||roundIdOf(visit)!==movement.roundId||visit.firstEnd!==movement.firstEnd||visit.laneId!==movement.laneId||visit.actorId!==movement.actorId||visit.at!==movement.at||visit.reason!==movement.reason||(movement.entryId&&visit.entryId!==movement.entryId)||(movement.groupId!==undefined&&visit.groupId!==movement.groupId))fail('Movement and assignment history do not agree.');
    }
  }
  for(const score of scoreHistory){
    if(score.laneVisitId){const visit=byVisit.get(score.laneVisitId);if(!visit||!sameScope(score,visit))fail('A captured score visit belongs to a missing or unrelated entry or round.');}
    if(score.contextReview!==undefined){
      const review=score.contextReview;
      if(!review||typeof review.reason!=='string'||!review.reason.trim()||review.reason.length>2000||(review.expectedVisitId!==null&&(typeof review.expectedVisitId!=='string'||!review.expectedVisitId)))fail('A score context review is invalid.');
      if(review.expectedVisitId){const expected=byVisit.get(review.expectedVisitId);if(!expected||!sameScope(score,expected)||expected.firstEnd>score.end||expected.lastEnd!==null&&expected.lastEnd<score.end)fail('An expected score visit belongs to a missing or unrelated entry, round or end.');}
    }
  }
}

function validateClassificationHistory(current:Record<string,any[]>,rounds:Map<string,Round>,profileHistory:Map<string,ProfileFieldValue>,profileSequences:Map<string,number>,assignmentSequences:Map<string,number>){
  const fields=current.fieldDefinitions as FieldDefinition[],schemes=current.classificationSchemes as ClassificationScheme[],assignments=current.classificationAssignments as ClassificationAssignment[];
  const field=(id:string,version:number)=>fields.find(item=>item.id===id&&item.version===version);
  const profileIdentities=new Map<string,string>();
  for(const definition of fields)if(validateFieldDefinition(definition).length)fail('A typed field definition is invalid.');
  for(const value of profileHistory.values()){
    const definition=field(value.fieldId,value.fieldVersion);
    if(!definition||definition.placement==='entry'||!current.people.some(person=>person.id===value.personId)||validateFieldValue(definition,value.value).length)fail('A profile field history value or definition reference is invalid.');
    const key=JSON.stringify([value.personId,value.fieldId,value.fieldVersion]),previous=profileIdentities.get(key);
    if(previous&&previous!==value.id)fail('One profile field has competing value identities.');profileIdentities.set(key,value.id);
  }
  for(const scheme of schemes){
    if(validateClassificationScheme(scheme,fields).length||scheme.eventId&&!current.events.some(event=>event.id===scheme.eventId))fail('A classification scheme or its typed field references are invalid.');
    if(scheme.sourceTemplate&&!schemes.some(template=>template.id===scheme.sourceTemplate!.id&&template.version===scheme.sourceTemplate!.version&&!template.eventId))fail('A classification template version is missing or belongs to an event.');
  }
  for(const round of rounds.values())if(round.classificationPolicy){const policy=round.classificationPolicy,scheme=schemes.find(item=>item.id===policy.id&&item.version===policy.version);if(!scheme||scheme.eventId!==round.eventId)fail('A round classification scheme version is missing or belongs to another event.');}
  for(const assignment of assignments){
    const round=rounds.get(assignment.roundId),policy=round?.classificationPolicy,scheme=schemes.find(item=>item.id===assignment.scheme.id&&item.version===assignment.scheme.version),entry=current.entries.find(item=>item.id===assignment.entryId&&item.eventId===assignment.eventId);
    if(!round||round.eventId!==assignment.eventId||!entry||!policy||policy.id!==assignment.scheme.id||policy.version!==assignment.scheme.version||!scheme)fail('A classification assignment references an unrelated round, entry or scheme version.');
    const latest=latestClassification(assignments,assignment);if(latest.status!=='resolved')fail('Classification assignment history is broken, forked or ambiguous.');
    for(const value of assignment.values){
      const binding=scheme.bindings.find(item=>item.id===value.bindingId),definition=field(value.fieldId,value.fieldVersion);
      if(!binding||binding.fieldId!==value.fieldId||binding.fieldVersion!==value.fieldVersion||!definition||validateFieldValue(definition,value.value,scheme.referenceDate).length)fail('A captured classification value or field version is invalid.');
      if(value.source==='profile'){
        if(!binding.source)fail('A captured profile value needs an explicitly declared profile source.');
        if(value.sourceValueId){
          const sourceKey=JSON.stringify([value.sourceValueId,value.sourceValueVersion]),original=value.sourceValueVersion===undefined?undefined:profileHistory.get(sourceKey);
          const source=binding.source??{fieldId:binding.fieldId,fieldVersion:binding.fieldVersion};
          if(!original||original.personId!==entry.archerId||original.fieldId!==source.fieldId||original.fieldVersion!==source.fieldVersion||value.sourceFieldId!==source.fieldId||value.sourceFieldVersion!==source.fieldVersion)fail('A captured profile value references missing or unrelated source history.');
          if((profileSequences.get(sourceKey)??Infinity)>=(assignmentSequences.get(assignment.id)??-1))fail('A classification capture references a profile revision that did not exist yet.');
          const expected=binding.valueMap&&original.value!==null?binding.valueMap[String(original.value)]??null:original.value;
          if(value.value!==expected)fail('A captured profile value does not match its original value and explicit mapping.');
        }else{
          const source=binding.source??{fieldId:binding.fieldId,fieldVersion:binding.fieldVersion};
          if(value.value!==null||value.sourceValueVersion!==undefined||(value.sourceFieldId!==undefined||value.sourceFieldVersion!==undefined)&&(value.sourceFieldId!==source.fieldId||value.sourceFieldVersion!==source.fieldVersion))fail('A captured profile value is missing its original history.');
        }
      }else if(value.sourceValueId!==undefined||value.sourceValueVersion!==undefined||value.sourceFieldId!==undefined||value.sourceFieldVersion!==undefined||definition.placement==='profile'&&value.value!==null)fail('An entry override cannot claim a different profile value or a profile-only field as its source.');
    }
    const evaluated=evaluateClassification(scheme,fields,assignment.values,assignment.setup);
    if(evaluated.status!==assignment.status||evaluated.divisionId!==assignment.divisionId||JSON.stringify(evaluated.path)!==JSON.stringify(assignment.path)||JSON.stringify(evaluated.issues)!==JSON.stringify(assignment.issues)||assignment.divisionId!==null&&JSON.stringify(divisionPath(scheme,assignment.divisionId))!==JSON.stringify(assignment.path))fail('A classification assignment does not match its captured values, setup and pinned rules.');
  }
}

/** Validate coaching history in journal order. Restore relocates journal sequence
 * numbers, so a captured sourceRevision remains an original-site watermark;
 * references are checked against the records available before their capture. */
function validateCoachingHistory(current:Record<string,any[]>,journal:readonly Row[]){
  const notes=new Map<string,{note:Note;version:number}>(),goals=new Map<string,{goal:Goal;version:number}>();
  const activities=new Map<string,ActivityDeclaration>(),evidence=new Map<string,GoalEvidence>();
  const scores=new Map<string,ScoreEnd>(),rules=new Map<string,Preset>(),roundHistory=new Map<string,Round>();
  const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
  const noteIdentity=(note:Note)=>[note.id,note.entryId,note.eventId,roundIdOf(note),note.end,note.authorId,note.authorName,note.createdAt,note.kind??'observation',note.side];
  const goalIdentity=(goal:Goal)=>[goal.id,goal.archerId,goal.authorId,goal.authorName,goal.createdAt];
  const checkNoteCapture=(note:Note,revision:NonNullable<Note['history']>[number])=>{
    const round=roundHistory.get(roundIdOf(note)),preset=round&&rules.get(aggregateKey('presets',{id:round.presetId,version:round.presetVersion}));
    const entry=current.entries.find(entry=>entry.id===note.entryId&&entry.eventId===note.eventId);
    if(!round||round.eventId!==note.eventId||!preset||!entry||note.end!==null&&note.end>preset.ends)fail('A note capture references unavailable round rules, entry or end.');
    const selected=[...scores.values()].filter(score=>score.eventId===note.eventId&&roundIdOf(score)===round.id&&score.entryId===note.entryId&&(note.end===null||score.end===note.end));
    const refs=selected.map(score=>JSON.stringify([score.id,score.revision])).sort(),captured=revision.context.scoreRefs.map(ref=>JSON.stringify([ref.id,ref.revision])).sort();
    if(!same(refs,captured))fail('A note capture references missing, stale, future or unrelated score history.');
    const result=entryResult(entry,selected,preset,roundPolicy(round),round.id),ends=result.ends.filter(end=>note.end===null||end.end===note.end);
    const total=selected.length?ends.reduce((sum,end)=>sum+end.total,0):null,status=note.end===null?result.status:ends[0]?.comparison.status??'unscored';
    if(revision.context.total!==total||revision.context.status!==status)fail('A note calculation does not match its captured score revisions and rules.');
    const activity=latestActivity([...activities.values()],{eventId:note.eventId,roundId:round.id});
    if(activity.status==='ambiguous'||revision.context.activityDeclarationId!==(activity.status==='resolved'?activity.declaration.id:undefined))fail('A note capture references missing, future or unrelated activity history.');
  };
  for(const row of journal){
    const item=JSON.parse(row.body);
    if(row.collection==='presets'&&!row.deleted)rules.set(row.entity_id,item);
    if(row.collection==='rounds'&&!row.deleted)roundHistory.set(item.id,item);
    if(row.collection==='scores'){if(row.deleted)scores.delete(item.id);else scores.set(item.id,item);}
    if(!(row.collection in coachingSchemas))continue;
    if(row.deleted||!coachingSchemas[row.collection as keyof typeof coachingSchemas].safeParse(item).success)fail('A coaching history record was deleted or does not match its schema.');
    if(row.collection==='notes'){
      const note=item as Note,old=notes.get(note.id);
      if(note.history){
        if(note.revision!==row.version||old&&row.version!==old.version+1||!old&&row.version!==1)fail('A note revision is missing, repeated or out of order.');
        if(old&&!same(noteIdentity(old.note),noteIdentity(note)))fail('A note author, original context or identity was rewritten.');
        if(old?.note.history){
          if(note.history.length!==old.note.history.length+1||!same(note.history.slice(0,-1),old.note.history))fail('An earlier note revision or captured context was rewritten.');
        }else if(old){
          const retained=note.history[0];
          if(note.history.length!==2||retained.version!==old.version||retained.text!==old.note.text||retained.at!==old.note.updatedAt||retained.actorId!==old.note.authorId||retained.actorName!==old.note.authorName||retained.requestHash!=='legacy'||retained.context.sourceRevision!==0||retained.context.scoreRefs.length||retained.context.total!==null||retained.context.activityDeclarationId!==undefined||retained.context.status!=='Historical context unavailable')fail('A legacy note upgrade did not preserve its original observation and unknown context.');
        }else if(note.history.length!==1||note.history[0].version!==1)fail('A note is missing its original revision.');
        checkNoteCapture(note,note.history.at(-1)!);
      }else if(old?.note.history)fail('Versioned note history was removed.');
      notes.set(note.id,{note,version:row.version});
    }else if(row.collection==='goals'){
      const goal=item as Goal,old=goals.get(goal.id);
      if(!current.people.some(person=>person.id===goal.archerId))fail('A goal references a missing archer.');
      if(goal.history){
        if(goal.revision!==row.version||old&&row.version!==old.version+1||!old&&row.version!==1)fail('A goal revision is missing, repeated or out of order.');
        if(old&&(!old.goal.history||!same(goalIdentity(old.goal),goalIdentity(goal))||goal.history.length!==old.goal.history.length+1||!same(goal.history.slice(0,-1),old.goal.history)))fail('A goal identity or earlier definition history was rewritten.');
        if(!old&&goal.history.length!==1||goal.history.some(revision=>revision.actorId!==goal.authorId))fail('A goal is missing its original definition or was revised by a different author.');
        for(const revision of goal.history)if(revision.definition.criteria&&!rules.has(aggregateKey('presets',{id:revision.definition.criteria.presetId,version:revision.definition.criteria.presetVersion})))fail('A goal definition references unavailable scoring rule history.');
      }else if(old?.goal.history)fail('Versioned goal definition history was removed.');
      goals.set(goal.id,{goal,version:row.version});
    }else if(row.collection==='activityDeclarations'){
      const declaration=item as ActivityDeclaration,round=roundHistory.get(declaration.roundId);
      if(row.version!==1||activities.has(declaration.id))fail('Immutable activity declaration history was rewritten or repeated.');
      if(!round||round.eventId!==declaration.eventId)fail('An activity declaration references a missing or unrelated round.');
      if(declaration.previousId&&!activities.has(declaration.previousId))fail('An activity amendment references a missing or future predecessor.');
      activities.set(declaration.id,declaration);
    }else{
      const itemEvidence=item as GoalEvidence,goal=goals.get(itemEvidence.goalId)?.goal;
      if(row.version!==1||evidence.has(itemEvidence.id))fail('Immutable goal evidence history was rewritten or repeated.');
      if(!goal||goal.archerId!==itemEvidence.archerId||!goal.history||goal.revision!==itemEvidence.goalVersion||goal.type!==itemEvidence.kind||goal.unit!==itemEvidence.unit||goal.activitySource!=='declared')fail('Goal evidence references an unavailable or unrelated goal definition.');
      if(itemEvidence.previousId&&!evidence.has(itemEvidence.previousId))fail('Goal evidence references a missing or future predecessor.');
      evidence.set(itemEvidence.id,itemEvidence);
    }
  }
  const activityScopes=new Map<string,ActivityDeclaration[]>();
  for(const declaration of activities.values()){const scope=JSON.stringify([declaration.eventId,declaration.roundId]),history=activityScopes.get(scope)??[];history.push(declaration);activityScopes.set(scope,history);}
  for(const history of activityScopes.values())if(latestActivity(history,history[0]).status!=='resolved')fail('Activity declaration history is broken, forked or ambiguous.');
  if(latestGoalEvidence([...evidence.values()]).excluded.length)fail('Goal evidence history is broken, forked or inconsistent.');
}

async function readRecords(env:Env,authorized?:AdminSnapshot){
  const state=authorized?{site_id:authorized.siteId,generation:authorized.generation,revision:authorized.revision}:await site(env.DB);
  const H=state.revision;
  const journal=await env.DB.prepare('SELECT seq,mutation_id,collection,entity_id,version,body,deleted,at FROM journal WHERE generation=? AND seq<=? ORDER BY seq').bind(state.generation,H).all<Row>();
  const latest=new Map<string,Row>();for(const row of journal.results)if(collections.includes(row.collection as typeof collections[number]))latest.set(`${row.collection}\u0000${row.entity_id}`,row);
  const values:Record<string,any[]>=Object.fromEntries(collections.map(c=>[c,[]]));
  for(const row of latest.values())if(!row.deleted)values[row.collection]!.push(JSON.parse(row.body));
  const [audit,operations]=await Promise.all([
    env.DB.prepare(`SELECT id,mutation_id,kind,actor_id,at,entry_id,before_json,after_json,reason FROM audit WHERE generation=? AND mutation_id IN (SELECT mutation_id FROM journal WHERE generation=? AND seq<=?) ORDER BY at,id`).bind(state.generation,state.generation,H).all<AuditRow>(),
    env.DB.prepare(`SELECT id,mutation_id,payload_hash,body,receipt,status,entry_id,actor_id,received_at FROM operations WHERE generation=? AND mutation_id IN (SELECT mutation_id FROM journal WHERE generation=? AND seq<=?) ORDER BY received_at,id`).bind(state.generation,state.generation,H).all<OperationRow>(),
  ]);
  return {siteId:state.site_id,generation:state.generation,revision:H,collections:values,journal:journal.results,audit:audit.results,operations:operations.results};
}
/** The records alone. The caller still has to fetch every listed file before
 * this counts as an export, so it never records one. */
export async function exportClubRecords(env:Env,user:User):Promise<ClubRecords>{
  // History is only ever added to, so this stays one snapshot while people score.
  // Take the time first: anything saved before it is certain to be included.
  const createdAt=now();
  const {siteId,generation,revision,collections:values,...history}=await readRecords(env);
  const evidenceFileExclusions=(values.evidence as Evidence[]).flatMap(evidence=>evidence.deletion?[expiredFile(evidence)]:[]);
  const evidenceFiles=archivedFiles({events:values.events,entries:values.entries,evidence:values.evidence});
  const body={schema:'opennock-site' as const,version:CLUB_ARCHIVE_VERSION as 4,siteId,generation,revision,createdAt,collections:values,...history,evidenceFiles,evidenceFileExclusions};
  const records={...body,checksum:archiveDigest(body)};
  await clubReader(env,user,body);
  return records;
}
function expiredFile(evidence:Evidence):FileExclusion{
  if(!evidence.deletion?.deletedAt)fail('Photo deletion is pending; retry export after retention cleanup completes.',503);
  if(evidence.kind!=='photo')fail('A non-photo has invalid deletion history.');
  return {id:evidence.id,reason:'photo-expired',deletedAt:evidence.deletion.deletedAt};
}
export async function exportBundle(env:Env,user:User,authorized?:AdminSnapshot):Promise<Bundle>{
  const records=await readRecords(env,authorized),{collections:values,journal}=records;
  const evidenceFiles:FileData[]=[],evidenceFileExclusions:FileExclusion[]=[];let bytes=0;
  for(const evidence of values.evidence as (Evidence&{objectKey:string})[]){
    if(evidence.deletion){evidenceFileExclusions.push(expiredFile(evidence));continue;}
    const object=await env.EVIDENCE.get(evidence.objectKey);if(!object)fail('An evidence object is missing; export was not completed.',503);
    const content=await object.arrayBuffer();bytes+=content.byteLength;
    if(bytes>25_000_000)fail('This export supports up to 25 MB of files. Use Export club data for more.',413);
    if(content.byteLength!==evidence.bytes||await hash(content)!==evidence.hash)fail('An evidence checksum or byte count failed; export was not completed.',503);
    evidenceFiles.push({id:evidence.id,hash:evidence.hash,base64:base64(content)});
  }
  const version:1|2|3=evidenceFileExclusions.length?3:journal.some(row=>row.collection==='publicationParts'||row.collection==='publications'&&JSON.parse(row.body).schemaVersion===2)?2:1;
  const body:BundleBody={schema:'opennock-site',version,siteId:records.siteId,generation:records.generation,revision:records.revision,createdAt:now(),collections:values,journal,audit:records.audit,operations:records.operations,evidenceFiles,...(evidenceFileExclusions.length?{evidenceFileExclusions}:{})};
  const bundle={...body,checksum:archiveDigest(body)};
  await finishAdminRead(env,user,body,authorized?'export':'service-export');
  return bundle;
}
export async function restoreBundle(env:Env,user:User,input:unknown,upload?:RestoreUpload){
  if(!input||typeof input!=='object')fail('Choose a site export.');
  const bundle=input as Bundle,{checksum,...body}=bundle;
  if(body.schema!=='opennock-site'||![1,2,3,4].includes(body.version)||!Array.isArray(body.journal)||!Array.isArray(body.audit)||!Array.isArray(body.operations)||!Array.isArray(body.evidenceFiles)||!body.collections||(body.version>=3)!==Array.isArray(body.evidenceFileExclusions)||body.version<3&&body.evidenceFileExclusions!==undefined)fail('Unsupported export schema.');
  // Format 4 keeps its files outside the records, so they have to be uploaded first.
  const listed=body.version===4?body.evidenceFiles as unknown as ArchivedFile[]:null;
  if(listed&&!upload)fail('Use Import a club to upload this export and its files.');
  if(!listed&&upload?.files)fail('The import has files that aren’t in the export.');
  if(archiveDigest(body)!==checksum||upload&&upload.checksum!==checksum)fail('The export checksum does not match.');
  const count=body.journal.length+body.audit.length+body.operations.length;
  if(!upload&&count>10_000)fail('Use Import a club to upload this history in parts.',413);
  if(upload&&(count!==upload.rows||count>100_000))fail('The upload is incomplete.',409);
  const allowed=new Set<string>(collections),latest=new Map<string,Row>(),roundHistory=new Map<string,Round>(),visitHistory=new Map<string,LaneVisit>(),movementHistory=new Map<string,Movement>(),scoreHistory:ScoreHistory[]=[],immutableClassification=new Map<string,string>(),profileHistory=new Map<string,ProfileFieldValue>(),profileIdentity=new Map<string,ProfileFieldValue>(),profileSequences=new Map<string,number>(),assignmentSequences=new Map<string,number>();let previous=0;
  for(const [position,row] of body.journal.entries()){
    if(!row||typeof row.mutation_id!=='string'||!row.mutation_id||!Number.isInteger(row.seq)||row.seq<=previous||row.seq>body.revision||!Number.isInteger(row.version)||row.version<1||typeof row.body!=='string'||row.body.length>1_000_000||(!allowed.has(row.collection)&&row.collection!=='_commits'))fail('The export journal is invalid.');
    previous=row.seq;let item:any;try{item=JSON.parse(row.body);}catch{fail('The export contains invalid records.');}
    if(row.collection==='_commits'&&item?.kind==='site-restored')await verifySourceSequenceMap(body.journal,position,item);
    if(body.version===1&&(row.collection==='publicationParts'||row.collection==='publications'&&item.schemaVersion!==undefined))fail('Version 1 exports cannot contain bounded publication manifests or parts.');
    if(allowed.has(row.collection)){if(!item||typeof item!=='object'||typeof item.id!=='string'||aggregateKey(row.collection,item)!==row.entity_id)fail('The journal identity does not match its record.');latest.set(`${row.collection}\u0000${row.entity_id}`,row);}
    if(row.collection==='rounds'){
      if(!roundSchema.safeParse(item).success)fail('A round history record is invalid.');
      const old=roundHistory.get(item.id);
      if(old&&(old.eventId!==item.eventId||JSON.stringify(old.policyDeclarations)!==JSON.stringify(item.policyDeclarations.slice(0,old.policyDeclarations.length))||(old.sealedAt&&(old.presetId!==item.presetId||old.presetVersion!==item.presetVersion||old.sealedAt!==item.sealedAt||JSON.stringify(old.classificationPolicy)!==JSON.stringify(item.classificationPolicy)))))fail('Pinned round rules or declaration history were rewritten.');
      roundHistory.set(item.id,item);
    }
    if(row.collection==='evidence'&&!row.deleted&&!schemas.evidence.safeParse(item).success)fail('An evidence history record is invalid.');
    if(row.collection==='laneVisits'){
      if(!visitSchema.safeParse(item).success)fail('An assignment history record is invalid.');
      const old=visitHistory.get(item.id);
      if((item.sequence!==undefined||old?.sequence!==undefined)&&(row.deleted||old&&JSON.stringify(old)!==JSON.stringify(item)))fail('Sequenced assignment history was rewritten or deleted.');
      visitHistory.set(item.id,item);
    }
    if(row.collection==='movements'){
      if(!movementSchema.safeParse(item).success)fail('A movement history record is invalid.');
      const old=movementHistory.get(item.id);
      if(row.deleted||old&&JSON.stringify(old)!==JSON.stringify(item))fail('Movement history was rewritten or deleted.');
      movementHistory.set(item.id,item);
    }
    if(row.collection==='scores'){
      if(!scoreSchema.safeParse(item).success)fail('A score history record is invalid.');
      const {id,eventId,roundId,entryId,end,laneVisitId,contextReview,sortedImport}=item;
      scoreHistory.push({id,eventId,roundId,entryId,end,laneVisitId,contextReview,sortedImport});
    }
    if(row.collection in classificationSchemas){
      if(!classificationSchemas[row.collection as keyof typeof classificationSchemas].safeParse(item).success)fail('A typed field or classification history record is invalid.');
      if(row.collection==='profileFieldValues'){
        const old=profileIdentity.get(item.id),key=JSON.stringify([item.id,row.version]);
        if(old&&(old.personId!==item.personId||old.fieldId!==item.fieldId||old.fieldVersion!==item.fieldVersion)||profileHistory.has(key)&&JSON.stringify(profileHistory.get(key))!==JSON.stringify(item))fail('A profile field history identity or revision was rewritten.');
        profileIdentity.set(item.id,item);profileHistory.set(key,item);if(!profileSequences.has(key))profileSequences.set(key,row.seq);
      }else{
        const key=JSON.stringify([row.collection,row.entity_id]),old=immutableClassification.get(key);
        if(row.deleted||old!==undefined&&old!==JSON.stringify(item))fail('Immutable typed field or classification history was rewritten or deleted.');
        immutableClassification.set(key,JSON.stringify(item));
        if(row.collection==='classificationAssignments'&&!assignmentSequences.has(item.id))assignmentSequences.set(item.id,row.seq);
      }
    }
  }
  const sourceMutations=new Set(body.journal.map(row=>row.mutation_id));
  for(const row of [...body.audit,...body.operations])if(!row||typeof row.id!=='string'||!row.id||(row.mutation_id!==undefined&&!sourceMutations.has(row.mutation_id)))fail('The exported history has an invalid source mutation.');
  for(const row of body.operations){
    if(typeof row.body!=='string'||typeof row.payload_hash!=='string')fail('An operation history record is invalid.');
    let command:any;try{command=JSON.parse(row.body);}catch{fail('An operation history record is invalid.');}
    const {kind,...correction}=command??{};
    // Corrections store a descriptive kind while hashing the submitted command.
    const encoded=kind==='correction'?JSON.stringify({...correction,operationId:row.id}):row.body;
    if(await hash(encoded)!==row.payload_hash)fail('An original operation payload checksum does not match.');
  }
  validateEvidenceRetentionHistory(body.journal,body.audit);
  const {transfers,restarts}=validatePaperReassignments(body);
  validateCardExtractHistory(body,transfers);
  await validateShootingOrderHistory(body.journal);
  await validatePaperCardHistory(body.journal,body.audit);
  validateScoreOrderHistory(body.journal,body.audit,body.operations,transfers);
  const current:Record<string,any[]>=Object.fromEntries(collections.map(c=>[c,[]]));
  for(const row of latest.values())if(!row.deleted){const item=JSON.parse(row.body);const schema=paperSchemas[row.collection as keyof typeof paperSchemas]??orderSchemas[row.collection as keyof typeof orderSchemas]??schemas[row.collection as keyof typeof schemas]??classificationSchemas[row.collection as keyof typeof classificationSchemas]??coachingSchemas[row.collection as keyof typeof coachingSchemas]??cohortSchemas[row.collection as keyof typeof cohortSchemas]??clubSchemas[row.collection as keyof typeof clubSchemas]??eventManagementSchemas[row.collection as keyof typeof eventManagementSchemas]??publicationSchemas[row.collection as keyof typeof publicationSchemas];if(schema&&!schema.safeParse(item).success)fail('A restored record does not match its schema.');current[row.collection]!.push(item);}
  // Collections are a convenience view; the immutable journal is the restore authority.
  for(const name of collections)if(JSON.stringify(current[name])!==JSON.stringify(body.collections[name]===undefined?[]:body.collections[name]))fail('The export projection does not match its journal.');
  const roundMap=new Map<string,Round>();
  for(const event of current.events as Event[])for(const round of roundsForEvent({rounds:current.rounds},event)){
    if(roundMap.has(round.id))fail('A round identity is shared across events.');
    if(!current.presets.some(p=>p.id===round.presetId&&p.version===round.presetVersion))fail('A pinned round rule version is missing.');
    roundMap.set(round.id,round);
  }
  if(current.rounds.some(r=>!roundMap.has(r.id)))fail('A round references a missing event.');
  for(const collection of ['scores','grants','notes','laneVisits','movements','evidence','orderRecords','paperCards','paperCaptures'])for(const item of current[collection]){
    const round=roundMap.get(roundIdOf(item));if(!round||round.eventId!==item.eventId)fail('A record references a missing or unrelated round.');
    if(item.entryId&&!current.entries.some(e=>e.id===item.entryId&&e.eventId===item.eventId))fail('A round record references an unrelated entry.');
    if(item.policyDeclarationId&&!round.policyDeclarations.some(d=>d.id===item.policyDeclarationId))fail('A prepared policy declaration is missing.');
    if(collection==='grants'&&item.selfScoring&&(!selfOnly(item)||!current.entries.some(e=>e.eventId===item.eventId&&e.id===item.entryIds[0])))
      fail('A self-scoring assignment must cover one entry in its event.');
    if(collection==='scores'&&item.id!==scoreRecordKey(item))fail('A round score identity is invalid.');
  }
  validateAssignmentHistory(current,scoreHistory,roundMap);
  const sourceChanges=validatePaperSourceChanges(body),acceptedEdits=validateScoreDecisions(body);
  validatePaperTotalHistory(body.journal,body.audit,body.operations,current.presets,roundMap,sourceChanges);
  // An accepted late edit has its own checked audit and command.
  validatePaperCheckHistory(body,new Set([...sourceChanges,...acceptedEdits]),transfers);
  validateSortedImportHistory(body,scoreHistory,sourceChanges,restarts);
  validateScoreSources(body,sourceChanges,transfers);
  validateClassificationHistory(current,roundMap,profileHistory,profileSequences,assignmentSequences);
  validateCoachingHistory(current,body.journal);
  validateCohortHistory(body.journal);
  await validateReviewSettingsHistory(body.journal);
  validateClubHistory(body.journal);
  validateEventManagementHistory(body.journal);
  validateEntryDivisionHistory(body.journal,body.audit);
  await validateEventHoldHistory(body.journal,body.audit);
  await validatePublicationHistory(body.journal);
  const photoData={events:current.events,rounds:current.rounds,presets:current.presets,entries:current.entries,groups:current.groups,laneVisits:current.laneVisits,lanes:current.lanes};
  if(!groupPhotoCopiesAgree(current.evidence,photoData))fail('A group photo has conflicting file associations.');
  for(const evidence of current.evidence as Evidence[])if(evidence.kind==='photo'&&evidence.photoContext!==undefined&&evidence.photoContext.kind!=='group'&&!photoSubjects(evidence,photoData))fail('A retained photo has an invalid context association.');
  const state=await site(env.DB),generation=state.generation+1,at=now();
  // Uploaded files already sit under their job's key, so that job is this mutation.
  // Its ID can only commit once.
  const marker=listed?upload!.id:id();
  let files=new Map<string,{key:string;hash:string;content?:Uint8Array;mimeType:string}>();let byteCount=0;
  // Recovery is additive to a fresh installation; it never revokes existing accounts.
  const guard=await restoreTarget(env,user,upload??{siteId:state.site_id,generation:state.generation,revision:state.revision});
  const knownFiles=new Set((current.evidence??[]).filter((e:any)=>!e.deletion).map((e:any)=>e.id));
  const exclusions=new Map<string,FileExclusion>();
  if(current.evidence!.some((e:any)=>e.deletion&&!e.deletion.deletedAt))fail('Photo deletion is pending; wait for retention cleanup before importing this export.',503);
  for(const exclusion of body.evidenceFileExclusions??[]){if(!exclusion||typeof exclusion.id!=='string'||exclusion.reason!=='photo-expired'||typeof exclusion.deletedAt!=='string'||!Number.isFinite(Date.parse(exclusion.deletedAt))||exclusions.has(exclusion.id)||!current.evidence!.some((e:any)=>e.id===exclusion.id&&e.kind==='photo'&&e.deletion?.deletedAt===exclusion.deletedAt))fail('A photo file exclusion does not match its confirmed tombstone.');exclusions.set(exclusion.id,exclusion);}
  if(body.version>=3&&exclusions.size!==current.evidence!.filter((e:any)=>e.deletion?.deletedAt).length||body.version<3&&current.evidence!.some((e:any)=>e.deletion))fail('The export omits evidence deletion exclusions.');
  if(listed)files=await uploadedFiles(env,upload!,listed,current.evidence!.filter((e:any)=>knownFiles.has(e.id)));
  else for(const file of body.evidenceFiles){
    if(!file||!knownFiles.has(file.id)||files.has(file.id)||typeof file.base64!=='string')fail('Unexpected or duplicate evidence file.');
    const content=decode(file.base64);byteCount+=content.byteLength;if(byteCount>25_000_000)fail('This import supports up to 25 MB of files.',413);
    const fingerprint=await hash(content.buffer);if(fingerprint!==file.hash)fail('An evidence checksum does not match.');
    const evidence=current.evidence!.find(e=>e.id===file.id);if(evidence.hash!==fingerprint||evidence.bytes!==content.byteLength||!evidenceTypes.includes(evidence.mimeType))fail('Evidence metadata does not match its bytes.');
    if(evidence.extract){try{await validateCardRaster(content,evidence.extract.width,evidence.extract.height);}catch{fail('A card extract is not a canonical flattened image.');}}
    const key=`${state.site_id}/${generation}/${marker}/${file.id}`;files.set(file.id,{key,hash:fingerprint,content,mimeType:evidence.mimeType});
  }
  if(files.size!==knownFiles.size)fail('The export is missing evidence files.');
  const pending=upload?uploadGuard(upload,user.id):{sql:'',args:[]};
  const statements=[env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE ${guard.sql}${pending.sql}`)
    .bind(marker,generation,user.id,at,...guard.args,...pending.args)];
  const projections=upload?projectionWriter(env.DB,generation,marker,statements):undefined;
  if(upload)statements.push(...copyHistory(env.DB,upload,marker,generation,user.id,at));
  else{
    for(const original of sourceMutations)statements.push(env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(`${marker}:${original}`,generation,user.id,at,marker));
    for(const row of body.journal)statements.push(env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(`${marker}:${row.mutation_id}`,generation,row.collection,row.entity_id,row.version,row.body,row.deleted,row.at,marker));
  }
  let journalCount=body.journal.length+1;
  const orderedSources=new Set((current.scores as ScoreEnd[]).flatMap(score=>score.paperCardOrder?[score.paperCardOrder.evidenceId]:[]));
  for(const row of latest.values()){
    const item=JSON.parse(row.body);let changed=false;
    if(row.collection==='evidence'&&!row.deleted&&item.kind==='scorecard'&&orderedSources.has(item.id))
      item.restoredPageVersions=restoredPageVersions(item,row.version);
    if(row.collection==='evidence'&&!row.deleted){if(item.deletion){delete item.objectKey;}else{item.objectKey=files.get(item.id)!.key;}changed=true;}
    // Club authority heads stay historical. Their private activation table is
    // never imported, so no source authority can execute at this destination.
    if(row.collection==='grants'&&!row.deleted){item.revoked=true;changed=true;}
    if(row.collection==='events'&&!row.deleted){item.publicToken=id();item.venueToken=id();item.spectatorLive=false;item.venueLive=false;item.participantLive=false;item.audience={pageSize:8,dwellSeconds:10,reducedMotion:false,...item.audience,spectatorSharing:false,venueSharing:false,participantPublished:false,spectatorPublished:false,venuePublished:false};changed=true;}
    const version=row.version+(changed?1:0),json=JSON.stringify(item);
    if(projections)projections.add([row.collection,row.entity_id,version,item.eventId??null,item.entryId??null,item.keeperId??null,json,row.deleted]);
    else statements.push(env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(generation,row.collection,row.entity_id,version,item.eventId??null,item.entryId??null,item.keeperId??null,json,row.deleted,marker));
    if(changed)journalCount++;
    if(changed)statements.push(env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,generation,row.collection,row.entity_id,version,json,row.deleted,at,marker));
  }
  projections?.flush();
  const addOwner=!current.identities!.some(identity=>identity.id===user.id);
  if(addOwner){
    journalCount++;
    statements.push(env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,body) SELECT ?,'identities',?,1,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(generation,user.id,JSON.stringify(user),marker));
    statements.push(env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'identities',?,1,?,0,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,generation,user.id,JSON.stringify(user),at,marker));
  }
  if(!upload)for(const row of body.audit)statements.push(env.DB.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,entry_id,before_json,after_json,reason) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(`${marker}:${row.id}`,row.mutation_id?`${marker}:${row.mutation_id}`:marker,generation,row.kind,row.actor_id,row.at,row.entry_id,row.before_json,row.after_json,row.reason,marker));
  if(!upload)for(const row of body.operations)statements.push(env.DB.prepare(`INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at,mutation_id) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(generation,row.id,row.payload_hash,row.body,row.receipt,row.status,row.entry_id,row.actor_id,row.received_at,row.mutation_id?`${marker}:${row.mutation_id}`:marker,marker));
  statements.push(env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'_commits',?,1,?,0,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,generation,marker,JSON.stringify({kind:'site-restored',sourceSiteId:body.siteId,sourceGeneration:body.generation,sourceRevision:body.revision,checksum,actorId:user.id,sourceSequenceMap:await sourceSequenceMap(body.journal,marker),legacyHistoryWithoutMutationIds:body.audit.some(row=>!row.mutation_id)||body.operations.some(row=>!row.mutation_id)}),at,marker));
  statements.push(env.DB.prepare('UPDATE site SET generation=?,revision=(SELECT MAX(seq) FROM journal),last_restore_at=? WHERE id=1 AND EXISTS(SELECT 1 FROM mutations WHERE id=?)').bind(generation,at,marker));
  const completed={ok:true,report:{generation,records:latest.size,evidenceFiles:files.size,sourceRevision:body.revision,accounts:'Restored into a fresh target. Existing owner access is unchanged. Source identities and club or event authority are historical references; invite adults and explicitly issue fresh permissions and grants. Audience links were rotated and disabled.'}};
  if(upload)statements.push(...recordCompletion(env.DB,upload,generation,marker,{
    journal:journalCount,audit:body.audit.length,operations:body.operations.length,aggregates:latest.size+Number(addOwner)
  },completed));
  const preparedKeys:string[]=[];let batchAttempted=false;
  try{
    for(const file of files.values())if(file.content){
      preparedKeys.push(file.key);
      await env.EVIDENCE.put(file.key,file.content,{httpMetadata:{contentType:file.mimeType}});
    }
    batchAttempted=true;
    const result=await env.DB.batch(statements);
    if(!result[0].meta.changes)fail('The club changed during the import. Nothing was imported.',409);
  }catch(error){
    let committed=false;
    if(batchAttempted){
      try{committed=!!await env.DB.prepare('SELECT id FROM mutations WHERE id=?').bind(marker).first();}
      catch{throw error;} // Unknown commit outcome: preserve potentially live evidence.
    }
    if(!committed){
      const cleanup=await Promise.allSettled(preparedKeys.map(key=>env.EVIDENCE.delete(key)));
      const failures=cleanup.filter(result=>result.status==='rejected').length;
      if(failures)console.warn(JSON.stringify({event:'restore_cleanup_incomplete',objects:failures}));
      throw error;
    }
  }
  return completed;
}
