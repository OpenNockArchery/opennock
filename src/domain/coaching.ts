import type {Bootstrap,Person,ScoreEnd,User} from './types';
import {roundIdOf} from './types';
import {roundPolicy,roundPreset,roundsForEvent} from './rounds';
import {entryResult,latestScores,standings} from './scoring';
import {capturedEntryProjection} from './assignments';
import {isClassificationDate} from './classification';

export type ActivityEnvironment = 'practice' | 'competition' | 'unknown';
export interface ActivityDeclaration {
  id:string; eventId:string; roundId:string; sequence:number; previousId?:string;
  environment:ActivityEnvironment; occurredOn:string; actorId:string; at:string; reason:string; requestHash:string;
}
export interface NoteRevision {
  id:string; version:number; text:string; at:string; actorId:string; actorName:string; reason:string; requestHash:string;
  context:{sourceRevision:number; scoreRefs:{id:string;revision:number}[]; total:number|null; status:string; activityDeclarationId?:string};
  /** The author shared this version with the archer. */
  shared?:true;
}
export interface Note {
  id:string; entryId:string; eventId:string; roundId?:string; end:number|null; authorId:string; authorName:string;
  text:string; createdAt:string; updatedAt:string; kind?:'observation'|'reflection'|'trigger'; revision?:number; history?:NoteRevision[];
  /** Who the author was writing as when the note was created. Older notes don’t say, so they stay private. */
  side?:'archer'|'coach';
  /** Matches the latest version. */
  shared?:true;
}
/** Coaching access to one archer: administrators, the archer’s own coaches and coaches of a group they’re in. */
export function canCoach(user:Pick<User,'id'|'roles'>,person:Pick<Person,'id'|'coachIds'>|undefined,data:{cohorts:Pick<Bootstrap['cohorts'][number],'archerIds'|'coachIds'>[]}){
  return user.roles.includes('admin')||user.roles.includes('coach')&&!!person&&(person.coachIds.includes(user.id)||data.cohorts.some(c=>c.coachIds.includes(user.id)&&c.archerIds.includes(person.id)));
}
/** The archer and their guardians can read this note. */
export const archerCanRead=(note:Pick<Note,'side'|'shared'>)=>note.side==='archer'||note.shared===true;
/** What the archer’s side may see of a note, or nothing. A coach’s versions from before the
 * latest sharing stay hidden, and so does the reason given while leaving the private version. */
export function archerNote(note:Note):Note|undefined{
  if(!archerCanRead(note))return;
  const history=note.history?.map(revision=>({...revision,requestHash:''}));
  if(note.side==='archer'||!history)return history?{...note,history}:note;
  const from=history.map(revision=>!!revision.shared).lastIndexOf(false)+1,shown=history.slice(from);
  if(from&&shown[0])shown[0].reason='Shared with archer.';
  return {...note,history:shown};
}
export interface GoalCriteria {
  presetId:string; presetVersion:number; bow:string; distance:number; unit:'m'|'yd'; face:string;
  environments:('practice'|'competition')[]; doubleOnly:boolean;
}
export interface GoalDefinition {
  type:'score'|'activity'|'process'; target:number; startsOn:string; due:string; text:string;
  criteria?:GoalCriteria; activitySource?:'declared'; unit?:string;
}
export interface GoalRevision {id:string;version:number;at:string;actorId:string;actorName:string;reason:string;requestHash:string;definition:GoalDefinition}
export interface Goal {
  id:string; archerId:string; type:'score'|'activity'|'process'; target:number; due:string; text:string; authorId:string; createdAt:string;
  startsOn?:string; criteria?:GoalCriteria; activitySource?:'declared'; unit?:string; revision?:number; updatedAt?:string; authorName?:string; history?:GoalRevision[];
}
export interface GoalEvidence {
  id:string; rootId:string; goalId:string; goalVersion:number; archerId:string; sequence:number; previousId?:string;
  kind:'activity'|'process'; quantity:number; unit:string; occurredOn:string; text:string; status:'confirmed'|'retracted';
  actorId:string; actorName:string; at:string; reason:string; requestHash:string;
}
export interface GoalProgress {
  status:'achieved'|'in-progress'|'no-data'|'unknown'; value:number|null; target:number; qualifying:number;
  included:{id:string;label:string;value:number;source:string;scoreRefs?:{id:string;revision:number}[];activityDeclarationId?:string;publicationSnapshotId?:string}[];
  excluded:{id:string;reason:string}[]; definitionVersion:number; sourceRevision:number;
}
export type CoachingData = Bootstrap & {
  activityDeclarations?:ActivityDeclaration[]; goalEvidence?:GoalEvidence[];
  coachingRestrictions?:{entryId:string;eventId:string;roundId:string;reason:string}[];
};

export function goalDefinition(goal:Goal):GoalDefinition {
  return {type:goal.type,target:goal.target,startsOn:goal.startsOn??'',due:goal.due,text:goal.text,
    ...(goal.criteria?{criteria:goal.criteria}:{}),...(goal.activitySource?{activitySource:goal.activitySource}:{}),...(goal.unit?{unit:goal.unit}:{})};
}
/** Property order is not a definition change; environment selection is a set. */
export function sameGoalDefinition(a:GoalDefinition,b:GoalDefinition):boolean {
  const key=(d:GoalDefinition)=>JSON.stringify([d.type,d.target,d.startsOn,d.due,d.text,d.activitySource??null,d.unit??null,d.criteria?[d.criteria.presetId,d.criteria.presetVersion,d.criteria.bow,d.criteria.distance,d.criteria.unit,d.criteria.face,[...d.criteria.environments].sort(),d.criteria.doubleOnly]:null]);
  return key(a)===key(b);
}

const boundedText=(value:unknown,max:number,empty=false):value is string=>typeof value==='string'&&value.length<=max&&(empty||!!value.trim());
export function validateGoalDefinition(def:GoalDefinition):string[] {
  const errors:string[]=[];
  if(!def||typeof def!=='object')return ['A goal definition is required.'];
  if(!['score','activity','process'].includes(def.type))errors.push('Choose a score, activity, or process goal.');
  if(!Number.isFinite(def.target)||def.target<=0||def.target>1e9)errors.push('The target must be a finite positive amount up to one billion.');
  if(!isClassificationDate(def.startsOn)||!isClassificationDate(def.due))errors.push('Goal dates must be real calendar dates.');
  else if(def.startsOn>def.due)errors.push('The due date cannot precede the start date.');
  if(!boundedText(def.text,2000,true))errors.push('Goal text must be at most 2000 characters.');
  if(def.type==='score'){
    const c=def.criteria;
    if(!c)errors.push('A score goal requires explicit comparable shooting conditions.');
    else{
      if(!boundedText(c.presetId,200)||!Number.isSafeInteger(c.presetVersion)||c.presetVersion<1)errors.push('A pinned scoring preset is required.');
      if(!boundedText(c.bow,200)||!boundedText(c.face,200)||!Number.isFinite(c.distance)||c.distance<=0||c.distance>1000||!['m','yd'].includes(c.unit))errors.push('A known bow, distance, unit, and face are required.');
      if(!Array.isArray(c.environments)||!c.environments.length||c.environments.length>2||new Set(c.environments).size!==c.environments.length||c.environments.some(e=>e!=='practice'&&e!=='competition'))errors.push('Choose distinct practice or competition environments.');
      if(typeof c.doubleOnly!=='boolean')errors.push('The double-scoring filter must be explicit.');
    }
    if(def.activitySource!==undefined)errors.push('Score goals cannot use activity evidence.');
    if(def.unit!==undefined&&def.unit!=='points')errors.push('Score goals use points.');
  }else if(def.type==='activity'||def.type==='process'){
    if(def.criteria!==undefined)errors.push('Activity and process goals do not derive evidence from scores.');
    if(def.activitySource!=='declared')errors.push('Activity and process goals require declared evidence.');
    if(!boundedText(def.unit,80)||def.unit!==def.unit.trim())errors.push('Declare the activity unit.');
  }
  return errors;
}

type ChainRecord={id:string;sequence:number;previousId?:string};
/** Append order is explicit. Clock order and array order cannot resolve a fork. */
function resolveChain<T extends ChainRecord>(records:readonly T[]):{status:'resolved';head:T}|{status:'missing'|'ambiguous';reason:string}{
  if(!records.length)return {status:'missing',reason:'No declaration has been recorded.'};
  if(records.length>10000)return {status:'ambiguous',reason:'History exceeds the supported bound.'};
  const ordered=[...records].sort((a,b)=>a.sequence-b.sequence);
  const ids=new Set<string>();
  for(let index=0;index<ordered.length;index++){
    const item=ordered[index];
    if(!item.id||ids.has(item.id)||item.sequence!==index+1||(index===0?item.previousId!==undefined:item.previousId!==ordered[index-1].id))return {status:'ambiguous',reason:'History has a duplicate, fork, missing predecessor, or sequence gap.'};
    ids.add(item.id);
  }
  return {status:'resolved',head:ordered[ordered.length-1]};
}
export function latestActivity(declarations:readonly ActivityDeclaration[],scope:{eventId:string;roundId:string}):{status:'resolved';declaration:ActivityDeclaration}|{status:'missing'|'ambiguous';reason:string}{
  const selected=declarations.filter(item=>item.eventId===scope.eventId&&item.roundId===scope.roundId);
  const result=resolveChain(selected);
  if(result.status!=='resolved')return result;
  if(selected.some(item=>!isClassificationDate(item.occurredOn)||!['practice','competition','unknown'].includes(item.environment)))return {status:'ambiguous',reason:'Activity history contains an invalid date or environment.'};
  return {status:'resolved',declaration:result.head};
}
export function latestGoalEvidence(evidence:readonly GoalEvidence[]):{resolved:GoalEvidence[];excluded:{id:string;reason:string}[]}{
  const roots=new Map<string,GoalEvidence[]>(),resolved:GoalEvidence[]=[],excluded:{id:string;reason:string}[]=[];
  const duplicateIds=new Set<string>(),ids=new Set<string>();
  for(const item of evidence){if(ids.has(item.id))duplicateIds.add(item.id);ids.add(item.id);const list=roots.get(item.rootId)??[];list.push(item);roots.set(item.rootId,list);}
  for(const [rootId,records] of roots){
    const result=resolveChain(records),first=records.find(item=>item.sequence===1);
    const identity=first&&JSON.stringify([first.rootId,first.goalId,first.archerId,first.actorId,first.kind,first.unit]);
    const invalid=records.some(item=>duplicateIds.has(item.id)||JSON.stringify([item.rootId,item.goalId,item.archerId,item.actorId,item.kind,item.unit])!==identity||!isClassificationDate(item.occurredOn)||!Number.isFinite(item.quantity)||item.quantity<=0||item.quantity>1e9||!Number.isSafeInteger(item.goalVersion)||item.goalVersion<1||!['confirmed','retracted'].includes(item.status));
    if(result.status!=='resolved'||!first||first.id!==rootId||first.status!=='confirmed'||invalid)excluded.push({id:rootId,reason:result.status==='resolved'?'Evidence identity, author, unit, date, or amount is inconsistent.':result.reason});
    else resolved.push(result.head);
  }
  return {resolved,excluded};
}

function definitionHistoryIssue(goal:Goal):string|null {
  if(!goal.history||goal.revision===undefined)return 'This legacy goal needs an explicit versioned definition before progress can be established.';
  if(goal.history.length<1||goal.history.length>200||goal.revision!==goal.history.length)return 'Goal revision history is incomplete.';
  const ids=new Set<string>(),first=goal.history[0].definition;
  for(let index=0;index<goal.history.length;index++){
    const record=goal.history[index],definition=record.definition;
    if(record.version!==index+1||ids.has(record.id)||record.actorId!==goal.authorId||validateGoalDefinition(definition).length||definition.type!==first.type||definition.activitySource!==first.activitySource||definition.unit!==first.unit)return 'Goal revision history is invalid or changed its author, evidence kind, or unit.';
    ids.add(record.id);
  }
  if(!sameGoalDefinition(goal.history.at(-1)!.definition,goalDefinition(goal)))return 'The goal head does not match its latest definition.';
  return null;
}

/** A higher revision cannot silently replace a different current record identity. */
function scoreIdentityIssue(scores:readonly ScoreEnd[]):boolean {
  const logicalIds=new Map<string,string>(),versions=new Map<string,string>(),idScopes=new Map<string,string>();
  for(const score of scores){
    const scope=JSON.stringify([score.eventId,roundIdOf(score),score.entryId,score.keeperId,score.slot,score.end]);
    if(!Number.isSafeInteger(score.revision)||score.revision<1||logicalIds.has(scope)&&logicalIds.get(scope)!==score.id||idScopes.has(score.id)&&idScopes.get(score.id)!==scope)return true;
    logicalIds.set(scope,score.id);idScopes.set(score.id,scope);
    const version=JSON.stringify([score.id,score.revision]);
    const content=JSON.stringify([scope,score.marks.map(mark=>[mark.id,mark.symbol]),score.sortedImport,score.orderKnown,score.outOfOrder,score.source,score.actorId,score.receivedAt,score.policyDeclarationId??null,score.laneVisitId??null,score.writtenTotal??null,score.evidenceId??null,score.evidencePage??null,score.conflict??false,score.contextReview?[score.contextReview.expectedVisitId,score.contextReview.reason]:null]);
    if(versions.has(version)&&versions.get(version)!==content)return true;
    versions.set(version,content);
  }
  return false;
}

export type ProgressSetup=Pick<GoalCriteria,'presetId'|'presetVersion'|'bow'|'distance'|'unit'|'face'>;
export type ProgressRecord={
  id:string;eventId:string;roundId:string;entryId:string;
  eventName:string;roundName:string;occurredOn:string|null;environment:ActivityEnvironment;
  policy:'single'|'double'|null;setup:ProgressSetup|null;format:{name:string;ends:number;arrowsPerEnd:number;maximum:number}|null;
  completeEnds:number|null;
  achievement?:GoalProgress['included'][number];reason?:string;uncertain?:boolean;
};
const recordKey=(r:{eventId:string;roundId?:string;entryId:string})=>JSON.stringify([r.eventId,roundIdOf(r),r.entryId]);

/** One eligibility decision for a goal, best and trend. Only use the caller's
 * authorized bootstrap. Opaque rounds never yield even partial measures. */
export function progressRecords(data:CoachingData,archerId:string,goal?:Goal):ProgressRecord[]{
  const entries=new Map<string,CoachingData['entries'][number]>(),conflicts=new Set<string>();
  const records=new Map<string,ScoreEnd[]>(),rows:ProgressRecord[]=[];
  for(const entry of data.entries.filter(item=>item.archerId===archerId)){
    const key=JSON.stringify([entry.eventId,entry.id]),previous=entries.get(key);
    if(previous&&JSON.stringify(previous)!==JSON.stringify(entry))conflicts.add(key);
    entries.set(key,entry);
  }
  for(const score of data.scores){
    if(!entries.has(JSON.stringify([score.eventId,score.entryId])))continue;
    const key=recordKey(score),group=records.get(key)??[];
    group.push(score);records.set(key,group);
  }
  const hidden=new Set(data.coachingRestrictions?.map(recordKey)),seen=new Set<string>();
  for(const [key,entry] of entries){
    const event=data.events.find(item=>item.id===entry.eventId);
    const candidates=event?roundsForEvent(data,event):[undefined];
    for(const round of candidates){
      const id=round?recordKey({entryId:entry.id,eventId:entry.eventId,roundId:round.id}):entry.id;
      if(seen.has(id))continue;
      seen.add(id);
      const row:ProgressRecord={id,eventId:entry.eventId,roundId:round?.id??'',entryId:entry.id,
        eventName:event?.name??'',roundName:round?.name??'',occurredOn:null,environment:'unknown',policy:null,
        format:null,setup:null,completeEnds:null};
      rows.push(row);
      const exclude=(reason:string,uncertain=false)=>{row.reason=reason;row.uncertain=uncertain;};
      if(hidden.has(id)){exclude('This round is restricted by independent-keeper privacy.',true);continue;}
      if(conflicts.has(key)){exclude('Conflicting copies of this entry require review.',true);continue;}
      if(!event||!round){exclude('The event context is unavailable.',true);continue;}
      const activity=latestActivity(data.activityDeclarations??[],{eventId:event.id,roundId:round.id});
      if(activity.status!=='resolved'){exclude(activity.reason,true);continue;}
      const declaration=activity.declaration;
      row.occurredOn=declaration.occurredOn;row.environment=declaration.environment;
      if(declaration.environment==='unknown'){exclude('The activity environment is unknown.',true);continue;}
      const criteria=goal?.criteria;
      if(criteria&&!criteria.environments.includes(declaration.environment)){exclude('The declared environment is outside this goal.');continue;}
      if(goal&&(declaration.occurredOn<goal.startsOn!||declaration.occurredOn>goal.due)){exclude('The activity is outside this goal’s date range.');continue;}
      if(entry.status!=='accepted'){exclude('This entry is not accepted.');continue;}
      const preset=roundPreset(data,round);
      if(!preset){exclude('The pinned scoring format is unavailable.',true);continue;}
      if(criteria&&(preset.id!==criteria.presetId||preset.version!==criteria.presetVersion)){exclude('The pinned scoring format does not match this goal.');continue;}
      row.format={name:preset.name,ends:preset.ends,arrowsPerEnd:preset.arrowsPerEnd,maximum:Math.max(...preset.marks.map(m=>m.points))*preset.ends*preset.arrowsPerEnd};
      if(!round.policyDeclarations.length||round.legacyCaptureAmbiguous){exclude('The historical scoring requirements are unknown.',true);continue;}
      const policy=row.policy=roundPolicy(round);
      if(criteria?.doubleOnly&&policy!=='double'){exclude('This goal requires a fulfilled double-scoring policy.');continue;}
      const raw=records.get(id)??[];
      if(scoreIdentityIssue(raw)){exclude('Conflicting score identities or revisions require review.',true);continue;}
      const scores=latestScores(raw);
      if(scores.some(score=>!score.policyDeclarationId||!round.policyDeclarations.some(item=>item.id===score.policyDeclarationId))){
        exclude('The historical scoring requirements were not captured.',true);continue;
      }
      const result=entryResult(entry,scores,preset,policy,round.id);
      row.completeEnds=result.completeEnds;
      const projection=capturedEntryProjection(entry,scores,data.laneVisits,round.id,{classificationOverlay:!!round.classificationPolicy});
      if(projection.contextStatus==='known'){
        const {bow,distance,unit,face}=projection.entry;
        row.setup={presetId:preset.id,presetVersion:preset.version,bow,distance,unit:unit!,face:face!};
      }
      if(result.status!=='valid'||result.completeEnds!==preset.ends){exclude('The result is '+result.status+'; a complete valid result is required.');continue;}
      if(!row.setup){exclude(projection.reason??'Historical shooting conditions are unresolved.',true);continue;}
      if(criteria&&(['bow','distance','unit','face'] as const).some(k=>projection.entry[k]!==criteria[k])){exclude('Captured shooting conditions do not match this goal.');continue;}
      if(round.classificationPolicy){
        const ranking=standings([entry],scores,preset,policy,round.id,data.laneVisits,{round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]})[0];
        if(ranking.classificationStatus!=='eligible'){exclude('The configured event eligibility is unresolved or not met.');continue;}
      }
      if(declaration.environment==='competition'&&(!round.publication||round.status!=='closed'||!round.publication.snapshotId)){exclude('Competition achievements require the current official round publication.');continue;}
      row.achievement={id,label:[declaration.occurredOn,event.name,round.name].join(' · '),value:result.total,
        source:(declaration.environment==='practice'?'Completed practice':'Official competition')+' · '+(policy==='double'?'Double scoring':'Single record'),
        scoreRefs:scores.map(score=>({id:score.id,revision:score.revision})),activityDeclarationId:declaration.id,
        ...(declaration.environment==='competition'?{publicationSnapshotId:round.publication!.snapshotId}:{})};
    }
  }
  return rows;
}

/** Input must already be authorization-filtered. Restricted rounds are opaque, including derived totals. */
export function evaluateGoal(goal:Goal,data:CoachingData):GoalProgress {
  const definition=goalDefinition(goal),progress:GoalProgress={status:'no-data',value:null,target:goal.target,qualifying:0,included:[],excluded:[],definitionVersion:goal.revision??0,sourceRevision:data.revision};
  const issues=validateGoalDefinition(definition),historyIssue=issues.length?null:definitionHistoryIssue(goal);
  if(issues.length||historyIssue){progress.status='unknown';progress.excluded.push({id:goal.id,reason:historyIssue??issues.join(' ')});return progress;}
  let uncertain=false;
  if(goal.type!=='score'){
    const records=(data.goalEvidence??[]).filter(item=>item.goalId===goal.id),history=latestGoalEvidence(records);
    progress.excluded.push(...history.excluded);
    uncertain=history.excluded.length>0;
    for(const item of history.resolved){
      const sourceValid=records.filter(record=>record.rootId===item.rootId).every(record=>{const source=goal.history!.find(revision=>revision.version===record.goalVersion)?.definition;return source&&source.type===goal.type&&source.unit===goal.unit&&source.activitySource==='declared';});
      const reason=item.archerId!==goal.archerId?'Evidence belongs to another archer.':item.status==='retracted'?'Declared evidence was retracted.':!sourceValid?'The source goal definition or declared unit is unavailable.':item.kind!==goal.type||item.unit!==goal.unit?'The evidence kind or unit does not match this goal.':item.occurredOn<definition.startsOn||item.occurredOn>goal.due?'Evidence is outside this goal’s date range.':null;
      if(!sourceValid)uncertain=true;
      if(reason)progress.excluded.push({id:item.rootId,reason});
      else progress.included.push({id:item.rootId,label:`${item.occurredOn} · ${item.quantity} ${item.unit}`,value:item.quantity,source:`Declared ${item.kind} evidence · ${item.actorName}`});
    }
  }else{
    for(const row of progressRecords(data,goal.archerId,goal)){
      if(row.achievement)progress.included.push(row.achievement);
      else{
        progress.excluded.push({id:row.id,reason:row.reason!});
        if(row.uncertain)uncertain=true;
      }
    }
  }
  progress.qualifying=progress.included.length;
  if(progress.qualifying){progress.value=goal.type==='score'?Math.max(...progress.included.map(item=>item.value)):progress.included.reduce((sum,item)=>sum+item.value,0);progress.status=progress.value>=goal.target?'achieved':'in-progress';}
  else if(uncertain)progress.status='unknown';
  return progress;
}
