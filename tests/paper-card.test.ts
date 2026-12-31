import {describe,expect,it} from 'vitest';
import {applyPaperCardCommand,canonicalPaperJSON,paperCardCommandSchema,paperCardSchema,paperCaptureSchema,type PaperCard,type PaperCardCommand} from '../src/domain/paper-card';
import type {CardExtract} from '../src/domain/card-extract';

const at='2026-11-24T12:00:00.000Z';
const crop=(changes:Partial<CardExtract>={}):CardExtract=>({originalId:'scan-a',originalHash:'a'.repeat(64),originalVersion:1,page:1,rotation:0,sourceWidth:1000,sourceHeight:1400,x:10,y:20,width:400,height:600,...changes});
const common={siteId:'site-a',generation:1,cardId:'card-a',note:'Reviewed the source.'};
const create=(changes:Record<string,unknown>={})=>({commandId:'00000000-0000-4000-8000-000000000001',...common,kind:'create' as const,expectedRevision:0,eventId:'event-a',roundId:'round-a',entryId:'entry-a',slot:'A' as const,keeperId:null,captureId:'capture-a',parts:[crop()],status:'pending' as const,...changes});
const card=(changes:Partial<PaperCard>={}):PaperCard=>({id:'card-a',eventId:'event-a',roundId:'round-a',revision:1,entryId:'entry-a',slot:'A',keeperId:null,captureId:'capture-a',status:'pending',actorId:'creator',createdAt:at,updatedBy:'creator',updatedAt:at,...changes});
const command=(kind:PaperCardCommand['kind'],changes:Record<string,unknown>={}):PaperCardCommand=>paperCardCommandSchema.parse({commandId:'00000000-0000-4000-8000-000000000002',...common,kind,expectedRevision:1,...(kind==='replace'?{captureId:'capture-b',parts:[crop({page:2})],status:'readable'}:{}),...(kind==='associate'?{entryId:'entry-b',slot:'B',keeperId:'keeper-b'}:{}),...(kind==='review'?{status:'excluded'}:{}),...(kind==='duplicate'?{targetCardId:'card-target',targetRevision:2}:{}),...changes});

describe('paper-card domain',()=>{
 it('enforces the unassociated or entry-plus-slot binding and duplicate backlink rule',()=>{
 expect(paperCardSchema.safeParse(card({entryId:null,slot:null,keeperId:null})).success).toBe(true);
  expect(paperCardSchema.safeParse(card({revision:0})).success).toBe(false);
  expect(paperCardSchema.safeParse(card({entryId:null,slot:null,keeperId:'keeper-a'})).success).toBe(false);
  expect(paperCardSchema.safeParse(card({entryId:'entry-a',slot:null})).success).toBe(false);
  expect(paperCardSchema.safeParse(card({status:'duplicate'})).success).toBe(false);
  expect(paperCardSchema.safeParse(card({status:'readable',duplicateOf:{cardId:'target',revision:1}})).success).toBe(false);
  expect(paperCardSchema.safeParse(card({status:'duplicate',duplicateOf:{cardId:'card-a',revision:1}})).success).toBe(false);
 });

 it('accepts only complete unknown or complete associated bindings on create and association commands',()=>{
  const unknown={entryId:null,slot:null,keeperId:null};
  expect(paperCardCommandSchema.safeParse(create(unknown)).success).toBe(true);
  expect(paperCardCommandSchema.safeParse(create({entryId:null,slot:'A',keeperId:null})).success).toBe(false);
  expect(paperCardCommandSchema.safeParse(create({entryId:null,slot:null,keeperId:'keeper-a'})).success).toBe(false);
  expect(paperCardCommandSchema.safeParse(command('associate',unknown)).success).toBe(true);
  expect(paperCardCommandSchema.safeParse({...command('associate'),entryId:'entry-b',slot:null,keeperId:null}).success).toBe(false);
  const result=applyPaperCardCommand(paperCardCommandSchema.parse(create(unknown)),null,'organizer',at);
  expect(result.card).toMatchObject(unknown);
  expect(applyPaperCardCommand(command('associate',unknown),card(),'organizer',at).card).toMatchObject(unknown);
 });

 it('rejects repeated source-page crop regions while accepting separate regions',()=>{
  expect(paperCaptureSchema.safeParse({id:'capture',cardId:'card-a',eventId:'event-a',roundId:'round-a',parts:[crop(),crop({rotation:90})],actorId:'actor',createdAt:at}).success).toBe(false);
  expect(paperCaptureSchema.safeParse({id:'capture',cardId:'card-a',eventId:'event-a',roundId:'round-a',parts:[crop(),crop({x:450})],actorId:'actor',createdAt:at}).success).toBe(true);
  expect(paperCaptureSchema.safeParse({id:'capture',cardId:'card-a',eventId:'event-a',roundId:'round-a',parts:[],actorId:'actor',createdAt:at}).success).toBe(false);
 });

 it('creates an immutable capture with revision one and actor timestamps',()=>{
  const input=create(),before=JSON.stringify(input),result=applyPaperCardCommand(paperCardCommandSchema.parse(input),null,'organizer',at);
  expect(result.card).toMatchObject({id:'card-a',eventId:'event-a',roundId:'round-a',revision:1,entryId:'entry-a',slot:'A',keeperId:null,captureId:'capture-a',actorId:'organizer',updatedBy:'organizer',createdAt:at,updatedAt:at});
  expect(result.capture).toMatchObject({id:'capture-a',cardId:'card-a',eventId:'event-a',roundId:'round-a',actorId:'organizer',createdAt:at,parts:[crop()]});
  expect(JSON.stringify(input)).toBe(before);
  expect(applyPaperCardCommand(paperCardCommandSchema.parse(input),null,'organizer',at).card).toEqual(result.card);
 });

 it('replaces capture while retaining card identity, scope, creator, and capture lineage',()=>{
  const before=card(),result=applyPaperCardCommand(command('replace'),before,'reviewer','2026-11-24T13:00:00.000Z');
  expect(result.card).toMatchObject({id:before.id,eventId:before.eventId,roundId:before.roundId,revision:2,actorId:before.actorId,createdAt:before.createdAt,captureId:'capture-b',status:'readable',updatedBy:'reviewer'});
  expect(result.capture).toMatchObject({id:'capture-b',cardId:before.id,replacesCaptureId:before.captureId,actorId:'reviewer',parts:[{page:2}]});
 });

 it('checks existence, expected revision, and create-versus-update shape',()=>{
  expect(()=>applyPaperCardCommand(paperCardCommandSchema.parse(create()),card(), 'admin',at)).toThrow(/already exists/);
  expect(()=>applyPaperCardCommand(command('review',{expectedRevision:2}),card(),'admin',at)).toThrow(/changed/);
  expect(()=>applyPaperCardCommand(command('review'),null,'admin',at)).toThrow(/not found/);
  expect(paperCardCommandSchema.safeParse({...create(),expectedRevision:1}).success).toBe(false);
  expect(paperCardCommandSchema.safeParse({...command('review'),unexpected:true}).success).toBe(false);
 });

 it('changes association and review without mutating their input records',()=>{
  const before=card(),snapshot=structuredClone(before),associated=applyPaperCardCommand(command('associate'),before,'admin','2026-11-24T13:00:00.000Z').card;
  expect(associated).toMatchObject({revision:2,entryId:'entry-b',slot:'B',keeperId:'keeper-b',actorId:before.actorId,createdAt:before.createdAt});
  const reviewed=applyPaperCardCommand(command('review'),before,'admin','2026-11-24T13:00:00.000Z').card;
  expect(reviewed).toMatchObject({revision:2,status:'excluded',captureId:before.captureId});
  expect(before).toEqual(snapshot);
 });

 it('creates a duplicate link only to a current compatible card and locks duplicate cards',()=>{
  const before=card(),target=card({id:'card-target',revision:2,captureId:'capture-target'}),result=applyPaperCardCommand(command('duplicate'),before,'reviewer','2026-11-24T13:00:00.000Z',target).card;
  expect(result).toMatchObject({revision:2,status:'duplicate',duplicateOf:{cardId:target.id,revision:target.revision}});
  expect(()=>applyPaperCardCommand(command('duplicate'),before,'reviewer',at,card({...target,revision:3}))).toThrow(/current, compatible/);
  expect(()=>applyPaperCardCommand(command('duplicate'),before,'reviewer',at,card({...target,status:'excluded'}))).toThrow(/current, compatible/);
  expect(()=>applyPaperCardCommand(command('duplicate'),before,'reviewer',at,card({...target,eventId:'event-other'}))).toThrow(/current, compatible/);
  expect(()=>applyPaperCardCommand(command('duplicate'),before,'reviewer',at,card({...target,entryId:'entry-other'}))).toThrow(/current, compatible/);
  expect(()=>applyPaperCardCommand(command('duplicate'),before,'reviewer',at,card({...target,entryId:null,slot:null,keeperId:null}))).toThrow(/current, compatible/);
  expect(()=>applyPaperCardCommand(command('duplicate'),card({...before,keeperId:'keeper-a'}),'reviewer',at,card({...target,keeperId:null}))).toThrow(/current, compatible/);
  expect(()=>applyPaperCardCommand(command('duplicate',{targetCardId:before.id,targetRevision:before.revision}),before,'reviewer',at,before)).toThrow(/cannot duplicate itself/);
  expect(()=>applyPaperCardCommand(command('review'),result,'reviewer',at)).toThrow(/duplicate paper card cannot be changed/);
 });

 it('canonicalizes nested object keys while preserving array order',()=>{
  expect(canonicalPaperJSON({z:1,a:{y:2,x:3},rows:[{b:1,a:2},{a:3}]})).toBe('{"a":{"x":3,"y":2},"rows":[{"a":2,"b":1},{"a":3}],"z":1}');
 });
});
