import {describe,expect,it} from 'vitest';
import {checkedHostedMember,checkedHostedMemberList,checkedHostedMemberReceipt,checkedHostedMemberReview,checkedOwnershipReview,HostedMemberAttempt,HostedOwnershipAttempt,newHostedMemberChange,type MemberScope} from '../src/client/HostedMembers';
import {checkedOwnershipHistory,checkedOwnershipOutcome,checkedOwnershipRecheck,checkedPendingOwnership,readOwnershipFragment} from '../src/client/HostedOwnershipRecovery';
import type {HostedMember,HostedMemberReceipt,HostedMemberReview} from '../src/server/hosted-member-lifecycle';

const scope:MemberScope={workspaceId:'workspace-alpha',siteId:'site-alpha',generation:3,ownerId:'owner'};
const member:HostedMember={userId:'member',name:'Sample Adult',email:'adult@example.test',roles:['coach','scorer'],active:true,owner:false,epoch:5};
const owner:HostedMember={...member,userId:'owner',name:'Sample Owner',email:'owner@example.test',roles:['admin'],owner:true};
const impact={activeGrantIds:['grant-a','grant-b'],coachPersonIds:['person-a'],guardianPersonIds:['person-a','person-b'],cohortIds:['cohort-a'],clubAuthorityIds:['club-authority-a'],eventAuthorityIds:['event-authority-a']};
const review:HostedMemberReview={...scope,revision:40,member,impact,reviewHash:'a'.repeat(64)};
const request=newHostedMemberChange(review,'roles',['participant'],'Reviewed role and relationship change.');
const receipt:HostedMemberReceipt={...scope,version:1,revision:49,commandId:request.commandId,action:'roles',member:{...member,roles:['participant'],epoch:12},impact,at:'2026-11-22T12:00:00.000Z'};

describe('member lists and reviews',()=>{
 it('accepts only the owner’s exact workspace and generation and strips extra response fields',()=>{
  expect(checkedHostedMember({...member,subject:'private-subject',devicePassword:'not returned'})).toEqual(member);
  expect(checkedHostedMemberList({...scope,revision:40,members:[member,owner],nextCursor:'owner',extra:'not returned'},scope)).toEqual({...scope,revision:40,members:[member,owner],nextCursor:'owner'});
  expect(checkedHostedMemberReview({...review,unrelatedPeople:['not returned']},scope,'member')).toEqual(review);
 });
 it.each([{userId:''},{name:''},{email:'invalid'},{active:1},{owner:'yes'},{epoch:-1},{epoch:1.5},{roles:[]},{roles:['owner']},{roles:['coach','coach']}])('rejects an invalid member head %j',change=>{expect(()=>checkedHostedMember({...member,...change})).toThrow(/could not be verified/);});
 it('requires the owner marker to agree with current owner identity and active admin status',()=>{
  for(const value of [{...member,owner:true},{...owner,active:false},{...owner,roles:['coach']},{...owner,owner:false}])expect(()=>checkedHostedMemberList({...scope,revision:40,members:[value]},scope)).toThrow();
 });
 it.each([{workspaceId:'beta'},{siteId:'beta'},{generation:4},{ownerId:'another-owner'},{revision:-1}])('rejects changed review or list scope %j',change=>{
  expect(()=>checkedHostedMemberList({...scope,revision:40,members:[member],...change},scope)).toThrow();
  expect(()=>checkedHostedMemberReview({...review,...change},scope,'member')).toThrow();
 });
 it('rejects duplicate, oversized and incomplete list pages instead of silently truncating',()=>{
  for(const change of [{members:[member,member]},{members:Array.from({length:101},(_,index)=>({...member,userId:'member-'+index}))},{members:[],nextCursor:'missing'},{members:[member],nextCursor:'different'},{members:[member],nextCursor:''}])expect(()=>checkedHostedMemberList({...scope,revision:40,...change},scope)).toThrow();
 });
 it('requires the selected target, bounded complete impact sets and a valid review hash',()=>{
  for(const change of [{member:{...member,userId:'someone-else'}},{reviewHash:'A'.repeat(64)},{reviewHash:'a'.repeat(63)},{impact:{...impact,activeGrantIds:['same','same']}},{impact:{...impact,guardianPersonIds:undefined}},{impact:{...impact,cohortIds:['\u0000']}},{impact:{...impact,coachPersonIds:Array.from({length:2049},(_,index)=>String(index))}}])expect(()=>checkedHostedMemberReview({...review,...change},scope,'member')).toThrow();
 });
});

describe('explicit member-change commands',()=>{
 it('captures reason, selected roles and every optimistic review field without mutating the form',()=>{
  const chosenRoles:HostedMember['roles']=['scorer','participant'];const command=newHostedMemberChange(review,'roles',chosenRoles,' Review change. ');chosenRoles.push('admin');
  expect(command).toEqual({commandId:expect.stringMatching(/^[a-f0-9-]{36}$/),userId:'member',action:'roles',roles:['participant','scorer'],expectedGeneration:3,expectedRevision:40,expectedMemberEpoch:5,reviewHash:review.reviewHash,reason:'Review change.'});
 });
 it('removal carries no implicit replacement roles; restoration requires explicit selected roles',()=>{
  expect(newHostedMemberChange(review,'remove',['admin'],'Remove access')).not.toHaveProperty('roles');
  const removed={...review,member:{...member,active:false}};
  expect(()=>newHostedMemberChange(removed,'restore',[],'Review restoration')).toThrow();
  expect(newHostedMemberChange(removed,'restore',['participant'],'Review restoration').roles).toEqual(['participant']);
 });
 it('does not offer owner edits, no-op role changes, invalid activity transitions, or unreasoned changes',()=>{
  expect(()=>newHostedMemberChange({...review,member:owner},'remove',[],'Remove')).toThrow(/ownership/);
  expect(()=>newHostedMemberChange(review,'roles',['scorer','coach'],'Same roles')).toThrow(/different roles/);
  expect(()=>newHostedMemberChange(review,'restore',['scorer'],'Restore')).toThrow(/current membership/);
  expect(()=>newHostedMemberChange({...review,member:{...member,active:false}},'remove',[],'Remove')).toThrow(/current membership/);
  for(const reason of [' ','x'.repeat(2001)])expect(()=>newHostedMemberChange(review,'remove',[],reason)).toThrow(/reason/);
 });
});

describe('exact receipts and uncertain retry',()=>{
 it('accepts the matching historical receipt even when the global membership epoch jumps',()=>{
  expect(checkedHostedMemberReceipt({...receipt,token:'not returned'},request,review)).toEqual(receipt);
  expect(checkedHostedMemberReceipt({...receipt,impact:{...impact,activeGrantIds:['grant-b','grant-a']}},request,review).impact.activeGrantIds).toEqual(['grant-b','grant-a']);
 });
 it.each([{version:2},{commandId:'other-command'},{action:'restore'},{workspaceId:'beta'},{siteId:'beta'},{generation:4},{ownerId:'other-owner'},{revision:40},{revision:1.5},{at:'invalid'}])('rejects an unrelated or uncommitted receipt %j',change=>{expect(()=>checkedHostedMemberReceipt({...receipt,...change},request,review)).toThrow();});
 it.each([{userId:'other'},{name:'Renamed'},{email:'other@example.test'},{roles:['admin']},{active:false},{epoch:5},{owner:true}])('binds the resulting member to the reviewed identity and requested change %j',change=>{expect(()=>checkedHostedMemberReceipt({...receipt,member:{...receipt.member,...change}},request,review)).toThrow();});
 it('requires exact reviewed scope clearing rather than a partial success',()=>{
  for(const name of ['activeGrantIds','coachPersonIds','guardianPersonIds','cohortIds','clubAuthorityIds','eventAuthorityIds'] as const)expect(()=>checkedHostedMemberReceipt({...receipt,impact:{...impact,[name]:[]}},request,review)).toThrow();
 });
 it('accepts a legacy receipt without event scopes only when no event scope was reviewed',()=>{
  const {eventAuthorityIds:_event,...legacyImpact}=impact;
  const legacyReview={...review,impact:{...impact,eventAuthorityIds:[]}};
  expect(checkedHostedMemberReceipt({...receipt,impact:legacyImpact},request,legacyReview).impact.eventAuthorityIds).toEqual([]);
  expect(()=>checkedHostedMemberReceipt({...receipt,impact:legacyImpact},request,review)).toThrow();
 });
 it('binds removal and restoration to the correct active state and chosen role set',()=>{
  const removal=newHostedMemberChange(review,'remove',[],'Remove');
  expect(checkedHostedMemberReceipt({...receipt,commandId:removal.commandId,action:'remove',member:{...member,active:false,epoch:12}},removal,review).member.active).toBe(false);
  const removed={...review,member:{...member,active:false}},restoration=newHostedMemberChange(removed,'restore',['scorer'],'Restore chosen role');
  expect(checkedHostedMemberReceipt({...receipt,commandId:restoration.commandId,action:'restore',member:{...member,roles:['scorer'],epoch:12}},restoration,removed).member.roles).toEqual(['scorer']);
 });
 it('retains the exact command and review across timeout, later form mutation and malformed response',()=>{
  const source=structuredClone(review),selected:HostedMember['roles']=['participant'];const pending=new HostedMemberAttempt(source,'roles',selected,'Reviewed change');const original=pending.request();
  source.member.name='Changed in a later refresh';source.revision=100;source.impact.guardianPersonIds=[];selected.push('admin');
  const callerCopy=pending.request();callerCopy.roles!.push('coach');callerCopy.reason='Changed';const reviewCopy=pending.review();reviewCopy.impact.activeGrantIds=[];
  expect(()=>pending.receipt({...receipt,commandId:'wrong'})).toThrow();expect(pending.request()).toEqual(original);expect(pending.review()).toEqual(review);
  expect(pending.receipt({...receipt,commandId:original.commandId}).member.roles).toEqual(['participant']);expect(pending.request()).toEqual(original);
  expect(new HostedMemberAttempt(review,'roles',['participant'],'Reviewed change').request().commandId).not.toBe(original.commandId);
 });
});

const commandId='061ca630-a1e3-4c41-b2cd-b627493a4c21';
const transferContext={commandId,workspaceId:scope.workspaceId,siteId:scope.siteId,generation:3,fromUserId:'owner',toUserId:'member'};
const pendingTransfer={...transferContext,workspaceName:'Alpha workspace',createdAt:'2026-11-22T13:00:00.000Z'};
const transferred={...transferContext,status:'transferred' as const,revision:52,at:'2026-11-22T13:01:00.000Z'};

describe('ownership review and immutable request',()=>{
 const ownershipReview={...review,member:{...member,roles:['admin'] as HostedMember['roles']},ownerEpoch:7};
 it('requires an active existing administrator and the exact owner’s reviewed epochs',()=>{
  expect(checkedOwnershipReview(ownershipReview,scope,'member')).toEqual(ownershipReview);
  for(const change of [{ownerEpoch:-1},{ownerEpoch:undefined},{ownerEpoch:1.5},{member},{member:{...ownershipReview.member,active:false}},{member:owner}])expect(()=>checkedOwnershipReview({...ownershipReview,...change},scope,'member')).toThrow();
 });
 it('does not accept browser-supplied subjects, receipts, bindings or origins in its command',()=>{
  const attempt=new HostedOwnershipAttempt({...ownershipReview,issuer:'https://not-used.example',fromSubject:'not-used',receipt:'not-used'} as typeof ownershipReview,' Reviewed transfer ');
  expect(attempt.request()).toEqual({commandId:expect.stringMatching(/^[a-f0-9-]{36}$/),userId:'member',expectedGeneration:3,expectedRevision:40,expectedOwnerEpoch:7,expectedTargetEpoch:5,reviewHash:review.reviewHash,reason:'Reviewed transfer'});
 });
 it('retains original review and command across changed form state and malformed responses',()=>{
  const source=structuredClone(ownershipReview),attempt=new HostedOwnershipAttempt(source,'Reviewed transfer'),original=attempt.request();source.member.userId='different';source.ownerEpoch=99;attempt.request().reason='changed';
  expect(()=>attempt.outcome(transferred)).toThrow();expect(attempt.request()).toEqual(original);
  expect(attempt.outcome({...transferred,commandId:original.commandId})).toEqual({...transferred,commandId:original.commandId});
  expect(()=>attempt.outcome({...transferred,commandId:original.commandId,revision:40})).toThrow();
 });
 it('requires a reason before beginning a transfer',()=>{for(const reason of ['',' ','x'.repeat(2001)])expect(()=>new HostedOwnershipAttempt(ownershipReview,reason)).toThrow(/reason/);});
});

describe('ownership account recovery',()=>{
 it('accepts only one bounded command reference in the fragment',()=>{expect(readOwnershipFragment('')).toBeNull();expect(readOwnershipFragment('#ownership='+commandId)).toBe(commandId);});
 it.each(['#ownership=bad','?ownership='+commandId,'#ownership='+commandId+'&ownership='+commandId,'#ownership='+commandId+'&origin=https://elsewhere.test','#token='+commandId])('rejects malformed or redirected recovery input %s',fragment=>{expect(()=>readOwnershipFragment(fragment)).toThrow(/reference is invalid/);});
 it('validates the bounded pending list and excludes private reservation content',()=>{
  expect(checkedPendingOwnership({transfers:[{...pendingTransfer,reservation:{secret:'not returned'}}]})).toEqual([pendingTransfer]);
  for(const transfers of [[pendingTransfer,pendingTransfer],[{...pendingTransfer,createdAt:'invalid'}],[{...pendingTransfer,workspaceName:''}],[{...pendingTransfer,fromUserId:'member'}],Array.from({length:1001},()=>pendingTransfer)])expect(()=>checkedPendingOwnership({transfers})).toThrow();
 });
 it('can resolve a completed original command absent from the pending list, without inferring success from list absence',()=>{
  expect(checkedPendingOwnership({transfers:[]})).toEqual([]);
  expect(checkedOwnershipOutcome({...transferred,reservation:{secret:'not returned'}},{commandId})).toEqual(transferred);
  expect(checkedOwnershipOutcome({...transferContext,status:'reserved',at:pendingTransfer.createdAt},{commandId}).status).toBe('reserved');
 });
 it.each([{commandId:'not-a-command'},{workspaceId:''},{siteId:''},{generation:0},{fromUserId:'member'},{toUserId:''},{status:'complete'},{at:'invalid'},{revision:0},{revision:undefined}])('rejects incomplete or unsafe terminal outcomes %j',change=>{expect(()=>checkedOwnershipOutcome({...transferred,...change},transferContext)).toThrow();});
 it('binds a known pending scope even if a response carries another syntactically valid command or identity',()=>{
  for(const change of [{commandId:'161ca630-a1e3-4c41-b2cd-b627493a4c21'},{workspaceId:'beta'},{siteId:'beta'},{generation:4},{fromUserId:'other-owner'},{toUserId:'other-member'}])expect(()=>checkedOwnershipOutcome({...transferred,...change},pendingTransfer)).toThrow();
 });
 it('keeps cancellation and transfer outcomes distinct when cancellation races a committed transfer',()=>{
  expect(checkedOwnershipOutcome({...transferContext,status:'cancelled',at:transferred.at},pendingTransfer).status).toBe('cancelled');
  expect(checkedOwnershipOutcome(transferred,pendingTransfer).status).toBe('transferred');
 });
});

describe('recent terminal ownership recovery after reload',()=>{
 const recent={...transferred,workspaceName:'Alpha workspace'};
 it('discovers a completed command without a fragment or pending reservation',()=>{
  expect(readOwnershipFragment('')).toBeNull();
  const result=checkedOwnershipHistory({transfers:[],recent:[{...recent,reservation:{private:'not returned'},subject:'not returned'}]});
  expect(result).toEqual({transfers:[],recent:[recent]});
  expect(checkedOwnershipRecheck(transferred,result.recent[0])).toEqual(transferred);
 });
 it('retains separate pending transfers and terminal history without inferring completion from an empty list',()=>{
  const other={...pendingTransfer,commandId:'161ca630-a1e3-4c41-b2cd-b627493a4c21'};
  expect(checkedOwnershipHistory({transfers:[other],recent:[recent]})).toEqual({transfers:[other],recent:[recent]});
  expect(checkedOwnershipHistory({transfers:[],recent:[]})).toEqual({transfers:[],recent:[]});
 });
 it('requires the complete new history response and rejects truncation beyond fifty records',()=>{
  for(const value of [{transfers:[]},{transfers:[],recent:null},{transfers:[],recent:Array.from({length:51},()=>recent)}])expect(()=>checkedOwnershipHistory(value)).toThrow(/could not be verified/);
  const rows=Array.from({length:50},(_,index)=>({...recent,commandId:`${index.toString(16).padStart(8,'0')}-a1e3-4c41-b2cd-b627493a4c21`}));
  expect(checkedOwnershipHistory({transfers:[],recent:rows}).recent).toHaveLength(50);
 });
 it.each([{status:'reserved'},{status:'unknown'},{workspaceName:''},{workspaceName:'x'.repeat(101)},{commandId:'bad'},{workspaceId:''},{siteId:''},{generation:0},{toUserId:'owner'},{at:'invalid'},{revision:undefined}])('does not show a malformed recent record as success %j',change=>{expect(()=>checkedOwnershipHistory({transfers:[],recent:[{...recent,...change}]})).toThrow();});
 it('rejects duplicated commands or mixed pending and completed heads',()=>{
  expect(()=>checkedOwnershipHistory({transfers:[],recent:[recent,recent]})).toThrow();
  expect(()=>checkedOwnershipHistory({transfers:[pendingTransfer],recent:[recent]})).toThrow();
 });
 it('binds an explicit recheck to the full known command scope and immutable terminal outcome',()=>{
  for(const change of [{commandId:'161ca630-a1e3-4c41-b2cd-b627493a4c21'},{workspaceId:'beta'},{siteId:'beta'},{generation:4},{fromUserId:'another-owner'},{toUserId:'another-target'},{status:'cancelled'},{status:'reserved'},{revision:53},{at:'2026-11-22T13:02:00.000Z'}])expect(()=>checkedOwnershipRecheck({...transferred,...change},recent)).toThrow();
 });
 it('accepts a genuine cancelled result without manufacturing a score or site revision',()=>{
  const cancelled={...transferContext,status:'cancelled' as const,at:transferred.at,workspaceName:'Alpha workspace'};
  expect(checkedOwnershipHistory({transfers:[],recent:[cancelled]}).recent).toEqual([cancelled]);
  const {workspaceName,...outcome}=cancelled;expect(checkedOwnershipRecheck(outcome,cancelled)).toEqual(outcome);
  expect(()=>checkedOwnershipRecheck(transferred,cancelled)).toThrow();
 });
});
