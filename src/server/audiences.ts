import {currentLiveField,publicLiveRow,rememberLiveField,opaqueKey} from './live-standings';
import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {z} from 'zod';
import type {AppEnv} from './index';
import type {Event,Entry,Person,Preset,Round,ScoreEnd,LaneVisit,Grant,User} from '../domain/types';
import {roundIdOf} from '../domain/types';
import {publicHold} from '../domain/event-hold';
import type {ClassificationAssignment,ClassificationScheme} from '../domain/classification';
import {audienceEntryStatus,audienceSettings,showsArrows,type AudienceArrows,type AudienceResults,type AudienceResultRow,type ResultsAudience} from '../domain/audiences';
import {roundPolicy,roundsForEvent} from '../domain/rounds';
import type {Standing} from '../domain/scoring';
import {lastCountedArrows,publicEntryHasKnownMarks,publicEntryWithheld,publicStandingsWithDetails} from '../domain/public-results';
import {scoringParticipant} from '../domain/scoring-assignments';
import {authenticationSettings,currentUser,hasRole} from './auth';
import {commit,get,hash,id,site,versioned,type Env,type Site} from './db';
import {readJson} from './request';
import {audienceLinkSchema,audienceUpdateSchema} from './audiences-schema';
import {ProjectionResources,type ProjectionValue} from './projection-resources';
import {ProjectionBusy,type ProjectionPressureReason} from './backpressure';
import {PUBLICATION_MANIFEST_MAX_BYTES,type PublicationV2,type PublicationSummary} from '../domain/publications';
import {publicationV2Schema} from './validation';
import {settledSave} from './settled-read';

function deny(message:string,status:400|401|403|404|409|503=400):never{throw new HTTPException(status,{message});}
class AudienceChanged extends HTTPException {constructor(){super(503,{message:'The publication changed while it was being read. Retry the view.'});}}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const parsed=schema.safeParse(input);if(!parsed.success)deny('Invalid audience settings.');return parsed.data;}
interface Publication {id:string;eventId:string;roundId:string;at:string;round:Round;preset:Preset;results:Standing[]}
interface AudienceSnapshot {
 state:Pick<Site,'site_id'|'generation'|'revision'>;event:Event;eventVersion:number;
 entries:Entry[];people:Person[];rounds:Round[];scores:ScoreEnd[];presets:Preset[];
 laneVisits:LaneVisit[];grants:Grant[];classificationAssignments:ClassificationAssignment[];
 classificationSchemes:ClassificationScheme[];publications:Publication[];
}
/** One SQLite statement owns both the authorization settings and score watermark.
 * event_id scopes the growing collections; private notes/evidence never enter this read. */
export async function audienceSnapshot(env:Env,selector:{eventId?:string;token?:string},user?:User|null,gate?:AudienceGate):Promise<AudienceSnapshot>{
 // While waiting on the optional cache, the field may already have moved
 // on. Reject that build at the source before returning any score bodies.
 const fence=gate?' AND s.site_id=? AND s.generation=? AND s.revision=? AND e.id=? AND e.version=?':'';
 const expected=gate?[gate.state.site_id,gate.generation,gate.revision,gate.event.id,gate.accessVersion]:[];
 const sessionId=(user as User&{sessionId?:string}|undefined)?.sessionId??null;
 const result=await env.DB.prepare(`WITH chosen AS (
  SELECT e.* FROM aggregates e JOIN site s ON s.generation=e.generation
  WHERE s.id=1 AND e.collection='events' AND e.deleted=0 AND
   ((? IS NOT NULL AND e.id=?) OR (? IS NOT NULL AND
    (json_extract(e.body,'$.publicToken')=? OR json_extract(e.body,'$.venueToken')=?)))${fence} LIMIT 2
 ), scoped AS (
  SELECT a.collection,a.id,a.body FROM chosen e CROSS JOIN aggregates a ON a.generation=e.generation
   AND a.collection IN ('entries','rounds','scores','laneVisits','grants','classificationAssignments') AND a.event_id=e.id AND a.deleted=0
  UNION ALL
  SELECT a.collection,a.id,a.body FROM chosen e CROSS JOIN aggregates a ON a.generation=e.generation AND a.collection='publications' AND a.event_id=e.id AND a.deleted=0
   AND a.id IN (SELECT json_extract(x.body,'$.publication.snapshotId') FROM aggregates x WHERE x.generation=e.generation AND x.collection='rounds' AND x.event_id=e.id AND x.deleted=0)
  UNION ALL
  SELECT a.collection,a.id,a.body FROM chosen e CROSS JOIN aggregates a ON a.generation=e.generation AND a.collection='people' AND a.deleted=0
   AND a.id IN (SELECT json_extract(x.body,'$.archerId') FROM aggregates x WHERE x.generation=e.generation AND x.collection='entries' AND x.event_id=e.id AND x.deleted=0)
  UNION ALL
  SELECT a.collection,a.id,a.body FROM chosen e CROSS JOIN aggregates a ON a.generation=e.generation AND a.collection='presets' AND a.deleted=0
   AND a.id IN (SELECT json_extract(e.body,'$.presetId')||'@'||json_extract(e.body,'$.presetVersion') UNION SELECT json_extract(x.body,'$.presetId')||'@'||json_extract(x.body,'$.presetVersion') FROM aggregates x WHERE x.generation=e.generation AND x.collection='rounds' AND x.event_id=e.id AND x.deleted=0)
  UNION ALL
  SELECT a.collection,a.id,a.body FROM chosen e CROSS JOIN aggregates a ON a.generation=e.generation AND a.collection='classificationSchemes' AND a.deleted=0
   AND a.id IN (SELECT json_extract(x.body,'$.classificationPolicy.id')||'@'||json_extract(x.body,'$.classificationPolicy.version') FROM aggregates x WHERE x.generation=e.generation AND x.collection='rounds' AND x.event_id=e.id AND x.deleted=0)
 ) SELECT e.body AS event_body,NULL AS collection,NULL AS item_id,
   json_object('site_id',s.site_id,'generation',s.generation,'revision',s.revision,'event_version',e.version,
     'member_active',m.active,'member_roles',m.roles,'session_active',
     CASE WHEN ? IS NULL THEN 1 ELSE EXISTS(SELECT 1 FROM session WHERE id=? AND userId=?) END) AS body
 FROM site s JOIN chosen e ON e.generation=s.generation LEFT JOIN members m ON m.user_id=? WHERE s.id=1
 UNION ALL
 SELECT NULL,collection,id,body FROM scoped WHERE (SELECT COUNT(*) FROM chosen)=1
 ORDER BY collection,item_id LIMIT 50002`)
 .bind(selector.eventId??null,selector.eventId??null,selector.token??null,selector.token??null,selector.token??null,...expected,sessionId,sessionId,user?.id??null,user?.id??null)
 .all<{event_body:string|null;collection:string|null;item_id:string|null;body:string}>();
 // NULL sorts before every collection. The single header shares the score
 // snapshot without copying the event or principal into every sorted row.
 const header=result.results[0];
 if(!header&&gate)throw new AudienceChanged();
 if(!header?.event_body)deny('View not found.',404);
 if(result.results[1]?.collection===null)deny('The sharing link is ambiguous. Ask the organizer to replace it.',404);
 if(result.results.length>50001)deny('This event is too large for the current live projection. Please retry after the organizer narrows the event.',503);
 const first=JSON.parse(header.body) as {site_id:string;generation:number;revision:number;event_version:number;member_active:number|null;member_roles:string|null;session_active:number};
 if(user&&(first.member_active!==1||first.member_roles!==JSON.stringify(user.roles)||first.session_active!==1))deny('Current event access is required.',403);
 const data:AudienceSnapshot={state:{site_id:first.site_id,generation:first.generation,revision:first.revision},event:JSON.parse(header.event_body),eventVersion:first.event_version,entries:[],people:[],rounds:[],scores:[],presets:[],laneVisits:[],grants:[],classificationAssignments:[],classificationSchemes:[],publications:[]};
 for(const row of result.results)if(row.collection&&row.body)(data[row.collection as keyof AudienceSnapshot] as unknown[]).push(JSON.parse(row.body));
 return data;
}
function opaqueKeys(env:Env,data:Pick<AudienceSnapshot,'state'|'event'>){
 const cache=new Map<string,string>();
 return (kind:string,value:string)=>{
  const id=JSON.stringify([kind,value]);
  let result=cache.get(id);
  if(!result){result=opaqueKey(env,data,kind,value);cache.set(id,result);}
  return result;
 };
}
function ownEntries(data:AudienceSnapshot,user:User){return data.entries.filter(entry=>entry.status==='accepted'&&data.people.some(person=>person.id===entry.archerId&&person.guardianIds.includes(user.id)));}
function assertParticipant(data:AudienceSnapshot,user:User|null|undefined){
 if(!user)deny('Sign in is required.',401);
 if(!hasRole(user,'admin')&&(!hasRole(user,'participant')||!ownEntries(data,user).length))deny('Accepted participant or guardian access is required.',403);
}
function hasBlindAssignment(grants:readonly Grant[],user:User|null|undefined,round:Round){
 return !!user&&round.policyDeclarations.some(d=>d.policy==='double')&&grants.some(grant=>grant.eventId===round.eventId&&roundIdOf(grant)===round.id&&scoringParticipant(grant,user));
}
export interface AudienceSelector {eventId?:string;token?:string;audience?:'spectator'|'venue';round?:string}
export async function readAudienceResults(env:Env,selector:AudienceSelector,user?:User|null):Promise<AudienceResults>{
 return buildAudienceResults(env,selector,user,await audienceGate(env,selector,user));
}
async function buildAudienceResults(env:Env,selector:AudienceSelector,user:User|null|undefined,gate:AudienceGate,track=false):Promise<AudienceResults>{
 if(gate.publishedAllowed&&gate.selected.publication?.snapshotId){
  const format=await env.DB.prepare("SELECT json_extract(body,'$.schemaVersion') AS schema_version FROM aggregates WHERE generation=? AND collection='publications' AND id=? AND event_id=? AND deleted=0").bind(gate.generation,gate.selected.publication.snapshotId,gate.event.id).first<{schema_version:number|null}>();
  if(format?.schema_version!==undefined&&format.schema_version!==null){
   if(format.schema_version!==2)deny('This publication requires a compatible application version.',503);
   return readPublishedV2(env,selector,user,gate);
  }
 }
 const data=await audienceSnapshot(env,selector,user,gate),event=data.event,settings=audienceSettings(event);
 let audience:ResultsAudience;
 if(selector.token){
  if(event.publicToken===selector.token&&event.venueToken===selector.token)deny('The sharing link must be replaced.',404);
  audience=event.publicToken===selector.token?'spectator':'venue';
  if(selector.audience&&selector.audience!==audience)deny('View not found.',404);
  if(!settings[audience==='venue'?'venueSharing':'spectatorSharing'])deny('Sharing has been disabled.',404);
 }else{assertParticipant(data,user);audience='participant';}
 const opaque=opaqueKeys(env,data),rounds=roundsForEvent(data,event),roundKeys=rounds.map(round=>opaque('round',round.id));
 const selected=selector.round?rounds.find((round,index)=>round.id===selector.round||roundKeys[index]===selector.round):rounds[0];
 if(!selected)deny('Round not found.',404);
 if(hasBlindAssignment(data.grants,user,selected))deny('An active keeper must use the private comparison view for this round.',403);
 const identity=audience==='participant'?'names':audience==='venue'?event.venueIdentity:event.spectatorIdentity;
 const live=audience==='participant'?event.participantLive:audience==='venue'?event.venueLive:event.spectatorLive;
 const publishedAllowed=settings[audience==='participant'?'participantPublished':audience==='venue'?'venuePublished':'spectatorPublished'];
 const publication=selected.publication&&data.publications.find(item=>item.id===selected.publication!.snapshotId&&item.eventId===event.id&&item.roundId===selected.id);
 const legacyUncertain=!data.rounds.some(round=>round.id===selected.id)&&(data.scores.some(score=>roundIdOf(score)===selected.id)||data.grants.some(grant=>roundIdOf(grant)===selected.id));
 const mode:AudienceResults['mode']=publication&&publishedAllowed?'published':live&&!legacyUncertain&&!selected.legacyCaptureAmbiguous?'live':'information';
 const preset=mode==='published'?publication!.preset:data.presets.find(item=>item.id===selected.presetId&&item.version===selected.presetVersion);
 const result:AudienceResults={schemaVersion:1,generation:data.state.generation,revision:data.state.revision,accessVersion:data.eventVersion,audience,identity,mode,message:mode==='information'?(legacyUncertain||selected.legacyCaptureAmbiguous?'Historical round rules need organizer review.':'Live scores are not enabled for this audience. Published results appear only when the organizer shares them.') : null,event:{key:opaque('event',event.id),name:event.name,date:event.date,status:event.status,...publicHold(event)},rounds:rounds.map((round,index)=>({key:roundKeys[index],name:round.name,status:round.status,published:publishedAllowed&&!!round.publication})),round:{key:opaque('round',selected.id),name:selected.name,status:selected.status,publishedAt:mode==='published'?publication!.at:null},format:preset?{name:preset.name,version:preset.version,ends:preset.ends,arrowsPerEnd:preset.arrowsPerEnd}:null,rows:[],lastReceivedAt:null,display:{pageSize:settings.pageSize,dwellSeconds:settings.dwellSeconds,reducedMotion:settings.reducedMotion}};
 if(mode==='information')return result;
 if(!preset)deny('Round configuration is unavailable.',503);
 const entries=data.entries.filter(entry=>audienceEntryStatus(entry.status)),scores=data.scores.filter(score=>score.eventId===event.id&&roundIdOf(score)===selected.id);
 const liveField=mode==='live'?publicStandingsWithDetails(entries,scores,preset,roundPolicy(selected),selected.id,data.laneVisits,{round:selected,assignments:data.classificationAssignments,schemes:data.classificationSchemes}):null;
 const ranked=liveField?.rows??publication!.results.filter(row=>audienceEntryStatus(row.entry.status));
 // Publication validates accepted entries, but its frozen evidence also contains
 // withdrawn/DNF/DQ entries. That evidence keeps the same independent privacy.
 const hiddenPublished=new Set<string>(),unknownPublished=new Set<string>(),publishedRanks=new Map<string,{rank:number;gap:number;tied:boolean}>();
 if(mode==='published')for(const row of ranked){
  const frozenEnds=(row as Standing).ends??[],captured=frozenEnds.flatMap(end=>[end.score,end.partner].filter((score):score is ScoreEnd=>!!score));
  if(row.status==='invalid'||row.status!=='unscored'&&!captured.length||publicEntryWithheld(row.entry,captured,preset,roundPolicy(publication!.round),selected.id)){
   hiddenPublished.add(row.entryId);
  }
  if(!publicEntryHasKnownMarks(row.entry,captured,preset,selected.id))unknownPublished.add(row.entryId);
 }
 if(mode==='published'){
  const groups=new Map<string,typeof ranked>();
  for(const row of ranked)if(row.rank!==null&&row.total!==null&&!hiddenPublished.has(row.entryId)&&!unknownPublished.has(row.entryId)){const group=groups.get(row.divisionKey)??[];group.push(row);groups.set(row.divisionKey,group);}
  for(const group of groups.values()){group.sort((a,b)=>b.total!-a.total!);let rank=1;for(let index=0;index<group.length;index++){const row=group[index];if(index&&row.total!==group[index-1].total)rank=index+1;publishedRanks.set(row.entryId,{rank,gap:group[0].total!-row.total!,tied:group.some(other=>other!==row&&other.total===row.total)});}}
  // Frozen sort order is also derived from scores. Retain division ordering,
  // but never let a hidden total influence positions within a division.
  const section=(row:(typeof ranked)[number])=>JSON.stringify([row.entry.status==='accepted',row.divisionKey]),order=new Map<string,number>();
  for(const row of ranked)if(!order.has(section(row)))order.set(section(row),order.size);
  const keys=new Map(ranked.map(row=>[row.entryId,opaque('entry',row.entryId)] as const));
  const visibleTotal=(row:(typeof ranked)[number])=>hiddenPublished.has(row.entryId)||unknownPublished.has(row.entryId)?0:row.total??0;
  ranked.sort((a,b)=>order.get(section(a))!-order.get(section(b))!||visibleTotal(b)-visibleTotal(a)||a.entry.archerNumber.localeCompare(b.entry.archerNumber,undefined,{numeric:true})||keys.get(a.entryId)!.localeCompare(keys.get(b.entryId)!));
 }
 const mine=new Set(user?data.entries.filter(entry=>data.people.some(person=>person.id===entry.archerId&&person.guardianIds.includes(user.id))).map(entry=>entry.id):[]),received:string[]=[];
 const arrows=showsArrows(event,audience);
 const declaredEntries=new Map(entries.map(entry=>[entry.id,entry])),recordedEntries=new Set(scores.map(score=>score.entryId));
 result.rows=ranked.map(row=>{
  const withheld=hiddenPublished.has(row.entryId),unknown=unknownPublished.has(row.entryId),ranks=mode==='published'?publishedRanks.get(row.entryId):row,hasValues=!withheld&&!unknown&&row.status!=='unscored'&&row.total!==null;
  if(liveField){
   const details=hasValues?liveField.details.get(row.entryId):undefined;
   if(details?.lastReceivedAt)received.push(details.lastReceivedAt);
   return publicLiveRow(row as (typeof liveField.rows)[number],details,declaredEntries.get(row.entryId),
    recordedEntries.has(row.entryId),preset.ends,identity==='names',opaque('entry',row.entryId),
    row.divisionKey?opaque('division',row.divisionKey):'',audience==='participant'&&mine.has(row.entryId),arrows?liveField.arrows(row.entryId):null);
  }
  const frozen=hasValues&&mode==='published'?(row as Standing).ends:[];
  const last=frozen.filter(end=>end.received).at(-1);
  for(const end of frozen)if(end.received)for(const record of [end.score,end.partner])if(record?.receivedAt)received.push(record.receivedAt);
  const bow=row.entry.bow||'';
  const output:AudienceResultRow={key:opaque('entry',row.entryId),archerNumber:row.entry.archerNumber,identity:identity==='names'?row.entry.name:`Archer ${row.entry.archerNumber}`,bow,divisionKey:row.divisionKey?opaque('division',row.divisionKey):'',divisionPath:row.entry.division?row.entry.division.split(' / '):[],total:hasValues?row.total:null,rank:ranks?.rank??null,gap:ranks?.gap??null,tied:ranks?.tied??false,completeEnds:withheld||unknown?0:row.completeEnds,expectedEnds:preset.ends,status:withheld?'awaiting':row.status,participationStatus:row.entry.status,classificationStatus:row.classificationStatus??'legacy',lastRecordedEnd:last?.end??null,lastEndStatus:(last?(last.comparison.status==='agreed'?'valid':last.comparison.status):null),myEntry:audience==='participant'&&mine.has(row.entryId)};
  const counted=arrows&&hasValues?lastCountedArrows(row.entry,frozen,preset):null;
  if(counted)output.lastArrows=counted;
  return output;
 });
 result.lastReceivedAt=received.sort().at(-1)??null;
 if(track&&liveField&&matchesGate(result,gate))rememberLiveField(env,gate,result,liveField);
 return result;
}


interface AudienceGate {
 key:string;etag:string;accessTag:string;generation:number;revision:number;accessVersion:number;roundKey:string;audience:ResultsAudience;
 state:Pick<Site,'site_id'|'generation'|'revision'>;event:Event;rounds:Round[];roundKeys:string[];selected:Round;publishedAllowed:boolean;
}
const activeSessionSql=`CASE WHEN typeof(auth_session.expiresAt) IN ('integer','real') THEN auth_session.expiresAt>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) WHEN typeof(auth_session.expiresAt)='text' THEN julianday(auth_session.expiresAt)>julianday('now') ELSE 0 END`;
/** Published arrows come from the frozen evidence behind the published total, so a
 * later correction stays private until it is published. The database returns one
 * end per entry. Above the byte limit the screen shows its totals without arrows. */
const PUBLISHED_ARROWS_MAX_BYTES=32*1024*1024;
async function publishedArrows(env:Env,generation:number,publication:PublicationV2,rows:readonly PublicationSummary[]):Promise<Map<string,AudienceArrows>>{
 const shown=new Map(rows.map(row=>[row.entryId,row])),result=new Map<string,AudienceArrows>();
 const parts=new Map(publication.parts.filter(part=>shown.has(part.entryId)).map(part=>[part.id,part.entryId]));
 if(!parts.size)return result;
 const loaded=await env.DB.prepare(`WITH arrow_parts AS MATERIALIZED (
  SELECT a.id,length(CAST(a.body AS BLOB)) AS bytes FROM json_each(?) wanted CROSS JOIN aggregates a
  WHERE a.generation=? AND a.collection='publicationParts' AND a.id=wanted.value AND a.deleted=0
 ) SELECT a.id,json_extract(a.body,'$.publicationId') AS publication_id,json_extract(a.body,'$.entryId') AS entry_id,
  (SELECT e.value FROM json_each(a.body,'$.result.ends') e WHERE json_extract(e.value,'$.received')=1
   AND EXISTS(SELECT 1 FROM json_each(e.value,'$.score.marks') m WHERE json_extract(m.value,'$.symbol') NOT IN ('','?'))
   ORDER BY CAST(e.key AS INTEGER) DESC LIMIT 1) AS last_end
 FROM arrow_parts x CROSS JOIN aggregates a WHERE (SELECT SUM(bytes) FROM arrow_parts)<=?
  AND a.generation=? AND a.collection='publicationParts' AND a.id=x.id`)
 .bind(JSON.stringify([...parts.keys()]),generation,PUBLISHED_ARROWS_MAX_BYTES,generation)
 .all<{id:string;publication_id:string;entry_id:string;last_end:string|null}>();
 for(const row of loaded.results){
  if(!row.last_end||row.publication_id!==publication.id||parts.get(row.id)!==row.entry_id)continue;
  const {entry}=shown.get(row.entry_id)!,end=JSON.parse(row.last_end) as Standing['ends'][number];
  // An older snapshot may predate a stricter privacy rule. Apply today's rule here too.
  const records=[end.score,end.partner].filter((score):score is ScoreEnd=>!!score);
  if(publicEntryWithheld(entry,records,publication.preset,roundPolicy(publication.round),publication.roundId))continue;
  const counted=lastCountedArrows(entry,[end],publication.preset);
  if(counted)result.set(row.entry_id,counted);
 }
 return result;
}
/** A v2 audience reads only the active compact manifest and current ownership
 * identifiers. Frozen private parts and current score evidence never enter it. */
async function readPublishedV2(env:Env,selector:AudienceSelector,user:User|null|undefined,gate:AudienceGate):Promise<AudienceResults>{
 const publicationId=gate.selected.publication?.snapshotId,sessionId=(user as User&{sessionId?:string}|undefined)?.sessionId??null;
 if(!publicationId)deny('The published result is unavailable.',503);
 const loaded=await env.DB.prepare(`WITH publication_candidate AS MATERIALIZED (
  SELECT id,version,length(CAST(body AS BLOB)) AS bytes FROM aggregates
  WHERE generation=? AND collection='publications' AND id=? AND event_id=? AND deleted=0
 ), publication_owned AS MATERIALIZED (
  SELECT n.id,json_extract(n.body,'$.status') AS status FROM aggregates n JOIN aggregates p
  ON p.generation=n.generation AND p.collection='people' AND p.id=json_extract(n.body,'$.archerId') AND p.deleted=0
  WHERE ? IS NOT NULL AND n.generation=? AND n.collection='entries' AND n.event_id=? AND n.deleted=0
   AND EXISTS(SELECT 1 FROM json_each(p.body,'$.guardianIds') WHERE value=?) ORDER BY n.id LIMIT 2001
 ), publication_fence AS (
  SELECT s.site_id=? AND s.generation=? AND s.revision=?
   AND EXISTS(SELECT 1 FROM aggregates e WHERE e.generation=s.generation AND e.collection='events' AND e.id=? AND e.version=? AND e.deleted=0)
   AND EXISTS(SELECT 1 FROM aggregates r WHERE r.generation=s.generation AND r.collection='rounds' AND r.id=? AND r.event_id=? AND r.deleted=0 AND json_extract(r.body,'$.publication.snapshotId')=?) AS scope_current,
   CASE WHEN ? IS NULL THEN 1 ELSE m.active=1 AND m.roles=?
    AND (? IS NULL OR EXISTS(SELECT 1 FROM session auth_session WHERE auth_session.id=? AND auth_session.userId=? AND ${activeSessionSql}))
    AND (?<>'participant' OR ?=1 OR (?=1 AND EXISTS(SELECT 1 FROM publication_owned WHERE status='accepted'))) END AS principal_current
  FROM site s LEFT JOIN members m ON m.user_id=? WHERE s.id=1
 ), publication_budget AS (
  SELECT (SELECT COUNT(*) FROM publication_candidate)=1 AND (SELECT COALESCE(MAX(bytes),0) FROM publication_candidate)<=?
   AND (SELECT COUNT(*) FROM publication_owned)<=2000 AND (SELECT COALESCE(SUM(length(CAST(id AS BLOB))*2),0) FROM publication_owned)<=2097152 AS allowed
 ) SELECT f.scope_current,f.principal_current,b.allowed AS budget_allowed,
  CASE WHEN f.scope_current AND f.principal_current AND b.allowed THEN p.body ELSE NULL END AS body,
  CASE WHEN f.scope_current AND f.principal_current AND b.allowed THEN (SELECT json_group_array(id) FROM publication_owned) ELSE '[]' END AS own_entries
 FROM publication_fence f CROSS JOIN publication_budget b LEFT JOIN publication_candidate x ON 1=1
 LEFT JOIN aggregates p ON f.scope_current AND f.principal_current AND b.allowed AND p.generation=? AND p.collection='publications' AND p.id=x.id AND p.version=x.version AND p.deleted=0`)
 .bind(gate.generation,publicationId,gate.event.id,user?.id??null,gate.generation,gate.event.id,user?.id??null,
  gate.state.site_id,gate.generation,gate.revision,gate.event.id,gate.accessVersion,gate.selected.id,gate.event.id,publicationId,
  user?.id??null,JSON.stringify(user?.roles??[]),sessionId,sessionId,user?.id??null,gate.audience,user&&hasRole(user,'admin')?1:0,user&&hasRole(user,'participant')?1:0,user?.id??null,PUBLICATION_MANIFEST_MAX_BYTES,gate.generation)
 .all<{scope_current:number;principal_current:number;budget_allowed:number;body:string|null;own_entries:string}>();
 const row=loaded.results[0];if(!row||row.scope_current!==1)throw new AudienceChanged();
 if(row.principal_current!==1)deny('Current event access is required.',403);
 if(row.budget_allowed!==1||row.body===null)deny('This publication exceeds its bounded read limit or is unavailable.',503);
 let publication:PublicationV2;try{publication=publicationV2Schema.parse(JSON.parse(row.body));}catch{deny('The published result could not be validated.',503);}
 if(publication.id!==publicationId||publication.eventId!==gate.event.id||publication.roundId!==gate.selected.id||publication.round.id!==gate.selected.id||publication.round.eventId!==gate.event.id||publication.preset.id!==publication.round.presetId||publication.preset.version!==publication.round.presetVersion||publication.results.some(result=>result.entryId!==result.entry.id||result.entry.eventId!==gate.event.id)||new Set(publication.results.map(result=>result.entryId)).size!==publication.results.length)deny('The published result does not match its event and round.',503);
 const {event,selected,rounds,roundKeys,audience}=gate,settings=audienceSettings(event),preset=publication.preset,opaque=opaqueKeys(env,{state:gate.state,event});
 const identity=audience==='participant'?'names':audience==='venue'?event.venueIdentity:event.spectatorIdentity;
 // A compact snapshot may predate conflict masking for withdrawn entries.
 // Apply the current rule before sorting or ranking, without rewriting the snapshot.
 const ranked=publication.results.filter(result=>audienceEntryStatus(result.entry.status))
  .map(row=>row.status==='invalid'?{...row,visibility:{...row.visibility,withheld:true}}:row);
 const ranks=new Map<string,{rank:number;gap:number;tied:boolean}>(),groups=new Map<string,typeof ranked>();
 for(const result of ranked)if(result.rank!==null&&!result.visibility.withheld&&result.visibility.knownMarks){const group=groups.get(result.divisionKey)??[];group.push(result);groups.set(result.divisionKey,group);}
 for(const group of groups.values()){group.sort((a,b)=>b.total-a.total);let rank=1;for(let index=0;index<group.length;index++){const result=group[index];if(index&&result.total!==group[index-1].total)rank=index+1;ranks.set(result.entryId,{rank,gap:group[0].total-result.total,tied:group.some(other=>other!==result&&other.total===result.total)});}}
 const section=(result:(typeof ranked)[number])=>JSON.stringify([result.entry.status==='accepted',result.divisionKey]),order=new Map<string,number>();
 for(const result of ranked)if(!order.has(section(result)))order.set(section(result),order.size);
 const keys=new Map(ranked.map(result=>[result.entryId,opaque('entry',result.entryId)] as const));
 const visibleTotal=(result:(typeof ranked)[number])=>result.visibility.withheld||!result.visibility.knownMarks?0:result.total;
 ranked.sort((a,b)=>order.get(section(a))!-order.get(section(b))!||visibleTotal(b)-visibleTotal(a)||a.entry.archerNumber.localeCompare(b.entry.archerNumber,undefined,{numeric:true})||keys.get(a.entryId)!.localeCompare(keys.get(b.entryId)!));
 const mine=new Set(JSON.parse(row.own_entries) as string[]),received:string[]=[];
 const result:AudienceResults={schemaVersion:1,generation:gate.generation,revision:gate.revision,accessVersion:gate.accessVersion,audience,identity,mode:'published',message:null,
  event:{key:opaque('event',event.id),name:event.name,date:event.date,status:event.status,...publicHold(event)},rounds:rounds.map((round,index)=>({key:roundKeys[index],name:round.name,status:round.status,published:gate.publishedAllowed&&!!round.publication})),
  round:{key:gate.roundKey,name:selected.name,status:selected.status,publishedAt:publication.at},format:{name:preset.name,version:preset.version,ends:preset.ends,arrowsPerEnd:preset.arrowsPerEnd},rows:[],lastReceivedAt:null,
  display:{pageSize:settings.pageSize,dwellSeconds:settings.dwellSeconds,reducedMotion:settings.reducedMotion}};
 const visible=(row:(typeof ranked)[number])=>!row.visibility.withheld&&row.visibility.knownMarks&&row.status!=='unscored';
 const arrows=showsArrows(event,audience)?await publishedArrows(env,gate.generation,publication,ranked.filter(visible)):null;
 result.rows=ranked.map(current=>{
  const {withheld,knownMarks,lastRecordedEnd,lastEndStatus,lastReceivedAt}=current.visibility,hasValues=visible(current),rank=ranks.get(current.entryId),counted=arrows?.get(current.entryId);
  if(hasValues&&lastReceivedAt)received.push(lastReceivedAt);
  return {key:keys.get(current.entryId)!,archerNumber:current.entry.archerNumber,identity:identity==='names'?current.entry.name:`Archer ${current.entry.archerNumber}`,bow:current.entry.bow,
   divisionKey:current.divisionKey?opaque('division',current.divisionKey):'',divisionPath:current.entry.division?current.entry.division.split(' / '):[],total:hasValues?current.total:null,
   rank:rank?.rank??null,gap:rank?.gap??null,tied:rank?.tied??false,completeEnds:withheld||!knownMarks?0:current.completeEnds,expectedEnds:preset.ends,status:withheld?'awaiting':current.status,
   participationStatus:current.entry.status,classificationStatus:current.classificationStatus,lastRecordedEnd:hasValues?lastRecordedEnd:null,lastEndStatus:hasValues?lastEndStatus:null,myEntry:audience==='participant'&&mine.has(current.entryId),...(counted?{lastArrows:counted}:{})};
 });
 result.lastReceivedAt=received.sort().at(-1)??null;

 const current=await audienceGate(env,selector,user);if(current.key!==gate.key)throw new AudienceChanged();
 return result;
}
/** Authorization is always read afresh. This small read excludes scores, visits,
 * publications and profile payloads; it is not a permission cache. */
async function audienceGate(env:Env,selector:AudienceSelector,user?:User|null):Promise<AudienceGate>{
 const sessionId=(user as User&{sessionId?:string}|undefined)?.sessionId??null;
 // Only a signed-in viewer has grants, membership or a session to check.
 // Both paths read the current event, rounds, revision and size limits.
 const grantMeta=user?`, grant_meta AS MATERIALIZED (
  SELECT g.id,g.version,length(CAST(g.body AS BLOB))*2 AS charged_bytes FROM audience_gate e JOIN aggregates g
  ON g.generation=e.generation AND g.collection='grants' AND g.event_id=e.id AND g.deleted=0
  WHERE (? IN (json_extract(g.body,'$.userId'),json_extract(g.body,'$.keeperId')) OR json_extract(g.body,'$.keeperId')=?) ORDER BY g.id LIMIT 2001
 )`:'';
 const grantLimit=user?`AND (SELECT COUNT(*) FROM grant_meta)<=2000 AND (SELECT COALESCE(SUM(charged_bytes),0) FROM grant_meta)<=2097152`:'';
 const principal=user?`
  CASE WHEN b.allowed THEN (SELECT json_group_array(json_object('eventId',json_extract(g.body,'$.eventId'),'roundId',COALESCE(json_extract(g.body,'$.roundId'),json_extract(g.body,'$.eventId')),
   'userId',json_extract(g.body,'$.userId'),'keeperId',json_extract(g.body,'$.keeperId'),
   'revoked',json_extract(g.body,'$.revoked'),'expiresAt',json_extract(g.body,'$.expiresAt'),'actions',json_extract(g.body,'$.actions')))
   FROM grant_meta x JOIN aggregates g ON g.generation=s.generation AND g.collection='grants' AND g.id=x.id AND g.version=x.version) ELSE '[]' END AS grants,
  CASE WHEN ? IS NULL OR ? IS NOT NULL THEN 0 ELSE EXISTS(SELECT 1 FROM aggregates n JOIN aggregates p ON p.generation=n.generation AND p.collection='people' AND p.id=json_extract(n.body,'$.archerId') AND p.deleted=0
   WHERE n.generation=s.generation AND n.collection='entries' AND n.event_id=e.id AND n.deleted=0 AND json_extract(n.body,'$.status')='accepted'
   AND EXISTS(SELECT 1 FROM json_each(p.body,'$.guardianIds') WHERE value=?)) END AS participant,
  m.active AS member_active,m.roles AS member_roles,
  CASE WHEN ? IS NULL THEN 1 ELSE EXISTS(SELECT 1 FROM session auth_session WHERE auth_session.id=? AND auth_session.userId=? AND ${activeSessionSql}) END AS session_active`:`
  '[]' AS grants,0 AS participant,NULL AS member_active,NULL AS member_roles,1 AS session_active`;
 const memberJoin=user?'LEFT JOIN members m ON m.user_id=?':'';
 const parameters=user?[user.id,user.personId??null,user.id,selector.token??null,user.id,sessionId,sessionId,user.id,user.id]:[];
 const rows=await env.DB.prepare(`WITH audience_gate AS MATERIALIZED (
  SELECT e.generation,e.id,e.version,length(CAST(e.body AS BLOB))*2 AS charged_bytes
  FROM aggregates e JOIN site s ON s.generation=e.generation
  WHERE s.id=1 AND e.collection='events' AND e.deleted=0 AND
   ((? IS NOT NULL AND e.id=?) OR (? IS NOT NULL AND
    (json_extract(e.body,'$.publicToken')=? OR json_extract(e.body,'$.venueToken')=?))) LIMIT 2
 ), round_meta AS MATERIALIZED (
  SELECT r.id,r.version,length(CAST(r.body AS BLOB))*2 AS charged_bytes FROM audience_gate e JOIN aggregates r
  ON r.generation=e.generation AND r.collection='rounds' AND r.event_id=e.id AND r.deleted=0 ORDER BY r.id LIMIT 201
 )${grantMeta}, gate_budget AS (
  SELECT (SELECT COUNT(*) FROM audience_gate)=1
   AND (SELECT COALESCE(SUM(charged_bytes),0) FROM audience_gate)<=2097152
   AND (SELECT COUNT(*) FROM round_meta)<=200 AND (SELECT COALESCE(SUM(charged_bytes),0) FROM round_meta)<=2097152
   ${grantLimit} AS allowed
 ) SELECT s.site_id,s.generation,s.revision,e.version AS event_version,b.allowed AS budget_allowed,
  CASE WHEN b.allowed THEN e.body ELSE NULL END AS event_body,
  CASE WHEN b.allowed THEN (SELECT json_group_array(json(r.body)) FROM round_meta x JOIN aggregates r
   ON r.generation=s.generation AND r.collection='rounds' AND r.id=x.id AND r.version=x.version) ELSE '[]' END AS rounds,${principal}
 FROM site s JOIN audience_gate a ON a.generation=s.generation JOIN aggregates e ON e.generation=a.generation AND e.collection='events' AND e.id=a.id AND e.version=a.version
 CROSS JOIN gate_budget b ${memberJoin} WHERE s.id=1`)
 .bind(selector.eventId??null,selector.eventId??null,selector.token??null,selector.token??null,selector.token??null,...parameters)
 .all<{site_id:string;generation:number;revision:number;event_body:string|null;event_version:number;budget_allowed:number;rounds:string;grants:string;participant:number;member_active:number|null;member_roles:string|null;session_active:number}>();
 const row=rows.results[0];if(!row)deny('View not found.',404);if(rows.results.length!==1)deny('The sharing link is ambiguous. Ask the organizer to replace it.',404);
 if(env.WORKSPACE_SITE_ID&&env.WORKSPACE_SITE_ID!==row.site_id)deny('This workspace is temporarily unavailable.',503);
 if(user&&(row.member_active!==1||row.member_roles!==JSON.stringify(user.roles)||row.session_active!==1))deny('Current event access is required.',403);
 if(row.budget_allowed!==1||row.event_body===null)deny('This audience metadata exceeds its bounded read limit.',503);
 const event=JSON.parse(row.event_body) as Event,settings=audienceSettings(event);let audience:ResultsAudience;
 if(selector.token){
  if(event.publicToken===selector.token&&event.venueToken===selector.token)deny('The sharing link must be replaced.',404);
  audience=event.publicToken===selector.token?'spectator':'venue';
  if(selector.audience&&selector.audience!==audience)deny('View not found.',404);
  if(!settings[audience==='venue'?'venueSharing':'spectatorSharing'])deny('Sharing has been disabled.',404);
 }else{
  if(!user)deny('Sign in is required.',401);
  if(!hasRole(user,'admin')&&(!hasRole(user,'participant')||!row.participant))deny('Accepted participant or guardian access is required.',403);
  audience='participant';
 }
 const rounds=roundsForEvent({rounds:JSON.parse(row.rounds)},event),opaque=opaqueKeys(env,{state:row,event});
 const roundKeys=rounds.map(round=>opaque('round',round.id));
 const selected=selector.round?rounds.find((round,index)=>round.id===selector.round||roundKeys[index]===selector.round):rounds[0];
 if(!selected)deny('Round not found.',404);
 const grants=JSON.parse(row.grants) as Grant[];
 if(hasBlindAssignment(grants,user,selected))deny('An active keeper must use the private comparison view for this round.',403);
 // A global journal revision is intentionally conservative: all score, guardian,
 // publication and classification changes invalidate together. Event version alone
 // cannot represent those changes. Member/session checks above are independent.
 // Audience settings, including venue arrows, are part of the event version. A
 // response prepared before one changed can never match the new key.
 const identity=audience==='participant'?'names':audience==='venue'?event.venueIdentity:event.spectatorIdentity;
 const key=JSON.stringify([2,env.BUILD_ID??'local',row.site_id,row.generation,row.revision,row.event_version,event.id,selected.id,audience,identity,selected.publication?.snapshotId??null,audience==='participant'?user!.id:null]);
 // A separate policy validator lets a busy response clear a retained view when
 // sharing/identity/publication/round rules changed, without clearing it on
 // every score revision. It is never an authorization credential.
 const accessTag=opaque('access-validator',JSON.stringify([1,env.BUILD_ID??'local',row.event_version,selected,audience,identity,user?[user.id,user.roles]:null]));
 const publishedAllowed=settings[audience==='participant'?'participantPublished':audience==='venue'?'venuePublished':'spectatorPublished'];
 return {key,etag:`"${opaque('validator',key)}"`,accessTag,generation:row.generation,revision:row.revision,accessVersion:row.event_version,roundKey:roundKeys[rounds.indexOf(selected)],audience,
  state:{site_id:row.site_id,generation:row.generation,revision:row.revision},event,rounds,roundKeys,selected,publishedAllowed};
}
type CachedAudience=ProjectionValue;
const audienceResources=new ProjectionResources();
const maxCachedBody=1024*1024;
export interface AudienceProjectionCache {
 match(request:Request):Promise<Response|undefined>;
 put(request:Request,response:Response):Promise<unknown>;
}
function sharedProjectionCache():AudienceProjectionCache|null{
 try{return (globalThis.caches as CacheStorage&{default?:AudienceProjectionCache})?.default??null;}catch{return null;}
}
function matchesGate(result:AudienceResults,gate:AudienceGate){
 return result?.schemaVersion===1&&result.generation===gate.generation&&result.revision===gate.revision&&result.accessVersion===gate.accessVersion&&result.round?.key===gate.roundKey&&result.audience===gate.audience;
}
async function storedProjection(cache:AudienceProjectionCache,request:Request,gate:AudienceGate):Promise<CachedAudience|null>{
 try{
  const response=await cache.match(request);
  if(!response||response.status!==200||response.headers.get('ETag')!==gate.etag||response.headers.get('Content-Type')!=='application/json')return null;
  if(Number(response.headers.get('Content-Length'))>maxCachedBody){await response.body?.cancel();return null;}
  const reader=response.body?.getReader();if(!reader)return null;
  const chunks:Uint8Array[]=[];let size=0;
  try{
   while(true){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxCachedBody){await reader.cancel();return null;}chunks.push(value);}
  }finally{reader.releaseLock();}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  const body=new TextDecoder().decode(bytes);
  if(!matchesGate(JSON.parse(body) as AudienceResults,gate))return null;
  return {body,bytes:bytes.byteLength,source:'edge-hit'};
 }catch{return null;}
}
export type AudienceResponse={status:200;body:string;etag:string;accessTag:string;projection:'hit'|'edge-hit'|'built'|'shared'}|{status:304;body:null;etag:string;accessTag:string;projection:'unchanged'};
type Preparing={status:202;body:null;accessTag:string;projection:'preparing'};
type AudienceOptions={sharedCache?:AudienceProjectionCache|null;resources?:ProjectionResources;signal?:AbortSignal;accessTag?:string};
/** Exact validators are scoped to the selected representation. A waiting caller
 * reauthorizes after a shared build, so revoke/restore races cannot reuse it. */
export function readAudienceResponse(env:Env,selector:AudienceSelector,user?:User|null,ifNoneMatch?:string,options?:AudienceOptions&{respondAsync?:false}):Promise<AudienceResponse>;
export function readAudienceResponse(env:Env,selector:AudienceSelector,user:User|null|undefined,ifNoneMatch:string|undefined,options:AudienceOptions&{respondAsync:boolean}):Promise<AudienceResponse|Preparing>;
export async function readAudienceResponse(env:Env,selector:AudienceSelector,user?:User|null,ifNoneMatch?:string,options:AudienceOptions&{respondAsync?:boolean}={}):Promise<AudienceResponse|Preparing>{
 const resources=options.resources??audienceResources;
 let latestAccessTag:string|undefined;
 // When a build was overtaken, the final access check already read the
 // replacement revision. Only the synchronous cleanup below separates
 // that read from the next attempt. Nothing is shared between requests.
 let nextGate:AudienceGate|undefined;
 const busy=(reason:ProjectionPressureReason)=>new ProjectionBusy(reason,latestAccessTag,!latestAccessTag||options.accessTag!==latestAccessTag);
 for(let attempt=0;attempt<3;attempt++){
  options.signal?.throwIfAborted();
  const gate:AudienceGate=nextGate??await audienceGate(env,selector,user);
  nextGate=undefined;
  latestAccessTag=gate.accessTag;
  if(ifNoneMatch===gate.etag)return {status:304,body:null,etag:gate.etag,accessTag:gate.accessTag,projection:'unchanged'};
  // The HMAC validator includes build, secret, site, generation, revision and
  // audience scope. Rotation never resets this database's resource allowance.
  const key=gate.etag,cached=resources.get(env.DB,key);
  if(cached)return {status:200,body:cached.body,etag:gate.etag,accessTag:gate.accessTag,projection:'hit'};
  // A returning viewer may wait on its own device if this exact projection
  // is in progress or a newer update overtook the last build. Check the
  // current access policy first. Cold requests keep ordinary admission.
  if(options.respondAsync&&selector.token&&ifNoneMatch&&/^"[a-f0-9]{64}"$/.test(ifNoneMatch)
   &&options.accessTag===gate.accessTag&&(attempt>0||resources.building(env.DB,key))){
   return {status:202,body:null,accessTag:gate.accessTag,projection:'preparing'};
  }
  const admission=resources.acquire(env.DB,key);
  if(admission.kind==='busy')throw busy(admission.reason);
  let value:CachedAudience|null=null;
  if(admission.kind==='wait'){
   try{
    // Each timer belongs to this request. No other request's I/O promise is
    // awaited. Finished bodies are only held in the charged ready-value LRU.
    const until=Date.now()+2000;
    while(!admission.done()&&Date.now()<until){
     options.signal?.throwIfAborted();
     if(resources.get(env.DB,key))break;
     await new Promise<void>(resolve=>setTimeout(resolve,20));
    }
    options.signal?.throwIfAborted();
    const current=await audienceGate(env,selector,user);
    latestAccessTag=current.accessTag;
    if(current.key!==gate.key){nextGate=current;continue;}
    // Do not hold a body across the fresh authorization I/O: it could be
    // evicted while that read is pending. Reacquire only after the gate.
    value=resources.get(env.DB,key)??null;
    if(!value)throw busy(admission.done()?'build-unavailable':'wait-timeout');
    return {status:200,body:value.body,etag:current.etag,accessTag:current.accessTag,projection:'shared'};
   }finally{admission.release();}
  }
  try{
   const track=resources===audienceResources&&!user&&!!selector.token;
   if(track){
    const latest=currentLiveField(env,gate);
    if(latest&&matchesGate(latest,gate)){
     const body=JSON.stringify(latest);
     admission.publish({body,bytes:new TextEncoder().encode(body).byteLength,source:'built'});
     return {status:200,body,etag:gate.etag,accessTag:gate.accessTag,projection:'built'};
    }
   }
   // Cache API shares immutable representations within a PoP, not globally.
   // Participant ownership remains private to the per-user isolate cache.
   const sharedCache=gate.audience==='participant'?null:options.sharedCache===undefined?sharedProjectionCache():options.sharedCache;
   const request=new Request(`https://opennock-audience.invalid/v2/${gate.etag.slice(1,-1)}`);
   value=sharedCache?await storedProjection(sharedCache,request,gate):null;
   options.signal?.throwIfAborted();
   if(!value){
    let result:AudienceResults;
    try{result=await buildAudienceResults(env,selector,user,gate,track);}catch(error){if(error instanceof AudienceChanged)continue;throw error;}
    if(matchesGate(result,gate)){
     const body=JSON.stringify(result);value={body,bytes:new TextEncoder().encode(body).byteLength,source:'built'};
     if(value.bytes<=maxCachedBody)admission.publish(value);
     // Publish the immutable value before the optional edge write; ready hits
     // can proceed while the write settles. Its builder permit stays held.
     if(sharedCache&&value.bytes<=maxCachedBody)try{await sharedCache.put(request,new Response(body,{headers:{'Content-Type':'application/json','Cache-Control':'public, max-age=120','ETag':gate.etag}}));}catch{/* Cache availability never changes authority. */}
    }
   }else admission.publish(value);
   options.signal?.throwIfAborted();
   const current=await audienceGate(env,selector,user);
   latestAccessTag=current.accessTag;
   if(!value||current.key!==gate.key){nextGate=current;continue;}
   return {status:200,body:value.body,etag:current.etag,accessTag:current.accessTag,projection:value.source};
  }finally{
   // Cache API/D1 work is not cancellable with Promise.race. Never release a
   // permit early while it still runs, even if the initiating client leaves.
   admission.finish();
  }
 }
 throw busy('build-unavailable');
}

async function adminEvent(env:Env,user:User,eventId:string){
 if(!hasRole(user,'admin'))deny('Administrator access is required.',403);
 // This read also rechecks current membership/session for retries and replay.
 const current=await audienceSnapshot(env,{eventId},user),state=await site(env.DB),event=await get<Event>(env.DB,state.generation,'events',eventId);
 if(!event||state.generation!==current.state.generation||state.revision!==current.state.revision||event.version!==current.eventVersion)deny('Event access changed. Refresh before continuing.',409);
 return {state,event};
}
async function changeAudience(env:Env,user:User,eventId:string,input:unknown,kind:'settings'|'link'){
 const value=kind==='settings'?parse(audienceUpdateSchema,input):parse(audienceLinkSchema,input),{state,event}=await adminEvent(env,user,eventId);
 const requestHash=await hash(JSON.stringify([state.generation,user.id,eventId,kind,value]));
 const prior=await env.DB.prepare(`SELECT body FROM journal WHERE generation=? AND collection='events' AND entity_id=? AND json_extract(body,'$.audienceCommand.id')=? ORDER BY seq DESC LIMIT 1`).bind(state.generation,eventId,value.commandId).first<{body:string}>();
 if(prior){const marker=(JSON.parse(prior.body) as Event).audienceCommand;if(marker?.actorId!==user.id||marker.requestHash!==requestHash)deny('This audience command was already used with different content.',409);return {event:versioned(event),replayed:true,commandId:value.commandId};}
 if(event.version!==value.expectedVersion)deny('Audience settings changed. Refresh before saving.',409);
 const before=event.body,settings=audienceSettings(before),auditSettings=(value:Event)=>({settings:audienceSettings(value),participantLive:value.participantLive,spectatorLive:value.spectatorLive,venueLive:value.venueLive,spectatorIdentity:value.spectatorIdentity,venueIdentity:value.venueIdentity}),next:Event={...before,audience:{...settings},audienceCommand:{id:value.commandId,actorId:user.id,requestHash}};
 if('settings' in value){
  Object.assign(next,{participantLive:value.participantLive,spectatorLive:value.spectatorLive,venueLive:value.venueLive,spectatorIdentity:value.spectatorIdentity,venueIdentity:value.venueIdentity,audience:value.settings});
  if(value.settings.spectatorSharing&&(!settings.spectatorSharing||!next.publicToken))next.publicToken=id();
  if(value.settings.venueSharing&&(!settings.venueSharing||!next.venueToken))next.venueToken=id();
 }else{
  const sharing=value.audience==='spectator'?'spectatorSharing':'venueSharing',token=value.audience==='spectator'?'publicToken':'venueToken';
  next.audience![sharing]=value.action==='replace';if(value.action==='replace')next[token]=id();
 }
 if(!await commit(env.DB,state,user,[{collection:'events',id:eventId,before:event,body:next}],{kind:`audience-${kind}-changed`,entryId:undefined,reason:value.reason,before:{eventId,...auditSettings(before)},after:{eventId,...auditSettings(next),commandId:value.commandId}},[],undefined,state.revision)){
  // A committed retry may have won while this request was waiting; authenticate again.
  const raced=await adminEvent(env,user,eventId),marker=raced.event.body.audienceCommand;
  if(marker?.id===value.commandId&&marker.actorId===user.id&&marker.requestHash===requestHash)return {event:versioned(raced.event),replayed:true,commandId:value.commandId};
  deny('The event or permission changed. Refresh before saving.',409);
 }
 return {event:{...next,_version:event.version+1},replayed:false,commandId:value.commandId};
}
export const updateAudienceSettings=(env:Env,user:User,eventId:string,input:unknown)=>changeAudience(env,user,eventId,input,'settings');
export const changeAudienceLink=(env:Env,user:User,eventId:string,input:unknown)=>changeAudience(env,user,eventId,input,'link');

// A public link has its own current D1 access check on every poll. Without a
// session header there is no account to resolve. Keep any supplied identity
// on the full session path, including keepers subject to blind scoring.
function publicViewer(env:Env,request:Request){
 const headers=request.headers;
 if(headers.has('Cookie')||headers.has('Authorization')||headers.has('X-OpenNock-User'))return currentUser(env,request);
 authenticationSettings(env,request);
 return null;
}
export function publicAudienceRoutes(app:Hono<AppEnv>){
 app.get('/api/public/:token',async c=>{
  const audience=c.req.query('audience');if(audience&&audience!=='spectator'&&audience!=='venue')deny('Unknown audience.');
  const result=await readAudienceResponse(c.env,{token:c.req.param('token'),audience:audience as 'spectator'|'venue'|undefined,round:c.req.query('round')},c.get('user')??await publicViewer(c.env,c.req.raw),c.req.header('If-None-Match'),{
   signal:c.req.raw.signal,accessTag:c.req.header('X-OpenNock-Audience-Access'),respondAsync:c.req.header('Prefer')==='respond-async'
  });
  c.header('X-OpenNock-Audience-Access',result.accessTag);c.header('Vary','Cookie, X-OpenNock-User, Prefer');c.header('X-OpenNock-Projection',result.projection);
  if(result.status===202){
   c.header('Preference-Applied','respond-async');
   return c.body(null,202);
  }
  c.header('ETag',result.etag);
  if(result.status===304)return c.body(null,304);
  c.header('Content-Type','application/json');return c.body(result.body,200);
 });
}
export function audienceRoutes(app:Hono<AppEnv>){
 app.get('/api/events/:id/results',async c=>{
  const result=await readAudienceResponse(c.env,{eventId:c.req.param('id'),round:c.req.query('round')},c.get('user'),c.req.header('If-None-Match'),{signal:c.req.raw.signal,accessTag:c.req.header('X-OpenNock-Audience-Access')});
  c.header('ETag',result.etag);c.header('X-OpenNock-Audience-Access',result.accessTag);c.header('Vary','Cookie, X-OpenNock-User');c.header('X-OpenNock-Projection',result.projection);
  if(result.status===304)return c.body(null,304);
  c.header('Content-Type','application/json');return c.body(result.body,200);
 });
 app.post('/api/events/:id/audiences',settledSave(async c=>c.json(await updateAudienceSettings(c.env,c.get('user'),c.req.param('id')!,await readJson(c.req.raw,10000)))));
 app.post('/api/events/:id/audience-link',settledSave(async c=>c.json(await changeAudienceLink(c.env,c.get('user'),c.req.param('id')!,await readJson(c.req.raw,5000)))));
}
