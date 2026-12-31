import {describe,expect,it} from 'vitest';
import {canonicalOrderJSON,orderDeclarationAt,orderPreferenceKey,orderPreferenceSchema,orderRecordSchema,orderScopeKey,orderSettingsCommandSchema,orderSettingsReceiptSchema,type OrderDeclaration,type OrderRecord,type OrderScope} from '../src/domain/shooting-order';

const commandId='00000000-0000-4000-8000-000000000001';
const declarationId='00000000-0000-4000-8000-000000000002';
const at='2026-11-23T12:00:00.000Z';
const scope:OrderScope={eventId:'event-a',roundId:'round-a',entryId:'entry-a',keeperId:'keeper-a',slot:'A',source:'digital'};
function declaration(change:Partial<OrderDeclaration>={}):OrderDeclaration{return {id:declarationId,revision:1,firstEnd:1,enabled:true,actorId:'keeper-a',at,kind:'initial',...change};}
function record(change:Partial<OrderRecord>={}):OrderRecord{return { ...scope,id:'order-record-a',revision:1,history:[declaration()],...change};}

describe('shooting order domain contract',()=>{
 it('keys preferences by keeper and archer, and round records by every scope dimension',()=>{
  expect(orderPreferenceKey({keeperId:'keeper-a',archerId:'archer-a'})).not.toBe(orderPreferenceKey({keeperId:'keeper-b',archerId:'archer-a'}));
  expect(orderPreferenceKey({keeperId:'keeper-a',archerId:'archer-a'})).not.toBe(orderPreferenceKey({keeperId:'keeper-a',archerId:'archer-b'}));
  const variants:OrderScope[]=[
   {...scope,eventId:'event-b'}, {...scope,roundId:'round-b'}, {...scope,entryId:'entry-b'},
   {...scope,keeperId:'keeper-b'}, {...scope,slot:'B'}, {...scope,source:'paper'},
  ];
  for(const variant of variants)expect(orderScopeKey(variant)).not.toBe(orderScopeKey(scope));
 });

 it('resolves declarations before, at, and after their effective ends, including same-end replacement',()=>{
  const first=declaration(),mid=declaration({id:'00000000-0000-4000-8000-000000000004',revision:2,firstEnd:4,enabled:false,kind:'change',commandId:'00000000-0000-4000-8000-000000000004'});
  const sameEnd=declaration({id:'00000000-0000-4000-8000-000000000006',revision:3,firstEnd:4,enabled:true,kind:'change',commandId:'00000000-0000-4000-8000-000000000006'});
  const previous=record();
  const next=record({revision:3,history:[structuredClone(first),structuredClone(mid),structuredClone(sameEnd)]});
  expect(orderDeclarationAt(next,3)).toEqual(first);
  expect(orderDeclarationAt(next,4)).toEqual(sameEnd);
  expect(orderDeclarationAt(next,6)).toEqual(sameEnd);
  expect(orderDeclarationAt(next,0)).toBeUndefined();
  expect(orderDeclarationAt(undefined,1)).toBeUndefined();
  expect(previous.history).toEqual([first]);
  expect(next.history[0]).toEqual(first);
  expect(orderDeclarationAt(next,4)).not.toBe(previous.history[0]);
 });

 it('keeps paper order unknown at round start and excludes preference snapshots',()=>{
  const paper:OrderRecord={...scope,id:'paper-record',source:'paper',revision:1,history:[declaration({enabled:false})]};
  expect(orderRecordSchema.safeParse(paper).success).toBe(true);
  expect(orderRecordSchema.safeParse({...paper,history:[declaration()]}).success).toBe(false);
  expect(orderRecordSchema.safeParse({...paper,history:[declaration({preference:{id:'pref-a',revision:1,enabled:false}})]}).success).toBe(false);
  expect(orderPreferenceSchema.safeParse({id:'pref-a',keeperId:'keeper-a',archerId:'archer-a',revision:1,enabled:true,actorId:'keeper-a',at,commandId}).success).toBe(true);
 });

 it('requires contiguous append-only revisions and nondecreasing effective ends',()=>{
  const second=declaration({id:'00000000-0000-4000-8000-000000000004',revision:2,firstEnd:5,enabled:false,kind:'change',commandId:'00000000-0000-4000-8000-000000000004'});
  const third=declaration({id:'00000000-0000-4000-8000-000000000006',revision:3,firstEnd:5,enabled:true,kind:'change',commandId:'00000000-0000-4000-8000-000000000006'});
  const valid={...record(),revision:3,history:[declaration(),second,third]};
  expect(orderRecordSchema.safeParse(valid).success).toBe(true);
  for(const invalid of [
   {...valid,history:[]},
   {...valid,revision:2},
   {...valid,history:[declaration(),{...second,revision:3},third]},
   {...valid,history:[declaration(),{...second,firstEnd:6},third]},
   {...valid,history:[declaration(),{...second,firstEnd:0},third]},
   {...valid,history:[declaration(),{...second,firstEnd:1001},third]},
   {...valid,history:[declaration(),{...second,kind:'initial' as const},third]},
   {...valid,history:[declaration(),{...second,commandId:undefined},third]},
   {...valid,history:[declaration(),{...second,id:'00000000-0000-4000-8000-000000000009'},third]},
   {...valid,history:[declaration(),{...second,id:declarationId},third]},
  ])expect(orderRecordSchema.safeParse(invalid).success).toBe(false);
 });

 it('accepts exact command receipts with matching resulting versions, actor, and hash shape',()=>{
  const command={commandId,siteId:'site-a',generation:1,grantId:'grant-a',entryId:'entry-a',preference:{expectedVersion:0,enabled:true},round:{expectedVersion:1,firstEnd:3,enabled:true}};
  expect(orderSettingsCommandSchema.safeParse(command).success).toBe(true);
  const preference={id:'pref-a',keeperId:'keeper-a',archerId:'archer-a',revision:1,enabled:true,actorId:'actor-a',at,commandId};
  const first=declaration({enabled:false});
  const changed=declaration({id:commandId,revision:2,firstEnd:3,enabled:true,kind:'change',commandId,actorId:'actor-a'});
  const roundRecord:OrderRecord={...scope,id:'order-record-a',revision:2,history:[first,changed]};
  const submitted=orderSettingsCommandSchema.parse(command);
  const receipt={id:commandId,siteId:'site-a',generation:1,actorId:'actor-a',at,requestHash:'a'.repeat(64),submitted,preference,record:roundRecord};
  expect(orderSettingsReceiptSchema.safeParse(receipt).success).toBe(true);
  expect(orderSettingsReceiptSchema.safeParse({...receipt,preference:{...preference,revision:2}}).success).toBe(false);
  expect(orderSettingsReceiptSchema.safeParse({...receipt,record:{...roundRecord,revision:3}}).success).toBe(false);
  expect(orderSettingsReceiptSchema.safeParse({...receipt,actorId:'other-actor'}).success).toBe(false);
  expect(orderSettingsReceiptSchema.safeParse({...receipt,requestHash:'not-a-hash'}).success).toBe(false);
  expect(orderSettingsReceiptSchema.safeParse({...receipt,submitted:{...submitted,round:{...submitted.round!,firstEnd:4}}}).success).toBe(false);
  expect(orderSettingsReceiptSchema.safeParse({...receipt,submitted:{...submitted,preference:undefined}}).success).toBe(false);
  expect(orderSettingsReceiptSchema.safeParse({...receipt,submitted:{...submitted,round:undefined}}).success).toBe(false);
  expect(orderSettingsReceiptSchema.safeParse({...receipt,record:{...roundRecord,history:[]}}).success).toBe(false);
  expect(canonicalOrderJSON({z:1,a:{y:2,x:3}})).toBe(canonicalOrderJSON({a:{x:3,y:2},z:1}));
 });
});
