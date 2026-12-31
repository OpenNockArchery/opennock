import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {ClassificationAssignment,ClassificationScheme,FieldDefinition,ProfileFieldValue} from '../src/domain/classification';
import type {Entry,Event,Person,Round,User} from '../src/domain/types';
import {filterBootstrap,rawBootstrap} from '../src/server/access';
import {assignClassification,previewClassification,saveClassificationScheme,saveFieldDefinition,saveProfileField,setClassificationPolicy} from '../src/server/classification';
import {clubScope,fieldClubScope,saveClub,saveClubAuthority,saveClubMembership} from '../src/server/clubs';
import {commit,get,list,site,type Change,type Env} from '../src/server/db';
import {exportBundle,restoreBundle} from '../src/server/portability';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});
const today=():string=>new Date().toISOString().slice(0,10);
const day=(offset:number):string=>new Date(Date.now()+offset*86_400_000).toISOString().slice(0,10);
const command=(id:string,definition:unknown,expectedVersion=0)=>({id,definition,expectedVersion,expectedGeneration:1,commandId:crypto.randomUUID(),reason:'Explicitly reviewed club change.'});

function database(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>|void)|undefined;
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
  execute(){
   if(/^\s*(SELECT|WITH)\b/i.test(this.query))return {success:true,results:sql.prepare(this.query).all(...this.values),meta:{changes:0}};
   const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n)}};
  }
  async all(){return this.execute();}
  async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const before=beforeBatch;beforeBatch=undefined;if(before)await before();sql.exec('BEGIN');try{const results=statements.map(statement=>statement.execute());sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 const env:Env={DB:db,EVIDENCE:{async put(){},async get(){return null;},async delete(){}} as unknown as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
 const account=(user:User)=>{
  sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(user.id,user.name,user.email,1,0,0);
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run('session-'+user.id,'2099-01-01T00:00:00.000Z','token-'+user.id,0,0,user.id);
  Object.defineProperty(user,'sessionId',{value:'session-'+user.id});
  return user;
 };
 return {sql,db,env,account,before:(hook:()=>Promise<void>|void)=>{beforeBatch=hook;}};
}
const user=(id:string,roles:User['roles']):User=>({id,name:id,email:id+'@example.test',roles});

async function fixture(){
 const base=database(),{db,env,account}=base;
 const owner=account(user('owner',['admin'])),north=account(user('north-coach',['coach'])),south=account(user('south-coach',['coach'])),
  unaffiliated=account(user('site-coach',['coach'])),metadata=account(user('metadata-coach',['coach'])),stranger=account(user('other-archer-coach',['coach'])),
  guardian=account(user('guardian',['participant'])),outsideGuardian=account(user('outside-guardian',['participant']));
 base.sql.exec('UPDATE site SET initialized=1 WHERE id=1');
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes,{kind:'synthetic-fixture'})).toBe(true);
 await save([owner,north,south,unaffiliated,metadata,stranger,guardian,outsideGuardian].map(item=>({collection:'identities',id:item.id,before:null,body:{id:item.id,name:item.name,email:item.email,roles:item.roles}})));
 const coaches=[north.id,south.id,unaffiliated.id,metadata.id];
 const member:Person={id:'member',name:'North member',bowTypes:['Recurve'],fields:{},coachIds:coaches,guardianIds:[guardian.id]},
  visitor:Person={id:'visitor',name:'Not a North member',bowTypes:['Recurve'],fields:{},coachIds:coaches,guardianIds:[outsideGuardian.id]};
 const sample=createSampleData('club-fields'),event:Event={...sample.events[0],status:'active'},preset={...sample.presets[0],ends:1,arrowsPerEnd:1};
 const entry:Entry={...sample.entries[0],id:'member-entry',archerId:member.id,name:member.name,groupId:null,laneId:null,unit:'m',face:'40 cm'},
  visiting:Entry={...entry,id:'visitor-entry',archerId:visitor.id,name:visitor.name,archerNumber:'902'};
 const round:Round={id:event.id,eventId:event.id,name:'Round 1',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'draft',policyDeclarations:[{id:'policy',kind:'initial',policy:'single',scope:'whole-round',effectiveAt:'2026-11-21T10:00:00.000Z',actorId:owner.id}]};
 await save([{collection:'events',id:event.id,before:null,body:event},...[entry,visiting].map(body=>({collection:'entries',id:body.id,before:null,body})),...[member,visitor].map(body=>({collection:'people',id:body.id,before:null,body})),{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},{collection:'rounds',id:round.id,before:null,body:round}]);
 await saveClub(env,owner,command('north',{name:'North Club',active:true}));
 await saveClub(env,owner,command('south',{name:'South Club',active:true}));
 const grant=(id:string,clubId:string,userId:string,actions:('metadata'|'roster'|'manage-access')[],expectedVersion=0,revoked=false)=>saveClubAuthority(env,owner,clubId,command(id,{clubId,userId,actions,revoked,expiresAt:null},expectedVersion));
 await grant('north-roster','north',north.id,['roster']);
 await grant('south-roster','south',south.id,['roster']);
 await grant('north-metadata','north',metadata.id,['metadata','manage-access']);
 await grant('north-stranger','north',stranger.id,['roster']);
 const periods=(joinedOn:string,leftOn:string|null=null)=>[{id:'period',joinedOn,leftOn}];
 const membership=(version=0,joinedOn=day(-30),leftOn:string|null=null)=>saveClubMembership(env,owner,'north',command('north-member',{clubId:'north',personId:member.id,periods:periods(joinedOn,leftOn)},version));
 await membership();
 const field:FieldDefinition={id:'level',version:1,name:'Club level',description:'North Club assessment',type:'choice',options:[{id:'bronze',label:'Bronze'},{id:'gold',label:'Gold'}],scope:'club',clubId:'north',placement:'both',editors:['admin','coach','guardian']};
 await saveFieldDefinition(env,owner,{field});
 const write=(actor:User,personId=member.id,value='gold',expectedVersion=0,fieldId=field.id)=>saveProfileField(env,actor,{personId,fieldId,fieldVersion:1,value,expectedVersion});
 const values=()=>list<ProfileFieldValue>(db,1,'profileFieldValues');
 /** The record a client could create before clubs were checked. */
 const legacy=async()=>{
  const definition:FieldDefinition={...field,id:'legacy',name:'Legacy level',clubId:'no-such-club'};
  const value:ProfileFieldValue={id:'field-value:legacy',personId:member.id,fieldId:definition.id,fieldVersion:1,value:'bronze',actorId:north.id,at:'2026-11-01T00:00:00.000Z'};
  await save([{collection:'fieldDefinitions',id:'legacy@1',before:null,body:definition},{collection:'profileFieldValues',id:value.id,before:null,body:value}]);
  return {definition,value};
 };
 const view=async(actor:User)=>{
  const state=await site(db),data=await rawBootstrap(db,state,actor),access=await fieldClubScope(db,state,actor,data),clubs=await clubScope(db,state,actor,true);
  return filterBootstrap({...data,fieldClubs:access.fieldClubs},actor,clubs.rosters,access.guardedClubs);
 };
 const scheme:ClassificationScheme={id:'scheme',version:1,eventId:event.id,name:'Club levels',referenceDate:today(),bindings:[{id:'level',label:'Level',fieldId:field.id,fieldVersion:1,source:{fieldId:field.id,fieldVersion:1}}],nodes:[{id:'gold',parentId:null,label:'Gold',order:1,conditions:[{bindingId:'level',op:'eq',value:'gold'}]},{id:'bronze',parentId:null,label:'Bronze',order:2,conditions:[{bindingId:'level',op:'eq',value:'bronze'}]}]};
 const prepare=async()=>{await saveClassificationScheme(env,owner,{scheme});await setClassificationPolicy(env,owner,{eventId:event.id,roundId:round.id,scheme:{id:scheme.id,version:1},expectedRevision:(await site(db)).revision});};
 const scope=(entryId=entry.id,values:Record<string,string|null>={})=>({eventId:event.id,roundId:round.id,entryId,values});
 const reviewed=async(entryId=entry.id,values:Record<string,string|null>={})=>{const preview=await previewClassification(env,owner,scope(entryId,values));return {...scope(entryId,values),id:crypto.randomUUID(),expectedRevision:preview.revision,expectedPreviousId:preview.previousId,previewHash:preview.previewHash,reason:'Reviewed the declared club level.'};};
 return {...base,owner,north,south,unaffiliated,metadata,stranger,guardian,outsideGuardian,member,visitor,entry,visiting,event,round,field,scheme,save,grant,membership,write,values,legacy,view,prepare,scope,reviewed};
}

describe('club-scoped participant fields',()=>{
 it('only saves a club definition for an existing active club and leaves a stored unknown club alone',async()=>{
  const f=await fixture(),other={...f.field,id:'other'};
  await expect(saveFieldDefinition(f.env,f.owner,{field:{...other,clubId:'no-such-club'}})).rejects.toMatchObject({status:400,message:'Choose an existing, active club on this site.'});
  await saveClub(f.env,f.owner,command('south',{name:'South Club',active:false},1));
  await expect(saveFieldDefinition(f.env,f.owner,{field:{...other,clubId:'south'}})).rejects.toMatchObject({status:400});
  const {definition}=await f.legacy();
  // An identical retry changes nothing; a new version needs a real club.
  await expect(saveFieldDefinition(f.env,f.owner,{field:definition})).resolves.toMatchObject({field:definition});
  await expect(saveFieldDefinition(f.env,f.owner,{field:{...definition,version:2}})).rejects.toMatchObject({status:400});
  await expect(saveFieldDefinition(f.env,f.owner,{field:{...definition,version:2,clubId:'north'}})).resolves.toBeTruthy();
  expect((await get<FieldDefinition>(f.db,1,'fieldDefinitions','legacy@1'))!.body).toEqual(definition);
  // A club closed between the read and the write stops the definition.
  f.before(async()=>{await saveClub(f.env,f.owner,command('north',{name:'North Club',active:false},1));});
  await expect(saveFieldDefinition(f.env,f.owner,{field:other})).rejects.toMatchObject({status:409});
  expect(await get(f.db,1,'fieldDefinitions','other@1')).toBeNull();
 });
 it('requires current membership and authority for the same club',async()=>{
  const f=await fixture(),denied={status:403,message:'Current permission is required for this club resource.'};
  for(const actor of [f.unaffiliated,f.south,f.metadata])await expect(f.write(actor)).rejects.toMatchObject(denied);
  // Club access alone does not replace the coaching relationship.
  await expect(f.write(f.stranger)).rejects.toMatchObject({status:403,message:'This field does not permit you to edit this profile.'});
  for(const actor of [f.owner,f.north])await expect(f.write(actor,f.visitor.id)).rejects.toMatchObject({status:403,message:'Only current members of North Club can have a value for this field.'});
  await expect(f.write(f.outsideGuardian,f.visitor.id)).rejects.toMatchObject({status:403});
  await expect(f.write(f.outsideGuardian)).rejects.toMatchObject({status:403});
  expect(await f.values()).toEqual([]);
  expect((await f.write(f.north)).value.value).toBe('gold');
  expect((await f.write(f.guardian,f.member.id,'bronze',1)).value.value).toBe('bronze');
  expect((await f.write(f.owner,f.member.id,'gold',2)).value.value).toBe('gold');
  await f.grant('north-roster','north',f.north.id,['roster'],1,true);
  await expect(f.write(f.north,f.member.id,'bronze',3)).rejects.toMatchObject(denied);
 });
 it.each([['departed',-30,0],['not yet joined',1,null]] as const)('refuses values for a %s member',async(_label,joined,left)=>{
  const f=await fixture();await f.write(f.owner);const before=await f.values();
  await f.membership(1,day(joined),left===null?null:day(left));
  for(const actor of [f.owner,f.north,f.guardian])await expect(f.write(actor,f.member.id,'bronze',1)).rejects.toMatchObject({status:403});
  expect(await f.values()).toEqual(before);
 });
 it('refuses new values for an inactive or unknown club without touching stored ones',async()=>{
  const f=await fixture();await f.write(f.owner);const {definition,value}=await f.legacy();
  for(const actor of [f.owner,f.guardian])await expect(f.write(actor,f.member.id,'gold',1,definition.id)).rejects.toMatchObject({status:409,message:expect.stringContaining('not an active club')});
  await expect(f.write(f.north,f.member.id,'gold',1,definition.id)).rejects.toMatchObject({status:403});
  expect((await get<ProfileFieldValue>(f.db,1,'profileFieldValues',value.id))!.body).toEqual(value);
  await saveClub(f.env,f.owner,command('north',{name:'North Club',active:false},1));
  await expect(f.write(f.owner,f.member.id,'bronze',1)).rejects.toMatchObject({status:409});
  await expect(f.write(f.north,f.member.id,'bronze',1)).rejects.toMatchObject({status:403});
 });
 it.each(['membership','authority'] as const)('writes nothing when %s changes while the value is being saved',async kind=>{
  const f=await fixture();
  f.before(async()=>{if(kind==='membership')await f.membership(1,day(-30),today());else await f.grant('north-roster','north',f.north.id,['roster'],1,true);});
  await expect(f.write(f.north)).rejects.toMatchObject({status:409});
  expect(await f.values()).toEqual([]);
 });
 // Time passing changes no revision, so the write transaction itself must look.
 it.each([
  ['membership end date',(f:Awaited<ReturnType<typeof fixture>>)=>f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.periods[0].leftOn',?) WHERE collection='clubMemberships'").run(today())],
  ['authority expiry',(f:Awaited<ReturnType<typeof fixture>>)=>f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.expiresAt','2000-01-01T00:00:00.000Z') WHERE collection='clubAuthorities' AND id='north-roster'").run()],
 ] as const)('rechecks the %s inside the write',async(_label,lapse)=>{
  const f=await fixture(),before=await site(f.db);
  f.before(()=>{lapse(f);});
  await expect(f.write(f.north)).rejects.toMatchObject({status:409});
  expect(await f.values()).toEqual([]);expect(await site(f.db)).toEqual(before);
 });
 it('captures club values for members only and keeps what was captured after they leave',async()=>{
  const f=await fixture();await f.write(f.owner);await f.prepare();
  const first=await assignClassification(f.env,f.owner,await f.reviewed());
  expect(first.assignment).toMatchObject({status:'eligible',divisionId:'gold'});
  await expect(previewClassification(f.env,f.owner,f.scope(f.visiting.id,{level:'gold'}))).rejects.toMatchObject({status:403,message:'Only current members of North Club can have a value for Club level.'});
  expect((await previewClassification(f.env,f.owner,f.scope(f.visiting.id,{level:null}))).candidate.status).toBe('unknown');
  expect((await previewClassification(f.env,f.owner,f.scope(f.entry.id,{level:'bronze'}))).candidate.divisionId).toBe('bronze');
  await f.membership(1,day(-30),today());
  expect((await get<ClassificationAssignment>(f.db,1,'classificationAssignments',first.assignment.id))!.body).toEqual(first.assignment);
  const second=await assignClassification(f.env,f.owner,await f.reviewed());
  expect(second.assignment.values).toEqual(first.assignment.values);expect(second.assignment.divisionId).toBe('gold');
  await expect(previewClassification(f.env,f.owner,f.scope(f.entry.id,{level:'bronze'}))).rejects.toMatchObject({status:403});
 });
 it('leaves a departed member unknown when nothing was captured, even with a stored value',async()=>{
  const f=await fixture();await f.write(f.owner);await f.prepare();await f.membership(1,day(-30),today());
  const preview=await previewClassification(f.env,f.owner,f.scope());
  expect(preview.candidate.status).toBe('unknown');expect(preview.assignment.values).toEqual([expect.objectContaining({value:null,source:'profile'})]);
  expect(preview.assignment.values[0]).not.toHaveProperty('sourceValueId');
  await expect(assignClassification(f.env,f.owner,await f.reviewed())).resolves.toBeTruthy();
 });
 it('requires a new review when membership lapses by date after the preview',async()=>{
  const f=await fixture();await f.write(f.owner);await f.prepare();
  const request=await f.reviewed();
  f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.periods[0].leftOn',?,'$.history[0].definition.periods[0].leftOn',?) WHERE collection='clubMemberships'").run(today(),today());
  await expect(assignClassification(f.env,f.owner,request)).rejects.toMatchObject({status:409});
  expect(await list(f.db,1,'classificationAssignments')).toEqual([]);
 });
 it('keeps club values and definitions from people outside the club',async()=>{
  const f=await fixture();await f.write(f.owner);await f.prepare();await assignClassification(f.env,f.owner,await f.reviewed());
  for(const actor of [f.owner,f.north,f.guardian]){
   const data=await f.view(actor);
   expect(data.profileFieldValues!.map(value=>value.value),actor.id).toEqual(['gold']);
   expect(data.fieldDefinitions!.map(field=>field.id),actor.id).toEqual(['level']);
   expect(data.fieldClubs!.filter(club=>club.id==='north'),actor.id).toEqual([{id:'north',name:'North Club',active:true}]);
  }
  expect((await f.view(f.north)).classificationAssignments![0].values).toHaveLength(1);
  expect((await f.view(f.owner)).fieldClubs!.map(club=>club.name)).toEqual(['North Club','South Club']);
  for(const actor of [f.unaffiliated,f.south,f.metadata]){
   const data=await f.view(actor);
   expect(data.profileFieldValues,actor.id).toEqual([]);expect(data.fieldDefinitions,actor.id).toEqual([]);expect(data.fieldClubs,actor.id).toEqual([]);
   expect(data.classificationAssignments![0].values,actor.id).toEqual([]);
   expect(data.classificationAssignments![0].path,actor.id).toEqual(['Gold']);
  }
  expect((await f.view(f.outsideGuardian)).fieldDefinitions).toEqual([]);
  // A departed member's guardian and former club staff can still read the record.
  await f.membership(1,day(-30),today());
  for(const actor of [f.north,f.guardian])expect((await f.view(actor)).profileFieldValues!.map(value=>value.value),actor.id).toEqual(['gold']);
  await f.legacy();
  expect((await f.view(f.owner)).fieldDefinitions!.map(field=>field.id).sort()).toEqual(['legacy','level']);
  expect((await f.view(f.north)).profileFieldValues!.map(value=>value.fieldId)).toEqual(['level']);
 });
 it('exports and restores unknown-club records and a departed member’s history unchanged',async()=>{
  const f=await fixture();await f.write(f.owner);await f.prepare();await assignClassification(f.env,f.owner,await f.reviewed());
  await f.membership(1,day(-30),today());await assignClassification(f.env,f.owner,await f.reviewed());await f.legacy();
  const bundle=await exportBundle(f.env,f.owner),target=database(),owner=target.account(user('target-owner',['admin']));
  target.sql.exec('UPDATE site SET initialized=1 WHERE id=1');
  expect(await commit(target.db,await site(target.db),owner,[{collection:'identities',id:owner.id,before:null,body:{id:owner.id,name:owner.name,email:owner.email,roles:owner.roles}}])).toBe(true);
  await expect(restoreBundle(target.env,owner,bundle)).resolves.toMatchObject({ok:true});
  const restored=await exportBundle(target.env,owner);
  for(const collection of ['fieldDefinitions','profileFieldValues','classificationAssignments','clubs','clubMemberships'] as const)expect(restored.collections[collection],collection).toEqual(bundle.collections[collection]);
  await expect(saveProfileField(target.env,owner,{personId:f.member.id,fieldId:'legacy',fieldVersion:1,value:'gold',expectedVersion:1})).rejects.toMatchObject({status:409});
 });
});
