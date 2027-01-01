import {HTTPException} from 'hono/http-exception';
import {sameCardArea} from '../domain/card-parts';
import type {Bootstrap,Evidence} from '../domain/types';
import {onlyArrowsSince,siteValues,type Site} from './db';

/** A byte-identical upload cannot turn a combined sheet into a private card.
 * A hash maps to the only entry known to be on it, or null for a restricted
 * original. This is a veto, never evidence of someone's right to a file. */
export type PaperSources = ReadonlyMap<string,string|null>;

// A request may copy its bootstrap object (e.g. to narrow the grants). Keep
// the index on the server, separate from both the response and stored records.
const bySnapshot=new WeakMap<readonly Evidence[],PaperSources>();
const rebound=new WeakMap<PaperSources,Set<string>>();
export function reassignedOriginal(file:Evidence,files:readonly Evidence[]){
 const index=bySnapshot.get(files);
 return !!index&&!!rebound.get(index)?.has(file.id);
}
const byRecord=new WeakMap<Evidence,PaperSources>();
const paused=new WeakMap<PaperSources,SharingPauses>();
// Only this authenticated reader can use an admin exception. A round-scoped
// projection may omit a keeper's assignment on another copy of the same scan.
const keeperVeto=new WeakMap<PaperSources,{readerId:string;graph:SharingPauses}>();

/** Original bytes protect their crops and every card using them. All private
 * parts of that card follow it, without blocking independent originals used
 * for other pages. Follow byte aliases transitively, including withdrawn crops. */
export class SharingPauses {
  private readonly links=new Map<string,Set<string>>();
  readonly blocked=new Set<string>();
  pause(hash:string){
    const stack=[hash];
    while(stack.length){
      const current=stack.pop()!;
      if(this.blocked.has(current))continue;
      this.blocked.add(current);
      for(const next of this.links.get(current)??[])stack.push(next);
    }
  }
  link(parent:string,child:string){
    const children=this.links.get(parent)??new Set<string>();
    children.add(child);this.links.set(parent,children);
    if(this.blocked.has(parent))this.pause(child);
  }
  keeperFiles(hashes:Iterable<string>){
    // A keeper is blind to the entire paused family, but a separate
    // original for the same archer remains independently reviewable.
    const veto=new SharingPauses();
    for(const hash of hashes)if(this.blocked.has(hash))veto.pause(hash);
    if(veto.blocked.size)for(const [parent,children] of this.links)if(this.blocked.has(parent))
      for(const child of children){veto.link(parent,child);veto.link(child,parent);}
    return veto;
  }
  card(id:string){return this.blocked.has('card:'+id);}
  file(file:Evidence){
    return !!file.pauseSharing||this.blocked.has(file.hash)||
      !!file.extract&&this.blocked.has(file.extract.originalHash)||!!file.cardPart&&this.card(file.cardPart.cardId);
  }
  remember(file:Evidence){
    if(file.pauseSharing)this.pause(file.hash);
    if(file.extract)this.link(file.extract.originalHash,file.hash);
    if(file.cardPart){
      if(file.extract)this.link(file.extract.originalHash,'card:'+file.cardPart.cardId);
      this.link('card:'+file.cardPart.cardId,file.hash);
    }
  }
}
export function sharingPaused(item:Evidence,files:readonly Evidence[]|undefined){
  if(item.pauseSharing)return true;
  const index=files&&bySnapshot.get(files)||byRecord.get(item);
  if(index)return paused.get(index)?.file(item)??false;
  if(!files?.some(file=>file.pauseSharing))return false;
  const graph=new SharingPauses();
  for(const file of files)graph.remember(file);
  return graph.file(item);
}
function pausedFor(index:PaperSources,adminId?:string){
  const veto=keeperVeto.get(index);
  return adminId&&adminId===veto?.readerId?veto.graph:paused.get(index);
}
export function cardSharingPaused(index:PaperSources,cardId:string,adminId?:string){
  return pausedFor(index,adminId)?.card(cardId)??false;
}
export function fileSharingPaused(index:PaperSources,file:Evidence,adminId?:string){
  const veto=keeperVeto.get(index);
  if(adminId&&adminId===veto?.readerId)return veto.graph.blocked.has(file.hash);
  return !!file.pauseSharing||!!paused.get(index)?.file(file);
}
export function pausedForAdmin(file:Evidence,files:readonly Evidence[]|undefined,adminId:string){
  const index=files&&bySnapshot.get(files)||byRecord.get(file);
  return index?fileSharingPaused(index,file,adminId):sharingPaused(file,files);
}

/** Load only dependency keys in the exceptional case that a file is paused.
 * Include historical captures and other rounds: a new file ID or upload in
 * another event must never bypass a pause. */
async function readPauses(db:D1Database,state:Pick<Site,'generation'|'revision'>,index:PaperSources,readerId?:string,proposed?:string,arrows=false){
  // D1 permits at most five branches in a compound SELECT. A private part
  // can have both a source hash and a card, so expand its two parents here.
  const result=await db.prepare(`WITH files AS MATERIALIZED (
    SELECT json_extract(body,'$.hash') AS hash,json_extract(body,'$.extract.originalHash') AS source,
      json_extract(body,'$.cardPart.cardId') AS card,json_type(body,'$.pauseSharing') IS NOT NULL AS paused,
      event_id,COALESCE(json_extract(body,'$.roundId'),event_id) AS round_id
    FROM aggregates WHERE generation=? AND collection='evidence' AND deleted=0
  ), scoring AS MATERIALIZED (
    SELECT DISTINCT event_id,COALESCE(json_extract(body,'$.roundId'),event_id) AS round_id FROM aggregates
    WHERE generation=? AND collection='grants' AND deleted=0 AND (? IN (json_extract(body,'$.userId'),json_extract(body,'$.keeperId'))
       OR json_extract(body,'$.keeperId')=(SELECT person_id FROM archer_profiles WHERE generation=aggregates.generation AND user_id=?))
      AND NOT COALESCE(json_extract(body,'$.revoked'),0) AND julianday(json_extract(body,'$.expiresAt'))>julianday(?)
      AND (json_type(body,'$.actions') IS NULL OR EXISTS(SELECT 1 FROM json_each(body,'$.actions') WHERE value='score'))
  ), links AS (
    SELECT NULL AS parent,hash AS child FROM files WHERE paused OR hash=?
    UNION ALL SELECT 'keeper',hash FROM files JOIN scoring USING(event_id,round_id)
    UNION ALL SELECT p.value,hash FROM files JOIN json_each(json_array(source,'card:'||card)) p WHERE p.value IS NOT NULL
    UNION ALL SELECT json_extract(p.value,'$.originalHash'),'card:'||json_extract(c.body,'$.cardId')
      FROM aggregates c JOIN json_each(c.body,'$.parts') p WHERE c.generation=? AND c.collection='paperCaptures' AND c.deleted=0
    UNION ALL SELECT 'card:'||json_extract(body,'$.duplicateOf.cardId'),'card:'||id FROM aggregates
      WHERE generation=? AND collection='paperCards' AND deleted=0 AND json_extract(body,'$.duplicateOf.cardId') IS NOT NULL
  )
  SELECT l.parent,l.child FROM site s JOIN links l ON 1 WHERE s.id=1 AND s.generation=? AND ${onlyArrowsSince}`)
    .bind(state.generation,state.generation,readerId??null,readerId??null,new Date().toISOString(),proposed??null,state.generation,state.generation,
      state.generation,...siteValues(state.revision,arrows)).all<{parent:string|null;child:string}>();
  const graph=new SharingPauses();
  for(const {parent,child} of result.results)if(parent===null)graph.pause(child);else if(parent!=='keeper')graph.link(parent,child);
  if('success'in result&&!result.success||!graph.blocked.size)throw new HTTPException(409,{message:'Something changed in this club. Refresh and try again.'});
  if(readerId)keeperVeto.set(index,{readerId,graph:graph.keeperFiles(result.results.filter(row=>row.parent==='keeper').map(row=>row.child))});
  return graph;
}

/** The writer must be able to inspect the entire affected record after the
 * change. Otherwise the write could commit and its own receipt be withheld. */
export async function canPauseSharing(db:D1Database,state:Pick<Site,'generation'|'revision'>,file:Evidence,readerId:string){
  const index=new Map<string,string|null>();
  const graph=await readPauses(db,state,index,readerId,file.hash);
  return graph.blocked.has(file.hash)&&!fileSharingPaused(index,file,readerId);
}

// A prior release is permanent history. Only a new, separately approved crop
// of the same area can supersede its recipient. Whole-file aliases stay private.
const reissued=new WeakMap<PaperSources,PaperSources>();
export function replacesWithdrawnCopy(item:Evidence,old:Evidence){
  return !!item.extract&&!!old.extract&&!!old.withdrawal&&item.id!==old.id&&
    !item.withdrawal&&item.extract.originalVersion>old.withdrawal.originalVersion&&
    item.slot===old.slot&&sameCardArea(old.extract,item.extract);
}
export function restrictedOriginal(item:Evidence,files:readonly Evidence[]|undefined){
  if(item.withdrawal||sharingPaused(item,files))return true;
  const index=files&&bySnapshot.get(files);
  const corrected=index&&reissued.get(index);
  if(corrected?.has(item.hash)){
    const subject=corrected.get(item.hash);
    const old=files!.filter(file=>file.hash===item.hash&&file.withdrawal);
    return !subject||item.entryId!==subject||!old.length||!old.every(file=>replacesWithdrawnCopy(item,file));
  }
  // Also handle a directly assembled, in-memory projection. Server reads
  // additionally load the retained bindings and superseded captures below.
  if(files&&!index){
    const subjects=new Set<string>();
    for(const file of files){
      if(file.extract?.originalHash===item.hash)return true;
      if(file.kind!=='scorecard'||file.hash!==item.hash)continue;
      if(file.withdrawal){
        if(!replacesWithdrawnCopy(item,file))return true;
        continue;
      }
      if(file.entryId)subjects.add(file.entryId);
      for(const page of file.pages)if(page.entryId)subjects.add(page.entryId);
    }
    return subjects.size>1||subjects.size===1&&!!item.entryId&&!subjects.has(item.entryId);
  }
  const scope=index?.get(item.hash);
  if(scope===undefined)return false;
  if(scope===null)return true;
  return !!item.entryId&&item.entryId!==scope||item.pages.some(page=>!!page.entryId&&page.entryId!==scope);
}

/** Use the same decision for upload/review, live inspection and paper-card
 * discovery. Read only hashes and binding keys, never paper images, marks,
 * notes, names or capture rectangles. The journal probes are confined to
 * edited evidence and logical cards, never score history. A restore carries
 * these same immutable relationships into the new generation. */
export async function paperSources(db:D1Database,state:Pick<Site,'generation'|'revision'>,selection?:{eventId:string;roundId:string},readerId?:string,arrows=false):Promise<PaperSources>{
  const result=await db.prepare(`WITH
  versions AS NOT MATERIALIZED (
    SELECT collection,id,entry_id,body,1 AS current FROM aggregates
    WHERE generation=? AND collection IN ('evidence','paperCards') AND deleted=0
    UNION ALL
    SELECT a.collection,a.id,json_extract(j.body,'$.entryId'),j.body,0
    FROM aggregates a CROSS JOIN journal j ON j.generation=a.generation AND j.collection=a.collection AND j.entity_id=a.id
    WHERE a.generation=? AND a.collection IN ('evidence','paperCards') AND a.version>1 AND j.version<a.version AND j.deleted=0
  ), retired AS MATERIALIZED (
    SELECT id FROM versions WHERE current=1 AND collection='evidence'
     AND json_type(body,'$.withdrawal')='object'
  ), bindings AS MATERIALIZED (
    SELECT collection,id,current,entry_id,id IN (SELECT id FROM retired) AS withdrawn,json_extract(body,'$.hash') AS hash,
           json_extract(body,'$.extract.originalHash') AS source,
           (SELECT json_group_array(DISTINCT json_extract(p.value,'$.entryId'))
              FROM json_each(body,'$.pages') p WHERE json_type(p.value,'$.entryId')='text') AS page_subjects
    FROM versions WHERE collection='paperCards' OR json_extract(body,'$.kind')='scorecard'
  ), cards AS (
    SELECT id,CASE WHEN COUNT(DISTINCT entry_id)=1 AND MAX(current AND entry_id IS NOT NULL)
                   THEN MAX(entry_id) END AS subject
    FROM bindings WHERE collection='paperCards' GROUP BY id
  ), claims(hash,entry_id,restricted,withdrawn) AS (
    SELECT hash,entry_id,0,withdrawn FROM bindings WHERE collection='evidence'
    UNION ALL SELECT hash,p.value,0,withdrawn FROM bindings JOIN json_each(page_subjects) p
    UNION ALL SELECT source,NULL,1,0 FROM bindings WHERE source IS NOT NULL
    UNION ALL
    SELECT json_extract(p.value,'$.originalHash'),cards.subject,cards.subject IS NULL,0
    FROM aggregates c JOIN json_each(c.body,'$.parts') p
    LEFT JOIN cards ON cards.id=json_extract(c.body,'$.cardId')
    WHERE c.generation=? AND c.collection='paperCaptures' AND c.deleted=0
  ), access AS (
    SELECT hash,MAX(withdrawn) AS retired,
      CASE WHEN MAX(restricted)=0 AND COUNT(DISTINCT CASE WHEN NOT withdrawn THEN entry_id END)=1
        THEN MAX(CASE WHEN NOT withdrawn THEN entry_id END) END AS subject
    FROM claims WHERE (entry_id IS NOT NULL OR restricted=1)
    ${selection?`AND hash IN (SELECT json_extract(body,'$.hash') FROM aggregates WHERE generation=? AND collection='evidence'
      AND event_id=? AND deleted=0 AND COALESCE(json_extract(body,'$.roundId'),event_id)=?)`:''}
    GROUP BY hash
  ), checked AS MATERIALIZED (
    SELECT s.generation,${onlyArrowsSince} AS current FROM site s WHERE s.id=1
  )
  SELECT s.generation,s.current,a.hash,a.subject,a.retired,
    EXISTS(SELECT 1 FROM versions WHERE collection='evidence' AND current=1 AND json_type(body,'$.pauseSharing') IS NOT NULL) AS paused
    FROM checked s LEFT JOIN access a ON 1`)
    .bind(state.generation,state.generation,state.generation,...(selection?[state.generation,selection.eventId,selection.roundId]:[]),...siteValues(state.revision,arrows))
    .all<{generation:number;current:number;hash:string|null;subject:string|null;retired:number|null;paused:number}>();
  const first=result.results[0];
  if('success' in result&&!result.success||!first||first.generation!==state.generation||!first.current)
    throw new HTTPException(409,{message:'Something changed in this club. Refresh and try again.'});
  const index=new Map<string,string|null>(),corrected=new Map<string,string|null>();
  for(const row of result.results)if(row.hash){
    index.set(row.hash,row.retired?null:row.subject);
    if(row.retired)corrected.set(row.hash,row.subject);
  }
  if(corrected.size)reissued.set(index,corrected);
  if(first.paused){
    const graph=await readPauses(db,state,index,readerId,undefined,arrows);
    paused.set(index,graph);
    for(const key of graph.blocked)if(!key.startsWith('card:'))index.set(key,null);
  }
  return index;
}

export async function protectOriginals(db:D1Database,state:Pick<Site,'generation'|'revision'>,files:readonly Evidence[],selection?:{eventId:string;roundId:string},readerId?:string,arrows=false){
  if(!files.length)return;
  const index=selection||files.some(item=>item.kind==='scorecard')?await paperSources(db,state,selection,readerId,arrows):new Map();
  bySnapshot.set(files,index);
  // A filtered round can retain an alias while omitting the paused original.
  if(paused.has(index))for(const file of files)byRecord.set(file,index);
}

/** Only a restricted whole scan can have moved. Read the organizer's compact
 * receipt using the current destination entry. Do not scan the score journal
 * on each refresh. This also covers devices that missed a retirement and
 * returned after a new card was already scored under the original key. */
export async function projectPaperMoves(db:D1Database,data:Bootstrap,arrows=false){
 const index=bySnapshot.get(data.evidence);
 if(!index||!data.evidence.some(file=>file.kind==='scorecard'&&!file.extract&&file.entryId&&
   ((file as Evidence&{_version?:number})._version??0)>1&&restrictedOriginal(file,data.evidence)))return;
 const result=await db.prepare(`WITH moves AS (
    SELECT f.id AS file,json_extract(a.after_json,'$.request.id') AS operation,
      json_extract(r.value,'$.id') AS score,json_extract(r.value,'$.revision')+1 AS revision
    FROM aggregates f JOIN audit a ON a.generation=f.generation AND a.entry_id=f.entry_id
      AND a.kind='paper-reassignment' AND json_extract(a.after_json,'$.request.evidenceId')=f.id
    JOIN json_each(a.before_json,'$.scores') r
    WHERE f.generation=? AND f.collection='evidence' AND f.deleted=0 AND f.version>1
   )
   SELECT m.* FROM (SELECT 1 FROM site s WHERE s.id=1 AND s.generation=? AND ${onlyArrowsSince}) LEFT JOIN moves m ON 1`)
   .bind(data.generation,data.generation,...siteValues(data.revision,arrows))
   .all<{file:string|null;operation:string;score:string;revision:number}>();
 if('success' in result&&!result.success||!result.results.length)
  throw new HTTPException(409,{message:'Something changed in this club. Refresh and try again.'});
 if(!result.results[0]?.file)return;
 const files=new Set<string>(),last=new Map<string,{revision:number;operation:string}>();
 for(const row of result.results){
  if(row.file)files.add(row.file);
  if((last.get(row.score)?.revision??0)<row.revision)last.set(row.score,row);
 }
 rebound.set(index,files);
 for(const score of data.scores){
  const marker=last.get(score.id);
  if(!marker||score.source!=='paper'||score.revision<=marker.revision)continue;
  const {id,eventId,roundId,entryId,keeperId,slot,end}=score;
  (data.retiredScores??=[]).push({id,eventId,...(roundId?{roundId}:{}),entryId,keeperId,slot,end,
   revision:marker.revision,lastOperationId:marker.operation});
 }
}
