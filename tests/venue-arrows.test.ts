import {describe,expect,it} from 'vitest';
import {audienceSettings,type AudienceResults} from '../src/domain/audiences';
import {lastCountedArrows} from '../src/domain/public-results';
import {summarizePublicationStanding,type PublicationPart,type PublicationV2} from '../src/domain/publications';
import {entryResult,standings} from '../src/domain/scoring';
import type {Entry,Event,LaneVisit,ScoreEnd} from '../src/domain/types';
import {readAudienceResponse,updateAudienceSettings,type AudienceProjectionCache} from '../src/server/audiences';
import {saveEventAudience} from '../src/server/event-review';
import {get,site} from '../src/server/db';
import {eventReviewFixture} from './event-review-fixture';

type Fields={status?:Entry['status'];slot?:'A'|'B'}&Partial<Pick<ScoreEnd,'orderKnown'|'conflict'|'receivedAt'>>;
/** Two archers, three ends of three arrows. Every audience is live unless a test changes it. */
async function scene(policy:'single'|'double'='single'){
 const f=await eventReviewFixture();
 const head=async(collection:string,id:string)=>get<any>(f.db,1,collection,id);
 const put=async(collection:string,id:string,body:unknown)=>f.seed([{collection,id,before:await head(collection,id),body:body as object}]);
 const preset={...f.preset,ends:3,arrowsPerEnd:3,recordPolicy:policy};
 const round={...f.round,policyDeclarations:[{...f.round.policyDeclarations[0],policy}]};
 const other:Entry={...f.entry,id:'second',archerId:'other-person',name:'Second Archer',archerNumber:'2'};
 const visits:LaneVisit[]=[f.visit,{...f.visit,id:'second-visit',entryId:other.id,setup:{...f.visit.setup!,archerNumber:'2'}}];
 for(const slot of ['A','B'])f.sql.prepare("DELETE FROM aggregates WHERE collection='scores' AND id=?").run('score-'+slot);
 const event:Event={...f.event,status:'active',recordPolicy:policy,participantLive:true,spectatorLive:true,venueLive:true,venueIdentity:'numbers',
  publicToken:'spectator-link-token',venueToken:'venue-link-token',
  audience:{spectatorSharing:true,venueSharing:true,participantPublished:true,spectatorPublished:true,venuePublished:true,pageSize:8,dwellSeconds:10,reducedMotion:false}};
 await put('presets','rules@1',preset);await put('rounds','north',round);await put('events','north',event);
 await put('entries',other.id,other);await put('laneVisits','second-visit',visits[1]);
 const record=(entry:Entry,end:number,symbols:string[],{slot='A',...fields}:Fields={}):ScoreEnd=>({...f.score(slot),id:[entry.id,end,slot].join('-'),entryId:entry.id,end,
  marks:symbols.map((symbol,i)=>({id:'private-mark-'+i,symbol})),lastOperationId:['private-operation',entry.id,end,slot].join('-'),
  laneVisitId:visits.find(visit=>visit.entryId===entry.id)!.id,...fields});
 const save=async(...records:ScoreEnd[])=>{for(const score of records)await put('scores',score.id,{...score,revision:((await head('scores',score.id))?.version??0)+1});};
 const turn=async(venueArrows:boolean|undefined,patch:Record<string,unknown>={})=>{
  const current=(await head('events','north'))!,{venueArrows:_,...settings}=audienceSettings(current.body);
  return updateAudienceSettings(f.env,f.owner,'north',{commandId:crypto.randomUUID(),expectedVersion:current.version,reason:'Venue screen',participantLive:current.body.participantLive,
   spectatorLive:current.body.spectatorLive,venueLive:current.body.venueLive,spectatorIdentity:'numbers',venueIdentity:current.body.venueIdentity,
   settings:venueArrows===undefined?settings:{...settings,venueArrows},...patch});
 };
 const venue=(etag?:string,options={})=>readAudienceResponse(f.env,{token:'venue-link-token'},null,etag,{sharedCache:null,...options});
 const screen=async()=>JSON.parse((await venue()).body!) as AudienceResults;
 const arrows=async(number='1')=>(await screen()).rows.find(row=>row.archerNumber===number)?.lastArrows;
 /** Freeze the current records exactly as a reviewed publication does. */
 const publish=async(legacy=false)=>{
  const scores=(f.sql.prepare("SELECT body FROM aggregates WHERE collection='scores' AND deleted=0").all() as {body:string}[]).map(row=>JSON.parse(row.body) as ScoreEnd).filter(score=>score.eventId==='north');
  const entries=[f.entry,(await head('entries','second'))!.body as Entry],results=standings(entries,scores,preset,policy,round.id,visits),revision=(await site(f.db)).revision,at='2026-12-29T10:00:00.000Z';
  const base={id:'snapshot',eventId:'north',roundId:round.id,at,actorId:f.owner.id,sourceRevision:revision,round,policyDeclarations:round.policyDeclarations,preset};
  const parts:PublicationPart[]=results.map(result=>({schemaVersion:1,id:'part-'+result.entryId,publicationId:'snapshot',eventId:'north',roundId:round.id,entryId:result.entryId,sourceRevision:revision,entry:result.entry,
   scores:scores.filter(score=>score.entryId===result.entryId),laneVisits:visits,classificationAssignments:[],result}));
  const manifest:PublicationV2={...base,schemaVersion:2,evaluatorVersion:1,results:results.map(row=>summarizePublicationStanding(row,preset,round)),parts:parts.map(({id,entryId})=>({id,entryId,hash:'a'.repeat(64)}))};
  if(!legacy)for(const part of parts)await put('publicationParts',part.id,part);
  await put('publications','snapshot',legacy?{...base,results}:manifest);
  await put('rounds',round.id,{...round,publication:{at,actorId:f.owner.id,revision,snapshotId:'snapshot'}});
 };
 return {...f,event,preset,round,second:other,record,save,turn,venue,screen,arrows,publish,put,head};
}

describe('latest arrows on the venue screen',()=>{
 it('sends nothing until an official turns it on, and only ever to the venue screen',async()=>{
  const f=await scene();await f.save(f.record(f.entry,1,['X','M','9']),f.record(f.second,1,['7','7','8']));
  expect(audienceSettings({...f.event,audience:undefined}).venueArrows).toBeUndefined();
  const off=await f.venue();expect(off.body).not.toMatch(/lastArrows|symbols/);
  const {event}=await f.turn(true);expect(event.audience).toMatchObject({venueArrows:true});
  expect(await f.arrows()).toEqual({end:1,symbols:['M','9','X']});expect(await f.arrows('2')).toEqual({end:1,symbols:['7','7','8']});
  // Everything else on the screen stays as it was.
  const on=await f.screen(),before=JSON.parse(off.body!) as AudienceResults;
  expect(on.rows.map(({lastArrows,...row})=>row)).toEqual(before.rows);
  expect(JSON.stringify(on)).not.toMatch(/private-|Synthetic|Second Archer|keeper|orderKnown/);
  for(const [selector,user] of [[{token:'spectator-link-token'},null],[{eventId:'north'},f.owner]] as const){
   const live=await readAudienceResponse(f.env,selector,user);
   expect(JSON.parse(live.body!)).toMatchObject({mode:'live',rows:[{total:22},{total:19}]});expect(live.body).not.toMatch(/lastArrows|symbols/);
  }
  await f.publish();expect(await f.arrows()).toEqual({end:1,symbols:['M','9','X']});
  for(const [selector,user] of [[{token:'spectator-link-token'},null],[{eventId:'north'},f.owner]] as const){
   const published=await readAudienceResponse(f.env,selector,user);
   expect(JSON.parse(published.body!)).toMatchObject({mode:'published',rows:[{total:22},{total:19}]});expect(published.body).not.toMatch(/lastArrows|symbols/);
  }
 });
 it('takes effect at once and never serves arrows from a cached response after it is turned off',async()=>{
  const f=await scene();await f.save(f.record(f.entry,1,['10','9','8']));
  const stored=new Map<string,Response>(),cache:AudienceProjectionCache={async match(request){return stored.get(request.url)?.clone();},async put(request,response){stored.set(request.url,response.clone());}};
  await f.turn(true);const shared={sharedCache:cache},on=await f.venue(undefined,shared);
  expect(on.body).toContain('lastArrows');expect(stored.size).toBe(1);
  // Another isolate shares only the edge copy.
  const cold=()=>readAudienceResponse({...f.env,DB:{prepare:f.db.prepare.bind(f.db),batch:f.db.batch.bind(f.db)} as D1Database},{token:'venue-link-token'},null,on.etag,shared);
  expect((await cold()).status).toBe(304);
  await f.turn(false);
  for(const next of [await f.venue(on.etag,shared),await cold()]){
   expect(next).toMatchObject({status:200});expect(next.body).not.toMatch(/lastArrows|symbols/);
   expect(next.etag).not.toBe(on.etag);expect(next.accessTag).not.toBe(on.accessTag);
  }
 });
 it('discards a response being prepared while the setting is turned off',async()=>{
  const f=await scene();await f.save(f.record(f.entry,1,['10','9','8']));await f.turn(true);
  await f.publish();
  const prepare=f.db.prepare.bind(f.db);let raced=false;
  const racing={prepare:(query:string)=>{
   const statement=prepare(query) as any;
   if(!query.startsWith('WITH arrow_parts'))return statement;
   return {bind:(...values:unknown[])=>({all:async()=>{const result=await statement.bind(...values).all();if(!raced){raced=true;await f.turn(false);}return result;}})};
  },batch:f.db.batch.bind(f.db)} as unknown as D1Database;
  const result=await readAudienceResponse({...f.env,DB:racing},{token:'venue-link-token'},null,undefined,{sharedCache:null});
  expect(raced).toBe(true);expect(JSON.parse(result.body!)).toMatchObject({mode:'published',rows:[{total:27},{total:null}]});expect(result.body).not.toMatch(/lastArrows|symbols/);
 });
 it('never states a shooting order, whatever the record says',async()=>{
  const f=await scene();await f.turn(true);
  for(const orderKnown of [true,false]){
   await f.save(f.record(f.entry,1,['10','X','M'],{orderKnown}));
   expect(await f.arrows()).toEqual({end:1,symbols:['M','10','X']});
  }
 });
 it('uses the last counted end, leaves out unreadable arrows and shows a correction',async()=>{
  const f=await scene();await f.turn(true);
  await f.save(f.record(f.entry,1,['10','9','8']),f.record(f.entry,2,['7','?','6']));
  expect((await f.screen()).rows[0]).toMatchObject({total:40,completeEnds:1,lastRecordedEnd:2,lastArrows:{end:2,symbols:['6','7']}});
  // An end with nothing readable adds nothing to the total, so it is not the last counted end.
  await f.save(f.record(f.entry,3,['?','?','?']));
  expect((await f.screen()).rows[0]).toMatchObject({total:40,lastRecordedEnd:3,lastArrows:{end:2,symbols:['6','7']}});
  await f.save(f.record(f.entry,2,['7','5','6']));
  expect((await f.screen()).rows[0]).toMatchObject({total:45,lastArrows:{end:2,symbols:['5','6','7']}});
  // The other archer has no score, and an all-unreadable card has no total.
  expect((await f.screen()).rows[1]).not.toHaveProperty('lastArrows');
  await f.save(f.record(f.second,1,['?','?','?']));
  const unknown=(await f.screen()).rows[1];expect(unknown.total).toBeNull();expect(unknown).not.toHaveProperty('lastArrows');
 });
 it.each(['live','legacy','published'] as const)('keeps independent records private until two agree (%s)',async mode=>{
  const f=await scene('double');await f.turn(true);
  const pair=(entry:Entry,end:number,a:string[],b=a)=>[f.record(entry,end,a),f.record(entry,end,b,{slot:'B'})];
  const show=async()=>{if(mode!=='live')await f.publish(mode==='legacy');const view=await f.screen();expect(view.mode).toBe(mode==='live'?'live':'published');return view.rows.find(row=>row.archerNumber==='1')!;};
  await f.save(...pair(f.entry,1,['10','9','8'],['8','10','9']));
  expect(await show()).toMatchObject({total:27,lastArrows:{end:1,symbols:['8','9','10']}});
  // The records differ. The total stays marked as disputed, but neither card may be shown.
  await f.save(...pair(f.entry,2,['7','7','7'],['6','6','6']));
  const disputed=await show();expect(disputed.status).toBe('disputed');expect(disputed.total).toBe(48);expect(disputed).not.toHaveProperty('lastArrows');
  await f.save(...pair(f.entry,2,['7','7','7']));
  expect(await show()).toMatchObject({lastArrows:{end:2,symbols:['7','7','7']}});
  // One keeper has finished end 3. Nothing at all is public until the other record arrives.
  await f.save(f.record(f.entry,3,['5','4','3']));
  const waiting=await show();expect(waiting.total).toBeNull();expect(JSON.stringify(waiting)).not.toMatch(/lastArrows|symbols/);
  await f.save(f.record(f.entry,3,['5','4','3'],{slot:'B',conflict:true}));
  expect(await show()).not.toHaveProperty('lastArrows');
  // An unresolved earlier end withholds the total, so a later matching end stays private too.
  await f.save(...pair(f.entry,3,['5','4','3']));expect(await show()).toMatchObject({lastArrows:{end:3,symbols:['3','4','5']}});
  await f.save(f.record(f.entry,1,['10','9','8'],{slot:'B',conflict:true}));
  const withheld=await show();expect(withheld.total).toBeNull();expect(withheld).not.toHaveProperty('lastArrows');
 });
 it('ignores frozen evidence that belongs to another publication',async()=>{
  const f=await scene();await f.turn(true);await f.save(f.record(f.entry,1,['10','9','8']));await f.publish();expect(await f.arrows()).toBeDefined();
  await f.put('publicationParts','part-entry',{...(await f.head('publicationParts','part-entry'))!.body,publicationId:'another'});
  expect((await f.screen()).rows[0].total).toBe(27);expect(await f.arrows()).toBeUndefined();
 });
 it('applies the current privacy rule to an older snapshot that marked a record as visible',async()=>{
  const f=await scene('double');await f.turn(true);
  await f.save(f.record(f.entry,1,['10','9','8']),f.record(f.entry,1,['10','9','8'],{slot:'B'}));await f.publish();
  const part=(await f.head('publicationParts','part-entry'))!.body,end=part.result.ends[0];
  await f.put('publicationParts','part-entry',{...part,result:{...part.result,ends:[{...end,partner:{...end.partner,lastOperationId:''}},...part.result.ends.slice(1)]}});
  const [row]=(await f.screen()).rows;expect(row.total).toBe(27);expect(row).not.toHaveProperty('lastArrows');
 });
 it.each([false,true])('follows the published snapshot and not a later correction (legacy %s)',async legacy=>{
  const f=await scene();await f.save(f.record(f.entry,1,['10','9','8']));await f.turn(true,{venueLive:false});
  const information=await f.venue();expect(JSON.parse(information.body!)).toMatchObject({mode:'information',rows:[]});expect(information.body).not.toMatch(/lastArrows|symbols/);
  await f.publish(legacy);
  await f.save(f.record(f.entry,1,['1','1','1']),f.record(f.entry,2,['5','5','5']));
  expect((await f.screen())).toMatchObject({mode:'published',rows:[{total:27,lastArrows:{end:1,symbols:['8','9','10']}},{total:null}]});
  await f.turn(false);expect((await f.venue()).body).not.toMatch(/lastArrows|symbols/);
 });
 it.each(['withdrawn','dns','dnf','disqualified'] as const)('omits arrows for a %s entry in live and published views',async status=>{
  const f=await scene();await f.turn(true);await f.save(f.record(f.second,1,['7','7','8']));
  expect(await f.arrows('2')).toBeDefined();
  await f.put('entries','second',{...f.second,status});
  for(const legacy of [undefined,true,false]){
   if(legacy!==undefined)await f.publish(legacy);
   const row=(await f.screen()).rows.find(row=>row.archerNumber==='2')!;
   expect(row).toMatchObject({participationStatus:status,total:22});expect(row).not.toHaveProperty('lastArrows');
  }
  await f.put('entries','second',{...f.second,status:'requested'});
  expect((await f.screen()).rows.some(row=>row.archerNumber==='2'&&row.lastArrows)).toBe(false);
 });
 it('counts only received ends',()=>{
  return scene().then(f=>{
   const ends=(receivedAt:string)=>entryResult(f.entry,[f.record(f.entry,1,['9','9','9']),f.record(f.entry,2,['8','8','8'],{receivedAt})],f.preset).ends;
   expect(lastCountedArrows(f.entry,ends('2026-12-29T10:00:00.000Z'),f.preset)?.end).toBe(2);
   expect(lastCountedArrows(f.entry,ends(''),f.preset)?.end).toBe(1);
  });
 });
 it('treats a request from an older app as off and keeps version, replay and authority checks',async()=>{
  const f=await scene();await f.save(f.record(f.entry,1,['10','9','8']));await f.turn(true);expect(await f.arrows()).toBeDefined();
  await f.turn(undefined);expect(await f.arrows()).toBeUndefined();
  await expect(f.turn(true,{expectedVersion:1})).rejects.toMatchObject({status:409});
  await expect(f.turn(true,{settings:{...f.event.audience!,venueArrows:'yes'}})).rejects.toMatchObject({status:400});
  expect(await f.arrows()).toBeUndefined();
  // The organizer's form stores the same setting, with its own receipt and audit row.
  const current=(await f.head('events','north'))!.body as Event,version=(await f.head('events','north'))!.version;
  const command={commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:1,kind:'audience-settings',input:{expectedVersion:version,reason:'Show arrows at the venue',participantLive:true,spectatorLive:true,venueLive:true,spectatorIdentity:'numbers',venueIdentity:'numbers',settings:{...current.audience!,venueArrows:true}}};
  await expect(saveEventAudience(f.env,f.other,'north',command)).rejects.toMatchObject({status:403});
  const saved=await saveEventAudience(f.env,f.manager,'north',command);expect(saved.result).toMatchObject({settings:{venueArrows:true}});
  expect(await saveEventAudience(f.env,f.manager,'north',command)).toEqual(saved);
  expect(await f.arrows()).toEqual({end:1,symbols:['8','9','10']});
  const audit=f.sql.prepare("SELECT before_json,after_json,reason FROM audit WHERE kind='audience-settings-changed' ORDER BY rowid DESC LIMIT 1").get() as Record<string,string>;
  expect(audit.reason).toBe('Show arrows at the venue');expect(JSON.parse(audit.before_json).settings.venueArrows).toBeUndefined();expect(JSON.parse(audit.after_json).settings.venueArrows).toBe(true);
 });
});
