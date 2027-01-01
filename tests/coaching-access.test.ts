import {describe,expect,it} from 'vitest';
import type {ActivityDeclaration,Bootstrap,GoalEvidence,Grant,LaneVisit,Note,Round,ScoreEnd,User} from '../src/domain/types';
import {createSampleData} from '../src/domain/seed';
import {analyzeRound,aggregateRounds,compareRoundSets} from '../src/domain/analysis';
import {canManageProgress,canReadCoachingScope,filterBootstrap} from '../src/server/access';

const at='2026-11-21T00:00:00.000Z';
function fixture(){
  const user:User={id:'coach',name:'Synthetic coach',email:'coach@example.test',roles:['coach']};
  const data:Bootstrap={siteId:'site',generation:1,revision:1,user,...createSampleData('coaching-access')};
  const entry=data.entries[0],person=data.people.find(person=>person.id===entry.archerId)!,event=data.events.find(event=>event.id===entry.eventId)!;
  person.coachIds=[user.id];
  const preset=data.presets.find(preset=>preset.id===event.presetId&&preset.version===event.presetVersion)!;preset.ends=2;preset.openingEnds=1;preset.closingEnds=1;
  const round:Round={id:event.id,eventId:event.id,name:'Synthetic practice',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',policyDeclarations:[{id:'initial-double',policy:'double',kind:'initial',effectiveAt:at,actorId:'admin',scope:'whole-round'}]};data.rounds=[round];
  const visit:LaneVisit={id:'visit',eventId:event.id,roundId:round.id,entryId:entry.id,groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber},sequence:1,at,actorId:'admin'};data.laneVisits=[visit];
  const grant:Grant={id:'independent-grant',userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,roundId:round.id,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  const score=(slot:'A'|'B',end:number,complete=true):ScoreEnd=>({id:`score-${slot}-${end}`,eventId:event.id,roundId:round.id,entryId:entry.id,keeperId:slot==='A'?user.id:'other-keeper',keeperName:slot==='A'?user.name:'Other keeper',slot,end,marks:(complete?['10','8','7']:['9']).map((symbol,index)=>({id:String(index),symbol})),revision:1,lastOperationId:`op-${slot}-${end}`,orderKnown:true,outOfOrder:false,source:'digital',actorId:slot==='A'?user.id:'other',clientAt:at,receivedAt:at,laneVisitId:visit.id});
  const note=(end:number|null):Note=>({id:'note-'+end,eventId:event.id,roundId:round.id,entryId:entry.id,end,text:'Private observation with original context.',authorId:user.id,authorName:user.name,createdAt:at,updatedAt:at});
  data.notes=[note(1),note(2),note(null)];data.goals=[{id:'goal',archerId:person.id,type:'score',target:50,due:'2026-12-01',text:'Private score goal',authorId:user.id,createdAt:at}];
  const scope={archerId:person.id,eventId:event.id,roundId:round.id,entryId:entry.id};
  return {data,user,entry,person,event,preset,round,grant,score,scope};
}

describe('private coaching relationship and independent keeper boundaries',()=>{
  it('removes authored observations and progress after the current coaching relationship is revoked',()=>{
    const {data,user,person,scope}=fixture();
    expect(canReadCoachingScope(user,data,scope)).toBe(true);expect(filterBootstrap(data,user).notes).toHaveLength(3);
    person.coachIds=[];
    expect(canManageProgress(user,person,data)).toBe(false);expect(canReadCoachingScope(user,data,scope)).toBe(false);
    const revoked=filterBootstrap(data,user);expect(revoked.notes).toEqual([]);expect(revoked.goals).toEqual([]);expect(revoked.entries).toEqual([]);
  });
  it('permits only current scoped coaches and participant guardians, never selection alone',()=>{
    const {data,person,scope}=fixture(),guardian:User={id:'guardian',name:'Guardian',email:'guardian@example.test',roles:['participant']},outsider:User={id:'outsider',name:'Outside coach',email:'outside@example.test',roles:['coach']};
    person.guardianIds=[guardian.id];
    expect(canManageProgress(guardian,person,data)).toBe(true);expect(canReadCoachingScope(guardian,data,scope)).toBe(true);
    // These notes say neither who they were for nor that they were shared, so they stay with the coach.
    expect(filterBootstrap(data,guardian).notes).toEqual([]);data.notes[0].shared=true;data.notes[1].side='archer';expect(filterBootstrap(data,guardian).notes.map(note=>note.end)).toEqual([1,2]);
    expect(canReadCoachingScope(outsider,data,scope)).toBe(false);expect(filterBootstrap(data,outsider).goals).toEqual([]);
    person.guardianIds=[];expect(filterBootstrap(data,guardian).notes).toEqual([]);
    data.cohorts=[{id:'permitted-cohort',name:'Assigned roster',archerIds:[person.id],coachIds:[outsider.id]}];expect(canReadCoachingScope(outsider,data,scope)).toBe(true);
    data.cohorts[0].archerIds=[];expect(canReadCoachingScope(outsider,data,scope)).toBe(false);
  });
  it('withholds authored notes and goal text under combined keeper/coach/admin roles until the current end is complete and received',()=>{
    for(const roles of [['coach','scorer'],['admin','scorer']] as User['roles'][]){
      const {data,user,grant,score,scope}=fixture();user.roles=roles;data.grants=[grant];data.scores=[score('A',1),score('B',1,false)];
      expect(canReadCoachingScope(user,data,{...scope,end:1})).toBe(false);
      const blind=filterBootstrap(data,user);expect(blind.notes).toEqual([]);expect(blind.goals).toEqual([]);expect(blind.scores.map(score=>score.slot)).toEqual(['A']);
      expect(blind.coachingRestrictions).toEqual([{entryId:scope.entryId,eventId:scope.eventId,roundId:scope.roundId,reason:expect.stringContaining('both scorers')}]);
      data.scores[1]=score('B',1);data.scores[1].receivedAt='';expect(canReadCoachingScope(user,data,{...scope,end:1})).toBe(false);
      data.scores[1]=score('B',1);expect(canReadCoachingScope(user,data,{...scope,end:1})).toBe(true);expect(canReadCoachingScope(user,data,scope)).toBe(false);
      expect(filterBootstrap(data,user).notes.map(note=>note.end)).toEqual([1]);expect(filterBootstrap(data,user).goals).toEqual([]);
      data.scores.push(score('A',2),score('B',2));expect(canReadCoachingScope(user,data,scope)).toBe(true);expect(filterBootstrap(data,user).notes).toHaveLength(3);expect(filterBootstrap(data,user).goals).toHaveLength(1);expect(filterBootstrap(data,user).coachingRestrictions).toEqual([]);
      data.scores[1]={...data.scores[1],revision:2,marks:[{id:'new-incomplete',symbol:'10'}]};expect(canReadCoachingScope(user,data,{...scope,end:1})).toBe(false);
    }
  });
  it('keeps the independent boundary after a double-to-single ruling and excludes restricted completed benchmarks',()=>{
    const {data,user,grant,score,scope,round,preset}=fixture();data.grants=[grant];data.scores=[score('A',1),score('A',2),score('B',1,false)];
    round.policyDeclarations.push({id:'single-ruling',policy:'single',kind:'ruling',reason:'Synthetic whole-round ruling.',actorId:'admin',effectiveAt:at,scope:'whole-round'});
    const filtered=filterBootstrap(data,user);expect(filtered.scores.map(score=>score.slot)).toEqual(['A','A']);expect(filtered.notes).toEqual([]);expect(filtered.goals).toEqual([]);
    expect(canReadCoachingScope(user,data,scope)).toBe(false);
    const options={entryId:scope.entryId,eventId:scope.eventId,roundId:scope.roundId,laneVisits:data.laneVisits,recordPolicy:'single' as const};
    expect(analyzeRound(filtered.scores,preset,options).eligible).toBe(true); // A filtered array cannot prove that an independent copy is absent.
    const restricted=analyzeRound(data.scores,preset,{...options,restricted:true});
    expect(restricted).toMatchObject({restricted:true,eligible:false,total:0,knownArrows:0,arrowMean:null,context:{comparable:false,segments:[]},orderSources:[],recovery:{opportunities:0,successes:0,rate:null}});
    expect(aggregateRounds([restricted],{includeProvisional:true})).toMatchObject({rounds:0,activeRounds:0,excludedRounds:1,meanScore:null,arrows:0,reason:expect.stringContaining('can’t see yet')});
    expect(compareRoundSets([restricted],[restricted],{includeProvisional:true}).difference.meanScore).toBeNull();
    grant.revoked=true;expect(canReadCoachingScope(user,data,scope)).toBe(true);expect(filterBootstrap(data,user).coachingRestrictions).toEqual([]);
  });
  it('does not infer independent keeping from a single-record practice grant or an unrelated round',()=>{
    const {data,user,grant,score,scope,round}=fixture();round.policyDeclarations[0].policy='single';data.grants=[grant];data.scores=[score('A',1)];
    expect(canReadCoachingScope(user,data,scope)).toBe(true);expect(filterBootstrap(data,user).goals).toHaveLength(1);
    const other={...round,id:'unrelated-round',ordinal:2,policyDeclarations:[{...round.policyDeclarations[0],id:'other-double',policy:'double' as const}]};data.rounds!.push(other);data.grants.push({...grant,id:'other-grant',roundId:other.id});
    expect(canReadCoachingScope(user,data,{...scope,end:1})).toBe(true);expect(canReadCoachingScope(user,data,{archerId:scope.archerId})).toBe(false);
    expect(filterBootstrap(data,user).coachingRestrictions?.map(restriction=>restriction.roundId)).toEqual([other.id]);
  });
  it('filters declared activity by its round and keeps goal evidence behind the same current relationship and privacy gate',()=>{
    const {data,user,entry,person,event,round,grant,score}=fixture();
    const declaration:ActivityDeclaration={id:'activity',eventId:event.id,roundId:round.id,sequence:1,environment:'practice',occurredOn:'2026-11-21',actorId:'admin',at,reason:'Declared practice.',requestHash:'private-operation-hash'};
    const evidence:GoalEvidence={id:'goal-evidence',rootId:'goal-evidence',goalId:data.goals[0].id,goalVersion:1,archerId:person.id,sequence:1,kind:'activity',quantity:3,unit:'sessions',occurredOn:'2026-11-21',text:'Private declared progress',status:'confirmed',actorId:user.id,actorName:user.name,at,reason:'Initial declaration.',requestHash:'private-evidence-hash'};
    data.activityDeclarations=[declaration,{...declaration,id:'missing-round',roundId:'missing'}, {...declaration,id:'other-event',eventId:'other-event'}];
    data.goalEvidence=[evidence,{...evidence,id:'orphan',rootId:'orphan',goalId:'missing'}, {...evidence,id:'other-person',rootId:'other-person',archerId:'other-person'}];
    const permitted=filterBootstrap(data,user);
    expect(permitted.activityDeclarations).toEqual([{...declaration,requestHash:''}]);
    expect(permitted.goalEvidence).toEqual([{...evidence,requestHash:''}]);
    data.grants=[grant];data.scores=[score('A',1)];
    const blind=filterBootstrap(data,user);expect(blind.entries.some(candidate=>candidate.id===entry.id)).toBe(true);expect(blind.goalEvidence).toEqual([]);expect(blind.activityDeclarations).toHaveLength(1);
    grant.revoked=true;person.coachIds=[];
    const revoked=filterBootstrap(data,user);expect(revoked.goalEvidence).toEqual([]);expect(revoked.activityDeclarations).toEqual([]);
  });
  it('allows a participant guardian to use received records for their archer while preserving keeper blindness',()=>{
    const {data,person,grant,score}=fixture(),guardian:User={id:'guardian',name:'Guardian',email:'guardian@example.test',roles:['participant']};
    person.guardianIds=[guardian.id];data.scores=[score('A',1),score('B',1,false),{...score('A',2),receivedAt:''}];
    expect(filterBootstrap(data,guardian).scores.map(record=>record.id)).toEqual(['score-A-1','score-B-1']);
    data.grants=[{...grant,userId:guardian.id}];
    expect(filterBootstrap(data,guardian).scores.map(record=>record.slot)).toEqual(['A','A']);
    expect(filterBootstrap(data,guardian).goals).toEqual([]);
    person.guardianIds=[];data.grants=[];expect(filterBootstrap(data,guardian).scores).toEqual([]);
  });
});
