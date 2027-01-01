import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap,Preset} from '../src/domain/types';
import {buildShootSetupPlan,runShootSetupPlan,type ShootSetupInput,type ShootSetupPlan,type ShootSetupStep} from '../src/client/shoot-setup';
import {checkedPracticeScorers,type PracticeScorerRequest} from '../src/client/practice-scorers';
import {ApiFailure} from '../src/client/api';

const at='2026-11-22T20:00:00.000Z';
// Plan the fixed December practice from its fixed setup date, regardless of CI time.
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(Date.parse(at));});
afterEach(()=>{vi.restoreAllMocks();});
it('refuses to issue a grant once the practice scoring window has ended',()=>{
 const {input,data}=fixture();
 vi.mocked(Date.now).mockReturnValue(Date.parse('2026-12-03T23:59:59.000Z'));
 expect(()=>buildShootSetupPlan(input,data)).toThrow('today or a later date');
});
const checkScorers=async({personIds,...scope}:PracticeScorerRequest)=>({...scope,people:personIds.map(personId=>({personId}))});
function fixture(){
 const sample=createSampleData('setup-test'),people=sample.people.slice(0,2);
 const data:Bootstrap={...sample,siteId:'setup-test',generation:2,revision:10,user:{id:'organizer',name:'Organizer',email:'organizer@example.test',roles:['admin']},clubs:[{id:'club',name:'Practice club',revision:1,active:true,history:[]}]};
 const input:ShootSetupInput={club:{id:'club',name:'Practice club',revision:1},name:'Tuesday practice',date:'2026-12-01',timezone:'America/Los_Angeles',ends:10,arrowsPerEnd:3,distance:18,unit:'m',recordPolicy:'single',participants:people.map((person,index)=>({personId:person.id,name:person.name,bow:'Recurve',scorerId:index?'scorer-b':'scorer-a'})),scorers:[{id:'scorer-a',name:'Alice'},{id:'scorer-b',name:'Bob'}]};
 return {data,input};
}
function preset(plan:ShootSetupPlan):Preset {const first=plan.steps.find(s=>s.kind==='preset');if(!first||first.kind!=='preset')throw Error('Missing preset');return first.body.item;}
function eligibleUsers(plan:ShootSetupPlan){return plan.scorers.map(user=>({...user,roles:['scorer']}));}
function activityRound(plan:ShootSetupPlan){return {id:plan.eventId,eventId:plan.eventId,status:'draft',_version:2,presetId:preset(plan).id,presetVersion:1};}
function isPreparation(step:ShootSetupStep):step is Extract<ShootSetupStep,{kind:'preparation'}>{return step.kind==='preparation';}
function configReceipt(plan:ShootSetupPlan,step:ShootSetupStep){if(step.kind!=='configuration')throw Error('Wrong step');const command=step.body,definition=command.definition as {name:string;date:string;timezone:string;presetId:string;presetVersion:number;recordPolicy:'single'|'double'},host={eventId:plan.eventId,host:(command as typeof command&{host:unknown}).host,registrationOpen:false},history=[{id:crypto.randomUUID(),version:1,at,actorId:plan.actorId,actorName:'Organizer',reason:command.reason,commandId:command.commandId,requestHash:'a'.repeat(64),definition:host}];return {siteId:plan.siteId,generation:plan.generation,revision:11,eventId:plan.eventId,recordId:command.id,commandId:command.commandId,kind:'configuration',submitted:command,record:{event:{...definition,id:plan.eventId,version:1,status:'draft'},host:{...host,id:plan.eventId,revision:1,history}}};}

describe('guided shoot commands',()=>{
 it('keeps mixed bows and scorer grants independent of the selected groups',()=>{
  const {input,data}=fixture();
  input.participants[0].group=2;
  input.participants[1].group=1;
  const plan=buildShootSetupPlan(input,data);
  const registrations=plan.steps.filter(s=>s.kind==='registration').map(s=>(s.body as {definition:{entryId:string;bow:string}}).definition);
  const groups=plan.steps.filter(isPreparation).filter(s=>s.body.kind==='group-save').map(s=>s.body.input);
  expect(groups).toMatchObject([{name:'Group 1',laneId:null,entryIds:[registrations[1].entryId]},{name:'Group 2',laneId:null,entryIds:[registrations[0].entryId]}]);
  expect(registrations.map(r=>r.bow)).toEqual(input.participants.map(p=>p.bow));
  input.participants[1].group=0;
  expect(()=>buildShootSetupPlan(input,data)).toThrow('Choose a group');
 });
 it('plans one group, an open first round and disjoint single-record grants',()=>{
  const {data,input}=fixture(),plan=buildShootSetupPlan(input,data),rule=preset(plan);
  expect(rule).toMatchObject({ends:10,arrowsPerEnd:3,distance:18,face:'Not specified',recordPolicy:'single'});
  expect(rule.marks).toEqual(sampleMarks());
  expect(plan.steps.filter(s=>s.kind==='registration')).toHaveLength(2);
  const group=plan.steps.filter(isPreparation).find(s=>s.body.kind==='group-save');
  expect(group?.body.input).toMatchObject({name:'Group 1',entryIds:expect.arrayContaining([expect.any(String),expect.any(String)])});
  expect(plan.steps.filter(isPreparation).map(s=>s.body.kind)).toEqual(['group-save','round-save','round-open','task-save','task-save']);
  const activity=plan.steps.find(s=>s.kind==='activity');
  expect(activity?.body).toMatchObject({eventId:plan.eventId,roundId:plan.eventId,environment:'practice',occurredOn:input.date,expectedPreviousId:null,expectedRevision:null});
  expect(plan.steps.indexOf(activity!)).toBeLessThan(plan.steps.findIndex(s=>s.kind==='preparation'&&s.body.kind==='task-save'));
  const grants=plan.steps.filter(isPreparation).filter(s=>s.body.kind==='task-save').map(s=>s.body.input as {userId:string;keeperId:string;entryIds:string[];slot:string;mode:string;actions:string[]});
  expect(grants.map(g=>g.entryIds.length)).toEqual([1,1]);
  expect(new Set(grants.flatMap(g=>g.entryIds)).size).toBe(2);
  expect(grants.every(g=>g.userId===g.keeperId&&g.slot==='A'&&g.mode==='digital'&&g.actions.join()==='score')).toBe(true);
 });
 it('uses distinct chosen accounts for both copies and rejects identity mistakes',()=>{
  const {data,input}=fixture();input.recordPolicy='double';input.secondScorerId='scorer-b';input.participants=input.participants.slice(0,1);
  const plan=buildShootSetupPlan(input,data),grants=plan.steps.filter(isPreparation).filter(s=>s.body.kind==='task-save').map(s=>s.body.input as {userId:string;keeperId:string;slot:string;entryIds:string[]});
  expect(grants).toHaveLength(2);expect(grants.map(g=>g.slot)).toEqual(['A','B']);expect(grants[0].entryIds).toEqual(grants[1].entryIds);expect(grants.map(g=>g.userId)).toEqual(['scorer-a','scorer-b']);
  expect(grants.every(g=>g.userId===g.keeperId)).toBe(true);
  expect(()=>buildShootSetupPlan({...input,secondScorerId:'scorer-a'},data)).toThrow('Choose a second scorer');
  expect(()=>buildShootSetupPlan({...input,participants:[{...input.participants[0],personId:'missing'}]},data)).toThrow('choose the archer and bow again');
  expect(()=>buildShootSetupPlan({...input,scorers:[{id:'scorer-a',name:'Alice'}]},data)).toThrow('Choose a second scorer');
 });
 it('adds a selected bow to a versioned profile without changing its other fields',()=>{
  const {data,input}=fixture();input.participants=input.participants.slice(0,1);
  data.people[0]={...data.people[0],bowTypes:[],_version:3} as typeof data.people[0];
  const plan=buildShootSetupPlan(input,data),first=plan.steps[0];
  expect(first.kind).toBe('person');
  if(first.kind!=='person')return;
  expect(first.before).toEqual(data.people[0]);
  expect(first.body.item).toEqual({...data.people[0],bowTypes:['Recurve']});
  expect(plan.grantExpiresAt).toMatch(/^2026-12-03T23:59:59\.000Z$/);
 });
 it('accepts a filtered bootstrap without club records, then checks the selected club through managed options',async()=>{
  const {data,input}=fixture();delete data.clubs;
  let plan=buildShootSetupPlan(input,data);const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const read=vi.fn(async(path:string)=>path==='/event-management/options'?{siteId:plan.siteId,generation:plan.generation,revision:10,canCreate:true,clubs:[],presets:[]}:path==='/admin/users'?{users:eligibleUsers(plan)}:{siteId:plan.siteId,generation:plan.generation,presets:[]});
  const post=vi.fn();await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('This club or your access changed');expect(post).not.toHaveBeenCalled();
 });
 it('narrows a full club-list record to the exact managed host reference',()=>{
  const {data,input}=fixture();
  input.club={...input.club,active:true,history:[{id:'prior'}]} as typeof input.club;
  const plan=buildShootSetupPlan(input,data);
  expect(plan.club).toEqual({id:'club',name:'Practice club',revision:1});
 });
});

function sampleMarks(){return createSampleData('marks').presets[0].marks;}
function reads(plan:ShootSetupPlan,currentPresets:()=>Preset[]){return vi.fn(async(path:string)=>{
 if(path==='/bootstrap')return {siteId:plan.siteId,generation:plan.generation,presets:currentPresets()};
 if(path==='/event-management/options')return {siteId:plan.siteId,generation:plan.generation,revision:10,canCreate:true,clubs:[plan.club],presets:[]};
 if(path==='/admin/users')return {users:eligibleUsers(plan)};
 throw Error('Unexpected read '+path);
});}

describe('durable guided setup runner',()=>{
 it('reconciles an ambiguous preset write and retries the exact managed event command',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data),rules:Preset[]=[],configCalls:unknown[]=[];
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const read=reads(plan,()=>rules),post=vi.fn(async(path:string,body:unknown)=>{
   if(path==='/admin/presets'){expect(save).toHaveBeenCalled();rules=[{...preset(plan),_version:1} as Preset];throw Error('Lost preset response');}
   configCalls.push(structuredClone(body));throw Error('Lost event response');
  });
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('Lost event response');
  expect(plan.steps[0]).toMatchObject({done:true,attempted:true});expect(plan.steps[1]).toMatchObject({done:false,attempted:true});
  expect(post.mock.calls.filter(([path])=>path==='/admin/presets')).toHaveLength(1);
  const firstConfig=plan.steps[1];const secondPost=vi.fn(async(path:string,_body:unknown)=>{if(path.includes('configuration'))return configReceipt(plan,firstConfig);throw Error('Stop after event');});
  await expect(runShootSetupPlan(plan,{checkScorers,read,post:secondPost,save})).rejects.toThrow('Stop after event');
  expect(secondPost.mock.calls[0][1]).toEqual(configCalls[0]);
  expect(plan.steps[1].done).toBe(true);expect(plan.steps[2].done).toBe(false);expect(plan.complete).toBe(false);
 });
 it('never overwrites a conflicting preset identity',async()=>{
  const {data,input}=fixture();const plan=buildShootSetupPlan(input,data),read=reads(plan,()=>[{...preset(plan),distance:30}]),post=vi.fn(),save=vi.fn();
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('scoring format changed');expect(post).not.toHaveBeenCalled();
 });
 it('reconciles an ambiguous profile update and refuses to overwrite a changed profile',async()=>{
  const {data,input}=fixture();input.participants=input.participants.slice(0,1);
  data.people[0]={...data.people[0],bowTypes:[],_version:3} as typeof data.people[0];
  let plan=buildShootSetupPlan(input,data),current=structuredClone(data.people[0]) as typeof data.people[0]&{_version:number};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const read=vi.fn(async(path:string)=>path==='/bootstrap'?{siteId:plan.siteId,generation:plan.generation,people:[current],presets:[]}:path==='/admin/users'?{users:eligibleUsers(plan)}:{siteId:plan.siteId,generation:plan.generation,revision:10,canCreate:true,clubs:[plan.club],presets:[]});
  const post=vi.fn(async(path:string,body:unknown)=>{if(path==='/admin/people'){current={...(body as {item:typeof current}).item,_version:4};throw Error('Lost profile response');}throw Error('Stop at preset');});
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('Stop at preset');
  expect(plan.steps[0]).toMatchObject({kind:'person',done:true});expect(post.mock.calls.filter(([path])=>path==='/admin/people')).toHaveLength(1);
  const changed=buildShootSetupPlan(input,data),stale=vi.fn(async(path:string)=>path==='/bootstrap'?{siteId:changed.siteId,generation:changed.generation,people:[{...data.people[0],name:'Updated name',_version:4}],presets:[]} :path==='/admin/users'?{users:eligibleUsers(changed)}:{siteId:changed.siteId,generation:changed.generation,revision:10,canCreate:true,clubs:[changed.club],presets:[]});
  const unsafe=vi.fn();await expect(runShootSetupPlan(changed,{checkScorers,read:stale,post:unsafe,save:vi.fn()})).rejects.toThrow('name or profile changed');expect(unsafe).not.toHaveBeenCalled();
 });
 it('retains the exact pending grant when receipt scope or command is wrong',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data);plan={...plan,steps:plan.steps.map(s=>s.kind==='preparation'&&s.body.kind==='task-save'?s:{...s,done:true})};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);}),read=reads(plan,()=>[preset(plan)]),post=vi.fn(async(_path:string,body:unknown)=>({siteId:'other-site',generation:plan.generation,eventId:plan.eventId,commandId:(body as {commandId:string}).commandId}));
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('Couldn’t confirm this');
  expect(plan.steps.find(s=>s.kind==='preparation'&&s.body.kind==='task-save')).toMatchObject({done:false,attempted:true});expect(plan.complete).toBe(false);
 });
 it('does not send when encrypted draft persistence fails',async()=>{
  const {data,input}=fixture(),plan=buildShootSetupPlan(input,data),post=vi.fn(),read=vi.fn(),save=vi.fn().mockRejectedValue(Error('Storage unavailable'));
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('Storage unavailable');expect(post).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled();
 });
 it('does not write a frozen setup after a chosen scorer loses their role',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data);
  plan={...plan,steps:plan.steps.map((step,index)=>index===0?{...step,attempted:true}:step)};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);}),post=vi.fn();
  const read=vi.fn(async(path:string)=>path==='/event-management/options'?{siteId:plan.siteId,generation:plan.generation,revision:11,canCreate:true,clubs:[plan.club],presets:[]}:path==='/admin/users'?{users:eligibleUsers(plan).map(user=>user.id==='scorer-b'?{...user,roles:['participant']}:user)}:null);
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('no longer eligible');
  expect(post).not.toHaveBeenCalled();expect(plan.steps[0]).toMatchObject({attempted:true,done:false});
 });
 it('persists a fresh activity revision before sending, then retries the exact declaration after a lost response',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data),revision=41;
  plan={...plan,steps:plan.steps.map(step=>step.kind==='activity'?step:{...step,done:true})};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const read=vi.fn(async(path:string)=>path==='/bootstrap'?{siteId:plan.siteId,generation:plan.generation,revision,user:data.user,rounds:[activityRound(plan)],activityDeclarations:[]}:path==='/admin/users'?{users:eligibleUsers(plan)}:{siteId:plan.siteId,generation:plan.generation,revision,canCreate:true,clubs:[plan.club],presets:[]});
  const sent:unknown[]=[];
  const lost=vi.fn(async(path:string,body:unknown)=>{expect(path).toBe('/coaching/activity');expect(plan.steps.find(s=>s.kind==='activity')).toMatchObject({attempted:true,body});sent.push(structuredClone(body));throw Error('Lost activity response');});
  await expect(runShootSetupPlan(plan,{checkScorers,read,post:lost,save})).rejects.toThrow('Lost activity response');
  expect(sent).toHaveLength(1);expect(sent[0]).toMatchObject({expectedRevision:41,expectedPreviousId:null,environment:'practice'});
  revision=45;
  const received=vi.fn(async(_path:string,body:unknown)=>{expect(body).toEqual(sent[0]);return {declaration:{id:(body as any).id,eventId:plan.eventId,roundId:plan.eventId,environment:'practice',occurredOn:input.date,actorId:plan.actorId,sequence:1,at,reason:'Set up a club practice shoot.',requestHash:'a'.repeat(64)}};});
  const result=await runShootSetupPlan(plan,{checkScorers,read,post:received,save});
  expect(result.complete).toBe(true);expect(received).toHaveBeenCalledTimes(1);expect((received.mock.calls[0][1] as any).expectedRevision).toBe(41);
 });
 it('retains a pending activity if the receipt actor or scope differs',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data);
  plan={...plan,steps:plan.steps.map(step=>step.kind==='activity'?step:{...step,done:true})};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const read=vi.fn(async(path:string)=>path==='/bootstrap'?{siteId:plan.siteId,generation:plan.generation,revision:20,user:data.user,rounds:[activityRound(plan)],activityDeclarations:[]}:path==='/admin/users'?{users:eligibleUsers(plan)}:{siteId:plan.siteId,generation:plan.generation,revision:20,canCreate:true,clubs:[plan.club],presets:[]});
  const post=vi.fn(async(_path:string,body:unknown)=>({declaration:{...(body as object),actorId:'other',sequence:1,at,requestHash:'a'.repeat(64)}}));
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('Couldn’t confirm this practice was set up');
  expect(plan.complete).toBe(false);expect(plan.steps.find(s=>s.kind==='activity')).toMatchObject({done:false,attempted:true});
 });
 it('checks permission again on a frozen retry and never sends if activity persistence fails',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data);
  plan={...plan,steps:plan.steps.map(step=>step.kind==='activity'?{...step,attempted:true,body:{...step.body,expectedRevision:22}}:{...step,done:true})};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const denied=vi.fn(async(path:string)=>path==='/event-management/options'?{siteId:plan.siteId,generation:plan.generation,revision:23,canCreate:false,clubs:[plan.club],presets:[]}:null),post=vi.fn();
  await expect(runShootSetupPlan(plan,{checkScorers,read:denied,post,save})).rejects.toThrow('your access changed');expect(post).not.toHaveBeenCalled();
  plan={...plan,steps:plan.steps.map(step=>step.kind==='activity'?{...step,attempted:false,body:{...step.body,expectedRevision:null}}:step)};
  const fresh=vi.fn(async(path:string)=>path==='/bootstrap'?{siteId:plan.siteId,generation:plan.generation,revision:24,user:data.user,rounds:[activityRound(plan)],activityDeclarations:[]}:path==='/admin/users'?{users:eligibleUsers(plan)}:{siteId:plan.siteId,generation:plan.generation,revision:24,canCreate:true,clubs:[plan.club],presets:[]});
  let writes=0;const failingSave=vi.fn(async(value:ShootSetupPlan)=>{writes++;if(writes===2)throw Error('Storage failed before activity');plan=structuredClone(value);});
  await expect(runShootSetupPlan(plan,{checkScorers,read:fresh,post,save:failingSave})).rejects.toThrow('Storage failed before activity');expect(post).not.toHaveBeenCalled();
 });
 it('rebases only a definite stale-revision activity 409, saving a new ID for explicit retry',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data),revision=40;
  plan={...plan,steps:plan.steps.map(step=>step.kind==='activity'?step:{...step,done:true})};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const read=vi.fn(async(path:string)=>path==='/bootstrap'?{siteId:plan.siteId,generation:plan.generation,revision,user:data.user,rounds:[activityRound(plan)],activityDeclarations:[]}:path==='/admin/users'?{users:eligibleUsers(plan)}:{siteId:plan.siteId,generation:plan.generation,revision,canCreate:true,clubs:[plan.club],presets:[]});
  let original:unknown;const stale=vi.fn(async(_path:string,body:unknown)=>{original=structuredClone(body);revision=41;throw new ApiFailure('The site changed. Review activity classification before retrying.',409);});
  await expect(runShootSetupPlan(plan,{checkScorers,read,post:stale,save})).rejects.toThrow('Something else changed during setup');
  const prepared=plan.steps.find(step=>step.kind==='activity');expect(prepared).toMatchObject({done:false,attempted:false,body:{expectedRevision:41,environment:'practice',occurredOn:input.date}});
  expect(prepared?.body.id).not.toBe((original as any).id);
  const retry=vi.fn(async(_path:string,body:unknown)=>({declaration:{id:(body as any).id,eventId:plan.eventId,roundId:plan.eventId,environment:'practice',occurredOn:input.date,actorId:plan.actorId,sequence:1,at,reason:'Set up a club practice shoot.',requestHash:'a'.repeat(64)}}));
  const result=await runShootSetupPlan(plan,{checkScorers,read,post:retry,save});expect(result.complete).toBe(true);expect(retry).toHaveBeenCalledTimes(1);expect(retry.mock.calls[0][1]).toEqual(prepared?.body);
 });
 it('blocks activity rebasing when another declaration became the predecessor',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data),revision=40,declarations:unknown[]=[];
  plan={...plan,steps:plan.steps.map(step=>step.kind==='activity'?step:{...step,done:true})};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const read=vi.fn(async(path:string)=>path==='/bootstrap'?{siteId:plan.siteId,generation:plan.generation,revision,user:data.user,rounds:[activityRound(plan)],activityDeclarations:declarations}:path==='/admin/users'?{users:eligibleUsers(plan)}:{siteId:plan.siteId,generation:plan.generation,revision,canCreate:true,clubs:[plan.club],presets:[]});
  const post=vi.fn(async()=>{revision=41;declarations=[{id:crypto.randomUUID(),eventId:plan.eventId,roundId:plan.eventId,environment:'competition',occurredOn:input.date,sequence:1,actorId:'other',at,reason:'Actual competition',requestHash:''}];throw new ApiFailure('The site changed.',409);});
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('another activity type');
  const activity=plan.steps.find(step=>step.kind==='activity');expect(activity).toMatchObject({done:false,attempted:true,body:{expectedRevision:40}});expect(post).toHaveBeenCalledTimes(1);
 });
 it('keeps the original activity ID and revision after an uncertain response, even if the site later advances',async()=>{
  const {data,input}=fixture();let plan=buildShootSetupPlan(input,data),revision=40;
  plan={...plan,steps:plan.steps.map(step=>step.kind==='activity'?step:{...step,done:true})};
  const save=vi.fn(async(value:ShootSetupPlan)=>{plan=structuredClone(value);});
  const read=vi.fn(async(path:string)=>path==='/bootstrap'?{siteId:plan.siteId,generation:plan.generation,revision,user:data.user,rounds:[activityRound(plan)],activityDeclarations:[]}:path==='/admin/users'?{users:eligibleUsers(plan)}:{siteId:plan.siteId,generation:plan.generation,revision,canCreate:true,clubs:[plan.club],presets:[]});
  const original=plan.steps.find(step=>step.kind==='activity')?.body.id;
  const post=vi.fn(async()=>{revision=41;throw new ApiFailure('Response lost.',502);});
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('Response lost');
  expect(plan.steps.find(step=>step.kind==='activity')).toMatchObject({attempted:true,body:{id:original,expectedRevision:40}});
  await expect(runShootSetupPlan(plan,{checkScorers,read,post,save})).rejects.toThrow('Response lost');
  expect(plan.steps.find(step=>step.kind==='activity')).toMatchObject({attempted:true,body:{id:original,expectedRevision:40}});
 });
});

it('only assigns a shared division when the organizer chooses one',()=>{
 const {input,data}=fixture();
 for(const [division,expected] of [[undefined,''],['   ',''],[' Open ','Open']] as const){
  const registrations=buildShootSetupPlan({...input,division},data).steps.filter(s=>s.kind==='registration');
  expect(registrations.length).toBe(input.participants.length);
  for(const step of registrations){
   if(step.kind!=='registration')throw Error('Missing registration');
   expect(step.body.definition).toMatchObject({setup:{division:expected}});
  }
 }
 expect(()=>buildShootSetupPlan({...input,division:'a'.repeat(201)},data)).toThrow('Division');
});

it('keeps identical guided formats comparable across shoot names without using lookalike or revised rules',()=>{
 const {input,data}=fixture(),first=preset(buildShootSetupPlan(input,data));
 const later={...input,name:'Thursday follow-up',date:'2026-12-03'};
 const choose=(...presets:Preset[])=>preset(buildShootSetupPlan(later,{...data,presets}));
 expect(choose({...first,_version:1} as Preset)).toEqual(first);
 for(const patch of [{distance:25},{face:'60 cm'},{unit:'yd' as const},{arrowsPerEnd:6},{version:2},{recordPolicy:'double' as const},{name:'Named tournament format'},{marks:first.marks.map((m,i)=>i?m:{...m,points:1})}]){
  expect(choose({...first,...patch}).id).not.toBe(first.id);
 }
 expect(choose(first,{...first,version:2}).id).not.toBe(first.id);
});

describe('guided self-scoring',()=>{
 function assignments(plan:ShootSetupPlan){
  return plan.steps.flatMap(step=>step.kind==='preparation'&&step.body.kind==='task-save'&&'userId' in step.body.input?[step.body.input]:[]);
 }
 function linked(userId='scorer-a'){
  const {input,data}=fixture();
  const [a,b]=input.participants;
  const people=[{personId:a.personId,selfScorerId:userId},{personId:b.personId}];
  input.links=new Map(people.map(link=>[link.personId,link]));
  a.scorerId=userId;
  return {input,data,a,b,people};
 }
 it('requires an explicit choice and separates the two cards even when both have the same scorer',()=>{
  const {input,data,b}=linked();
  b.scorerId='scorer-a';
  expect(()=>buildShootSetupPlan(input,data)).toThrow('Allow self-scoring');
  const plan=buildShootSetupPlan({...input,allowSelfScoring:true},data);
  expect(plan.steps.find(s=>s.kind==='configuration')?.body).toMatchObject({definition:{allowSelfScoring:true}});
  const tasks=assignments(plan);
  expect(tasks).toHaveLength(2);
  expect(tasks[0]).toMatchObject({userId:'scorer-a',selfScoring:true,actions:['score'],slot:'A'});
  expect(tasks[1]).toMatchObject({userId:'scorer-a',actions:['score'],slot:'A'});
  expect(tasks[1].selfScoring).toBeUndefined();
  expect(new Set(tasks.flatMap(t=>t.entryIds)).size).toBe(2);
  for(const task of tasks)expect(task.entryIds).toHaveLength(1);
 });
 it('allows an archer account to score just its own entry, even with no regular scorer',()=>{
  const {data,input,a,b}=linked('archer');
  input.allowSelfScoring=true;input.scorers=[];input.participants=[a];
  expect(assignments(buildShootSetupPlan(input,data))).toMatchObject([{userId:'archer',selfScoring:true}]);
  input.participants.push({...b,scorerId:'archer'});
  expect(()=>buildShootSetupPlan(input,data)).toThrow('Choose a scorer for every archer');
 });
 it('separates two bows on Record B and keeps both primary records with the other keeper',()=>{
  const {data,input,a}=linked('scorer-b');
  input.recordPolicy='double';input.secondScorerId='scorer-b';input.allowSelfScoring=true;
  a.scorerId='scorer-a';input.participants=[a,{...a,bow:'Compound'}];
  data.people[0]={...data.people[0],bowTypes:['Compound','Recurve']};
  const tasks=assignments(buildShootSetupPlan(input,data)),own=tasks.filter(t=>t.selfScoring);
  expect(tasks).toHaveLength(3);
  expect(own).toHaveLength(2);
  for(const task of own){
   expect(task).toMatchObject({userId:'scorer-b',slot:'B'});
   expect(task.entryIds).toHaveLength(1);
  }
  expect(tasks.find(t=>!t.selfScoring)?.entryIds).toEqual(own.map(t=>t.entryIds[0]));
 });
 it('keeps self-scoring off for a different scorer even if the prior choice was confirmed',()=>{
  const {input,data,a}=linked();
  a.scorerId='scorer-b';input.allowSelfScoring=true;
  const plan=buildShootSetupPlan(input,data);
  expect(plan.steps.find(s=>s.kind==='configuration')?.body).not.toHaveProperty('definition.allowSelfScoring');
  expect(assignments(plan)).toHaveLength(1);
  input.links=new Map(input.participants.map(({personId})=>[personId,{personId,blockedScorerId:'scorer-b'}]));
  expect(()=>buildShootSetupPlan(input,data)).toThrow('another scorer');
 });
 it('does not freeze or send a plan after the account link changes in either direction',async()=>{
  const {input,data,people}=linked();
  const plan=buildShootSetupPlan({...input,allowSelfScoring:true},data);
  const older=buildShootSetupPlan({...input,links:undefined},data);
  const io={read:vi.fn(),save:vi.fn(),post:vi.fn()};
  await expect(runShootSetupPlan(plan,{...io,checkScorers})).rejects.toThrow('assignment changed');
  await expect(runShootSetupPlan(older,{...io,checkScorers:async request=>({...await checkScorers(request),people})})).rejects.toThrow('assignment changed');
  await expect(runShootSetupPlan(plan,{...io,checkScorers:async()=>{throw Error('Connection lost');}})).rejects.toThrow('Connection lost');
  expect(io.save).not.toHaveBeenCalled();expect(io.post).not.toHaveBeenCalled();
 });
 it('rechecks the same linked account on a saved retry without generating new entry or assignment IDs',async()=>{
  const {input,data,people}=linked('archer');
  const plan=buildShootSetupPlan({...input,allowSelfScoring:true},data);
  for(const step of plan.steps)if(step.kind!=='preparation'||step.body.kind!=='task-save')step.done=true;
  const original=structuredClone(plan);
  const post=vi.fn(async()=>{throw Error('Lost response');}),save=vi.fn(),read=reads(plan,()=>[]);
  const check=vi.fn(async(request:PracticeScorerRequest)=>({...await checkScorers(request),people}));
  for(let i=0;i<2;i++)await expect(runShootSetupPlan(plan,{read,save,post,checkScorers:check})).rejects.toThrow('Lost response');
  expect(check).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[0]).toEqual(post.mock.calls[1]);expect(plan).toEqual(original);
 });
 it('rejects unrelated, missing, duplicate, reordered and inconsistent scorer information',async()=>{
  const request={siteId:'site',generation:7,actor:'admin',personIds:['p','q'],scorerIds:['a','b']};
  const valid=await checkScorers(request),people=[{personId:'p',selfScorerId:'a'},{personId:'q',blockedScorerId:'b'}];
  expect(checkedPracticeScorers({...valid,people},request).get('q')?.blockedScorerId).toBe('b');
  for(const patch of [{siteId:'x'},{generation:0},{actor:'someone'},{scorerIds:['b','a']},{scorerIds:['a']},
   {people:[people[0]]},{people:people.slice().reverse()},{people:[people[0],{personId:'q',selfScorerId:'a'}]},
   {people:[people[0],{...people[1],selfScorerId:'other'}]},{people:[people[0],{personId:'q',blockedScorerId:'third'}]},
   {people:[people[0],{personId:'q',email:'x'}]}])expect(()=>checkedPracticeScorers({...valid,...patch},request)).toThrow('check the scorers');
 });
});
