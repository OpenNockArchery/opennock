import {describe,expect,it} from 'vitest';
import {roundSchema,evidenceSchema} from '../src/server/validation';

describe('evidence retention portable schema',()=>{
 const base={id:'photo-1',name:'target.jpg',mimeType:'image/jpeg',bytes:32,hash:'a'.repeat(64),eventId:'event-1',roundId:'round-1',entryId:null,slot:null,kind:'photo',pageCount:0,pages:[],createdAt:'2026-01-01T00:00:00.000Z',expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:'admin-1'};
 it('accepts a round close anchor and immutable photo context plus deletion history',()=>{
  expect(roundSchema.safeParse({id:'round-1',eventId:'event-1',name:'Round',ordinal:1,presetId:'preset-1',presetVersion:1,status:'closed',closedAt:'2026-02-01T00:00:00.000Z',policyDeclarations:[{id:'policy-1',policy:'single',kind:'initial',effectiveAt:'2026-01-01T00:00:00.000Z',actorId:'admin-1',scope:'whole-round'}]}).success).toBe(true);
  expect(evidenceSchema.safeParse({...base,photoContext:{kind:'end',entryId:'entry-1',end:4,visitId:'visit-1'},deletion:{id:'expiry-1',requestedAt:'2026-03-03T00:00:00.000Z',deletedAt:'2026-03-03T00:01:00.000Z'}}).success).toBe(true);
 });
 it('rejects duplicate target visits and malformed deletion times',()=>{
  expect(evidenceSchema.safeParse({...base,photoContext:{kind:'target',laneId:'lane-1',end:4,visitIds:['visit-1','visit-1']}}).success).toBe(false);
  expect(evidenceSchema.safeParse({...base,deletion:{id:'expiry-1',requestedAt:'later'}}).success).toBe(false);
 });
});
