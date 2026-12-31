import {afterEach,describe,expect,it,vi} from 'vitest';
import {encodeCardRaster} from '../src/domain/card-raster';
import {evidenceDigest} from '../src/domain/evidence-upload';
import {type Bootstrap,type Evidence,type Grant,type Role,type User} from '../src/domain/types';
import {entriesScoredBy,filterBootstrap,rawBootstrap} from '../src/server/access';
import * as authentication from '../src/server/auth';
import {finishCardListing} from '../src/server/card-copies';
import {get,site} from '../src/server/db';
import {app} from '../src/server/index';
import {eventReviewFixture} from './event-review-fixture';

afterEach(()=>vi.restoreAllMocks());
type Stored=Evidence&{objectKey:string};
const row={id:'copy',entryId:'entry',eventId:'north',roundId:'north',slot:'A',page:2};
const raster=(red:number)=>encodeCardRaster(new Uint8ClampedArray([red,56,92,255]),1,1);
async function setup(){
  const f=await eventReviewFixture();
  f.sql.exec('UPDATE site SET initialized=1');
  function roles(user:User,...roles:Role[]){
    user.roles=roles;
    f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run(JSON.stringify(roles),user.id);
  }
  roles(f.manager,'participant');
  roles(f.other,'coach');
  const guardian=f.manager,coach=f.other;
  const person={id:f.entry.archerId,name:'Archer',guardianIds:[guardian.id],coachIds:[coach.id],bowTypes:[],fields:{}};
  const second={...f.entry,id:'second',archerId:'second-person',archerNumber:'2'};
  const privateNote='confidential review note';
  const bytes=raster(3),otherBytes=raster(20),originalBytes=new TextEncoder().encode('combined source, no card access');
  const original:Stored={id:'sensitive-source-id',objectKey:'private/original',name:'Sensitive batch.pdf',mimeType:'application/pdf',
    bytes:originalBytes.length,hash:await evidenceDigest(originalBytes),eventId:f.event.id,roundId:f.round.id,
    entryId:null,slot:null,kind:'scorecard',pageCount:2,pages:[{page:1,status:'excluded'},{page:2,status:'pending',note:privateNote}],
    createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:false,jobStatus:'review',actorId:f.owner.id};
  const copy:Stored={...original,id:row.id,name:'Card extract.png',objectKey:'private/first',mimeType:'image/png',
    entryId:f.entry.id,slot:'A',bytes:bytes.length,hash:await evidenceDigest(bytes),jobStatus:'complete',
    pageCount:1,pages:[{page:1,status:'bound',entryId:f.entry.id}],
    extract:{originalId:original.id,originalHash:original.hash,originalVersion:1,page:2,rotation:0,sourceWidth:2,sourceHeight:1,x:0,y:0,width:1,height:1}};
  const other:Stored={...copy,id:'other-copy',objectKey:'private/other',entryId:second.id,bytes:otherBytes.length,
    pages:[{page:1,status:'bound',entryId:second.id}],hash:await evidenceDigest(otherBytes),extract:{...copy.extract!,x:1}};
  const photo:Stored={...original,id:'target-photo',kind:'photo',mimeType:'image/png',objectKey:'private/photo',
    hash:await evidenceDigest(raster(4)),pageCount:0,pages:[],entryId:f.entry.id};
  await f.seed([
    {collection:'people',id:person.id,body:person,before:null},
    {collection:'people',id:second.archerId,body:{...person,id:second.archerId,guardianIds:[],coachIds:[]},before:null},
    {collection:'entries',id:second.id,body:second,before:null},
    ...[original,copy,other,photo].map(body=>({collection:'evidence',id:body.id,body,before:null}))
  ]);
  async function save<T extends {id:string}>(collection:string,body:T){
    await f.seed([{collection,id:body.id,before:await get(f.db,1,collection,body.id),body}]);
  }
  const grant:Grant={id:'task',eventId:f.event.id,roundId:f.round.id,entryIds:[f.entry.id],userId:guardian.id,
    keeperId:guardian.id,keeperName:guardian.name,slot:'A',actions:['score'],expiresAt:'2099-01-01T00:00:00Z',revoked:false};
  const objects=new Map([[copy.objectKey,bytes],[other.objectKey,otherBytes],[original.objectKey,originalBytes]]);
  let duringRead:(()=>Promise<void>)|undefined;
  const read=vi.fn(async (key:string)=>{
    const value=objects.get(key);
    return value?{size:value.length,body:value,arrayBuffer:async()=>{
      const hook=duringRead;duringRead=undefined;await hook?.();return value.slice().buffer;
    }}:null;
  });
  const env={...f.env,APP_ORIGIN:'https://app.test',EVIDENCE:{get:read} as unknown as R2Bucket};
  const current=vi.spyOn(authentication,'currentUser');
  const info=vi.spyOn(console,'info').mockImplementation(()=>{});
  const request=(path:string,user:User|null=guardian)=>{
    current.mockResolvedValueOnce(user);
    return app.request('/api/'+path,{},env);
  };
  const file=(id=copy.id,user:User|null=guardian)=>request('card-copies/'+id,user);
  const view=async (user=guardian)=>{
    const result=await request('bootstrap',user);
    expect(result.status,await result.clone().text()).toBe(200);
    return await result.json() as Bootstrap;
  };
  return {...f,roles,guardian,coach,person,bytes,original,copy,other,photo,second,save,grant,objects,read,
    during:(fn:()=>Promise<void>)=>{duringRead=fn;},info,request,file,view};
}

describe('private scorecard copies',()=>{
  it('stops an in-progress read and keeps raw aliases of a withdrawn image private after reissue',async()=>{
    const f=await setup();
    const stopped={...f.copy,withdrawal:{actorId:f.owner.id,at:new Date().toISOString(),originalVersion:1,reason:'wrong-area' as const}};
    f.during(async()=>{await f.save('evidence',stopped);await f.save('evidence',f.original);});
    expect((await f.file()).status).toBe(404);
    expect((await f.view()).cardCopies).toEqual([]);
    expect((await f.request('evidence/'+stopped.id+'/file',f.coach)).status).toBe(404);
    const reissue={...f.copy,id:'new-copy',objectKey:'private/reissue',extract:{...f.copy.extract!,originalVersion:2}};
    f.objects.set(reissue.objectKey,f.bytes);await f.save('evidence',reissue);
    expect((await f.view()).cardCopies).toEqual([{...row,id:reissue.id}]);
    expect((await f.file(stopped.id)).status).toBe(404);
    expect((await f.file(reissue.id)).status).toBe(200);
    const alias={...f.copy,id:'raw-alias',objectKey:'private/alias',extract:undefined};
    f.objects.set(alias.objectKey,f.bytes);await f.save('evidence',alias);
    expect((await f.request('evidence/'+alias.id+'/file',f.coach)).status).toBe(404);
    expect((await f.file(alias.id)).status).toBe(404);
    expect((await f.file(reissue.id)).status).toBe(404);
  });
  it('keeps a previously approved image private if a replacement claims different source pixels',async()=>{
    const f=await setup();
    await f.save('evidence',{...f.copy,withdrawal:{actorId:f.owner.id,at:new Date().toISOString(),originalVersion:1,reason:'wrong-archer'}});
    await f.save('evidence',f.original);
    const changed={...f.copy,id:'wrong-selection',objectKey:'private/new',extract:{...f.copy.extract!,originalVersion:2,x:1}};
    f.objects.set(changed.objectKey,f.bytes);
    await f.save('evidence',changed);
    expect((await f.file(changed.id)).status).toBe(404);
    expect((await f.view(f.coach)).evidence.map(e=>e.id)).not.toContain(changed.id);
    expect(f.read).not.toHaveBeenCalled();
  });
  it('lists and sends only the bound PNG to a participant without granting evidence access',async()=>{
    const f=await setup(),counts=f.counts(),before=await site(f.db);
    const view=await f.view();
    expect(view.cardCopies).toEqual([row]);
    expect(view.evidence).toEqual([]);
    expect(JSON.stringify(view)).not.toMatch(/sensitive-source-id|Sensitive batch|confidential review note|private\/|other-copy|originalHash/i);
    for(const id of [f.original.id,f.copy.id,f.other.id,f.photo.id])
      expect((await f.request('evidence/'+id+'/file')).status).toBe(404);
    for(const id of [f.original.id,f.other.id,f.photo.id,'unknown'])
      expect((await f.file(id)).status).toBe(404);
    expect((await f.file('copy',null)).status).toBe(401);
    expect(f.read).not.toHaveBeenCalled();
    const file=await f.file();
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/png');
    expect(file.headers.get('content-disposition')).toBe('inline; filename="scorecard.png"');
    expect(file.headers.get('cache-control')).toContain('no-store');
    expect(file.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(f.bytes);
    expect(f.read.mock.calls).toEqual([[f.copy.objectKey]]);
    expect(JSON.stringify(f.info.mock.calls)).not.toMatch(/sensitive-source-id|other-copy|confidential review note|private\//i);
    for(const status of [200,404]){
      const route='/api/card-copies/:id';
      expect(f.info.mock.calls.map(([line])=>JSON.parse(line))).toContainEqual(expect.objectContaining({route,status}));
      expect(f.sql.prepare('SELECT route,status FROM metrics').all()).toContainEqual({route,status});
    }
    expect(f.counts()).toEqual(counts);
    expect(await site(f.db)).toEqual(before);
  });

  it('keeps the original page number and both card bindings across a later whole-sheet review',async()=>{
    const f=await setup();
    await f.save('evidence',{...f.original,entryId:f.second.id,slot:'B',jobStatus:'complete',
      pages:[{page:1,status:'excluded'},{page:2,status:'bound',entryId:f.second.id}]});
    expect((await f.view()).cardCopies).toEqual([row]);
    expect((await f.file()).status).toBe(200);
    expect((await f.file(f.other.id)).status).toBe(404);
    expect((await f.view(f.owner)).cardCopies).toEqual([row,{...row,id:f.other.id,entryId:f.second.id}]);
    expect((await f.file(f.other.id,f.owner)).status).toBe(200);
    expect((await f.file(f.original.id,f.owner)).status).toBe(404);
  });

  it('requires current coaching or participant access, even for an event organizer',async()=>{
    const f=await setup();
    expect((await f.view(f.coach)).cardCopies).toEqual([row]);
    expect((await f.file('copy',f.coach)).status).toBe(200);
    f.roles(f.guardian,'scorer');
    expect((await f.view()).cardCopies).toEqual([]);
    expect((await f.file()).status).toBe(404);
    f.roles(f.guardian,'participant');
    await f.save('people',{...f.person,guardianIds:[],coachIds:[]});
    for(const viewer of [f.guardian,f.coach]){
      expect((await f.view(viewer)).cardCopies).toEqual([]);
      expect((await f.file('copy',viewer)).status).toBe(404);
    }
    await f.seed([{collection:'cohorts',id:'team',body:{id:'team',name:'Team',archerIds:[f.person.id],coachIds:[f.coach.id]},before:null}]);
    expect((await f.file('copy',f.coach)).status).toBe(200);
    await f.save('entries',{...f.entry,status:'withdrawn'});
    expect((await f.view(f.coach)).cardCopies).toEqual([]);
    expect((await f.file('copy',f.coach)).status).toBe(404);
  });

  it('keeps the partner card sealed and waits for two complete records even on the assigned side',async()=>{
    const f=await setup();
    f.roles(f.guardian,'scorer','participant');
    await f.save('grants',f.grant);
    expect((await f.view()).cardCopies).toEqual([row]);
    expect((await f.file()).status).toBe(200);
    await f.save('grants',{...f.grant,slot:'B',keeperId:f.other.id});
    expect((await f.view()).cardCopies).toEqual([]);
    expect((await f.file()).status).toBe(404);
    await f.save('grants',f.grant);
    await f.save('scores',{...f.score('B'),marks:[]});
    expect((await f.view()).cardCopies).toEqual([]);
    expect((await f.file()).status).toBe(404);
    await f.save('grants',{...f.grant,revoked:true});
    expect((await f.view()).cardCopies).toEqual([row]);
    expect((await f.file()).status).toBe(200);
  });

  it('retains the original privacy veto when a stale scoring grant is removed from the task picker',async()=>{
    const f=await setup();
    await f.save('grants',{...f.grant,slot:'B'});
    f.sql.prepare('INSERT INTO archer_profiles(generation,user_id,person_id,code) VALUES(1,?,?,?)')
      .run(f.guardian.id,f.person.id,'KH7D8P');
    const view=await f.view();
    expect(view.grants).toEqual([]);
    expect(view.cardCopies).toEqual([]);
    expect((await f.file()).status).toBe(404);
  });

  it('does not let administrator or coach permissions reveal the other keeper’s crop',async()=>{
    const f=await setup();
    for(const viewer of [f.owner,f.coach]){
      f.roles(viewer,...viewer.roles,'scorer');
      await f.save('grants',{...f.grant,id:'task-'+viewer.id,userId:viewer.id,keeperId:f.other.id,slot:'B'});
      expect((await f.view(viewer)).cardCopies?.some(copy=>copy.id===row.id)).toBe(false);
      expect((await f.file(row.id,viewer)).status).toBe(404);
    }
    expect(f.read).not.toHaveBeenCalled();
  });

  it('rechecks the session before returning an already prepared list',async()=>{
    const f=await setup();
    const data=await rawBootstrap(f.db,await site(f.db),f.guardian),view=filterBootstrap(data,f.guardian);
    expect(view.cardCopies).toEqual([row]);
    f.sql.exec(`UPDATE "session" SET expiresAt=0 WHERE userId='manager'`);
    await expect(finishCardListing(f.env,f.guardian,data,view,false,[])).rejects.toMatchObject({status:503});
  });

  it('keeps protecting an entry whose scoring task ran out during the load',async()=>{
    const f=await setup(),load=async()=>{const data=await rawBootstrap(f.db,await site(f.db),f.guardian);return {data,view:filterBootstrap(data,f.guardian)};};
    const arrow=(entryId:string)=>{
      const add=f.sql.prepare("INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,at) VALUES('arrow',1,?,?,1,?,'2026-11-21')");
      add.run('scores','partner-end',JSON.stringify({entryId}));add.run('_commits','arrow',JSON.stringify({kind:'score-marks'}));
      f.sql.exec('UPDATE site SET revision=(SELECT MAX(seq) FROM journal)');
    };
    // The list was fixed when the load began. No current grant names this entry any more.
    let {data,view}=await load();expect(entriesScoredBy(f.guardian,data)).toEqual([]);arrow('partner');
    await expect(finishCardListing(f.env,f.guardian,data,view,false,['partner'])).rejects.toMatchObject({status:503});
    ({data,view}=await load());arrow('someone-else');
    await expect(finishCardListing(f.env,f.guardian,data,view,false,['partner'])).resolves.toBeUndefined();
  });

  it('rejects invalid copies and sources before any storage reads',async()=>{
    const f=await setup();
    for(const body of [
      {...f.copy,extract:undefined},{...f.copy,kind:'photo'},{...f.copy,mimeType:'application/pdf'},
      {...f.copy,pages:[{page:1,status:'bound',entryId:f.second.id}]},
      {...f.copy,pages:[{page:1,status:'pending',entryId:f.entry.id}]},
      {...f.copy,slot:null},{...f.copy,roundId:'unknown'},{...f.copy,eventId:'south'},
      {...f.copy,extract:{...f.copy.extract,originalVersion:500}},{...f.copy,extract:{...f.copy.extract,originalHash:'a'.repeat(64)}},
      {...f.copy,extract:{...f.copy.extract,originalId:f.photo.id}},{...f.copy,extract:{...f.copy.extract,page:3}},
      {...f.copy,objectKey:f.original.objectKey},{...f.copy,hash:f.original.hash},{...f.copy,hash:f.other.hash},
      {...f.copy,deletion:{id:'erase',requestedAt:new Date().toISOString()}}
    ]){
      await f.save('evidence',body);
      expect((await f.view()).cardCopies).toEqual([]);
      expect((await f.file()).status).toBe(404);
    }
    expect(f.read).not.toHaveBeenCalled();
  });

  it('rejects a crop whose bytes are also a protected sheet across a historical paper reassignment',async()=>{
    const f=await setup();
    await f.seed([
      {collection:'paperCards',id:'card',body:{id:'card',entryId:f.second.id},before:null},
      {collection:'paperCaptures',id:'capture',body:{id:'capture',cardId:'card',parts:[{originalHash:f.copy.hash}]},before:null}
    ]);
    await f.save('paperCards',{id:'card',entryId:f.entry.id});
    expect((await f.view()).cardCopies).toEqual([]);
    expect((await f.file()).status).toBe(404);
    expect((await f.file('copy',f.owner)).status).toBe(404);
    expect(f.read).not.toHaveBeenCalled();
  });

  it('verifies stored bytes, dimensions and canonical PNG encoding before sending anything',async()=>{
    const f=await setup();
    f.objects.delete(f.copy.objectKey);
    expect((await f.file()).status).toBe(404);
    f.objects.set(f.copy.objectKey,raster(19));
    expect((await f.file()).status).toBe(404);
    const extra=new Uint8Array([...f.bytes,16]);
    f.objects.set(f.copy.objectKey,extra);
    await f.save('evidence',{...f.copy,bytes:extra.length,hash:await evidenceDigest(extra)});
    expect((await f.file()).status).toBe(404);
    f.objects.set(f.copy.objectKey,f.bytes);
    await f.save('evidence',{...f.copy,extract:{...f.copy.extract,width:2}});
    expect((await f.file()).status).toBe(404);
  });

  it.each(['guardian','members','role','session','generation'] as const)('responds with no file if %s changes while storage is read',async change=>{
    const f=await setup();
    f.during(async()=>{
      if(change==='guardian')await f.save('people',{...f.person,guardianIds:[]});
      if(change==='members')f.sql.exec("UPDATE members SET active=0 WHERE user_id='manager'");
      if(change==='role')f.sql.exec(`UPDATE members SET roles='["scorer"]' WHERE user_id='manager'`);
      if(change==='session')f.sql.exec(`DELETE FROM "session" WHERE userId='manager'`);
      if(change==='generation')f.sql.exec('UPDATE site SET generation=generation+1');
    });
    const response=await f.file();
    expect(f.read).toHaveBeenCalledOnce();
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
  });
});

async function twoPartCard(){
 const f=await setup(),at=new Date().toISOString();
 const card={id:'private-logical-card',captureId:'private-capture',revision:1,actorId:f.owner.id,updatedBy:f.owner.id,
  eventId:row.eventId,roundId:row.roundId,entryId:row.entryId,slot:'A',keeperId:null,status:'readable',createdAt:at,updatedAt:at};
 const ref={cardId:card.id,captureId:card.captureId,revision:1,total:2};
 const crop={...f.copy.extract!,x:0,sourceWidth:4},secondCrop={...crop,x:3,page:1};
 const capture={id:card.captureId,cardId:card.id,actorId:f.owner.id,eventId:card.eventId,roundId:card.roundId,createdAt:at,parts:[crop,secondCrop]};
 const first={...f.copy,cardPart:{...ref,number:1},extract:crop},otherBytes=raster(35);
 const last={...f.copy,id:'approved-two',objectKey:'private/two',cardPart:{...ref,number:2},extract:secondCrop,
  bytes:otherBytes.length,hash:await evidenceDigest(otherBytes)};
 await f.save('evidence',{...f.original,pages:[{page:1,status:'pending'},{page:2,status:'pending'}]});
 await f.save('paperCards',card);
 await f.save('paperCaptures',capture);
 await f.save('evidence',first);
 f.objects.set(last.objectKey,otherBytes);
 return {...f,card,capture,first,last};
}

describe('a private card assembled from multiple pieces',()=>{
 it('lists only the approved parts in capture order, then authorizes a complete set without publishing source IDs',async()=>{
  const f=await twoPartCard();
  expect((await f.view()).cardCopies).toEqual([{...row,part:{number:1,total:2}}]);
  expect((await f.file()).headers.has('X-OpenNock-Card-Version')).toBe(false);
  expect((await f.file(f.last.id)).status).toBe(404);
  await f.save('evidence',f.last);
  const view=await f.view(),version=view.cardCopies![0].version;
  expect(version).toMatch(/^[a-f0-9]{64}$/);
  expect(view.cardCopies).toEqual([{...row,version,parts:[{id:f.first.id,page:2},{id:f.last.id,page:1}]}]);
  expect(view.evidence).toEqual([]);
  expect(JSON.stringify(view)).not.toMatch(/private-logical-card|private-capture|sensitive-source-id|private\/|originalHash|cardPart|other-copy/);
  for(const id of [f.first.id,f.last.id]){
    const part=await f.file(id);
    expect(part.status).toBe(200);
    expect(part.headers.get('X-OpenNock-Card-Version')).toBe(version);
    expect(part.headers.get('Cache-Control')).toContain('no-store');
    expect((await f.request('evidence/'+id+'/file')).status).toBe(404);
    expect((await f.request('evidence/'+id+'/file',f.coach)).status).toBe(404);
  }
  const coach=await f.view(f.coach);
  expect(coach.cardCopies![0].version).not.toBe(version);
  expect(JSON.stringify(coach)).not.toContain(f.card.id);
  expect((await f.file(f.original.id)).status).toBe(404);
 });
 it('does not reveal a withdrawn card during a read or reassemble it after reassigning it',async()=>{
  const f=await twoPartCard();
  await f.save('evidence',f.last);
  expect((await f.file(f.first.id)).status).toBe(200);
  f.during(()=>f.save('paperCards',{...f.card,status:'excluded',revision:2}));
  expect((await f.file(f.last.id)).status).toBe(404);
  expect((await f.view()).cardCopies).toEqual([]);
  expect((await f.file(f.first.id)).status).toBe(404);
  await f.save('paperCards',{...f.card,revision:3,entryId:f.second.id});
  expect((await f.view()).cardCopies).toEqual([]);
  expect((await f.file(f.first.id)).status).toBe(404);
 });
 it('withholds mismatched or ambiguous areas even when all bytes are valid PNGs',async()=>{
  const f=await twoPartCard();
  await f.save('evidence',{...f.last,extract:{...f.last.extract,x:2}});
  expect((await f.view()).cardCopies).toEqual([]);
  expect((await f.file(f.first.id)).status).toBe(404);
  await f.save('evidence',{...f.last,cardPart:{...f.last.cardPart,number:1},extract:f.first.extract});
  expect((await f.view()).cardCopies).toEqual([]);
  expect((await f.file(f.first.id)).status).toBe(404);
  expect(f.read).not.toHaveBeenCalled();
 });
 it('withdraws access on an independent assignment or guardian change and changes the version after review',async()=>{
  const f=await twoPartCard();await f.save('evidence',f.last);
  const prior=(await f.view()).cardCopies![0].version;
  await f.save('paperCards',{...f.card,revision:2});
  expect((await f.view()).cardCopies![0].version).not.toBe(prior);
  await f.save('grants',{...f.grant,slot:'B'});
  expect((await f.file(f.first.id)).status).toBe(404);
  await f.save('grants',{...f.grant,revoked:true});
  expect((await f.file(f.first.id)).status).toBe(200);
  f.during(()=>f.save('people',{...f.person,guardianIds:[]}));
  expect((await f.file(f.last.id)).status).toBe(404);
  expect((await f.view()).cardCopies).toEqual([]);
 });
});
