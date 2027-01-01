import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it,vi} from 'vitest';
import {ApiFailure} from '../src/client/api';
import {CoachingDraft,type CoachingCommandDraft} from '../src/client/coaching-drafts';
import {Vault} from '../src/client/persistence';
import {checkedPublicationReview,publicationReviewPath} from '../src/client/publication-review';
import {buildReviewCommand,checkedReviewReceipt} from '../src/client/review-operations';
import {eventDraftKey,type EventDraftBase} from '../src/client/views/EventCommandForm';
import {createSampleData} from '../src/domain/seed';
import type {PublicationReviewView,ReviewedPublicationInput} from '../src/domain/publication-review';
import type {Bootstrap} from '../src/domain/types';
import type {EventCommand} from '../src/server/event-command';

const scope={siteId:'publication-review-site',generation:4},eventId='event-one',roundId='round-one';
const reviewId='1b795253-ac6b-4934-8573-7c820197923a',digest='abc123'.repeat(10)+'abcd';
const at='2026-11-22T20:00:00.000Z';
function view(status:PublicationReviewView['status']='ready'):PublicationReviewView{
 return {...scope,eventId,roundId,reviewId,revision:25,status,after:'entry-0200',preview:['ready','published'].includes(status)?{ready:true,accepted:200,unresolved:0,reason:null,sourceRevision:20,roundVersion:2,digest}:null};
}
const checked=(value:unknown,minimumRevision=0)=>checkedPublicationReview(value,scope,eventId,roundId,reviewId,minimumRevision);
const fields=():ReviewedPublicationInput=>({reviewId,roundId,expectedVersion:2,sourceRevision:20,digest,reason:'  Reviewed all retained records  '});
const command=(input:unknown=fields(),context=scope)=>buildReviewCommand(context,eventId,'publish-reviewed',crypto.randomUUID(),input);
function receipt(cmd:EventCommand,context=scope):any{
 return {siteId:context.siteId,generation:context.generation,eventId,revision:26,commandId:cmd.commandId,kind:cmd.kind,submitted:structuredClone(cmd),result:{roundId,snapshotId:'snapshot-one',publishedAt:at,sourceRevision:20,roundVersion:3,eventVersion:7}};
}

describe('resumable publication review response contract',()=>{
 it.each(['building','checking-access','ready','published','stale'] as const)('accepts a scoped %s response without manufacturing partial preview data',status=>{
  const value=view(status);expect(checked(value,25)).toEqual(value);
 });
 it('accepts a completed but unresolved review without allowing it to claim readiness',()=>{
  const value=view();value.preview={...value.preview!,ready:false,unresolved:1,reason:'An accepted entry needs review.'};expect(checked(value)).toEqual(value);
 });
 it('allows unrelated workspace revisions after the frozen source and preserves the server cursor',()=>{
  const value=view('building');value.revision=87;value.after='entry-0010';expect(checked(value,25)).toEqual(value);
  const complete=view();complete.revision=87;expect(checked(complete,25).preview?.sourceRevision).toBe(20);
 });
 it.each(['site','generation','event','round','review','revision'])('rejects a %s response mismatch',field=>{
  const value=view();if(field==='site')value.siteId='other-site';else if(field==='generation')value.generation++;else if(field==='event')value.eventId='other-event';else if(field==='round')value.roundId='other-round';else if(field==='review')value.reviewId=crypto.randomUUID();else value.revision=24;
  expect(()=>checked(value,25)).toThrow('Couldn’t read this review');
 });
 it.each(['building','checking-access','stale'] as const)('rejects private preview details in a %s response',status=>expect(()=>checked({...view(),status})).toThrow());
 it.each(['ready','published'] as const)('requires the completed preview for %s',status=>expect(()=>checked({...view(status),preview:null})).toThrow());
 it.each([
  {sourceRevision:26},
  {accepted:0},
  {unresolved:1},
  {ready:true,reason:'Unresolved'},
  {ready:false,reason:null},
  {unresolved:201},
  {accepted:-1},
  {unresolved:0.5},
  {roundVersion:Number.MAX_SAFE_INTEGER+1},
  {digest:'F'.repeat(64)},
  {digest:'a'.repeat(63)},
  {scores:[{marks:['private']}]},
 ])('rejects inconsistent or unrequested preview fields %j',patch=>{
  const value=view();expect(()=>checked({...value,preview:{...value.preview,...patch}})).toThrow();
 });
 it.each([null,{},'<html>Unavailable</html>',{...view(),generation:0},{...view(),revision:0.5},{...view(),reviewId:'not-a-uuid'},{...view(),after:'bad\u0000cursor'},{...view(),status:'complete'},{...view(),records:[]}])('rejects malformed review envelopes %#',value=>expect(()=>checked(value)).toThrow('Couldn’t read this review'));
 it('encodes route segments without treating a review ID as a path or query',()=>{
  expect(publicationReviewPath('club/event?mode=private','review/one#fragment')).toBe('/event-management/club%2Fevent%3Fmode%3Dprivate/operations/publication-reviews/review%2Fone%23fragment');
  expect(publicationReviewPath(eventId)).toBe('/event-management/event-one/operations/publication-reviews');
 });
});

describe('reviewed publication exact command and receipt',()=>{
 it('normalizes the reason before durable submission and preserves the frozen proof',()=>{
  const input=fields(),cmd=command(input);expect(cmd).toMatchObject({eventId,expectedGeneration:4,kind:'publish-reviewed',input:{...input,reason:input.reason.trim()}});expect(input.reason).toMatch(/^  /);
  expect(checkedReviewReceipt(receipt(cmd),scope,cmd).submitted).toEqual(cmd);
 });
 it.each([{reviewId:'not-uuid'},{roundId:''},{expectedVersion:-1},{sourceRevision:0.5},{sourceRevision:Number.MAX_SAFE_INTEGER+1},{digest:'a'.repeat(65)},{digest:'A'.repeat(64)},{reason:' '},{reason:'a'.repeat(2001)},{expectedRevision:20},{privateRecords:[]}])('rejects invalid publication intent %j',patch=>expect(()=>command({...fields(),...patch})).toThrow('Check the fields'));
 it.each(['siteId','generation','eventId','commandId','kind','extra'])('rejects a receipt with changed %s',field=>{
  const cmd=command(),value=receipt(cmd);if(field==='generation')value.generation++;else if(field==='commandId')value.commandId=crypto.randomUUID();else if(field==='extra')value.rawRecords=[];else value[field]='other';expect(()=>checkedReviewReceipt(value,scope,cmd)).toThrow('Couldn’t confirm');
 });
 it.each(['reviewId','roundId','expectedVersion','sourceRevision','digest','reason'])('rejects a receipt that echoes a changed %s in the original command',field=>{
  const cmd=command(),value=receipt(cmd);value.submitted.input[field]=field==='expectedVersion'||field==='sourceRevision'?99:field==='reviewId'?crypto.randomUUID():field==='digest'?'d'.repeat(64):'other';
  expect(()=>checkedReviewReceipt(value,scope,cmd)).toThrow('Couldn’t confirm');
 });
 it.each(['roundId','sourceRevision','roundVersion','snapshotId','publishedAt','extra','revision'])('rejects incompatible publication result %s',field=>{
  const cmd=command(),value=receipt(cmd);if(field==='revision')value.revision=20;else if(field==='extra')value.result.ends=[];else value.result[field]=field==='roundVersion'||field==='sourceRevision'?99:field==='publishedAt'?'not-a-date':field==='snapshotId'?'':'other-round';
  expect(()=>checkedReviewReceipt(value,scope,cmd)).toThrow('Couldn’t confirm');
 });
 it('accepts the exact historical receipt after later revisions without rebasing its source or round version',()=>{
  const cmd=command(),original=receipt(cmd);expect(checkedReviewReceipt(original,{...scope,revision:500} as typeof scope,cmd)).toEqual(original);
  expect(()=>checkedReviewReceipt(original,{...scope,generation:5},cmd)).toThrow();
  expect(()=>checkedReviewReceipt({...original,submitted:{...cmd,expectedGeneration:5}},scope,{...cmd,expectedGeneration:5})).toThrow();
 });
 it('still accepts a retained pre-upgrade publish command with its original source field',()=>{
  const old=buildReviewCommand(scope,eventId,'publish',crypto.randomUUID(),{roundId,expectedVersion:2,expectedRevision:20,reason:'Original publication reason'});
  expect(checkedReviewReceipt(receipt(old),scope,old).submitted).toEqual(old);
 });
});

interface PublicationDraft extends EventDraftBase {fields:Omit<ReviewedPublicationInput,'expectedVersion'|'reason'>}
interface ReviewHandle extends CoachingCommandDraft {reviewId:string;roundId:string;expectedGeneration:number;expectedVersion:number}
const fresh=():PublicationDraft=>({id:roundId,commandId:crypto.randomUUID(),expectedVersion:2,reason:'Private publication authorization',fields:{reviewId,roundId,sourceRevision:20,digest}});
const build=(draft:PublicationDraft,context=scope)=>buildReviewCommand(context,eventId,'publish-reviewed',draft.commandId,{...draft.fields,expectedVersion:draft.expectedVersion,reason:draft.reason});
async function fixture(){
 const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),...scope,revision:25,siteId:'private-publication-'+id,user:{id,name:'Reviewer',email:id+'@example.test',roles:['admin']}},password='Synthetic-publication-device-secret';
 return {data,password,vault:await Vault.unlock(data.user.email,password,data)};
}

describe('encrypted publication recovery on mobile interruption',()=>{
 it('restores the same review handle and exact command after uncertain publication, and validates a receipt before clearing',async()=>{
  const f=await fixture(),key=eventDraftKey(f.data,['operations','publish',eventId,roundId]),handleKey=eventDraftKey(f.data,['operations','publication-review',eventId,roundId]);
  const handle:ReviewHandle={commandId:crypto.randomUUID(),reviewId,roundId,expectedGeneration:4,expectedVersion:2};
  await new CoachingDraft(f.vault,handleKey,()=>handle).persist(handle);
  const controller=new CoachingDraft(f.vault,key,fresh);let original:EventCommand|undefined;
  await expect(controller.send(value=>build(value,f.data),async body=>{
   original=structuredClone(body) as unknown as EventCommand;expect(f.vault.readDraft<PublicationDraft>(key)?.submitted).toEqual(body);throw new ApiFailure('Publication response was lost; check the receipt',503);
  },fresh)).rejects.toThrow('response was lost');
  expect(controller.snapshot().value.rejection).toBeUndefined();
  const db=await openDB('opennock-private-v1'),stored=JSON.stringify(await db.getAll('drafts'));expect(stored).not.toContain('Private publication authorization');expect(stored).not.toContain(reviewId);expect(stored).not.toContain(digest);db.close();await f.vault.lock();
  const reopened=await Vault.unlock(f.data.user.email,f.password),restored=new CoachingDraft(reopened,key,fresh),restoredHandle=new CoachingDraft(reopened,handleKey,()=>{throw Error('A resumed review must retain its saved identity');});
  expect(restoredHandle.snapshot().value).toEqual(handle);expect(restored.snapshot().value.submitted).toEqual(original);
  const rebuild=vi.fn(()=>{throw Error('An uncertain command must not be rebuilt from a later preview');}),good=receipt(original!,f.data);
  await expect(restored.send(rebuild,async body=>checkedReviewReceipt({...good,submitted:{...original,input:{...(original!.input as Record<string,unknown>),digest:'d'.repeat(64)}}},f.data,body as unknown as EventCommand),fresh)).rejects.toThrow('Couldn’t confirm');
  expect(reopened.readDraft<PublicationDraft>(key)?.submitted).toEqual(original);
  await restored.send(rebuild,async body=>{expect(body).toEqual(original);return checkedReviewReceipt(good,f.data,body as unknown as EventCommand);},fresh);
  expect(rebuild).not.toHaveBeenCalled();expect(reopened.readDraft(key)).toBeUndefined();expect(reopened.readDraft(handleKey)).toEqual(handle);await reopened.lock();
 });
 it.each([401,403,409])('retains publication identity after HTTP %s without silently adopting another review',async status=>{
  const f=await fixture(),key=eventDraftKey(f.data,['operations','publish',eventId,roundId]),controller=new CoachingDraft(f.vault,key,fresh);
  await expect(controller.send(value=>build(value,f.data),async()=>{throw new ApiFailure('Current publication access changed',status);},fresh)).rejects.toThrow('access changed');
  const retained=controller.snapshot().value;expect(retained.submitted).toEqual(build(retained,f.data));expect(retained.fields).toEqual(fresh().fields);
  expect(!!retained.rejection).toBe(status!==401);expect(()=>controller.edit({fields:{...retained.fields,reviewId:crypto.randomUUID()}})).toThrow('Finish saving your last change');await f.vault.lock();
 });
 it('does not send before durable storage and retains the exact request when receipt acknowledgement cannot be saved',async()=>{
  const f=await fixture(),key=eventDraftKey(f.data,['operations','publish',eventId,roundId]),controller=new CoachingDraft(f.vault,key,fresh),send=vi.fn();
  vi.spyOn(f.vault,'saveDraft').mockRejectedValueOnce(new Error('Device storage full'));
  await expect(controller.send(value=>build(value,f.data),send,fresh)).rejects.toThrow('storage full');expect(send).not.toHaveBeenCalled();vi.restoreAllMocks();
  const save=f.vault.saveDraft.bind(f.vault);vi.spyOn(f.vault,'saveDraft').mockImplementation(async(key,value)=>{if(value===undefined)throw Error('Acknowledgement storage failed');return save(key,value);});
  await expect(controller.send(value=>build(value,f.data),async body=>checkedReviewReceipt(receipt(body as unknown as EventCommand,f.data),f.data,body as unknown as EventCommand),fresh)).rejects.toThrow('Acknowledgement');
  expect(f.vault.readDraft<PublicationDraft>(key)?.submitted?.kind).toBe('publish-reviewed');vi.restoreAllMocks();await f.vault.lock();
 });
 it('recovers an old publication from the unchanged editor key without rebuilding it into the new command kind',async()=>{
  const f=await fixture(),key=eventDraftKey(f.data,['operations','publish',eventId,roundId]),old=buildReviewCommand(f.data,eventId,'publish',crypto.randomUUID(),{roundId,expectedVersion:2,expectedRevision:20,reason:'Original private authorization'});
  await f.vault.saveDraft(key,{...fresh(),commandId:old.commandId,submitted:old});await f.vault.lock();
  const reopened=await Vault.unlock(f.data.user.email,f.password),controller=new CoachingDraft(reopened,key,fresh),rebuild=vi.fn(value=>build(value,f.data));
  await controller.send(rebuild,async body=>{expect(body).toEqual(old);return checkedReviewReceipt(receipt(old,f.data),f.data,old);},fresh);
  expect(rebuild).not.toHaveBeenCalled();expect(reopened.readDraft(key)).toBeUndefined();await reopened.lock();
 });
});
