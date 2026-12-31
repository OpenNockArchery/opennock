import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {Hono} from 'hono';
import type {User,Grant,Entry,Evidence,Person,Round,Event} from '../src/domain/types';
import type {PaperCard,PaperCapture,PaperCardCommand} from '../src/domain/paper-card';
type CreateCommand=Extract<PaperCardCommand,{kind:'create'}>;
import {commit,get,hash,site,type Change,type Env} from '../src/server/db';
import {savePaperCard,readPaperCard,listPaperCards,paperCardRoutes} from '../src/server/paper-cards';
import {evidenceRoutes} from '../src/server/evidence';
import {protectOriginals} from '../src/server/paper-source-privacy';
import {canReviewEvidence,canSeeEvidence,filterBootstrap,rawBootstrap} from '../src/server/access';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';
import {validatePaperCardHistory} from '../src/server/paper-card-portability';
import {receive} from '../src/server/operations';
import type {AppEnv} from '../src/server/index';

const open:DatabaseSync[]=[];
afterEach(()=>open.splice(0).forEach(db=>db.close()));

async function fixture(ownerOnly=false,empty=false){
 const sql=new DatabaseSync(':memory:');open.push(sql);
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>void|Promise<void>)|undefined,lose=false;
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){return new Statement(this.query,values);}async first(){return sql.prepare(this.query).get(...this.values)??null;}async all(){return {success:true,results:sql.prepare(this.query).all(...this.values)};}async run(){const result=sql.prepare(this.query).run(...this.values);return {success:true,meta:{changes:Number(result.changes)}};}}
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const hook=beforeBatch;beforeBatch=undefined;if(hook)await hook();sql.exec('BEGIN');try{const result=statements.map(s=>({success:true,meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');if(lose){lose=false;throw Error('lost committed response');}return result;}catch(error){try{sql.exec('ROLLBACK');}catch{}throw error;}}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},alice:User={id:'alice',name:'Alice',email:'alice@example.test',roles:['scorer']},bob:User={id:'bob',name:'Bob',email:'bob@example.test',roles:['scorer']};
 for(const user of ownerOnly?[owner]:[owner,alice,bob]){sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(user.id,user.name,user.email,1,0,0);sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));const sid='session-'+user.id;sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run(sid,Date.now()+3600_000,'token-'+user.id,0,0,user.id);Object.defineProperty(user,'sessionId',{value:sid});}
 const fileBytes=new Uint8Array([1,2,3,4,5]);
 const sourceHash=createHash('sha256').update(fileBytes).digest('hex');
 class MemoryR2{objects=new Map<string,Uint8Array>();putCalls=0;async put(key:string,value:ArrayBuffer|Uint8Array){this.putCalls++;this.objects.set(key,new Uint8Array(value instanceof Uint8Array?value:new Uint8Array(value)));return {};}async get(key:string){const value=this.objects.get(key);return value?{size:value.byteLength,arrayBuffer:async()=>value.slice().buffer}:null;}async head(key:string){const value=this.objects.get(key);return value?{size:value.byteLength}:null;}async delete(key:string){this.objects.delete(key);}}
 const r2=new MemoryR2(),env:Env={DB:db,EVIDENCE:r2 as unknown as R2Bucket,BETTER_AUTH_SECRET:'synthetic-secret'.repeat(4)};
 const seed=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 const event={id:'event',name:'Event',date:'2026-11-23',timezone:'UTC',status:'active',presetId:'rules',presetVersion:1,recordPolicy:'double',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'};
 const preset={id:'rules',name:'Rules',version:1,ends:4,arrowsPerEnd:3,marks:[{symbol:'10',points:10,tieOrder:1}],distance:18,unit:'m',face:'40cm',recordPolicy:'double',openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true};
 const round={id:'round',eventId:'event',name:'Round',ordinal:1,presetId:'rules',presetVersion:1,status:'open',policyDeclarations:[{id:'policy',policy:'double',kind:'initial',effectiveAt:new Date().toISOString(),actorId:owner.id,scope:'whole-round'}]};
 const entry:Entry={id:'entry',eventId:'event',archerId:'archer',name:'Archer',archerNumber:'1',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,status:'accepted',shootingOrder:false};
 const person:Person={id:'archer',name:'Archer',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]};
 const grant=(user:User,slot:'A'|'B',entryIds=['entry']):Grant=>({id:`grant-${user.id}-${slot}`,eventId:'event',roundId:'round',policyDeclarationId:'policy',userId:user.id,keeperId:user.id,keeperName:user.name,entryIds,slot,mode:'paper',actions:['score'],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false});
 if(!empty)await seed([{collection:'events',id:'event',before:null,body:event},{collection:'presets',id:'rules@1',before:null,body:preset},{collection:'rounds',id:'round',before:null,body:round},{collection:'entries',id:entry.id,before:null,body:entry},{collection:'people',id:person.id,before:null,body:person}]);
 const addGrant=async(g:Grant)=>seed([{collection:'grants',id:g.id,before:await get(db,1,'grants',g.id),body:g}]);
 const source=(id='source',_version=1,overrides:Partial<Evidence>={}):Evidence=>({id,name:'Source card',mimeType:'image/jpeg',bytes:fileBytes.byteLength,hash:sourceHash,eventId:'event',roundId:'round',entryId:'entry',slot:'A',kind:'scorecard',pageCount:1,pages:[{page:1,status:'bound',entryId:'entry'}],createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:'alice',...overrides});
 const addSource=async(value=source())=>{const objectKey='evidence/'+value.id;r2.objects.set(objectKey,fileBytes.slice());return seed([{collection:'evidence',id:value.id,before:await get(db,1,'evidence',value.id),body:{...value,objectKey}}]);};
 const input=async(extra:Record<string,unknown>={}):Promise<CreateCommand>=>({commandId:crypto.randomUUID(),siteId:(await site(db)).site_id,generation:1,kind:'create',cardId:'card-'+crypto.randomUUID(),expectedRevision:0,eventId:'event',roundId:'round',entryId:'entry',slot:'A',keeperId:'alice',captureId:'capture-'+crypto.randomUUID(),status:'readable',parts:[{originalId:'source',originalHash:sourceHash,originalVersion:1,page:1,rotation:0,sourceWidth:1000,sourceHeight:1000,x:10,y:10,width:100,height:100}],...extra} as CreateCommand);
 const count=(collection:string)=>Number((sql.prepare('SELECT COUNT(*) AS n FROM aggregates WHERE collection=? AND deleted=0').get(collection) as {n:number}).n);
 return {sql,db,r2,env,owner,alice,bob,entry,person,grant,addGrant,source,addSource,input,count,seed,addKnownKeeper:async()=>seed([{collection:'people',id:'paper-keeper',before:null,body:{...person,id:'paper-keeper',name:'Paper Keeper'}}]),lose:()=>{lose=true;},before:(hook:()=>void|Promise<void>)=>{beforeBatch=hook;}};
}

async function seedListCards(f:Awaited<ReturnType<typeof fixture>>,items:Array<{id:string;captureId:string;sourceId?:string;sourceHash?:string;eventId?:string;roundId?:string;keeperId?:string;slot?:'A'|'B'}>){
 const createdAt='2026-11-24T12:00:00.000Z',changes:Change[]=[];
 for(const item of items){
  const card:PaperCard={id:item.id,eventId:item.eventId??'event',roundId:item.roundId??'round',revision:1,entryId:'entry',slot:item.slot??'A',keeperId:item.keeperId??'alice',captureId:item.captureId,status:'readable',actorId:'alice',createdAt,updatedBy:'alice',updatedAt:createdAt};
  const capture:PaperCapture={id:item.captureId,cardId:item.id,eventId:card.eventId,roundId:card.roundId,parts:[{originalId:item.sourceId??'source',originalHash:item.sourceHash??f.source().hash,page:1,originalVersion:1,rotation:0,sourceWidth:1000,sourceHeight:1000,x:10,y:10,width:100,height:100}],actorId:'alice',createdAt};
  changes.push({collection:'paperCards',id:card.id,before:null,body:card},{collection:'paperCaptures',id:capture.id,before:null,body:capture});
 }
 await f.seed(changes);
}

async function transcribe(f:Awaited<ReturnType<typeof fixture>>,evidenceId:string,end=1,entryId=f.entry.id){
 const grant=f.grant(f.alice,'A');
 return receive(f.env,f.alice,{id:crypto.randomUUID(),siteId:(await site(f.db)).site_id,generation:1,deviceId:'scorer',
  grantId:grant.id,eventId:grant.eventId,roundId:grant.roundId,policyDeclarationId:grant.policyDeclarationId,
  entryId,keeperId:grant.keeperId,slot:'A',end,baseRevision:0,predecessorId:null,orderKnown:false,outOfOrder:false,
  marks:[1,2,3].map(i=>({id:'mark-'+i,symbol:'10'})),kind:'marks',source:'paper',evidenceId,evidencePage:1,clientAt:new Date().toISOString()});
}

describe('paper card scoring integrity',()=>{
 it.each(['same event','another event'])('checks original keeper access even in a different round of %s and a partial projection',async variant=>{
  const f=await fixture(),{owner,db,env}=f,roundId='later',eventId=variant==='same event'?'event':'other-event';
  const round=(await get<Round>(db,1,'rounds','round'))!.body;
  const changes:Change[]=[{collection:'rounds',id:roundId,before:null,body:{...round,id:roundId,eventId,ordinal:2}}];
  const entryId=eventId==='event'?f.entry.id:'other-entry';
  if(eventId!=='event'){
   const event=(await get<Event>(db,1,'events','event'))!.body;
   changes.push({collection:'events',id:eventId,before:null,body:{...event,id:eventId}},
    {collection:'entries',id:entryId,before:null,body:{...f.entry,id:entryId,eventId}});
  }
  await f.seed(changes);
  const binding={eventId,roundId,entryId,pages:[{page:1,status:'bound' as const,entryId}]};
  const alias=f.source('later-alias',1,binding),separate=f.source('separate',1,{...binding,hash:'b'.repeat(64)});
  await f.addSource();await f.addSource(alias);await f.addSource(separate);
  const template=await f.input(),filter={eventId,roundId};
  const commands=await Promise.all([alias,separate].map(file=>f.input({...filter,entryId,
   parts:[{...template.parts[0],originalId:file.id,originalHash:file.hash}]})));
  for(const command of commands)await savePaperCard(env,owner,command);
  const routes=new Hono<AppEnv>();
  routes.use('*',async(c,next)=>{c.set('user',owner);await next();});evidenceRoutes(routes);
  const laterGrant={...f.grant(owner,'B',[entryId]),eventId,roundId,id:'later-grant'};
  await f.addGrant(laterGrant);
  const initial=(await site(db)).revision;
  const denied=await routes.request('/api/evidence/source/pause-sharing',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({_version:1,reason:'wrong-archer'})},env);
  expect(denied.status).toBe(404);
  expect((await site(db)).revision).toBe(initial);
  await f.addGrant({...laterGrant,revoked:true});
  for(const file of ['source','separate']){
   const response=await routes.request('/api/evidence/'+file+'/pause-sharing',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({_version:1,reason:'wrong-archer'})},env);
   expect(response.status).toBe(200);
  }
  const read=()=>routes.request('/api/evidence/later-alias/file',{},env);
  expect((await read()).status).toBe(200);
  expect((await listPaperCards(env,owner,filter)).cards).toHaveLength(2);
  const grant=f.grant(owner,'B');
  await f.addGrant(grant);
  const state=await site(db),data=await rawBootstrap(db,state,owner);
  expect(filterBootstrap(data,owner).evidence.map(file=>file.id)).toEqual(['separate']);
  const partial={...data,grants:[],evidence:data.evidence.filter(file=>file.roundId===roundId)};
  const cropped=partial.evidence.find(e=>e.id===alias.id)!;
  expect(canSeeEvidence(owner,cropped,partial)).toBe(false);
  const projected={...partial,evidence:partial.evidence.map(e=>({...e}))};
  await protectOriginals(db,state,projected.evidence,filter,owner.id);
  expect(filterBootstrap(projected,owner).evidence.map(file=>file.id)).toEqual(['separate']);
  expect((await read()).status).toBe(404);
  expect((await listPaperCards(env,owner,filter)).cards.map(item=>item.card.id)).toEqual([commands[1].cardId]);
  await expect(readPaperCard(env,owner,commands[0].cardId)).rejects.toMatchObject({status:403});
  await f.addGrant({...grant,revoked:true});
  expect((await read()).status).toBe(200);
  expect((await listPaperCards(env,owner,filter)).cards).toHaveLength(2);
 });
 it('blocks current and earlier captures, ordinary scorer downloads and mid-flight access after an administrator pauses sharing',async()=>{
  const f=await fixture(),filter={eventId:'event',roundId:'round'};
  await f.addGrant(f.grant(f.alice,'A'));await f.addSource();await f.addSource(f.source('alias'));
  const create=await f.input(),alias=await f.input({parts:[{...create.parts[0],originalId:'alias'}]});
  await savePaperCard(f.env,f.alice,create);await savePaperCard(f.env,f.alice,alias);
  const separateBytes=new Uint8Array([5,4,3,2,1]),separateHash=await hash(separateBytes.buffer);
  await f.addSource(f.source('separate',1,{hash:separateHash}));f.r2.objects.set('evidence/separate',separateBytes);
  const separate=await f.input({parts:[{...create.parts[0],originalId:'separate',originalHash:separateHash}]});
  await savePaperCard(f.env,f.alice,separate);
  await savePaperCard(f.env,f.alice,{commandId:crypto.randomUUID(),siteId:create.siteId,generation:1,kind:'replace',
   cardId:create.cardId,expectedRevision:1,captureId:'changed-source',parts:[{...separate.parts[0],x:200}],status:'readable'});
  expect((await listPaperCards(f.env,f.alice,filter)).cards).toHaveLength(3);
  const app=(user:User)=>{
   const routes=new Hono<AppEnv>();
   routes.use('*',async(c,next)=>{c.set('user',user);await next();});evidenceRoutes(routes);
   return {
    pause:()=>routes.request('/api/evidence/source/pause-sharing',{method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({_version:1,reason:'wrong-archer'})},f.env),
    file:(id:string)=>routes.request('/api/evidence/'+id+'/file',{},f.env),
   };
  };
  const admin=app(f.owner),scorer=app(f.alice);
  expect((await scorer.pause()).status).toBe(403);
  expect((await scorer.file('alias')).status).toBe(200);
  const getObject=f.r2.get.bind(f.r2);
  f.r2.get=async key=>{
   const object=await getObject(key);
   f.r2.get=getObject;
   expect((await admin.pause()).status).toBe(200);
   return object;
  };
  expect((await scorer.file('alias')).status).toBe(409);
  expect((await scorer.file('alias')).status).toBe(404);
  expect((await scorer.file('source')).status).toBe(404);
  expect((await scorer.file('separate')).status).toBe(200);
  const data=await rawBootstrap(f.db,await site(f.db),f.alice);
  expect(filterBootstrap(data,f.alice).evidence.map(item=>item.id)).toEqual(['separate']);
  expect((await listPaperCards(f.env,f.alice,filter)).cards.map(({card})=>card.id)).toEqual([separate.cardId]);
  for(const command of [create,alias]){
   await expect(readPaperCard(f.env,f.alice,command.cardId)).rejects.toMatchObject({status:403});
   await expect(savePaperCard(f.env,f.alice,command)).rejects.toMatchObject({status:403});
   expect((await readPaperCard(f.env,f.owner,command.cardId)).card.id).toBe(command.cardId);
  }
  expect((await listPaperCards(f.env,f.owner,filter)).cards).toHaveLength(3);
  await expect(savePaperCard(f.env,f.owner,await f.input({parts:[{...alias.parts[0],x:250}]}))).rejects.toMatchObject({status:403});
  expect(f.count('paperCards')).toBe(3);
 });
 it.each(['duplicate','excluded'])('blocks a separate %s scan and its aliases without blocking the original',async decision=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();
  const original=await f.input();await savePaperCard(f.env,f.owner,original);
  const extra=f.source('second-photo',1,{hash:'b'.repeat(64)});
  await f.addSource(extra);await f.addSource({...extra,id:'same-bytes'});
  const part={...original.parts[0],originalId:extra.id,originalHash:extra.hash};
  const copy=await f.input({parts:[part]});await savePaperCard(f.env,f.owner,copy);
  const base={commandId:crypto.randomUUID(),siteId:copy.siteId,generation:1,cardId:copy.cardId,expectedRevision:1};
  const command=decision==='duplicate'?{...base,kind:'duplicate',targetCardId:original.cardId,targetRevision:1}:
   {...base,kind:'review',status:'excluded'};
  await savePaperCard(f.env,f.owner,command);
  await f.addSource(f.source('crop',1,{hash:'c'.repeat(64),extract:part}));
  for(const id of [extra.id,'same-bytes','crop'])
   expect(await transcribe(f,id),id).toMatchObject({status:'rejected',reason:expect.stringMatching(/original card|excluded/i)});
  expect(f.count('scores')).toBe(0);
  expect(await transcribe(f,'source')).toMatchObject({status:'received'});
  expect(f.count('scores')).toBe(1);
  // Adding an unrelated readable card over the same duplicate image is not
  // the same as retaining its actual original.
  await savePaperCard(f.env,f.owner,await f.input({parts:[part]}));
  expect(await transcribe(f,extra.id,2)).toMatchObject({status:'rejected'});
 });
 it('protects a scored original and allows a later identical upload to point back to it',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();
  const input=await f.input();await savePaperCard(f.env,f.owner,input);
  expect(await transcribe(f,'source')).toMatchObject({status:'received'});
  const base={commandId:crypto.randomUUID(),siteId:input.siteId,generation:1,cardId:input.cardId,expectedRevision:1};
  await expect(savePaperCard(f.env,f.owner,{...base,kind:'review',status:'excluded'})).rejects.toMatchObject({status:409});
  const next=f.source('second-photo',1,{hash:'a'.repeat(64)});
  await f.addSource(next);
  const candidate=await f.input({parts:[{...input.parts[0],originalId:next.id,originalHash:next.hash}]});
  await savePaperCard(f.env,f.owner,candidate);
  await expect(savePaperCard(f.env,f.owner,{...base,kind:'duplicate',targetCardId:candidate.cardId,targetRevision:1})).rejects.toMatchObject({status:409});
  await f.addSource(f.source('identical'));
  const copy=await f.input({parts:[{...input.parts[0],originalId:'identical'}]});
  await savePaperCard(f.env,f.owner,copy);
  const duplicate={...base,cardId:copy.cardId,kind:'duplicate',targetCardId:input.cardId,targetRevision:1};
  const receipt=await savePaperCard(f.env,f.owner,duplicate);
  expect(receipt.card.status).toBe('duplicate');
  expect(await savePaperCard(f.env,f.owner,duplicate)).toEqual(receipt);
  expect(await transcribe(f,'source',2)).toMatchObject({status:'received'});
  expect(f.count('scores')).toBe(2);
  const rows=(await f.db.prepare('SELECT * FROM journal ORDER BY seq').all<Bundle['journal'][number]>()).results;
  const audits=(await f.db.prepare('SELECT * FROM audit').all<Bundle['audit'][number]>()).results;
  await validatePaperCardHistory(rows,audits);
 });
 it('keeps the recorded scorer and checks earlier captures even after a replacement',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();
  const input=await f.input({keeperId:f.bob.id});await savePaperCard(f.env,f.owner,input);
  expect(await transcribe(f,'source')).toMatchObject({status:'rejected',reason:expect.stringMatching(/scorer/)});
  const base={siteId:input.siteId,generation:1,cardId:input.cardId,expectedRevision:1};
  const associate={...base,kind:'associate',entryId:f.entry.id,slot:'A',keeperId:f.alice.id};
  await savePaperCard(f.env,f.owner,{...associate,commandId:crypto.randomUUID()});
  await f.addSource(f.source('cropped',1,{hash:'f'.repeat(64),extract:input.parts[0]}));
  expect(await transcribe(f,'cropped')).toMatchObject({status:'received'});
  const next=f.source('new-photo',1,{hash:'b'.repeat(64)});await f.addSource(next);
  await savePaperCard(f.env,f.owner,{...base,kind:'replace',expectedRevision:2,captureId:'updated',commandId:crypto.randomUUID(),
    parts:[{...input.parts[0],originalId:next.id,originalHash:next.hash}],status:'readable'});
  await expect(savePaperCard(f.env,f.owner,{...associate,keeperId:f.bob.id,expectedRevision:3,commandId:crypto.randomUUID()})).rejects.toMatchObject({status:409});
  await expect(savePaperCard(f.env,f.owner,{...base,kind:'review',status:'excluded',expectedRevision:3,commandId:crypto.randomUUID()})).rejects.toMatchObject({status:409});
  expect(await transcribe(f,'source',2)).toMatchObject({status:'rejected'});
  expect(await transcribe(f,next.id,2)).toMatchObject({status:'received'});
 });
 it('rejects excluding or changing the original scorer of a card with incoming duplicate links',async()=>{
  const f=await fixture();await f.addSource();
  const original=await f.input(),copy=await f.input();
  await savePaperCard(f.env,f.owner,original);await savePaperCard(f.env,f.owner,copy);
  const base={siteId:original.siteId,generation:1,expectedRevision:1};
  await savePaperCard(f.env,f.owner,{...base,commandId:crypto.randomUUID(),kind:'duplicate',cardId:copy.cardId,targetCardId:original.cardId,targetRevision:1});
  for(const action of [{kind:'review',status:'excluded'},{kind:'associate',entryId:f.entry.id,slot:'A',keeperId:f.bob.id}])
   await expect(savePaperCard(f.env,f.owner,{...base,...action,cardId:original.cardId,commandId:crypto.randomUUID()}))
    .rejects.toMatchObject({status:409,message:expect.stringMatching(/other scans/i)});
 });
 it('requires an eligible page before restoring an excluded card to use',async()=>{
  const f=await fixture();await f.addSource();
  const original=await f.input();await savePaperCard(f.env,f.owner,original);
  const base={siteId:original.siteId,generation:1,cardId:original.cardId,kind:'review'};
  await savePaperCard(f.env,f.owner,{...base,expectedRevision:1,commandId:crypto.randomUUID(),status:'excluded'});
  await f.addSource(f.source('source',2,{pages:[{page:1,status:'excluded'}]}));
  await expect(savePaperCard(f.env,f.owner,{...base,expectedRevision:2,commandId:crypto.randomUUID(),status:'readable'})).rejects.toMatchObject({status:409});
 });
 it('keeps unrelated crops usable when one archer on a shared page is excluded',async()=>{
  const f=await fixture(),other={...f.entry,id:'other',archerId:'other-archer',archerNumber:'2'};
  await f.seed([{collection:'entries',id:other.id,before:null,body:other}]);
  await f.addGrant(f.grant(f.alice,'A',[f.entry.id,other.id]));
  await f.addSource(f.source('source',1,{entryId:null,slot:null,pages:[{page:1,status:'pending'}]}));
  const left=await f.input(),right=await f.input({entryId:other.id,parts:[{...left.parts[0],x:500}]});
  await savePaperCard(f.env,f.owner,left);await savePaperCard(f.env,f.owner,right);
  await f.addSource(f.source('left',1,{extract:left.parts[0],hash:'b'.repeat(64)}));
  await f.addSource(f.source('right',1,{extract:right.parts[0],hash:'c'.repeat(64),entryId:other.id,pages:[{page:1,status:'bound',entryId:other.id}]}));
  expect(await transcribe(f,'right',1,other.id)).toMatchObject({status:'received'});
  await savePaperCard(f.env,f.owner,{commandId:crypto.randomUUID(),siteId:left.siteId,generation:1,kind:'review',cardId:left.cardId,expectedRevision:1,status:'excluded'});
  expect(await transcribe(f,'left')).toMatchObject({status:'rejected'});
  expect(await transcribe(f,'right',2,other.id)).toMatchObject({status:'received'});
 });
});

describe('paper card server commands',()=>{
 it('creates immutable capture history, rephotos by appending, and reads only the current capture',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();
  const create=await f.input(),first=await savePaperCard(f.env,f.alice,create);
  expect(first.card).toMatchObject({id:create.cardId,revision:1,entryId:'entry',slot:'A',keeperId:'alice',status:'readable'});
  const replace:PaperCardCommand={commandId:crypto.randomUUID(),siteId:create.siteId,generation:create.generation,kind:'replace',cardId:create.cardId,expectedRevision:1,captureId:'capture-next',parts:[{...create.parts[0],x:30}],status:'readable'};
  const second=await savePaperCard(f.env,f.alice,replace);
  expect(second.card).toMatchObject({revision:2,captureId:'capture-next'});
  expect(second.capture).toMatchObject({replacesCaptureId:create.captureId,parts:[{x:30}]});
  expect(f.count('paperCaptures')).toBe(2);
  expect((await readPaperCard(f.env,f.alice,create.cardId)).capture.id).toBe('capture-next');
 });
 it('replays a lost committed response once and rejects changed content under the same command ID',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();const input=await f.input();f.lose();
  await expect(savePaperCard(f.env,f.alice,input)).rejects.toThrow('lost committed response');
  const before=f.count('paperCards')+f.count('paperCaptures')+f.count('paperCardChanges');
  expect(await savePaperCard(f.env,f.alice,input)).toMatchObject({card:{id:input.cardId,revision:1}});
  expect(f.count('paperCards')+f.count('paperCaptures')+f.count('paperCardChanges')).toBe(before);
  await expect(savePaperCard(f.env,f.alice,{...input,status:'unreadable'})).rejects.toMatchObject({status:409});
 });
 it('rejects stale card revisions without adding history',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();const create=await f.input(),receipt=await savePaperCard(f.env,f.alice,create);
  const command:PaperCardCommand={commandId:crypto.randomUUID(),siteId:create.siteId,generation:create.generation,kind:'review',cardId:create.cardId,expectedRevision:1,status:'unreadable'};
  await savePaperCard(f.env,f.alice,command);
  await expect(savePaperCard(f.env,f.alice,{...command,commandId:crypto.randomUUID(),expectedRevision:1,status:'readable'})).rejects.toMatchObject({status:409});
  expect(f.count('paperCards')).toBe(1);expect((await readPaperCard(f.env,f.alice,receipt.card.id)).card.revision).toBe(2);
 });
 it.each([
  ['old source version',{originalVersion:2}],['wrong source hash',{originalHash:'b'.repeat(64)}],['wrong event',{eventId:'other'}],['wrong round',{roundId:'other'}],['excluded page',{pages:[{page:1,status:'excluded' as const}]}],['deleted original',{deletion:{id:'deleted',requestedAt:new Date().toISOString(),deletedAt:new Date().toISOString()}}],
 ] as const)('rejects %s source evidence before writing a card',async(_name,override)=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));const evidence=f.source('source',1,override as Partial<Evidence>);await f.addSource(evidence);
  const commandOverride:Record<string,unknown>=_name==='old source version'?{parts:[{originalId:'source',originalHash:evidence.hash,originalVersion:2,page:1,rotation:0,sourceWidth:1000,sourceHeight:1000,x:10,y:10,width:100,height:100}]}:_name==='wrong source hash'?{parts:[{originalId:'source',originalHash:'b'.repeat(64),originalVersion:1,page:1,rotation:0,sourceWidth:1000,sourceHeight:1000,x:10,y:10,width:100,height:100}]}:{};
  if(_name==='old source version'||_name==='wrong source hash')Object.assign(commandOverride,{entryId:'entry',slot:'A',keeperId:'alice'});
  await expect(savePaperCard(f.env,f.alice,await f.input(commandOverride))).rejects.toBeDefined();
  expect(f.count('paperCards')+f.count('paperCaptures')+f.count('paperCardChanges')).toBe(0);
 });
 it('rechecks current member and session authority before committing',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();const command=await f.input();
  f.before(()=>{f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run('alice');});
  await expect(savePaperCard(f.env,f.alice,command)).rejects.toBeDefined();expect(f.count('paperCards')).toBe(0);
  f.sql.prepare('UPDATE members SET active=1 WHERE user_id=?').run('alice');
  f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').run(Date.now()+3600_000,'session-alice');
  f.before(()=>{f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').run('2000-01-01T00:00:00.000Z','session-alice');});
  await expect(savePaperCard(f.env,f.alice,command)).rejects.toBeDefined();expect(f.count('paperCards')).toBe(0);
  f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').run(Date.now()+3600_000,'session-alice');
  const grant=f.grant(f.alice,'A');f.before(()=>{f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.revoked',1) WHERE collection='grants' AND id=?").run(grant.id);});
  await expect(savePaperCard(f.env,f.alice,command)).rejects.toBeDefined();expect(f.count('paperCards')).toBe(0);
 });
 it('does not let an administrator or scorer read the partner card and denies reads after permission revocation',async()=>{
  const f=await fixture(),a=f.grant(f.alice,'A'),b=f.grant(f.bob,'B'),ownerGrant={...f.grant(f.owner,'A'),keeperId:'alice',keeperName:'Alice'};await f.addGrant(a);await f.addGrant(b);await f.addGrant(ownerGrant);await f.addSource();
  const first=await savePaperCard(f.env,f.alice,await f.input());
  const bInput=await f.input({cardId:'partner-card',keeperId:'bob',slot:'B'});
  // Seed a partner-owned record through its own assigned source and command.
  const sourceB=f.source('source-b',1,{slot:'B',hash:'d'.repeat(64),pages:[{page:1,status:'bound',entryId:'entry'}]});await f.addSource(sourceB);
  const partner=await savePaperCard(f.env,f.bob,{...bInput,parts:[{...bInput.parts[0],originalId:'source-b',originalHash:'d'.repeat(64)}]});
  await expect(readPaperCard(f.env,f.alice,partner.card.id)).rejects.toMatchObject({status:403});
  await expect(readPaperCard(f.env,f.owner,partner.card.id)).rejects.toMatchObject({status:403});
  expect((await readPaperCard(f.env,f.alice,first.card.id)).card.id).toBe(first.card.id);
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run('alice');
  expect((await readPaperCard(f.env,f.owner,first.card.id)).card.id).toBe(first.card.id);
  const rephoto:PaperCardCommand={commandId:crypto.randomUUID(),siteId:(await site(f.db)).site_id,generation:1,kind:'replace',cardId:first.card.id,expectedRevision:1,captureId:'owner-rephoto',parts:[{originalId:'source',originalHash:createHash('sha256').update(new Uint8Array([1,2,3,4,5])).digest('hex'),originalVersion:1,page:1,rotation:0,sourceWidth:1000,sourceHeight:1000,x:50,y:50,width:100,height:100}],status:'readable'};
  expect((await savePaperCard(f.env,f.owner,rephoto)).card.revision).toBe(2);
  f.sql.prepare('UPDATE members SET active=1 WHERE user_id=?').run('alice');
  await f.seed([{collection:'grants',id:a.id,before:await get(f.db,1,'grants',a.id),body:{...a,revoked:true}}]);
  await expect(readPaperCard(f.env,f.alice,first.card.id)).rejects.toMatchObject({status:403});
 });
 it('allows a listed non-login paper keeper and keeps unrestricted admin binding explicitly unknown',async()=>{
  const f=await fixture();await f.addKnownKeeper();await f.addSource();
  const keeperGrant={...f.grant(f.alice,'A'),keeperId:'paper-keeper',keeperName:'Paper Keeper'};await f.addGrant(keeperGrant);
  const command=await f.input({keeperId:'paper-keeper'});
  const known=await savePaperCard(f.env,f.alice,command);expect(known.card.keeperId).toBe('paper-keeper');
  const unbound=await f.input({entryId:null,slot:null,keeperId:null});
  const unknownSource=f.source('unknown-source',1,{entryId:null,slot:null,pages:[{page:1,status:'pending'}]});await f.addSource(unknownSource);
  await expect(savePaperCard(f.env,f.alice,unbound)).rejects.toMatchObject({status:403});
  const adminInput=await f.input({entryId:null,slot:null,keeperId:null,cardId:'admin-unknown',parts:[{originalId:'unknown-source',originalHash:createHash('sha256').update(new Uint8Array([1,2,3,4,5])).digest('hex'),originalVersion:1,page:1,rotation:0,sourceWidth:1000,sourceHeight:1000,x:10,y:10,width:100,height:100}]});
  const receipt=await savePaperCard(f.env,f.owner,adminInput);
  expect(receipt.card).toMatchObject({entryId:null,slot:null,keeperId:null});
  const sourceRow=(await get<Evidence&{objectKey:string}>(f.db,1,'evidence','unknown-source'))!;
  await f.seed([{collection:'evidence',id:'unknown-source',before:sourceRow,body:{...sourceRow.body,entryId:'entry',slot:'A',pages:[{page:1,status:'bound',entryId:'entry'}]}}]);
  const associate:PaperCardCommand={commandId:crypto.randomUUID(),siteId:adminInput.siteId,generation:1,kind:'associate',cardId:receipt.card.id,expectedRevision:1,entryId:'entry',slot:'A',keeperId:'paper-keeper'};
  const associated=await savePaperCard(f.env,f.owner,associate);
  expect(associated.card).toMatchObject({revision:2,entryId:'entry',slot:'A',keeperId:'paper-keeper'});
  expect((await readPaperCard(f.env,f.owner,receipt.card.id)).capture.parts[0]?.originalVersion).toBe(1);
  const wrongRebind:PaperCardCommand={...associate,commandId:crypto.randomUUID(),expectedRevision:2,slot:'B'};
  await expect(savePaperCard(f.env,f.owner,wrongRebind)).rejects.toBeDefined();
  expect((await readPaperCard(f.env,f.owner,receipt.card.id)).card).toMatchObject({revision:2,slot:'A'});
 });
 it('rejects a duplicate in a different event or round and leaves both cards unchanged',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();const created=await savePaperCard(f.env,f.alice,await f.input());
  const round2={id:'round-2',eventId:'event',name:'Second round',ordinal:2,presetId:'rules',presetVersion:1,status:'open',policyDeclarations:[{id:'policy-2',policy:'double',kind:'initial',effectiveAt:new Date().toISOString(),actorId:f.owner.id,scope:'whole-round'}]};
  await f.seed([{collection:'rounds',id:round2.id,before:null,body:round2}]);const grant2={...f.grant(f.alice,'A'),id:'grant-alice-A-2',roundId:round2.id,policyDeclarationId:'policy-2'};await f.addGrant(grant2);
  const source2=f.source('source-2',1,{roundId:round2.id,hash:'e'.repeat(64)});await f.addSource(source2);
  const targetInput=await f.input({cardId:'foreign',roundId:round2.id,parts:[{originalId:'source-2',originalHash:'e'.repeat(64),originalVersion:1,page:1,rotation:0,sourceWidth:1000,sourceHeight:1000,x:10,y:10,width:100,height:100}]});await savePaperCard(f.env,f.alice,targetInput);
  const duplicate:PaperCardCommand={commandId:crypto.randomUUID(),siteId:(await site(f.db)).site_id,generation:1,kind:'duplicate',cardId:created.card.id,expectedRevision:1,targetCardId:'foreign',targetRevision:1};
  await expect(savePaperCard(f.env,f.alice,duplicate)).rejects.toMatchObject({status:409});
  expect((await readPaperCard(f.env,f.alice,created.card.id)).card.status).toBe('readable');
 });
 it('allows multiple duplicate scans to point to one original and blocks turning that original into a duplicate',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();
  const original=await savePaperCard(f.env,f.alice,await f.input({cardId:'original'}));
  const firstCopy=await savePaperCard(f.env,f.alice,await f.input({cardId:'copy-one'}));
  const secondCopy=await savePaperCard(f.env,f.alice,await f.input({cardId:'copy-two'}));
  const target=await savePaperCard(f.env,f.alice,await f.input({cardId:'other-original'}));
  const duplicate=(cardId:string,targetCardId:string):PaperCardCommand=>({commandId:crypto.randomUUID(),siteId:original.siteId,generation:1,kind:'duplicate',cardId,expectedRevision:1,targetCardId,targetRevision:1});
  const firstLink=await savePaperCard(f.env,f.alice,duplicate(firstCopy.card.id,original.card.id));
  const secondLink=await savePaperCard(f.env,f.alice,duplicate(secondCopy.card.id,original.card.id));
  expect(firstLink.card.duplicateOf).toEqual({cardId:original.card.id,revision:1});
  expect(secondLink.card.duplicateOf).toEqual({cardId:original.card.id,revision:1});
  await expect(savePaperCard(f.env,f.alice,duplicate(original.card.id,target.card.id))).rejects.toBeDefined();
  expect((await readPaperCard(f.env,f.alice,original.card.id)).card).toMatchObject({status:'readable',revision:1});
  const rows=await f.db.prepare('SELECT seq,mutation_id,collection,entity_id,version,body,deleted,at FROM journal WHERE generation=1 ORDER BY seq').all<Parameters<typeof validatePaperCardHistory>[0][number]>();
  const audit=await f.db.prepare('SELECT mutation_id,kind,actor_id,at,entry_id,before_json,after_json,reason FROM audit WHERE generation=1').all<Parameters<typeof validatePaperCardHistory>[1][number]>();
  await expect(validatePaperCardHistory(rows.results,audit.results)).resolves.toBeUndefined();
 });
 it('enforces request-size limit on the HTTP command route',async()=>{
  const f=await fixture(),route=new Hono<AppEnv>();route.use('*',async(c,next)=>{c.set('user',f.alice);await next();});paperCardRoutes(route);
  const response=await route.request('/api/paper-cards',{method:'POST',headers:{'Content-Type':'application/json','Content-Length':String(256*1024+1)},body:' '.repeat(256*1024+1)},f.env);
  expect(response.status).toBe(413);expect(f.count('paperCards')).toBe(0);
 });
 it('keeps earlier shared captures private after relabelling, replacing one card and restoring',async()=>{
  const f=await fixture(),filter={eventId:'event',roundId:'round'};
  const other={...f.entry,id:'other',archerId:'other-archer',archerNumber:'2'},person={...f.person,id:other.archerId};
  await f.seed([{collection:'entries',id:other.id,before:null,body:other},{collection:'people',id:person.id,before:null,body:person}]);
  await f.addGrant(f.grant(f.alice,'A'));
  const scope=async(target:typeof f)=>{
   const data=await rawBootstrap(target.db,await site(target.db),target.alice);
   const original=data.evidence.find(e=>e.id==='source')!;
   expect(canSeeEvidence(target.alice,original,data)).toBe(false);
   expect(canReviewEvidence(target.alice,original,data)).toBe(false);
   expect(filterBootstrap({...data},target.alice).evidence.map(e=>e.id)).toEqual(['single']);
   expect(canSeeEvidence(target.owner,original,data)).toBe(true);
  };
  const sheet=f.source('source',1,{entryId:null,pages:[{page:1,status:'pending'}]});
  await f.addSource(sheet);
  const first=await f.input(),second=await f.input({entryId:other.id,keeperId:f.bob.id,parts:[{...first.parts[0],x:400}]});
  await savePaperCard(f.env,f.owner,first);await savePaperCard(f.env,f.owner,second);
  // A whole-page review that mentions only the first archer cannot erase
  // the other archer's immutable source region.
  await f.addSource({...sheet,entryId:f.entry.id,pages:[{page:1,status:'bound',entryId:f.entry.id}]});
  const singleBytes=new Uint8Array([5,4,3,2,1]),hash=createHash('sha256').update(singleBytes).digest('hex');
  await f.addSource(f.source('single',1,{hash}));f.r2.objects.set('evidence/single',singleBytes);
  const individual=await f.input({parts:[{...first.parts[0],originalId:'single',originalHash:hash}]});
  await savePaperCard(f.env,f.alice,individual);
  const assertCurrent=async()=>{
   await scope(f);
   expect((await listPaperCards(f.env,f.alice,filter)).cards.map(item=>item.card.id)).toEqual([individual.cardId]);
   await expect(readPaperCard(f.env,f.alice,first.cardId)).rejects.toMatchObject({status:403});
   await expect(savePaperCard(f.env,f.alice,{kind:'review',siteId:first.siteId,generation:1,expectedRevision:1,cardId:first.cardId,commandId:crypto.randomUUID(),status:'unreadable'})).rejects.toMatchObject({status:403});
   expect((await readPaperCard(f.env,f.owner,first.cardId)).card.entryId).toBe(f.entry.id);
  };
  await assertCurrent();
  const replacementBytes=new Uint8Array([2,3,4,5,6]),replacementHash=createHash('sha256').update(replacementBytes).digest('hex');
  await f.addSource(f.source('replacement',1,{hash:replacementHash,entryId:other.id,pages:[{page:1,status:'bound',entryId:other.id}]}));
  f.r2.objects.set('evidence/replacement',replacementBytes);
  await savePaperCard(f.env,f.owner,{commandId:crypto.randomUUID(),siteId:first.siteId,generation:1,kind:'replace',cardId:second.cardId,expectedRevision:1,captureId:'new-scan',parts:[{...second.parts[0],originalId:'replacement',originalHash:replacementHash}],status:'readable'});
  await assertCurrent();
  const target=await fixture(true,true);
  await restoreBundle(target.env,target.owner,await exportBundle(f.env,f.owner));
  // Imported grants are revoked. A fresh assignment permits the individual
  // card but must not release the earlier combined source after restoration.
  const fresh={...target.grant(target.alice,'A'),id:'fresh'};
  await target.seed([{collection:'grants',id:fresh.id,before:null,body:fresh}]);
  await scope(target);
 });
 it('filters shared sources before pagination and batches authorization for the entire visible page',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();
  const hash='f'.repeat(64);
  await f.addSource(f.source('private',1,{hash,pages:[{page:1,status:'bound',entryId:'other'}]}));
  await seedListCards(f,Array.from({length:40},(_,i)=>({id:'card-'+String(i).padStart(2,'0'),captureId:'capture-'+i,...(i<20?{sourceId:'private',sourceHash:hash}:{})})));
  const queries:string[]=[],prepare=f.db.prepare.bind(f.db);
  f.db.prepare=query=>{queries.push(query);return prepare(query);};
  const result=await listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round'});
  expect(result.cards).toHaveLength(20);
  expect(result.cards.every(item=>item.capture.parts[0].originalId==='source')).toBe(true);
  expect(result.nextCursor).toBeUndefined();
  expect(queries.filter(q=>q.includes('SELECT id,version,body FROM aggregates')&&q.includes("collection='evidence'"))).toHaveLength(1);
  expect(queries.filter(q=>q.includes('SELECT id,body FROM aggregates')&&q.includes("collection='entries'"))).toHaveLength(1);
  const privacy=queries.filter(q=>q.includes('claims(hash,entry_id,restricted,withdrawn)'));
  expect(privacy).toHaveLength(1);
  expect(privacy[0]).toContain('MAX(withdrawn) AS retired');
 });
 it('preserves cards and capture history across two export and restore hops and rejects tampered history before writes',async()=>{
  const source=await fixture();await source.addGrant(source.grant(source.alice,'A'));await source.addSource();const command=await source.input();
  const first=await savePaperCard(source.env,source.alice,command);
  const replacement:PaperCardCommand={commandId:crypto.randomUUID(),siteId:command.siteId,generation:1,kind:'replace',cardId:command.cardId,expectedRevision:1,captureId:'replacement-capture',parts:[{...command.parts[0],x:20}],status:'readable'};
  await savePaperCard(source.env,source.alice,replacement);
  const update:PaperCardCommand={commandId:crypto.randomUUID(),siteId:command.siteId,generation:1,kind:'review',cardId:command.cardId,expectedRevision:2,status:'unreadable'};
  await savePaperCard(source.env,source.alice,update);
  const target=await fixture(true,true),firstBundle=await exportBundle(source.env,source.owner);await restoreBundle(target.env,target.owner,firstBundle);
  const restoredCard=await get<{id:string;revision:number;status:string;captureId:string}>(target.db,2,'paperCards',first.card.id);
  expect(restoredCard?.body).toMatchObject({id:first.card.id,revision:3,status:'unreadable',captureId:'replacement-capture'});
  expect(target.count('paperCaptures')).toBe(2);expect(target.count('paperCardChanges')).toBe(3);
  target.sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(target.alice.id,target.alice.name,target.alice.email,1,0,0);target.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(target.alice.id,JSON.stringify(target.alice.roles));target.sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run('session-alice',Date.now()+3600_000,'token-alice',0,0,target.alice.id);Object.defineProperty(target.alice,'sessionId',{value:'session-alice'});
  await expect(savePaperCard(target.env,target.alice,command)).rejects.toMatchObject({status:409});
  const secondBundle=await exportBundle(target.env,target.owner),target2=await fixture(true,true);await restoreBundle(target2.env,target2.owner,secondBundle);
  expect((await get<{id:string;revision:number;status:string;captureId:string}>(target2.db,2,'paperCards',first.card.id))?.body).toMatchObject({id:first.card.id,revision:3,status:'unreadable',captureId:'replacement-capture'});
  expect(target2.count('paperCaptures')).toBe(2);expect(target2.count('paperCardChanges')).toBe(3);
  const tampered=structuredClone(firstBundle) as Bundle;
  for(const row of tampered.journal)if(row.collection==='paperCardChanges'){const receipt=JSON.parse(row.body);receipt.requestHash='0'.repeat(64);row.body=JSON.stringify(receipt);}
  tampered.collections.paperCardChanges=tampered.collections.paperCardChanges.map(receipt=>({...receipt,requestHash:'0'.repeat(64)}));
  const {checksum:_old,...body}=tampered;tampered.checksum=await hash(JSON.stringify(body));
  const untouched=await fixture(true,true),mutationsBefore=Number((untouched.sql.prepare('SELECT COUNT(*) n FROM mutations').get() as {n:number}).n);
  await expect(restoreBundle(untouched.env,untouched.owner,tampered)).rejects.toBeDefined();
  expect(untouched.r2.putCalls).toBe(0);expect(Number((untouched.sql.prepare('SELECT COUNT(*) n FROM mutations').get() as {n:number}).n)).toBe(mutationsBefore);
 });
 it('pages through bounded candidates without skips, filters current captures, and scopes event rounds',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();await f.addSource(f.source('source-b',1,{hash:'b'.repeat(64)}));
  await seedListCards(f,[...Array.from({length:21},(_,index)=>({id:`card-${String(index).padStart(2,'0')}`,captureId:`capture-${index}`})),{id:'card-source-b',captureId:'capture-source-b',sourceId:'source-b',sourceHash:'b'.repeat(64)},{id:'card-other-round',captureId:'capture-other-round',roundId:'other-round'}]);
  const first=await listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round'});expect(first.cards).toHaveLength(20);expect(first.nextCursor).toBeTruthy();
  const second=await listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round',cursor:first.nextCursor});
  const ids=[...first.cards,...second.cards].map(item=>item.card.id);
  expect(ids).toHaveLength(22);expect(ids).toEqual([...ids].sort());expect(new Set(ids).size).toBe(22);expect(ids).not.toContain('card-other-round');
  const filteredFirst=await listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round',sourceId:'source-b'});
  expect(filteredFirst.cards).toEqual([]);expect(filteredFirst.nextCursor).toBeTruthy();
  const filtered=await listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round',sourceId:'source-b',cursor:filteredFirst.nextCursor});
  expect(filtered.cards.map(item=>item.card.id)).toEqual(['card-source-b']);expect(filtered.nextCursor).toBeUndefined();
 });
 it('requires current round review authority even when there are no candidate cards',async()=>{
  const f=await fixture();await expect(listPaperCards(f.env,f.bob,{eventId:'event',roundId:'round'})).rejects.toMatchObject({status:403});
 });
 it('keeps admin-plus-scorer listing limited to the admin scorer grant',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addGrant(f.grant(f.owner,'A'));await f.addSource();
  const alice=await savePaperCard(f.env,f.alice,await f.input({cardId:'alice-card'}));
  const ownerInput=await f.input({cardId:'owner-card',keeperId:'owner'}),owner=await savePaperCard(f.env,f.owner,ownerInput);
  const page=await listPaperCards(f.env,f.owner,{eventId:'event',roundId:'round'});
  expect(page.cards.map(item=>item.card.id)).toEqual([owner.card.id]);expect(page.cards.map(item=>item.card.id)).not.toContain(alice.card.id);
 });
 it('does not reveal partner-only cards through a continuation or an empty candidate window',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.owner,'A'));await f.addSource();
  await seedListCards(f,Array.from({length:21},(_,index)=>({id:`partner-card-${index}`,captureId:`partner-capture-${index}`})));
  expect(await listPaperCards(f.env,f.owner,{eventId:'event',roundId:'round'})).toEqual({cards:[]});
  await seedListCards(f,Array.from({length:20},(_,index)=>({id:`my-card-${index}`,captureId:`my-capture-${index}`,keeperId:f.owner.id})));
  const page=await listPaperCards(f.env,f.owner,{eventId:'event',roundId:'round'});
  expect(page.cards).toHaveLength(20);expect(page.nextCursor).toBeUndefined();
 });
 it.each(['digital','delegated paper'])('excludes old overlaps with %s before paging, direct reads, changes and receipt replay',async mode=>{
  const f=await fixture(),filter={eventId:'event',roundId:'round'};
  const paper={...f.grant(f.bob,'B',['entry','elsewhere']),userId:f.owner.id};
  await f.addGrant(paper);await f.addSource(f.source('source',1,{slot:'B'}));
  const cmd=await f.input({slot:'B',keeperId:f.bob.id});
  const first=await savePaperCard(f.env,f.owner,cmd);
  await seedListCards(f,Array.from({length:21},(_,i)=>({id:'other-card-'+i,captureId:'other-capture-'+i,keeperId:f.bob.id,slot:'B'})));
  expect((await listPaperCards(f.env,f.owner,filter)).nextCursor).toBeTruthy();
  const opposite=f.grant(f.owner,'A');
  await f.addGrant(mode==='digital'?{...opposite,mode:'digital'}:{...opposite,userId:f.alice.id});
  expect(await listPaperCards(f.env,f.owner,filter)).toEqual({cards:[]});
  await expect(readPaperCard(f.env,f.owner,first.card.id)).rejects.toMatchObject({status:403});
  await expect(savePaperCard(f.env,f.owner,cmd)).rejects.toMatchObject({status:403});
  const review:PaperCardCommand={commandId:crypto.randomUUID(),siteId:cmd.siteId,generation:1,kind:'review',cardId:cmd.cardId,expectedRevision:1,status:'unreadable'};
  await expect(savePaperCard(f.env,f.owner,review)).rejects.toMatchObject({status:403});
  expect(f.count('paperCardChanges')).toBe(1);
 });
 it('reapplies keeper restrictions when a grant is revoked between pages',async()=>{
  const f=await fixture();const withdrawn={...f.grant(f.bob,'B'),userId:f.owner.id};
  await f.addGrant({...f.grant(f.alice,'A'),userId:f.owner.id});await f.addGrant(withdrawn);
  await f.addSource();await f.addSource(f.source('source-b',1,{slot:'B'}));
  await seedListCards(f,[...Array.from({length:20},(_,index)=>({id:`my-card-${index}`,captureId:`my-capture-${index}`,keeperId:f.alice.id})),{id:'withdrawn-card',captureId:'withdrawn-capture',keeperId:f.bob.id,slot:'B',sourceId:'source-b'}]);
  const first=await listPaperCards(f.env,f.owner,{eventId:'event',roundId:'round'});
  expect(first.cards).toHaveLength(20);expect(first.nextCursor).toBeTruthy();
  const filter={eventId:'event',roundId:'round',cursor:first.nextCursor};
  expect((await listPaperCards(f.env,f.owner,filter)).cards.map(item=>item.card.id)).toEqual(['withdrawn-card']);
  await f.addGrant({...withdrawn,revoked:true});
  expect(await listPaperCards(f.env,f.owner,filter)).toEqual({cards:[]});
 });
 it('omits cards with revoked source access and rejects a round after its grant is revoked',async()=>{
  const f=await fixture();const grant=f.grant(f.alice,'A');await f.addGrant(grant);await f.addSource();
  await seedListCards(f,[{id:'card-a',captureId:'capture-a'}]);
  expect((await listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round'})).cards).toHaveLength(1);
  const source=await get<Evidence&{objectKey:string}>(f.db,1,'evidence','source');
  await f.seed([{collection:'evidence',id:'source',before:source,body:{...source!.body,deletion:{id:'removed',requestedAt:new Date().toISOString(),deletedAt:new Date().toISOString()}}}]);
  expect((await listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round'})).cards).toHaveLength(0);
  await f.seed([{collection:'grants',id:grant.id,before:await get(f.db,1,'grants',grant.id),body:{...grant,revoked:true}}]);
  await expect(listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round'})).rejects.toMatchObject({status:403});
 });
 it('rejects tampered, wrong-filter, and wrong-actor encrypted cursors',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addGrant(f.grant(f.bob,'B'));await f.addSource();
  await seedListCards(f,Array.from({length:21},(_,index)=>({id:`cursor-card-${String(index).padStart(2,'0')}`,captureId:`cursor-capture-${index}`})));
  const first=await listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round'}),cursor=first.nextCursor!;
  const middle=Math.floor(cursor.length/2),tampered=`${cursor.slice(0,middle)}${cursor[middle]==='A'?'B':'A'}${cursor.slice(middle+1)}`;
  await expect(listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round',cursor:tampered})).rejects.toMatchObject({status:400});
  await expect(listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round',sourceId:'source',cursor})).rejects.toMatchObject({status:400});
  await expect(listPaperCards(f.env,f.bob,{eventId:'event',roundId:'round',cursor})).rejects.toMatchObject({status:400});
  f.sql.prepare("UPDATE site SET site_id='other-site' WHERE id=1").run();
  await expect(listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round',cursor})).rejects.toMatchObject({status:400});
 });
 it.each([
  ['malformed card',`UPDATE aggregates SET body=json_remove(body,'$.status') WHERE collection='paperCards'`],
  ['card row identity mismatch',`UPDATE aggregates SET body=json_set(body,'$.id','different-card') WHERE collection='paperCards'`],
  ['missing current capture',`UPDATE aggregates SET deleted=1 WHERE collection='paperCaptures'`],
  ['capture row identity mismatch',`UPDATE aggregates SET body=json_set(body,'$.id','different-capture') WHERE collection='paperCaptures'`],
  ['invalid current original reference',`UPDATE aggregates SET body=json_set(body,'$.parts[0].originalHash','${'b'.repeat(64)}') WHERE collection='paperCaptures'`],
 ])('fails discovery with 503 rather than omitting a %s',async(_case,damage)=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();await seedListCards(f,[{id:'card-a',captureId:'capture-a'}]);
  f.sql.exec(damage);
  await expect(listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round',sourceId:'source'})).rejects.toMatchObject({status:503});
 });
 it('responds 503 rather than reporting no cards when an original lookup fails',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();await seedListCards(f,[{id:'card-a',captureId:'capture-a'}]);
  const route=new Hono<AppEnv>();route.use('*',async(c,next)=>{c.set('user',f.alice);await next();});paperCardRoutes(route);
  const prepare=f.db.prepare.bind(f.db);
  f.db.prepare=query=>{if(query.includes("collection='evidence'"))throw new Error('synthetic storage interruption');return prepare(query);};
  const response=await route.request('/api/paper-cards?eventId=event&roundId=round',{method:'GET'},f.env);
  expect(response.status).toBe(503);expect(await response.text()).not.toContain('synthetic storage interruption');
 });
 it('does not list or decode with a missing cursor secret',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));
  const env={...f.env,BETTER_AUTH_SECRET:''};
  await expect(listPaperCards(env,f.alice,{eventId:'event',roundId:'round'})).rejects.toMatchObject({status:503});
  await expect(listPaperCards(env,f.alice,{eventId:'event',roundId:'round',cursor:'invalid'})).rejects.toMatchObject({status:503});
 });
 it('checks active grants again before returning the page',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();await seedListCards(f,[{id:'card-a',captureId:'capture-a'}]);
  const prepare=f.db.prepare.bind(f.db);
  f.db.prepare=query=>{
   if(query.includes('AS grants_current'))f.sql.exec(`UPDATE aggregates SET body=json_set(body,'$.expiresAt','2000-01-01T00:00:00.000Z') WHERE collection='grants'`);
   return prepare(query);
  };
  await expect(listPaperCards(f.env,f.alice,{eventId:'event',roundId:'round'})).rejects.toMatchObject({status:403});
 });
 it('marks the discovery route no-store',async()=>{
  const f=await fixture();await f.addGrant(f.grant(f.alice,'A'));await f.addSource();await seedListCards(f,[{id:'cache-card',captureId:'cache-capture'}]);
  const route=new Hono<AppEnv>();route.use('*',async(c,next)=>{c.set('user',f.alice);await next();});paperCardRoutes(route);
  const response=await route.request('/api/paper-cards?eventId=event&roundId=round',{method:'GET'},f.env);
  expect(response.status).toBe(200);expect(response.headers.get('Cache-Control')).toBe('no-store');
 });
});
