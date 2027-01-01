import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it,vi} from 'vitest';
import {ApiFailure} from '../src/client/api';
import {CoachingDraft} from '../src/client/coaching-drafts';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap} from '../src/domain/types';
import {selfScoringInput,assignmentInput,assignmentChange,expiryInstant,localExpiry,groupChange,nextGroupName,appendPreparationAccounts,checkedPreparationAccountPage,preparationAccountsPath,preparationIdentityChoices,buildPreparationCommand,canPrepare,canSubmitPreparation,checkedPreparation,checkedPreparationReceipt,preparationKinds,preparationScope,reviewPreparationDraft,type Preparation,type PreparationCommand,type PreparationDraft,type PreparationKind} from '../src/client/event-operations';
import {eventDraftKey} from '../src/client/views/EventCommandForm';
const scope={siteId:'preparation-site',generation:3},eventId='event-one',at='2026-12-01T00:00:00.000Z';
const round={id:'round-one',eventId,name:'Practice',ordinal:1,presetId:'preset',presetVersion:1,status:'draft' as const,recordPolicy:'single' as const,sealed:false,version:2,canSave:true,canOpen:true,canClose:false,canPolicy:true};
const entry={id:'entry-one',name:'Archer One',archerNumber:'17',bow:'Recurve',division:'',status:'accepted' as const,groupId:null,laneId:null,distance:18,unit:'m' as const,face:'40 cm',version:1,canAssign:true};
const group={id:'group-one',eventId,name:'Group One',laneId:null,entryIds:[entry.id],version:1,canEdit:true};
const grant={id:'grant-one',eventId,roundId:round.id,policyDeclarationId:'policy-one',userId:'keeper-one',keeperId:'keeper-one',keeperName:'Keeper One',entryIds:[entry.id],slot:'A' as const,mode:'digital' as const,actions:['score' as const],expiresAt:at,revoked:false,version:2};
function projection():Preparation{return {...scope,revision:20,eventId,eventStatus:'draft',actions:['prepare','assign-tasks','rule'],rounds:[structuredClone(round)],presets:[{id:'preset',name:'Practice',version:1,ends:6,arrowsPerEnd:3,distance:18,unit:'m',face:'40 cm',recordPolicy:'single'}],entries:[structuredClone(entry)],groups:[structuredClone(group)],lanes:[{id:'lane-one',name:'Lane One',distance:18,unit:'m',face:'40 cm'}],grants:[structuredClone(grant)],accounts:[{id:grant.userId,name:'Keeper One'}],accountsNext:null,keepers:[{id:grant.keeperId,name:'Keeper One'}]};}
function draft(kind:PreparationKind='round-save'):PreparationDraft {
 const input:Record<string,unknown>=kind==='round-save'?{id:round.id,name:'Reviewed round',presetId:'preset',presetVersion:1,recordPolicy:'single'}:kind==='round-policy'?{roundId:round.id,policy:'double'}:kind.startsWith('round-')?{roundId:round.id}:kind==='task-save'?{id:grant.id,roundId:round.id,userId:grant.userId,keeperId:grant.keeperId,entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],expiresAt:at,revoked:false}:kind==='group-save'?{id:group.id,name:'Reviewed group',laneId:'lane-one',entryIds:[entry.id]}:{entryId:entry.id,groupId:group.id,laneId:null};
 return {id:String(input.id??input.roundId??input.entryId),commandId:crypto.randomUUID(),kind,input,expectedVersion:kind.startsWith('round-')||kind==='task-save'?2:1,reason:'Reviewed event operation'};
}
function receipt(command:PreparationCommand):any {
 const input=command.input,v=input.expectedVersion+1;let result:unknown;
 if(command.kind.startsWith('round-'))result={round:{...round,id:'id'in input?input.id:'roundId'in input?input.roundId:'',version:v,...(command.kind==='round-save'?{name:'name'in input?input.name:'',presetId:'presetId'in input?input.presetId:'',presetVersion:'presetVersion'in input?input.presetVersion:0,recordPolicy:'recordPolicy'in input?input.recordPolicy:'single'}:command.kind==='round-open'?{status:'open',sealed:true,canSave:false,canOpen:false,canClose:true}:command.kind==='round-close'?{status:'closed',sealed:true,canSave:false,canClose:false,canOpen:true}: {recordPolicy:'policy'in input?input.policy:'single'})}};
 else if(command.kind==='task-save'){const {expectedVersion:_,reason:__,...fields}=input;result={grant:{...grant,...fields,version:v}};}
 else if(command.kind==='group-save'&&'laneId'in input&&'entryIds'in input)result={group:{...group,...input,version:v},entries:[{...entry,version:2,groupId:group.id,laneId:null}]};
 else if('entryId'in input)result={entry:{...entry,groupId:input.groupId,laneId:input.laneId,version:v},groups:[group]};
 if(result&&typeof result==='object'&&'group'in result){delete (result.group as any).expectedVersion;delete (result.group as any).reason;}
 return {...scope,revision:25,eventId,commandId:command.commandId,kind:command.kind,submitted:structuredClone(command),result};
}

describe('bounded event preparation projection',()=>{
 it('accepts current minimal context without keeper records or private profiles',()=>{expect(checkedPreparation(projection(),scope,eventId)).toEqual(projection());});
 it.each(['scores','people','coaching','publicToken'])('rejects unrequested top-level %s',field=>{expect(()=>checkedPreparation({...projection(),[field]:[]},scope,eventId)).toThrow();});
 it('binds site, generation, event and every event-owned record',()=>{for(const mutate of [(p:any)=>p.siteId='other',(p:any)=>p.generation++,(p:any)=>p.eventId='other',(p:any)=>p.rounds[0].eventId='other',(p:any)=>p.grants[0].eventId='other',(p:any)=>p.groups[0].eventId='other']){const p=projection();mutate(p);expect(()=>checkedPreparation(p,scope,eventId)).toThrow();}});
 it('accepts rule-only rounds while rejecting leaked roster or phantom preparation powers',()=>{const p:Preparation={...projection(),actions:['rule'],entries:[],groups:[],lanes:[],grants:[],accounts:[],keepers:[],rounds:[{...round,status:'closed',sealed:true,canSave:false,canClose:false}]};expect(checkedPreparation(p,scope,eventId).entries).toEqual([]);expect(()=>checkedPreparation({...p,entries:[entry]},scope,eventId)).toThrow();expect(()=>checkedPreparation({...p,rounds:[round]},scope,eventId)).toThrow();});
 it('rejects duplicated or oversized current pages and unexpected private account data',()=>{for(const mutate of [(p:any)=>p.entries.push(p.entries[0]),(p:any)=>p.accounts=Array.from({length:51},(_,i)=>({id:'account-'+i,name:'Account'})),(p:any)=>p.accounts[0].email='private@example.test',(p:any)=>p.entries[0].guardianIds=['private']]){const p=projection();mutate(p);expect(()=>checkedPreparation(p,scope,eventId)).toThrow();}});
});

describe('bounded task account pages and retained selection',()=>{
 const account=(n:number)=>({id:'account-'+String(n).padStart(4,'0'),name:'Account '+n});
 const first=()=>({...projection(),accounts:Array.from({length:50},(_,n)=>account(n)),accountsNext:account(49).id});
 const next=()=>({...scope,eventId,revision:21,after:account(49).id,accounts:Array.from({length:50},(_,n)=>account(n+50)),accountsNext:account(99).id});
 it('accepts explicit keyset pages across unrelated workspace revisions and retains every loaded choice',()=>{const initial=checkedPreparation(first(),scope,eventId),page=checkedPreparationAccountPage(next(),scope,eventId,initial.accountsNext!,initial.revision),all=appendPreparationAccounts(initial.accounts,page);expect(all).toHaveLength(100);expect(all[99]).toEqual(account(99));expect(preparationAccountsPath('event/one','account:49')).toBe('/event-management/event%2Fone/operations/preparation/accounts?after=account%3A49');});
 it('accepts an empty final page without inventing more results',()=>{const initial=first(),page=checkedPreparationAccountPage({...next(),accounts:[],accountsNext:null},scope,eventId,initial.accountsNext!,20);expect(appendPreparationAccounts(initial.accounts,page)).toEqual(initial.accounts);expect(page.accountsNext).toBeNull();});
 it.each(['scope','event','generation','after','revision','cursor','duplicate','order','private','oversized'] as const)('rejects a malformed %s page before replacing visible choices',kind=>{const page:any=next();if(kind==='scope')page.siteId='other';else if(kind==='event')page.eventId='other';else if(kind==='generation')page.generation++;else if(kind==='after')page.after='wrong';else if(kind==='revision')page.revision=19;else if(kind==='cursor')page.accountsNext=account(98).id;else if(kind==='duplicate')page.accounts[1]=page.accounts[0];else if(kind==='order')page.accounts.reverse();else if(kind==='private')page.accounts[0].email='private@example.test';else page.accounts.push(account(100));expect(()=>checkedPreparationAccountPage(page,scope,eventId,account(49).id,20)).toThrow('Couldn’t confirm this');});
 it('rejects an initial truncated page without a valid next cursor and unrequested account access',()=>{for(const change of [{accountsNext:'wrong'},{accounts:[],accountsNext:'account-0049'},{actions:['prepare'],grants:[],keepers:[]}])expect(()=>checkedPreparation({...first(),...change},scope,eventId)).toThrow();});
 it('does not mutate selected identity or mark an unloaded or inactive recorded keeper as active',()=>{const input={userId:'inactive-account',keeperId:'orphan-paper-keeper'},original=structuredClone(input),recorded={...grant,userId:input.userId,keeperId:input.keeperId,keeperName:'Original paper keeper'},result=preparationIdentityChoices(first().accounts,[],input,recorded);expect(input).toEqual(original);expect(result.accounts.at(-1)).toMatchObject({id:input.userId,retained:true});expect(result.accounts.at(-1)!.name).toBe('Account unavailable');expect(result.accounts.at(-1)!.name).not.toContain(input.userId);expect(result.keepers.at(-1)).toMatchObject({id:input.keeperId,retained:true});expect(result.keepers.at(-1)!.name).toContain('Original paper keeper');});
 it('retains a new-draft selection beyond the refreshed first page and restores its name when loaded again',()=>{const input={userId:account(99).id,keeperId:account(99).id},unloaded=preparationIdentityChoices(first().accounts,[],input);expect(unloaded.accounts.at(-1)).toMatchObject({id:input.userId,retained:true});expect(unloaded.accounts.at(-1)!.name).toBe('Selected account (not loaded)');expect(unloaded.keepers.at(-1)!.name).toBe('Selected scorekeeper (not loaded)');const page=checkedPreparationAccountPage(next(),scope,eventId,account(49).id,20),loaded=preparationIdentityChoices(appendPreparationAccounts(first().accounts,page),[],input);expect(loaded.accounts.find(row=>row.id===input.userId)).toEqual({...account(99),retained:false});expect(loaded.keepers.find(row=>row.id===input.keeperId)).toEqual({...account(99),retained:false});});
 it('deduplicates a person keeper also present in an account page without dropping either independent identity',()=>{const input={userId:account(0).id,keeperId:'paper-person'},choices=preparationIdentityChoices([account(0)],[account(0),{id:'paper-person',name:'Paper keeper'}],input);expect(choices.keepers).toHaveLength(2);expect(choices.keepers.map(row=>row.id)).toContain('paper-person');});
 it('checks Unicode cursor order using the same code-point order as SQLite',()=>{const page={...next(),after:'\uE000',accounts:[{id:'😀',name:'Keeper'}],accountsNext:null};expect(checkedPreparationAccountPage(page,scope,eventId,'\uE000',20).accounts).toHaveLength(1);});
});

describe('exact preparation command and receipt',()=>{
 it.each(preparationKinds)('accepts exact %s receipt and original historical replay',kind=>{const command=buildPreparationCommand(draft(kind),scope,eventId),value=receipt(command);expect(checkedPreparationReceipt(value,scope,command).submitted).toEqual(command);expect(checkedPreparationReceipt(structuredClone(value),scope,command)).toEqual(checkedPreparationReceipt(value,scope,command));});
 it.each(['commandId','eventId','siteId','generation','kind','submitted','result'])('rejects mismatched %s before clearing durable command',field=>{const command=buildPreparationCommand(draft(),scope,eventId),value=receipt(command);if(field==='submitted')value.submitted.input.reason='Different intent';else if(field==='result')value.result.round.version++;else value[field]=field==='generation'?4:field==='kind'?'round-close':'other';expect(()=>checkedPreparationReceipt(value,scope,command)).toThrow();});
 it('rejects a task receipt with a changed original keeper or entry set',()=>{const command=buildPreparationCommand(draft('task-save'),scope,eventId);for(const patch of [{keeperId:'other'},{entryIds:[]},{slot:'B'},{mode:'paper'},{actions:['correct']}]){const value=receipt(command);Object.assign(value.result.grant,patch);expect(()=>checkedPreparationReceipt(value,scope,command)).toThrow();}});
 it('requires versioned existing starting positions, bounded unique entries and grouped lane inheritance',()=>{const position=draft('entry-starting-assignment');expect(()=>buildPreparationCommand({...position,expectedVersion:0},scope,eventId)).toThrow();expect(()=>buildPreparationCommand({...position,input:{...position.input,laneId:'lane-one'}},scope,eventId)).toThrow();for(const kind of ['task-save','group-save'] as const){const value=draft(kind);for(const entryIds of [[entry.id,entry.id],Array.from({length:1001},(_,i)=>'e'+i)])expect(()=>buildPreparationCommand({...value,input:{...value.input,entryIds}},scope,eventId)).toThrow();}});
 it('keeps typed draft scopes independent by event, action, record and creation',()=>{const data={...scope,user:{id:'owner'}} as Bootstrap;const keys=[preparationScope('round-save','a:b','c'),preparationScope('round-save','a','b:c'),preparationScope('round-policy','a','b:c'),preparationScope('round-save','a','new'),preparationScope('round-save','a')].map(parts=>eventDraftKey(data,parts));expect(new Set(keys).size).toBe(keys.length);});
});

describe('explicit current preparation review',()=>{
 it('does not read or rebuild an uncertain command',async()=>{const value=draft(),read=vi.fn();await expect(reviewPreparationDraft({...value,submitted:buildPreparationCommand(value,scope,eventId) as unknown as Record<string,unknown>},scope,eventId,read)).rejects.toThrow('can’t tell if your last change was saved');expect(read).not.toHaveBeenCalled();});
 it('refreshes a current version while preserving intended reason and editable inputs',async()=>{const value=draft(),p=projection();p.rounds[0].version=4;p.rounds[0].name='Other device name';const result=await reviewPreparationDraft(value,scope,eventId,async()=>p);expect(result.value.expectedVersion).toBe(4);expect(result.value.input).toEqual(value.input);expect(result.value.reason).toBe(value.reason);});
 it('allows explicit review of the known legacy round at aggregate version zero',async()=>{const value=draft('round-open'),p=projection();value.expectedVersion=0;value.id=eventId;value.input.roundId=eventId;p.rounds[0]={...round,id:eventId,version:0};expect((await reviewPreparationDraft(value,scope,eventId,async()=>p)).value.expectedVersion).toBe(0);p.rounds[0].version=1;expect((await reviewPreparationDraft(value,scope,eventId,async()=>p)).value.expectedVersion).toBe(1);});
 it('reviews a rejected new group only while its identity remains absent',async()=>{const value={...draft('group-save'),id:'new-group',expectedVersion:0,rejection:'Concurrent change'};value.input.id=value.id;const p=projection();expect((await reviewPreparationDraft(value,scope,eventId,async()=>p)).value.id).toBe(value.id);p.groups.push({...group,id:value.id});await expect(reviewPreparationDraft(value,scope,eventId,async()=>p)).rejects.toThrow('already exists');});
 it('does not reinterpret an already existing new-round identity as legacy version zero',async()=>{const value={...draft('round-save'),expectedVersion:0};await expect(reviewPreparationDraft(value,scope,eventId,async()=>projection())).rejects.toThrow('already exists');});
 it('retains current task identity and current group members in explicit review',async()=>{const value=draft('task-save');value.input={...value.input,userId:'other',keeperId:'other',slot:'B',roundId:'other',mode:'paper'};const result=await reviewPreparationDraft(value,scope,eventId,async()=>projection());expect(result.value.input).toMatchObject({userId:grant.userId,keeperId:grant.keeperId,slot:'A',roundId:round.id,mode:'digital'});expect(result.description).toContain('recording method');const groupDraft=draft('group-save');groupDraft.input.entryIds=[];expect((await reviewPreparationDraft(groupDraft,scope,eventId,async()=>projection())).value.input.entryIds).toEqual([entry.id]);});
 it('prevents prepared starting changes, locked creation and ungranted correction tasks',()=>{const p=projection();p.entries[0].canAssign=false;expect(canPrepare(p,'entry-starting-assignment',entry.id)).toBe(false);p.eventStatus='published';expect(canPrepare(p,'group-save','new-group')).toBe(false);expect(canPrepare(p,'round-save','new-round')).toBe(false);const task=draft('task-save');task.input.actions=['correct'];expect(canSubmitPreparation(p,task)).toBe(false);p.actions.push('correct');expect(canSubmitPreparation(p,task)).toBe(true);p.actions=p.actions.filter(x=>x!=='correct');task.input.actions=['score'];p.grants[0].actions=['correct'];expect(canSubmitPreparation(p,task)).toBe(false);});
});

async function vaultFixture(){const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),...scope,revision:20,siteId:'private-preparation-'+id,user:{id,name:'Organizer',email:id+'@example.test',roles:['admin']}},password='Synthetic-preparation-device-secret';return {data,password,vault:await Vault.unlock(data.user.email,password,data)};}
describe('encrypted preparation command lifecycle',()=>{
 it('persists exact original command before send, reloads privately and retains malformed receipts',async()=>{const f=await vaultFixture(),key=eventDraftKey(f.data,preparationScope('task-save',eventId,grant.id)),fresh=()=>draft('task-save'),controller=new CoachingDraft(f.vault,key,fresh);let original:PreparationCommand|undefined;await controller.edit({reason:'Private original task intent'});await expect(controller.send(value=>buildPreparationCommand(value,f.data,eventId) as unknown as Record<string,unknown>,async body=>{original=structuredClone(body) as unknown as PreparationCommand;expect(f.vault.readDraft<PreparationDraft>(key)?.submitted).toEqual(original);throw new ApiFailure('Committed result temporarily unavailable',503);},fresh)).rejects.toThrow('temporarily');expect(controller.snapshot().value.rejection).toBeUndefined();const db=await openDB('opennock-private-v1');expect(JSON.stringify(await db.getAll('drafts'))).not.toContain('Private original task intent');db.close();await f.vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password),restored=new CoachingDraft(reopened,key,fresh),value={...receipt(original!),siteId:f.data.siteId};await expect(restored.send(()=>({wrong:true}),async body=>checkedPreparationReceipt({...value,commandId:crypto.randomUUID()},f.data,body as unknown as PreparationCommand),fresh)).rejects.toThrow('Couldn’t confirm this');expect(reopened.readDraft<PreparationDraft>(key)?.submitted).toEqual(original);const rebuild=vi.fn(()=>({wrong:true}));await restored.send(rebuild,async body=>{expect(body).toEqual(original);return checkedPreparationReceipt(value,f.data,body as unknown as PreparationCommand);},fresh);expect(rebuild).not.toHaveBeenCalled();expect(reopened.readDraft(key)).toBeUndefined();await reopened.lock();});
 it('never sends after a failed local write and retains original request when durable clearing fails',async()=>{const f=await vaultFixture(),key=eventDraftKey(f.data,preparationScope('round-open',eventId,round.id)),fresh=()=>draft('round-open'),controller=new CoachingDraft(f.vault,key,fresh),send=vi.fn();vi.spyOn(f.vault,'saveDraft').mockRejectedValueOnce(new Error('Quota failure'));await expect(controller.send(value=>buildPreparationCommand(value,f.data,eventId) as unknown as Record<string,unknown>,send,fresh)).rejects.toThrow('Quota');expect(send).not.toHaveBeenCalled();vi.restoreAllMocks();const persist=f.vault.saveDraft.bind(f.vault);vi.spyOn(f.vault,'saveDraft').mockImplementation(async(key,value)=>{if(value===undefined)throw new Error('Clear failure');return persist(key,value);});await expect(controller.send(value=>buildPreparationCommand(value,f.data,eventId) as unknown as Record<string,unknown>,async body=>checkedPreparationReceipt({...receipt(body as unknown as PreparationCommand),siteId:f.data.siteId},f.data,body as unknown as PreparationCommand),fresh)).rejects.toThrow('Clear failure');expect(f.vault.readDraft<PreparationDraft>(key)?.submitted).toBeDefined();vi.restoreAllMocks();await f.vault.lock();});
 it('keeps rejected creation content through permission review and requires a new explicit command',async()=>{const f=await vaultFixture(),key=eventDraftKey(f.data,preparationScope('group-save',eventId)),fresh=():PreparationDraft=>{const value=draft('group-save');return {...value,id:'new-group',expectedVersion:0,input:{...value.input,id:'new-group'}};},controller=new CoachingDraft(f.vault,key,fresh);await expect(controller.send(value=>buildPreparationCommand(value,f.data,eventId) as unknown as Record<string,unknown>,async()=>{throw new ApiFailure('Concurrent event change',409);},fresh)).rejects.toThrow('Concurrent');const old=controller.snapshot().value,result=await reviewPreparationDraft(old,f.data,eventId,async()=>({...projection(),siteId:f.data.siteId}));await controller.persist({...result.value,submitted:undefined,rejection:undefined,commandId:crypto.randomUUID()});expect(controller.snapshot().value.input).toEqual(old.input);expect(controller.snapshot().value.commandId).not.toBe(old.commandId);expect(controller.snapshot().value.expectedVersion).toBe(0);await f.vault.lock();});
});

describe('organizer group and access changes',()=>{
 it('suggests the first free number and preserves an existing group name and lane',()=>{
  const current=projection(),existing=current.groups[0];
  existing.laneId='lane-one';
  expect(nextGroupName([{name:'Group 3'},{name:'Group 01'},{name:'Morning archers'}])).toBe('Group 2');
  const editing=draft('group-save');
  editing.input={...editing.input,name:'Group 100',laneId:null};
  expect(groupChange(editing,current).input).toMatchObject({name:existing.name,laneId:'lane-one'});
  const fresh={...editing,id:'new',expectedVersion:0,input:{...editing.input,id:'new',laneId:'lane-one',name:'Group 009'}};
  expect(groupChange(fresh,current).input).toMatchObject({name:'Group 9',laneId:null});
  for(const name of ['Group 0','Group -1','Group 1.5','Group 1e5','Group Sky',''])expect(()=>groupChange({...fresh,input:{...fresh.input,name}},current)).toThrow('whole number');
  existing.name='GROUP 9';expect(()=>groupChange(fresh,current)).toThrow('already exists');
 });
 it('retains the exact stored expiry when the local minute is unchanged',()=>{
  const original='2040-06-01T17:29:23.897Z',instant=new Date(original),local=localExpiry(original);
  expect(local.slice(-5)).toBe([instant.getHours(),instant.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':'));
  expect(expiryInstant(local,original)).toBe(original);
  expect(localExpiry(expiryInstant('2040-01-20T10:05'))).toBe('2040-01-20T10:05');
  expect(expiryInstant('')).toBe('');expect(expiryInstant('2040-02-31T12:00')).toBe('');
 });
 it('only removes the saved assignment and blocks edits to ended or stale access',()=>{
  const current=projection(),saved=current.grants[0],change=draft('task-save');
  saved.expiresAt=new Date(Date.now()+600_000).toISOString();
  change.input={...change.input,entryIds:['other'],expiresAt:'',actions:['check-in'],revoked:true};
  expect(assignmentChange(change,current,false).input).toEqual({...change.input,revoked:false});
  expect(assignmentChange(change,current,true).input).toEqual({...assignmentInput(saved,change.id,current),revoked:true});
  expect(()=>assignmentChange({...change,id:'new',expectedVersion:0},current,true)).toThrow('changed');
  expect(()=>assignmentChange({...change,expectedVersion:1},current,true)).toThrow('changed');
  saved.actions=['correct'];expect(()=>assignmentChange(change,current,true)).toThrow('can’t change');
  saved.actions=['score'];saved.revoked=true;
  expect(()=>assignmentChange(change,current,false)).toThrow('ended');
  saved.revoked=false;saved.expiresAt=new Date(Date.now()-1000).toISOString();
  expect(()=>assignmentChange(change,current,true)).toThrow('ended');
 });
});

describe('self-scoring assignments',()=>{
 function setup(){
  const current=projection();
  current.allowSelfScoring=true;
  current.grants=[];
  current.entries=[{...entry,selfScorerId:'linked-account'},{...entry,id:'second-bow',bow:'Compound',selfScorerId:'linked-account'},
   {...entry,id:'same-name'}];
  const id='own-entry',fields=assignmentInput(undefined,id,current);
  const fresh:PreparationDraft={...draft('task-save'),id,expectedVersion:0,input:selfScoringInput(fields,current.entries[0])};
  const assigned={...grant,id,userId:'linked-account',keeperId:'linked-account',keeperName:entry.name,expiresAt:fields.expiresAt,selfScoring:true as const};
  return {current,fresh,assigned};
 }
 it('offers only linked accepted entries to organizers allowed to assign tasks',()=>{
  const {current}=setup();
  expect(checkedPreparation(current,scope,eventId).entries[1].selfScorerId).toBe('linked-account');
  for(const patch of [{allowSelfScoring:undefined},{allowSelfScoring:false},{actions:['prepare'],accounts:[],keepers:[]},
   {entries:[{...current.entries[0],status:'withdrawn'}]}]){
   expect(()=>checkedPreparation({...current,...patch},scope,eventId)).toThrow('Couldn’t confirm this');
  }
  expect(checkedPreparation(projection(),scope,eventId).allowSelfScoring).toBeUndefined();
 });
 it('uses one linked bow even if the account is absent from the current page',()=>{
  const {current,fresh}=setup();
  const input=selfScoringInput({...fresh.input,mode:'paper',actions:['correct','check-in']},current.entries[1]);
  expect(input).toMatchObject({entryIds:['second-bow'],userId:'linked-account',keeperId:'linked-account',selfScoring:true,mode:'digital',actions:['score']});
  expect(current.accounts.some(row=>row.id===input.userId)).toBe(false);
  const value={...fresh,input};
  expect(canSubmitPreparation(current,value)).toBe(true);
  const command=buildPreparationCommand(assignmentChange(value,current,false),scope,eventId);
  expect(checkedPreparationReceipt(receipt(command),scope,command).result).toMatchObject({grant:{selfScoring:true,entryIds:['second-bow']}});
  const unlinked=selfScoringInput(input,current.entries[2]);
  expect(unlinked.userId).toBe('');expect(unlinked.entryIds).toEqual([]);
  expect(canSubmitPreparation(current,{...fresh,input:unlinked})).toBe(false);
 });
 it('blocks ordinary digital scorekeeping on a linked personal entry without blocking other tasks',()=>{
  const {current,fresh}=setup();
  const {selfScoring,...fields}=fresh.input;
  expect(canSubmitPreparation(current,{...fresh,input:fields})).toBe(false);
  expect(()=>assignmentChange({...fresh,input:fields},current,false)).toThrow('change');
  expect(canSubmitPreparation(current,{...fresh,input:{...fields,actions:['check-in']}})).toBe(true);
  expect(canSubmitPreparation(current,{...fresh,input:{...fields,entryIds:['same-name']}})).toBe(true);
 });
 it.each([{actions:['score','check-in']},{actions:['correct']},{entryIds:[entry.id,'second-bow']},{mode:'paper'},{keeperId:'other'}])('rejects broader self-scoring commands and receipts for %j',patch=>{
  const {current,fresh}=setup(),invalid={...fresh,input:{...fresh.input,...patch}};
  expect(canSubmitPreparation(current,invalid)).toBe(false);
  expect(()=>buildPreparationCommand(invalid,scope,eventId)).toThrow();
  const command=buildPreparationCommand(fresh,scope,eventId),reply=receipt(command);
  Object.assign(reply.result.grant,patch);
  expect(()=>checkedPreparationReceipt(reply,scope,command)).toThrow('Couldn’t confirm this');
 });
 it('permits B only for double scoring and prevents a self-assignment from following a new account',()=>{
  const {current,fresh}=setup(),b={...fresh,input:{...fresh.input,slot:'B'}};
  expect(canSubmitPreparation(current,b)).toBe(false);
  current.rounds[0].recordPolicy='double';
  expect(canSubmitPreparation(current,b)).toBe(true);
  current.entries[0].selfScorerId='new-account';
  expect(canSubmitPreparation(current,b)).toBe(false);
  current.entries[0].selfScorerId='linked-account';
  current.rounds[0].status='closed';
  expect(canSubmitPreparation(current,b)).toBe(false);
 });
 it('permits expiry edits and removal without allowing conversion, relinking or a different bow',async()=>{
  const {current,fresh,assigned}=setup();
  current.grants=[assigned];current.rounds[0].recordPolicy='double';
  const expiresAt=new Date(Date.now()+90_000).toISOString();
  const saved={...fresh,expectedVersion:assigned.version,input:{...assignmentInput(assigned,assigned.id,current),expiresAt}};
  expect(assignmentChange(saved,current,false).input).toMatchObject({expiresAt,selfScoring:true});
  for(const patch of [{entryIds:['second-bow']},{selfScoring:undefined},{slot:'B'},{roundId:'other'}]){
   const stale={...saved,input:{...saved.input,...patch}};
   expect(()=>assignmentChange(stale,current,false)).toThrow('change');
   await expect(reviewPreparationDraft(stale,scope,eventId,async()=>current)).rejects.toThrow('Couldn’t confirm this');
  }
  current.allowSelfScoring=false;current.entries.forEach(row=>delete row.selfScorerId);
  expect(canSubmitPreparation(current,saved)).toBe(false);
  expect(assignmentChange(saved,current,true).input).toEqual({...assignmentInput(assigned,assigned.id,current),revoked:true});
  current.actions=['prepare'];
  expect(()=>assignmentChange(saved,current,true)).toThrow('change');
 });
 it('retries the exact encrypted request after a reply loses its self-scoring flag',async()=>{
  const {current,fresh}=setup(),fixture=await vaultFixture();
  const key=eventDraftKey(fixture.data,preparationScope('task-save',eventId));
  const controller=new CoachingDraft(fixture.vault,key,()=>fresh);
  const command=buildPreparationCommand(assignmentChange(fresh,current,false),scope,eventId);
  const malformed=receipt(command);delete malformed.result.grant.selfScoring;
  await expect(controller.send(()=>({...command}),async()=>checkedPreparationReceipt(malformed,scope,command),()=>fresh)).rejects.toThrow('Couldn’t confirm this');
  current.allowSelfScoring=false;
  const reopened=new CoachingDraft(fixture.vault,key,()=>fresh);
  const build=vi.fn(()=>{throw Error('A pending command must not be rebuilt.');});
  await reopened.send(build,async body=>{
   expect(body).toEqual(command);
   return checkedPreparationReceipt(receipt(command),scope,command);
  },()=>fresh);
  expect(build).not.toHaveBeenCalled();expect(fixture.vault.readDraft(key)).toBeUndefined();
 });
});
