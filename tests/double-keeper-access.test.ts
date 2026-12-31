import {reviewAccess} from '../src/client/review-access';
import {describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {compareEnds,validateScore} from '../src/domain/scoring';
import {scoreRecordKey,type Bootstrap,type Evidence,type Grant,type Round,type ScoreEnd,type ScoreOperation,type User} from '../src/domain/types';
import {canCorrectScore,canReadCoachingScope,canReviewPublication,canSeeEvidence,canSeeScore,filterBootstrap,rawBootstrap,visibleEvidence} from '../src/server/access';
import {site} from '../src/server/db';
import {readEventReview} from '../src/server/event-review';
import {readLiveEvent} from '../src/server/live-event';
import {receive} from '../src/server/operations';
import {eventReviewFixture} from './event-review-fixture';

const at='2026-11-21T10:00:00.000Z',expiresAt='2099-01-01T00:00:00.000Z';
type Slot='A'|'B';
const arrows=(slot:Slot,symbols:string[])=>symbols.map((symbol,index)=>({id:slot+'-arrow-'+index,symbol}));

function fixture(){
 const a:User={id:'keeper-a',name:'First keeper',roles:['scorer','admin','participant','coach'],email:'a@example.test'};
 const b:User={id:'keeper-b',name:'Second keeper',roles:['scorer'],email:'b@example.test'};
 const data:Bootstrap={user:a,siteId:'pair',generation:1,revision:1,...createSampleData('pair')};
 const event=data.events[0],entry=data.entries[0],person=data.people[0],preset=data.presets[0];
 preset.ends=2;preset.recordPolicy='double';event.recordPolicy='double';event.status='active';
 person.coachIds=[a.id];person.guardianIds=[a.id];
 const round:Round={id:event.id,eventId:event.id,name:'Double',ordinal:1,status:'open',presetId:preset.id,presetVersion:preset.version,
  policyDeclarations:[{id:'double',kind:'initial',scope:'whole-round',policy:'double',actorId:a.id,effectiveAt:at}]};
 data.rounds=[round];
 const ref={eventId:event.id,roundId:round.id,entryId:entry.id},scope={...ref,archerId:entry.archerId};
 const grant=(user:User,slot:Slot):Grant=>({id:'grant-'+slot,userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,
  roundId:round.id,entryIds:[entry.id],mode:'digital',slot,actions:['score'],expiresAt,revoked:false});
 const own=grant(a,'A'),other=grant(b,'B');
 data.grants=[own,other,{...other,id:'also-correct',userId:a.id,actions:['correct']}];
 const score=(slot:Slot,end=1,patch:Partial<ScoreEnd>={}):ScoreEnd=>{
  const user=slot==='A'?a:b;
  const context={...ref,keeperId:user.id,end};
  return {...context,id:scoreRecordKey(context),keeperName:user.name,actorId:user.id,slot,source:'digital',marks:arrows(slot,['10','9','8']),
   revision:1,lastOperationId:'op-'+slot+'-'+end,orderKnown:true,outOfOrder:false,clientAt:at,receivedAt:at,...patch};
 };
 data.scores=[score('A'),score('B')];
 data.notes=[1,2,null].map(end=>({...ref,id:'note-'+end,end,text:'Private note '+end,authorId:a.id,authorName:a.name,createdAt:at,updatedAt:at}));
 data.goals=[{id:'goal',archerId:person.id,type:'score',target:55,due:'2026-12-15',text:'Private progress',authorId:a.id,createdAt:at}];
 data.orderRecords=[own,other].map(g=>({...ref,id:'order-'+g.slot,slot:g.slot,source:'digital',keeperId:g.keeperId,revision:1,
  history:[{id:crypto.randomUUID(),actorId:g.userId,enabled:true,at,revision:1,firstEnd:1,kind:'initial'}]}));
 const card:Evidence={...ref,id:'original',name:'original.pdf',kind:'scorecard',slot:'B',mimeType:'application/pdf',bytes:10,hash:'0'.repeat(64),
  pageCount:1,pages:[{page:1,entryId:entry.id,status:'bound'}],jobStatus:'complete',actorId:b.id,createdAt:at,expiresAt:null,hold:false,keep:true};
 data.evidence=[card];
 return {a,b,data,entry,preset,round,scope,own,other,score,card};
}

describe('an independent keeper compares only the current received end',()=>{
 it('keeps member numbers and arrival notes from a scorer who does not need them',()=>{
  const {a,b,data,entry}=fixture(),person=data.people[0];
  person.externalId='member-4471';person.source='Synthetic roster';
  data.arrivals=[{id:'arrival',eventId:entry.eventId,archerId:entry.archerId,arrived:true,notes:'Private arrival note',actorId:a.id,at}];
  const seen=()=>filterBootstrap(data,b),hidden=/member-4471|Synthetic roster|Private arrival note/;
  expect(JSON.stringify(seen())).not.toMatch(hidden);expect(seen().arrivals).toMatchObject([{arrived:true,notes:''}]);
  data.grants.push({...data.grants[1],id:'check-in',actions:['check-in']});expect(seen().arrivals?.[0].notes).toBe('Private arrival note');
  person.guardianIds=[b.id];expect(seen().people[0].externalId).toBe('member-4471');
  expect(filterBootstrap(data,a).people[0].source).toBe('Synthetic roster');
 });
 it('releases the first end to both keepers while protecting later ends and round-wide coaching',()=>{
  const {a,b,data,score,scope,round,card}=fixture();
  data.scores.push(score('A',2),score('B',2,{marks:arrows('B',['7'])}));
  for(const keeper of [a,b]){
   const view=filterBootstrap(data,keeper),mine=keeper===a?'A':'B';
   expect(view.scores.map(s=>s.slot+s.end)).toEqual(['A1','B1',mine+'2']);
   expect(view.orderRecords?.map(r=>r.slot)).toEqual([mine]);
   expect(canCorrectScore(keeper,score(mine==='A'?'B':'A'),data,true)).toBe(false);
   expect(canReviewPublication(keeper,data,round,true)).toBe(false);
  }
  expect(canSeeEvidence(a,card,data)).toBe(false);
  expect(canReadCoachingScope(a,data,{...scope,end:1})).toBe(true);
  expect(canReadCoachingScope(a,data,scope)).toBe(false);
  expect(filterBootstrap(data,a).notes.map(n=>n.end)).toEqual([1]);
  expect(filterBootstrap(data,a).goals).toEqual([]);
  data.scores[3]=score('B',2);
  const full=filterBootstrap(data,a);
  expect(full.scores).toHaveLength(4);expect(full.notes).toHaveLength(3);expect(full.goals).toHaveLength(1);
  expect(canReviewPublication(a,data,round,true)).toBe(true);
 });
 it.each(['partial','unknown','invalid','pending','missing receipt time','missing record','missing keeper','missing operation','zero revision','copied record','conflict','context','duplicate keeper','duplicate slot','extra keeper','other event','other round','other entry','other end','outside round'] as const)
 ('keeps both sides blind for %s even with overlapping authority',mode=>{
  const {a,b,data,score,scope,round}=fixture();
  const [first,second]=data.scores;
  if(mode==='partial')first.marks.pop();
  if(mode==='unknown')first.marks[2].symbol='?';
  if(mode==='invalid')second.marks[2].symbol='-';
  if(mode==='pending')first.receivedAt='';
  if(mode==='missing receipt time')second.receivedAt='invalid';
  if(mode==='missing record')second.id='';
  if(mode==='missing keeper')second.keeperId='';
  if(mode==='missing operation')second.lastOperationId='';
  if(mode==='zero revision')first.revision=0;
  if(mode==='copied record')second.id=first.id;
  if(mode==='conflict')second.conflict=true;
  if(mode==='context')first.contextReview={expectedVisitId:null,reason:'Review visit'};
  if(mode==='duplicate keeper')second.keeperId=first.keeperId;
  if(mode==='duplicate slot')second.slot='A';
  if(mode==='extra keeper')data.scores.push(score('B',1,{id:'third',keeperId:'another'}));
  if(mode==='other event')first.eventId='elsewhere';
  if(mode==='other round')first.roundId='elsewhere';
  if(mode==='other entry')first.entryId=data.entries[1].id;
  if(mode==='other end')first.end=2;
  if(mode==='outside round')first.end=second.end=3;
  expect(canSeeScore(a,second,data,true)).toBe(false);
  expect(canSeeScore(b,first,data)).toBe(false);
  expect(canReadCoachingScope(a,data,{...scope,end:1})).toBe(false);
  const view=filterBootstrap(data,a);
  expect(view.notes).toEqual([]);expect(view.goals).toEqual([]);
  expect(view.scores.some(row=>row.id===second.id&&row.slot===second.slot)).toBe(false);
  expect(view.orderRecords?.map(row=>row.id)).toEqual(['order-A']);
  expect(view.evidence).toEqual([]);
  expect(canReviewPublication(a,data,round,true)).toBe(false);
 });
 it.each(['A','B'] as const)('a new pending %s revision blocks earlier receipts, including after a ruling',slot=>{
  const {a,b,data,score,round,scope}=fixture();
  round.policyDeclarations.push({id:'single',kind:'ruling',policy:'single',scope:'whole-round',actorId:a.id,effectiveAt:at,reason:'Review both original records.'});
  const old=score(slot),pending=score(slot,1,{revision:2,lastOperationId:'new',receivedAt:''});
  data.scores.push(pending);
  for(const keeper of [a,b]){
   const view=filterBootstrap(data,keeper);
   expect(view.scores.map(row=>row.slot)).toEqual([keeper===a?'A':'B']);
   expect(canReviewPublication(keeper,data,round,true)).toBe(false);
  }
  expect(canReadCoachingScope(a,data,{...scope,end:1})).toBe(false);
  pending.receivedAt=at;
  expect(filterBootstrap(data,a).scores).toHaveLength(2);
  expect(filterBootstrap(data,b).scores).toHaveLength(2);
  expect(canSeeScore(slot==='A'?b:a,old,data)).toBe(false);
  expect(canReadCoachingScope(a,data,{...scope,end:1})).toBe(true);
 });
 it('does not use one of two different receipts for the same revision',()=>{
  const {a,b,data,score,scope}=fixture();
  data.scores.push(score('B',1,{receivedAt:''}));
  expect(canReadCoachingScope(a,data,{...scope,end:1})).toBe(false);
  expect(filterBootstrap(data,a).scores.map(row=>row.slot)).toEqual(['A']);
  expect(filterBootstrap(data,b).scores.map(row=>row.slot)).toEqual(['B']);
 });
 it('preserves mismatched written totals for review on both complete records',()=>{
  const {a,b,data,preset}=fixture();
  for(const score of data.scores)score.writtenTotal=26;
  for(const keeper of [a,b]){
   const view=filterBootstrap(data,keeper);
   expect(view.scores.map(s=>s.writtenTotal)).toEqual([26,26]);
   for(const record of view.scores)expect(validateScore(record,preset)).toMatchObject({valid:false,total:27});
  }
  data.scores[0].marks.pop();
  expect(filterBootstrap(data,a).scores.map(row=>row.slot)).toEqual(['A']);
  expect(filterBootstrap(data,b).scores.map(row=>row.slot)).toEqual(['B']);
 });
 it('keeps paper provenance and history private, even when current marks become available',()=>{
  const {a,data,card}=fixture(),paper=data.scores[1];
  paper.source='paper';paper.evidenceId=card.id;paper.evidencePage=1;
  paper.paperCardOrder={scoreId:paper.id,scoreRevision:1,actorId:'paper-reviewer',marks:paper.marks,at,evidenceId:card.id,evidencePage:1,evidenceVersion:1};
  const view=filterBootstrap(data,a);
  expect(view.scores.map(s=>s.slot)).toEqual(['A','B']);
  expect(view.scores[1].paperCardOrder).toBeUndefined();
  expect(view.evidence).toEqual([]);expect(canSeeEvidence(a,card,data)).toBe(false);
  expect(canCorrectScore(a,paper,data,true)).toBe(false);
 });
 it('restricts the overlapping entry of a legacy paper task, including history, even for an administrator',()=>{
  const {a,data,own,other,card,score}=fixture();
  const second=data.entries[1],paper:Grant={...other,userId:a.id,mode:'paper',entryIds:[...other.entryIds,second.id],actions:['score','correct']};
  data.grants=[own,paper];
  const secondCard={...card,id:'other-original',hash:'1'.repeat(64),entryId:second.id,pages:[{page:1,status:'bound' as const,entryId:second.id}]};
  data.evidence.push(secondCard);
  const blocked=score('B',1,{source:'paper',evidenceId:card.id,evidencePage:1});
  const separate={...blocked,id:'other-entry',entryId:second.id,evidenceId:secondCard.id};
  data.scores=[score('A',1,{marks:[]}),blocked,separate];
  data.orderRecords![1].source='paper';
  data.orderRecords!.push({...data.orderRecords![1],id:'order-second',entryId:second.id});
  const admin=filterBootstrap(data,a);
  expect(admin.scores.map(row=>row.id)).toEqual([data.scores[0].id,separate.id]);
  expect(admin.evidence.map(item=>item.id)).toEqual([secondCard.id]);
  expect(admin.orderRecords?.map(item=>item.id)).toEqual(['order-A','order-second']);
  const user:User={...a,roles:['scorer']};
  const view=filterBootstrap(data,user);
  expect(view.grants.find(g=>g.id===paper.id)?.entryIds).toEqual([second.id]);
  expect(view.orderRecords).toEqual(admin.orderRecords);
  expect(view.evidence).toEqual(admin.evidence);
  // Only genuinely distinct bytes are safe to show as the second card.
  const alias={...data,evidence:[card,{...secondCard,hash:card.hash}]};
  for(const actor of [a,user])expect(filterBootstrap(alias,actor).evidence).toEqual([]);
  expect(canCorrectScore(user,blocked,data,true)).toBe(false);
  expect(canCorrectScore(user,separate,data)).toBe(true);
  data.scores[0]=score('A');
  expect(canSeeScore(user,blocked,data)).toBe(true);
  expect(canCorrectScore(user,blocked,data,true)).toBe(false);
  expect(canSeeEvidence(user,card,data)).toBe(false);
  expect(canSeeEvidence(user,{...secondCard,pageCount:2,pages:[...secondCard.pages,{...card.pages[0],page:2}]},data)).toBe(false);
  expect(data.grants[1].entryIds).toEqual([card.entryId,second.id]);
 });
 it('cannot infer a hidden partner conflict from a target photo hold',()=>{
  const {a,data,entry,card}=fixture();
  const photo:Evidence={...card,kind:'photo',slot:null,id:'photo',photoContext:{kind:'end',entryId:entry.id,end:1}};
  data.evidence=[photo];data.scores[0].marks.pop();
  const before=visibleEvidence(a,photo,data);
  expect(before?.retention?.holdReason).toBeNull();
  data.scores[1].conflict=true;
  expect(visibleEvidence(a,photo,data)).toEqual(before);
  expect(filterBootstrap(data,a).evidence).toEqual([before]);
  data.grants[0].revoked=true;
  expect(visibleEvidence(a,photo,data)?.retention?.holdReason).toBe('Held while scores are reviewed');
 });
});

describe('the received head controls live comparison, correction review and bootstrap',()=>{
 it('compares equal totals with different arrows, withdraws the comparison after an undo and releases the replacement on receipt',async()=>{
  const f=await eventReviewFixture(),state=await site(f.db),round={...f.round,id:'second',ordinal:2,presetId:'multi'};
  const visit={...f.visit,id:'next-visit',roundId:round.id},preset={...f.preset,id:round.presetId,ends:2,arrowsPerEnd:3};
  const scope={eventId:f.event.id,roundId:round.id},selection={roundId:round.id,entryId:f.entry.id};
  const grant=(user:User,slot:Slot):Grant=>({...scope,id:'grant-'+slot,userId:user.id,keeperId:user.id,keeperName:user.name,
   entryIds:[f.entry.id],slot,actions:['score'],mode:'digital',policyDeclarationId:'initial',expiresAt,revoked:false});
  const a=grant(f.manager,'A'),b=grant(f.other,'B');
  await f.seed([{collection:'presets',id:'multi@1',before:null,body:preset},{collection:'rounds',id:round.id,before:null,body:round},
   {collection:'laneVisits',id:visit.id,before:null,body:visit},...[a,b].map(body=>({collection:'grants',id:body.id,before:null,body}))]);
  const send=async(user:User,task:Grant,symbols:string[],previous?:ScoreOperation,kind:ScoreOperation['kind']='marks')=>{
   const operation:ScoreOperation={...scope,id:crypto.randomUUID(),siteId:state.site_id,generation:1,deviceId:'shared',grantId:task.id,
    keeperId:task.keeperId,slot:task.slot,policyDeclarationId:'initial',entryId:f.entry.id,end:1,baseRevision:previous?previous.baseRevision+1:0,
    predecessorId:previous?.id??null,marks:arrows(task.slot,symbols),source:'digital',kind,clientAt:new Date().toISOString(),
    laneVisitId:visit.id,orderKnown:false,outOfOrder:false};
   expect(await receive(f.env,user,operation)).toMatchObject({status:'received',revision:operation.baseRevision+1});
   return operation;
  };
  const view=async(user:User)=>filterBootstrap(await rawBootstrap(f.db,await site(f.db),user),user).scores.filter(s=>s.roundId===round.id);
  async function inspect(slots:Slot[],comparison?:'disputed'|'agreed'){
   const live=await readLiveEvent(f.env,f.manager,f.event.id,selection);
   if(!('selected' in live))throw Error('Expected an updated live selection');
   expect(live.selected?.records.map(r=>r.slot)).toEqual(slots);
   if(comparison)expect(live.selected?.records.every(r=>r.compare===comparison)).toBe(true);
   const review=await readEventReview(f.env,f.manager,f.event.id,{...selection,kind:'correction'});
   expect(review.kind==='correction'&&review.records.map(r=>[r.slot,r.canCorrect])).toEqual(slots.map(slot=>[slot,slot==='A']));
   expect((await view(f.manager)).map(s=>s.slot)).toEqual(slots);
   await expect(readEventReview(f.env,f.manager,f.event.id,{kind:'publish',roundId:round.id})).rejects.toMatchObject({status:403});
  }
  const first=await send(f.manager,a,['10','9','8']);
  expect(await view(f.other)).toEqual([]);
  const partial=await send(f.other,b,['9','9']);
  await inspect(['A']);expect((await view(f.other)).map(s=>s.slot)).toEqual(['B']);
  await send(f.other,b,['9','9','9'],partial);
  await inspect(['A','B'],'disputed');
  const pair=await view(f.other);
  expect(pair.map(s=>s.keeperId)).toEqual([f.manager.id,f.other.id]);
  expect(compareEnds(pair[0],pair[1],preset)).toMatchObject({status:'disputed',scoreAgrees:false});
  const undo=await send(f.manager,a,['10','9'],first,'undo');
  await inspect(['A']);expect((await view(f.other)).map(s=>s.slot)).toEqual(['B']);
  await send(f.manager,a,['9','9','9'],undo);
  await inspect(['A','B'],'agreed');
  const final=await view(f.other);
  expect(final.map(s=>s.revision)).toEqual([3,2]);
  expect(compareEnds(final[0],final[1],preset)).toMatchObject({status:'agreed',scoreAgrees:true});
 });
});

describe('cached comparisons during a local edit',()=>{
 it.each(['saved','blocked','conflict','rejected','received'] as const)('withholds stale comparisons and their derived values while the new record is %s',status=>{
  const {a,data,round,score,entry,card}=fixture();
  const head=score('A'),changed={...head,revision:2,lastOperationId:'edited',marks:arrows('A',['8','9'])};
  const unrelated=score('B',1,{entryId:'elsewhere',id:'other-entry'});
  data.scores.push(score('A',2),score('B',2),unrelated);
  const photo=(end:number):Evidence=>({...card,id:'photo-'+end,kind:'photo',slot:null,photoContext:{kind:'end',end,entryId:entry.id},
    retention:{holdReason:'Review required',expiresAt:null}});
  data.evidence.push(photo(1),photo(2));
  data.goals.push({...data.goals[0],id:'other-goal',archerId:'elsewhere'});
  data.goalEvidence=[{id:'e1',rootId:'e1',goalId:'goal',goalVersion:1,archerId:entry.archerId,sequence:1,kind:'activity',
   quantity:3,unit:'sessions',occurredOn:'2026-11-21',text:'Private',status:'confirmed',actorId:a.id,actorName:a.name,at,reason:'Observation',requestHash:''}];
  const raw=structuredClone(data);
  const result=reviewAccess({bootstrap:data,records:{[head.id]:{score:changed,status,history:[]}},outbox:[]});
  const view=result.data;
  expect(result.pendingRounds).toEqual([{eventId:entry.eventId,roundId:round.id}]);
  expect(view.scores).toEqual([score('A',2),score('B',2),unrelated]);
  expect(view.coachingRestrictions).toMatchObject([{entryId:entry.id,eventId:entry.eventId,roundId:round.id}]);
  expect(view.notes.map(n=>n.end)).toEqual([2]);
  expect(view.goals.map(g=>g.id)).toEqual(['other-goal']);
  expect(view.goalEvidence).toEqual([]);
  expect(view.evidence.map(e=>e.id)).toEqual(['photo-2']);
  expect(data).toEqual(raw);
 });
 it('waits for the delivered operation to appear in the bootstrap before lifting the local hold',()=>{
  const {data,score,own}=fixture(),first=score('A'),key=scoreRecordKey(first);
  const next=score('A',1,{lastOperationId:'new',revision:2});
  const op:ScoreOperation={...next,id:'new',baseRevision:1,predecessorId:'op-A-1',deviceId:'test',siteId:data.siteId,
   grantId:own.id,kind:'marks',generation:1};
  const records={[key]:{score:next,status:'received' as const,history:[]}};
  const snapshot=()=>reviewAccess({bootstrap:data,records,outbox:[]});
  expect(snapshot().data.scores).toHaveLength(0);
  data.scores[0]={...next,lastOperationId:'different'};
  expect(snapshot().data.scores).toHaveLength(0);
  data.scores[0]=next;
  expect(reviewAccess({bootstrap:data,records,outbox:[{operation:op,status:'pending'}]}).data.scores).toHaveLength(0);
  expect(snapshot().pendingRounds).toHaveLength(0);
  expect(snapshot().data).toBe(data);
 });
 it('keeps a transcriber’s original usable without exposing the independent page',()=>{
  const {data,own,card,score}=fixture();
  own.mode='paper';
  data.evidence.push({...card,slot:'A',id:'transcription'});
  const first=score('A',1,{source:'paper',evidenceId:'transcription',evidencePage:1});
  const view=reviewAccess({bootstrap:data,records:{[first.id]:{score:first,status:'saved',history:[]}},outbox:[]});
  expect(view.data.evidence.map(e=>e.id)).toEqual(['transcription']);
 });
 it('does not hide single-record scoring and still protects previously independent records after a ruling',()=>{
  const {data,round,score}=fixture(),first=score('A');
  round.policyDeclarations[0].policy='single';
  data.events[0].recordPolicy='single';
  data.scores=[first];
  const view=()=>reviewAccess({bootstrap:data,records:{[first.id]:{score:first,status:'saved',history:[]}},outbox:[]});
  expect(view().data).toBe(data);
  data.scores.push(score('B'));
  expect(view().data.scores).toHaveLength(0);
 });
});
