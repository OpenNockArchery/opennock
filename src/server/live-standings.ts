import {createHmac} from 'node:crypto';
import type {AudienceArrows,AudienceResultRow,AudienceResults} from '../domain/audiences';
import {audienceEntryStatus,showsArrows} from '../domain/audiences';
import {publicStandingsWithDetails,type PublicStandingDetails} from '../domain/public-results';
import {rankStandingRows,type RankInput} from '../domain/scoring';
import {roundPolicy} from '../domain/rounds';
import {roundIdOf,type Entry,type ScoreEnd,type Round} from '../domain/types';
import type {Env,Site} from './db';
import type {EditInputs} from './digital-edits';
import {ProjectionResources} from './projection-resources';

type Scope={state:Pick<Site,'site_id'|'generation'>;event:{id:string}};
type Policy=Scope&{selected:Round;audience:AudienceResults['audience'];accessTag:string;revision:number};
type Field=ReturnType<typeof publicStandingsWithDetails>;

// Use the same opaque keys as a complete read. Never retain a secret or capability.
export function opaqueKey(env:Env,scope:Scope,kind:string,value:string){
 return createHmac('sha256',env.BETTER_AUTH_SECRET)
  .update(JSON.stringify([scope.state.site_id,scope.state.generation,scope.event.id,kind,value])).digest('hex');
}
export function publicLiveRow(row:Field['rows'][number],details:PublicStandingDetails|undefined,declared:Entry|undefined,
 recorded:boolean,expectedEnds:number,names:boolean,key:string,divisionKey:string,myEntry:boolean,arrows:AudienceArrows|null):AudienceResultRow{
 const hasValues=row.status!=='unscored'&&row.total!==null;
 const last=hasValues?details:undefined;
 const bow=row.entry.bow||(row.status==='unscored'&&!recorded?declared?.bow??'':'');
 return {key,archerNumber:row.entry.archerNumber,identity:names?row.entry.name:`Archer ${row.entry.archerNumber}`,bow,divisionKey,
  divisionPath:row.entry.division?row.entry.division.split(' / '):[],total:hasValues?row.total:null,rank:row.rank,gap:row.gap,
  tied:row.tied,completeEnds:row.completeEnds,expectedEnds,status:row.status,participationStatus:row.entry.status,
  classificationStatus:row.classificationStatus??'legacy',lastRecordedEnd:last?.lastRecordedEnd??null,
  lastEndStatus:last?.lastEndStatus??null,myEntry,...(last?.provisional?{provisional:true as const}:{}),
  ...(last&&arrows?{lastArrows:arrows}:{})};
}

// Only anonymous, already filtered output and display order are reusable. Keep
// the timestamp per visible entry to handle edits hiding the newest receipt.
// This is a short-lived optimization. A dropped, reordered or unrelated commit
// breaks the sequence and forces the ordinary full read. No polling or scoring
// request waits for another request, and this buffer grants no access.
type Slot={row:AudienceResultRow;last:string|null;order:number};
type Board={accessTag:string;header:Omit<AudienceResults,'rows'>;slots:Slot[]};
const fields=new ProjectionResources({entries:8,workspaceEntries:2,bytes:4*1024*1024,
 workspaceBytes:1024*1024,valueBytes:512*1024});
const life=120_000;
const keyFor=(env:Env,scope:Scope,round:string,audience:string)=>
 opaqueKey(env,scope,'live-standings',JSON.stringify([env.BUILD_ID??'local',round,audience]));
const load=(db:D1Database,key:string)=>{
 const saved=fields.get(db,key);
 if(!saved?.expiresAt||saved.expiresAt<=Date.now()||saved.revision===undefined)return;
 return saved;
};
function store(db:D1Database,key:string,board:Board,expiresAt:number){
 const header=board.header;
 const body=JSON.stringify(board);
 if(body.length+key.length>256*1024)return;
 const writer=fields.acquire(db,key);
 if(writer.kind==='build')writer.finish({source:'built',bytes:new TextEncoder().encode(body).byteLength,body,expiresAt,revision:header.revision});
 else if(writer.kind==='wait')writer.release();
}

export function rememberLiveField(env:Env,gate:Policy,result:AudienceResults,field:Field){
 if(result.audience==='participant'||result.mode!=='live'||!result.rows.length||result.rows.length>500||
    gate.selected.classificationPolicy||result.revision!==gate.revision)return;
 const key=keyFor(env,gate,gate.selected.id,gate.audience);
 const existing=load(env.DB,key);
 if(existing?.revision!==undefined&&existing.revision>result.revision)return;
 const {rows,...header}=result;
 // Preserve the final tie-breaker without keeping the private entry IDs.
 const ids=field.rows.map(r=>r.entryId).sort((a,b)=>a.localeCompare(b));
 if(ids.some((id,i)=>i&&id.localeCompare(ids[i-1])===0))return;
 const order=new Map(ids.map((key,i)=>[key,i]));
 const slots=rows.map((row,i)=>{
  const id=field.rows[i].entryId;
  return {row,order:order.get(id)!,last:row.total===null?null:field.details.get(id)?.lastReceivedAt??null};
 });
 store(env.DB,key,{accessTag:gate.accessTag,header,slots},Date.now()+life);
}

// The normal access gate has already checked the current link and workspace.
// Only the exact, newly committed revision can satisfy a new read. Metadata
// changed by a non-score write can never be inferred from a previous board.
export function currentLiveField(env:Env,gate:Policy){
 const key=keyFor(env,gate,gate.selected.id,gate.audience);
 const saved=load(env.DB,key);
 if(!saved||saved.revision!==gate.revision)return;
 const {accessTag,header,slots}=JSON.parse(saved.body) as Board;
 if(accessTag!==gate.accessTag||header.generation!==gate.state.generation||header.audience!==gate.audience||header.revision!==gate.revision)return;
 // Extend only after a fresh access check for this exact revision.
 if(saved.expiresAt!<Date.now()+life/2)store(env.DB,key,{accessTag,header,slots},Date.now()+life);
 // Rank the whole field, including unaffected archers. An absent or suppressed
 // public total occupies an unscored position and cannot affect another rank.
 const ranked=rankStandingRows(slots.map(({row,order})=>({
  entry:{id:String(order).padStart(5,'0'),archerNumber:row.archerNumber,status:row.participationStatus as Entry['status'],
   division:row.divisionPath.join(' / ')},
  total:row.total??0,status:row.total===null?'unscored':row.status as RankInput['status'],
  divisionKey:row.divisionKey?JSON.stringify(['legacy',gate.event.id,gate.selected.id,row.divisionPath.join(' / ')]):'',contextStatus:'known' as const,classificationStatus:'legacy' as const,
  rank:null as number|null,gap:null as number|null,tied:false,row,
 })));
 const rows=ranked.map(({row,rank,gap,tied})=>({...row,rank,gap,tied}));
 const {lastReceivedAt,display,...head}=header;
 return {...head,rows,lastReceivedAt,display};
}

// The UPDATE belongs to the same atomic batch as every score, audit and
// journal row. Request only the affected entries, with a hard size and row
// budget. Oversized fields continue through the complete read path.
export function liveEditRead(env:Env,state:Site,inputs:EditInputs[]){
 const {event,stored}=inputs[0],scope={state,event};
 if(stored.body.classificationPolicy||!fields.stats(env.DB).entries)return;
 const boards=['spectator','venue'].map(audience=>keyFor(env,scope,stored.id,audience))
  .filter(key=>(load(env.DB,key)?.revision??-1)>=state.revision);
 if(!boards.length)return;
 const entries=new Map(inputs.map(input=>[input.entry.id,input]));
 if(entries.size>12)return;
 // Select by entry, then check the event. Putting the event in WHERE can
 // make SQLite scan the whole tournament once per modified archer. Any
 // mismatch or oversized body invalidates the small read via count(body).
 const sql=` RETURNING revision,(
  SELECT CASE WHEN count(*)<=160 AND count(body)=count(*) AND sum(length(CAST(body AS BLOB)))<=384000
    THEN json_group_array(body) END FROM (
   SELECT CASE WHEN s.event_id=? AND length(CAST(s.body AS BLOB))<=8192 THEN s.body END AS body FROM json_each(?) requested CROSS JOIN aggregates s
   WHERE s.generation=? AND s.collection='scores' AND s.entry_id=requested.value
    AND s.deleted=0 ORDER BY s.id LIMIT 161
  )
 ) AS heads`;
 return {sql,args:[event.id,JSON.stringify([...entries.keys()]),state.generation],boards,scope,entries,priorRows:2*inputs.length};
}

export function advanceLiveFields(env:Env,read:NonNullable<ReturnType<typeof liveEditRead>>,result:unknown){
 const {scope,entries,boards,priorRows}=read;
 const {revision,heads}=result as {revision:number;heads?:string};
 if(!Number.isSafeInteger(revision)||!heads)return;
 const start=revision-priorRows;
 if(!boards.some(key=>load(env.DB,key)?.revision===start))return;
 const first=entries.values().next().value!,selected=first.stored.body,preset=first.preset.body;
 const scores=(JSON.parse(heads) as string[]).map(x=>JSON.parse(x) as ScoreEnd)
  .filter(score=>score.eventId===scope.event.id&&roundIdOf(score)===selected.id);
 if(!scores.length||scores.some(score=>!entries.has(score.entryId)))return;
 const active=[...entries.values()];
 const field=publicStandingsWithDetails(active.map(input=>input.entry.body).filter(e=>audienceEntryStatus(e.status)),
  scores,preset,roundPolicy(selected),selected.id,active.flatMap(input=>input.visits));
 const recorded=new Set(scores.map(score=>score.entryId));
 for(const key of boards){
  const saved=load(env.DB,key);
  if(!saved||saved.revision!==start)continue;
  const board=JSON.parse(saved.body) as Board;
  if(board.header.revision!==start||board.header.accessVersion!==first.event.version)continue;
  const byKey=new Map(board.slots.map(slot=>[slot.row.key,slot]));
  for(const row of field.rows){
   const entryKey=opaqueKey(env,scope,'entry',row.entryId),slot=byKey.get(entryKey);
   if(!slot)return;
   const details=field.details.get(row.entryId);
   slot.row=publicLiveRow(row,details,entries.get(row.entryId)!.entry.body,recorded.has(row.entryId),
    preset.ends,board.header.identity==='names',entryKey,row.divisionKey?opaqueKey(env,scope,'division',row.divisionKey):'',false,
    showsArrows(first.event.body,board.header.audience)?field.arrows(row.entryId):null);
   slot.last=slot.row.total===null?null:details?.lastReceivedAt??null;
  }
  board.header.lastReceivedAt=board.slots.reduce<string|null>((at,s)=>s.last&&(!at||s.last>at)?s.last:at,null);
  board.header.revision=revision;
  store(env.DB,key,board,saved.expiresAt!);
 }
}
