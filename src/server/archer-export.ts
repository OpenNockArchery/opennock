import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {ARCHER_EXPORT_FORMAT,type ArcherChoices,type ArcherExport,type ArcherResult} from '../domain/archer-export';
import {audienceSettings} from '../domain/audiences';
import {archerCanRead} from '../domain/coaching';
import type {ClubMembership} from '../domain/clubs';
import {clubMembershipAt} from '../domain/clubs';
import {publicHold} from '../domain/event-hold';
import {cardFor,sumArrows,type PersonalCard,type Practice,type QuickChange} from '../domain/quick-practice';
import {roundPolicy,roundPreset,roundsForEvent} from '../domain/rounds';
import {displayStandings,entryResult,standings,validateMarks} from '../domain/scoring';
import {hasShootingOrder} from '../domain/sorted-import';
import {roundIdOf,type Bootstrap,type Entry,type Event,type Note,type Person,type Round,type User} from '../domain/types';
import {readAudienceResults} from './audiences';
import {stillAllowed} from './card-copies';
import {hash,site,type Env,type Site} from './db';
import type {AppEnv} from './index';
import {opaqueKey} from './live-standings';
import {acquireOptionalWorkSlot,admitOptionalWork} from './optional-work-admission';
import {profileOwners} from './self-scoring';
import {settledRead} from './settled-read';

type Read=(env:Env,user:User)=>Promise<Bootstrap>;
type Profile=Pick<Person,'id'|'name'|'bowTypes'>;
const changed=()=>new HTTPException(409,{message:'Something changed while your file was being made. Try again.'});
const denied=()=>new HTTPException(403,{message:'You can only download your own scores, or those of an archer linked to your account.'});
const version=(row:object)=>Number((row as {_version?:number})._version??(row as {revision?:number}).revision??1);

/** Only today’s link counts. A role, a club or a scoring task never does. */
async function linkedArchers(db:D1Database,s:Site,user:User){
 const [people,own]=await db.batch<Record<string,unknown>>([
  db.prepare(`SELECT p.id,json_extract(p.body,'$.name') AS name FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0
   AND EXISTS(SELECT 1 FROM json_each(p.body,'$.guardianIds') WHERE value=?) ORDER BY name,p.id`).bind(s.generation,user.id),
  db.prepare('SELECT person_id FROM archer_profiles WHERE generation=? AND user_id=?').bind(s.generation,user.id),
 ]);
 const linked=people.results.map(row=>({id:String(row.id),name:String(row.name)})),profile=own.results[0]?.person_id;
 return {linked,self:linked.find(person=>person.id===profile)??null};
}

/** The same record can carry the ID of a site this one was imported from. */
async function previousSites(db:D1Database,s:Site){
 const rows=await db.prepare(`SELECT json_extract(body,'$.sourceSiteId') AS id FROM journal
  WHERE generation=? AND collection='_commits' AND json_extract(body,'$.kind')='site-restored' ORDER BY seq DESC`).bind(s.generation).all<{id:unknown}>();
 return [...new Set(rows.results.map(row=>row.id))].filter((id):id is string=>typeof id==='string'&&!!id&&id!==s.site_id);
}

/** An archer sees their own club names. A guardian only sees a child’s club where the app names it. */
async function clubs(db:D1Database,s:Site,person:string,self:boolean,view:Bootstrap):Promise<ArcherExport['archer']['clubs']>{
 const rows=await db.prepare(`SELECT m.body AS membership,c.id,c.version,json_extract(c.body,'$.name') AS name FROM aggregates m
  JOIN aggregates c ON c.generation=m.generation AND c.collection='clubs' AND c.id=json_extract(m.body,'$.clubId') AND c.deleted=0 AND json_extract(c.body,'$.active')=1
  WHERE m.generation=? AND m.collection='clubMemberships' AND m.deleted=0 AND json_extract(m.body,'$.personId')=? ORDER BY name,c.id`)
  .bind(s.generation,person).all<{membership:string;id:string;version:number;name:string}>();
 const today=new Date().toISOString().slice(0,10),named=new Set(view.fieldClubs?.map(club=>club.id));
 const memberships=rows.results.map(row=>JSON.parse(row.membership) as ClubMembership);
 return rows.results.filter((row,i)=>(self||named.has(row.id))&&rows.results.findIndex(other=>other.id===row.id)===i&&
   clubMembershipAt(memberships,{clubId:row.id,personId:person},today).status==='member')
  .map(row=>({ref:{site:s.site_id,id:row.id,version:row.version},name:row.name}));
}

/** Official places come only from the results published to this person. */
async function official(env:Env,user:User,view:Bootstrap,event:Event,round:Round,entry:Entry):Promise<ArcherResult['official']>{
 if(!round.publication||!audienceSettings(event).participantPublished)return null;
 let shown;
 try{shown=await readAudienceResults(env,{eventId:event.id,round:round.id},user);}
 catch(error){
  // The app doesn’t show this person these results, so the file can’t either.
  if(error instanceof HTTPException&&[403,404].includes(error.status))return null;
  throw error;
 }
 if(shown.generation!==view.generation||shown.revision!==view.revision)throw changed();
 if(shown.mode!=='published')return null;
 const key=opaqueKey(env,{state:{site_id:view.siteId,generation:view.generation},event},'entry',entry.id);
 const row=shown.rows.find(row=>row.key===key);
 if(!row||row.total===null)return null;
 return {total:row.total,place:row.rank,tied:row.rank!==null&&row.tied,
  of:row.rank===null?null:shown.rows.filter(other=>other.rank!==null&&other.divisionKey===row.divisionKey).length,
  publishedAt:shown.round?.publishedAt??null};
}

async function results(env:Env,user:User,view:Bootstrap,entries:Entry[],keepers:ReadonlySet<string>):Promise<ArcherResult[]>{
 const found:ArcherResult[]=[],site=view.siteId;
 for(const entry of entries){
  const event=view.events.find(event=>event.id===entry.eventId);
  if(!event)continue;
  for(const round of roundsForEvent(view,event)){
   const preset=roundPreset(view,round);
   const scores=view.scores.filter(score=>score.entryId===entry.id&&score.eventId===event.id&&roundIdOf(score)===round.id);
   if(!preset||round.status==='draft'&&!scores.length)continue;
   const policy=roundPolicy(round),visits=view.laneVisits.filter(visit=>visit.entryId===entry.id);
   const classification={round,schemes:view.classificationSchemes??[],assignments:view.classificationAssignments??[]};
   const [shown]=displayStandings(standings([entry],scores,preset,policy,round.id,visits,classification),[entry],scores,visits,round.id,classification);
   // Someone who also keeps one of two records can’t learn anything about the other.
   const waiting=view.coachingRestrictions?.some(row=>row.entryId===entry.id&&row.eventId===event.id&&row.roundId===round.id);
   const result=entryResult(entry,scores,preset,policy,round.id),published=waiting?null:await official(env,user,view,event,round,entry);
   const status=published?'official':result.status==='unscored'||result.status==='partial'?'incomplete':
    waiting||result.status!=='valid'?'awaiting-check':'unofficial';
   const ends=[...scores].sort((a,b)=>a.end-b.end||a.slot.localeCompare(b.slot)||a.id.localeCompare(b.id)).map(score=>{
    const checked=validateMarks(score.marks,preset);
    return {ref:{site,id:score.id,version:score.revision},end:score.end,record:score.slot,
     // An arrow nobody entered stays blank. It isn’t a miss.
     arrows:Array.from({length:Math.max(preset.arrowsPerEnd,score.marks.length)},(_,i)=>score.marks[i]?.symbol??''),
     order:score.sortedImport?'sorted' as const:hasShootingOrder(score)?'shot' as const:'unknown' as const,
     total:checked.knownCount?checked.total:null,complete:checked.complete,source:score.sortedImport?'import' as const:score.source,
     scorekeeper:keepers.has(score.keeperId)?'archer' as const:'other' as const,receivedAt:score.receivedAt};
   });
   const setup=shown.entry;
   found.push({
    // Goes up whenever the entry, the round or a listed end changes.
    ref:{site,id:entry.id,round:round.id,version:[entry,round].reduce((sum,row)=>sum+version(row),0)+ends.reduce((sum,end)=>sum+end.ref.version,0)},
    event:event.id,round:{name:round.name,number:round.ordinal},entry:{status:entry.status,archerNumber:setup.archerNumber},
    bow:setup.bow,division:setup.division,distance:setup.distance||null,unit:setup.unit??preset.unit,face:setup.face??preset.face,
    setupNote:shown.contextReason??null,
    format:{name:preset.name,version:preset.version,ends:preset.ends,arrowsPerEnd:preset.arrowsPerEnd,records:policy,
     marks:preset.marks.map(({symbol,points})=>({symbol,points}))},
    status,total:waiting||ends.every(end=>end.total===null)?null:result.total,official:published,ends,
   });
  }
 }
 return found;
}

/** This is the archer’s file, so a guardian who also coaches doesn’t get their private coaching
 * notes in it. Adults always keep what they wrote about their own shooting. */
export const canExportNote=(note:Pick<Note,'authorId'|'side'|'shared'>,user:Pick<User,'id'>,self:boolean)=>archerCanRead(note)||self&&note.authorId===user.id;

type CardRow={id:string;owner:string;practice:string;guest:string;claimed:number;card:string};
type SessionRow={id:string;updated:number;finished:number;copy:number;created:number;ends:number;perEnd:number;distance:number|null;unit:'m'|'yd';me:string|null;changes:string|null};
/** Every saved card, and this account’s own row of a practice that isn’t saved
 * yet. The query never reads another archer’s row out of a shared practice. */
async function practice(db:D1Database,s:Site,user:User,person:string|null,self:boolean){
 const [cards,sessions]=await db.batch<Record<string,unknown>>([
  db.prepare(`SELECT c.id,c.owner,c.practice,c.guest,c.claimed,c.card FROM personal_practice_cards c WHERE c.generation=? AND c.recipient=?
   AND (c.person IS NULL AND ? OR c.person=? AND EXISTS(SELECT 1 FROM aggregates a,json_each(a.body,'$.guardianIds') g
    WHERE a.generation=c.generation AND a.collection='people' AND a.id=c.person AND a.deleted=0 AND g.value=c.recipient)) ORDER BY c.claimed,c.id`)
   .bind(s.generation,user.id,Number(self),person),
  db.prepare(`SELECT q.id,q.updated,q.finished,json_extract(q.body,'$.copyOf') IS NOT NULL AS copy,json_extract(q.body,'$.created') AS created,
    json_extract(q.body,'$.ends') AS ends,json_extract(q.body,'$.perEnd') AS perEnd,json_extract(q.body,'$.distance') AS distance,json_extract(q.body,'$.unit') AS unit,
    me.value AS me,(SELECT json_group_array(json_array(c.key,json(c.value))) FROM json_each(q.body,'$.changes') c
     WHERE json_extract(c.value,'$.code')=json_extract(me.value,'$.code')) AS changes
   FROM quick_practices q LEFT JOIN json_each(q.body,'$.guests') me ON json_extract(me.value,'$.self')=1
   WHERE ? AND q.generation=? AND q.owner=? AND q.expires>? ORDER BY q.updated,q.id`).bind(Number(self),s.generation,user.id,Date.now()),
 ]);
 const row=async(ref:{id:string}|{practice:string;code:string},at:number,card:PersonalCard,finished:boolean,copy=false):Promise<ArcherExport['practice'][number]>=>{
  const arrows=card.round.flat();
  return {
   // One ID before and after the practice is finished, without the archer’s code in it.
   ref:{site:s.site_id,id:'id' in ref?ref.id:'practice-'+(await hash(JSON.stringify([ref.practice,ref.code]))).slice(0,40),version:at},
   unofficial:true,finished,copy,name:card.guest.name,shotAt:new Date(card.created).toISOString(),distance:card.distance,unit:card.unit,
   arrowsPerEnd:card.perEnd,ends:card.round,total:sumArrows(arrows),arrows:arrows.length,
  };
 };
 const saved=cards.results as CardRow[],kept=new Set(saved.filter(card=>card.owner===user.id).map(card=>JSON.stringify([card.practice,card.guest])));
 const rows=await Promise.all(saved.map(card=>
  row(card.owner===user.id?{practice:card.practice,code:card.guest}:{id:card.id},card.claimed,JSON.parse(card.card),true)));
 let leftOut=0;
 for(const session of sessions.results as SessionRow[]){
  if(!session.me){leftOut++;continue;}
  const me=JSON.parse(session.me) as Practice['guests'][number];
  if(kept.has(JSON.stringify([session.id,me.code])))continue;
  const changes=(JSON.parse(session.changes??'[]') as [number,QuickChange][]).sort((a,b)=>a[0]-b[0]).map(([,change])=>change);
  const {id,created,ends,perEnd,distance,unit}=session;
  const card=cardFor({id,created,ends,perEnd,distance,unit,guests:[me],changes,finished:!!session.finished},me.code);
  if(card.round.some(end=>end.length))rows.push(await row({practice:id,code:me.code},session.updated,card,!!session.finished,!!session.copy));
 }
 return {rows:rows.sort((a,b)=>a.shotAt.localeCompare(b.shotAt)||a.ref.id.localeCompare(b.ref.id)),leftOut};
}

export async function readArcherExport(env:Env,user:User,requested:string|null,read:Read):Promise<ArcherExport>{
 const state=await site(env.DB),{linked,self:own}=await linkedArchers(env.DB,state,user);
 const target=requested===null?own:linked.find(person=>person.id===requested);
 if(target===undefined)throw denied();
 await admitOptionalWork(env.DB,user.id,'archer');
 const self=requested===null||target!==null&&target.id===own?.id;
 const view=await read(env,user);
 if(view.siteId!==state.site_id||view.generation!==state.generation)throw changed();
 const person:Profile|undefined=target?view.people.find(row=>row.id===target.id&&row.guardianIds.includes(user.id)):undefined;
 if(target&&!person)throw changed();
 const at={site_id:view.siteId,generation:view.generation,revision:view.revision} as Site;
 // The app’s own view decides what this person can see. Keep only this archer’s part of it.
 const entries=person?view.entries.filter(entry=>entry.archerId===person.id):[],entryIds=new Set(entries.map(entry=>entry.id));
 const eventIds=new Set(entries.map(entry=>entry.eventId)),ref=(row:{id:string})=>({site:view.siteId,id:row.id,version:version(row)});
 // A paper card names its scorer by profile, and a phone names the account.
 const owner=person&&(await profileOwners(env.DB,at,[person.id])).get(person.id);
 const keepers=new Set([person?.id,owner,...(self?[user.id,user.personId]:[])].filter(id=>id!==undefined));
 const [previousIds,memberships,rounds,shots]=await Promise.all([
  previousSites(env.DB,at),person?clubs(env.DB,at,person.id,self,view):[],results(env,user,view,entries,keepers),
  practice(env.DB,at,user,person?.id??null,self),
 ]);
 const file:ArcherExport={
  format:ARCHER_EXPORT_FORMAT,version:1,savedAt:new Date().toISOString(),site:{id:view.siteId,previousIds},
  archer:{ref:person?ref(person):null,self,name:person?.name??user.name,bows:person?.bowTypes??[],clubs:memberships},
  events:view.events.filter(event=>eventIds.has(event.id)).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id)).map(event=>{
   const {hold}=publicHold(event);
   return {ref:ref(event),name:event.name,date:event.date,timezone:event.timezone,
    hold:hold?{state:hold.state,...(hold.note?{note:hold.note}:{}),...(hold.newDate?{newDate:hold.newDate}:{})}:null};
  }),
  results:rounds,
  goals:person?view.goals.filter(goal=>goal.archerId===person.id).map(goal=>({ref:ref(goal),type:goal.type,target:goal.target,unit:goal.unit??null,
   startsOn:goal.startsOn||null,due:goal.due,text:goal.text,bow:goal.criteria?.bow??null,distance:goal.criteria?.distance??null,distanceUnit:goal.criteria?.unit??null})):[],
  notes:view.notes.filter(note=>entryIds.has(note.entryId)&&canExportNote(note,user,self)).map(note=>({ref:ref(note),event:note.eventId,round:roundIdOf(note),
   entry:note.entryId,end:note.end,kind:note.kind??null,text:note.text,createdAt:note.createdAt,updatedAt:note.updatedAt})),
  practice:shots.rows,practiceLeftOut:shots.leftOut,
  scorecards:(view.cardCopies??[]).filter(copy=>entryIds.has(copy.entryId)).map(copy=>({ref:{site:view.siteId,id:copy.id,version:1},
   event:copy.eventId,round:copy.roundId,entry:copy.entryId,record:copy.slot,
   pages:(copy.parts??[copy]).map(({id,page})=>({id,page})),set:copy.version??null,files:[]})),
 };
 // Signing out or losing membership doesn’t change the revision, so check both.
 if(!await stillAllowed(env,user,view)){
  const now=await site(env.DB);
  if(now.site_id!==view.siteId||now.generation!==view.generation||now.revision!==view.revision)throw changed();
  throw new HTTPException(401,{message:'Sign in again to download your scores.'});
 }
 return file;
}

export function archerExportRoutes(app:Hono<AppEnv>,read:Read){
 app.get('/api/archer-export/archers',async c=>{
  const user=c.get('user'),{linked,self}=await linkedArchers(c.env.DB,await site(c.env.DB),user);
  return c.json<ArcherChoices>({archers:[{person:null,name:self?.name??user.name},
   ...linked.filter(person=>person.id!==self?.id).map(({id,name})=>({person:id,name}))]});
 });
 app.get('/api/archer-export',async c=>{
  const release=acquireOptionalWorkSlot();
  try{return c.json(await settledRead(c,user=>readArcherExport(c.env,user,c.req.query('archer')??null,read),2));}
  finally{release();}
 });
}
