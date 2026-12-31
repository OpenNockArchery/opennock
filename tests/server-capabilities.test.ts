import {describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {grantAllows,type Bootstrap,type Grant,type ScoreEnd,type User} from '../src/domain/types';
import {canCorrectScore,canSeeEvidence,canSeeScore,filterBootstrap} from '../src/server/access';
import type {OrderRecord} from '../src/domain/shooting-order';

function fixture() {
  const user:User={id:'adult',name:'Synthetic adult',email:'adult@example.test',roles:['scorer','coach']};
  const data:Bootstrap={siteId:'site',generation:1,revision:0,user,...createSampleData('capabilities')};
  const entry=data.entries[0],event=data.events[0];event.recordPolicy='double';
  const grant:Grant={id:'grant',userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  const score:ScoreEnd={id:'score',eventId:event.id,entryId:entry.id,keeperId:user.id,keeperName:user.name,slot:'A',end:1,marks:['9','8','10'].map((symbol,i)=>({id:String(i),symbol})),revision:1,lastOperationId:'op',orderKnown:true,outOfOrder:false,source:'digital',actorId:user.id,clientAt:'2026-11-21T00:00:00.000Z',receivedAt:'2026-11-21T00:00:01.000Z'};
  data.grants=[grant];data.scores=[score];
  return {data,user,grant,score,entry,event};
}

describe('separately scoped tasks',()=>{
  it('keeps shooting-order preferences private and declarations within the owned scoring scope',()=>{
    const {data,user,grant,entry,event}=fixture();
    const declaration={id:crypto.randomUUID(),revision:1,firstEnd:1,enabled:true,actorId:user.id,at:new Date().toISOString(),kind:'initial' as const};
    const record:OrderRecord={id:'own-order',eventId:event.id,roundId:event.id,entryId:entry.id,keeperId:user.id,slot:'A',source:'digital',revision:1,history:[declaration]};
    const preference={id:'own-preference',keeperId:user.id,archerId:entry.archerId,revision:1,enabled:true,actorId:user.id,at:declaration.at,commandId:crypto.randomUUID()};
    data.orderPreferences=[preference,{...preference,id:'partner-preference',keeperId:'other'}];
    data.orderRecords=[record,{...record,id:'partner-order',keeperId:'other',slot:'B'},{...record,id:'paper-order',source:'paper',history:[{...declaration,enabled:false}]},{...record,id:'other-round',roundId:'unassigned-round'}];
    for(const roles of [['scorer','coach'],['admin']] as User['roles'][]){
      user.roles=roles;
      const visible=filterBootstrap(data,user);
      expect(visible.orderPreferences).toEqual([preference]);expect(visible.orderRecords).toEqual([record]);
    }
    grant.actions=['check-in'];expect(filterBootstrap(data,user).orderRecords).toEqual([]);
    grant.actions=['correct'];expect(filterBootstrap(data,user).orderRecords).toEqual([record]);
    grant.revoked=true;expect(filterBootstrap(data,user).orderRecords).toEqual([]);
    user.roles=['scorer'];expect(filterBootstrap(data,user).orderPreferences).toEqual([]);
  });
  it('does not turn organizer navigation or private management history into scoring or roster access',()=>{
    const {data,user,grant,score}=fixture();
    data.hasEventAccess=true;
    // These deliberately untrusted collections must never survive a spread,
    // even if a future caller supplies them to the bootstrap filter.
    data.eventHosts=[{privateHost:'hidden'}] as unknown as Bootstrap['eventHosts'];
    data.eventAuthorities=[{userId:user.id,actions:['register']}] as unknown as Bootstrap['eventAuthorities'];
    data.eventRegistrations=[{decisionReason:'Private decline reason'}] as unknown as Bootstrap['eventRegistrations'];
    score.marks=score.marks.slice(0,1);
    const partner={...score,id:'partner',keeperId:'other',slot:'B' as const,marks:['10','10','10'].map((symbol,i)=>({id:'other-'+i,symbol}))};
    data.scores.push(partner);
    expect(canSeeScore(user,partner,data)).toBe(false);
    const filtered=filterBootstrap(data,user);
    expect(filtered.scores.map(row=>row.id)).toEqual([score.id]);
    expect(filtered.eventHosts).toBeUndefined();expect(filtered.eventAuthorities).toBeUndefined();expect(filtered.eventRegistrations).toBeUndefined();
    expect(JSON.stringify(filtered)).not.toContain('Private decline reason');
    grant.revoked=true;const organizerOnly=filterBootstrap(data,user);
    expect(organizerOnly.entries).toEqual([]);expect(organizerOnly.people).toEqual([]);expect(organizerOnly.scores).toEqual([]);
  });

  it('keeps legacy scoring access but does not infer check-in or correction authority',()=>{
    const {data,user,grant,score}=fixture();
    expect(grantAllows(grant,'score')).toBe(true);
    expect(grantAllows(grant,'check-in')).toBe(false);
    expect(grantAllows(grant,'correct')).toBe(false);
    expect(canSeeScore(user,score,data)).toBe(true);
    expect(canCorrectScore(user,score,data)).toBe(false);
    data.people[0].coachIds=[user.id];
    expect(canCorrectScore(user,score,data)).toBe(false);
    data.grants=[];
    expect(canSeeScore(user,score,data)).toBe(true);
    expect(canCorrectScore(user,score,data)).toBe(false);
  });

  it('does not expose marks or original evidence to check-in-only assignments',()=>{
    const {data,user,grant,score,entry,event}=fixture();grant.actions=['check-in'];
    data.arrivals=[{id:'own',eventId:event.id,archerId:entry.archerId,arrived:true,notes:'',actorId:user.id,at:score.receivedAt},{id:'outside',eventId:event.id,archerId:data.people[1].id,arrived:true,notes:'private',actorId:user.id,at:score.receivedAt}];
    expect(canSeeScore(user,score,data)).toBe(false);
    const evidence={id:'evidence',name:'original.pdf',mimeType:'application/pdf',bytes:1,hash:'hash',eventId:event.id,entryId:entry.id,slot:'A' as const,kind:'scorecard' as const,pageCount:1,pages:[],createdAt:score.receivedAt,expiresAt:null,hold:false,keep:false,jobStatus:'review' as const,actorId:user.id};
    expect(canSeeEvidence(user,evidence,data)).toBe(false);
    const filtered=filterBootstrap(data,user);
    expect(filtered.entries.map(e=>e.id)).toEqual([entry.id]);
    expect(filtered.arrivals?.map(a=>a.id)).toEqual(['own']);
    expect(filtered.scores).toEqual([]);
  });

  it('grants formal correction only for the authorized record and active scope',()=>{
    const {data,user,grant,score}=fixture();grant.actions=['correct'];
    expect(canCorrectScore(user,score,data)).toBe(true);
    expect(canCorrectScore(user,{...score,keeperId:'other',slot:'B'},data)).toBe(false);
    grant.revoked=true;expect(canCorrectScore(user,score,data)).toBe(false);
    grant.revoked=false;grant.expiresAt='2000-01-01T00:00:00.000Z';expect(canCorrectScore(user,score,data)).toBe(false);
  });

  it('keeps an administrator with an independent scoring assignment from correcting the partner',()=>{
    const {data,user,grant,score}=fixture();user.roles=['admin'];
    const partner:ScoreEnd={...score,id:'partner',keeperId:'other',slot:'B'};data.scores.push(partner);
    expect(canSeeScore(user,partner,data)).toBe(true);
    expect(canCorrectScore(user,partner,data)).toBe(false);
    expect(canCorrectScore(user,score,data)).toBe(true);
    grant.revoked=true;expect(canCorrectScore(user,partner,data)).toBe(true);
  });
});
