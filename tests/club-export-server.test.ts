import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {Evidence,Grant,Health} from '../src/domain/types';
import {finishClubExport} from '../src/server/club-export';
import {commit,get,hash,site} from '../src/server/db';
import {FILES_PER_UNIT} from '../src/server/restore-files';
import {OPTIONAL_WORK_BUDGET} from '../src/server/optional-work-admission';
import type {Bundle,ClubRecords} from '../src/server/portability';
import {closeClubs,club,exportClub,sourceClub} from './club-archive-fixture';

let logs:string[];
beforeEach(()=>{logs=[];for(const level of ['info','warn','error'] as const)vi.spyOn(console,level).mockImplementation((...args)=>{logs.push(args.map(String).join(' '));});});
afterEach(()=>{vi.restoreAllMocks();closeClubs();});

describe('club export',()=>{
 it('sends the records without files, then each file, and is recorded only when finished',async()=>{
  const source=await sourceClub(),{ticket,records,contents,finish}=await exportClub(source);
  expect(records).toMatchObject({schema:'opennock-site',version:4,evidenceFileExclusions:[]});
  expect(JSON.stringify(records)).not.toContain('base64');
  expect(records.evidenceFiles).toEqual((records.collections.evidence as {id:string;hash:string;bytes:number;mimeType:string}[])
   .map(({id,hash,bytes,mimeType})=>({id,hash,bytes,mimeType,path:expect.stringMatching(/^scans\/[^/]+\/[^/]+\.png$/)})));
  const {checksum,...body}=records;
  expect(checksum).toBe(await hash(JSON.stringify(body)));
  for(const file of records.evidenceFiles)expect(await hash(contents.get(file.id)!.slice().buffer)).toBe(file.hash);
  expect(await source.lastExport()).toBeNull();
  expect((await finish()).status).toBe(200);
  const recorded=await source.lastExport();
  expect(recorded).toBeTruthy();
  // The first reply was lost. Asking again changes nothing, even after new work.
  await commit(source.db,await site(source.db),source.user,[{collection:'announcements',id:'later',before:null,body:{id:'later'}}]);
  expect((await finish()).status).toBe(200);
  expect(await source.lastExport()).toBe(recorded);
  const file=await source.request(`/api/export/file?ticket=${ticket}&id=page`);
  expect(file.status).toBe(410);
  const text=logs.join('\n');
  for(const secret of [ticket,source.entry.name,source.user.name,source.user.email])expect(text).not.toContain(secret);
 });

 it('serves a file as a private download, never as a page',async()=>{
  const source=await sourceClub(),{read}=await exportClub(source),response=await read('page');
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
  expect(response.headers.get('Cache-Control')).toContain('no-store');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
 });

 it('finishes the same snapshot while scores keep arriving',async()=>{
  const source=await sourceClub(),batch=source.db.batch.bind(source.db);
  // One score arrives after the records are read, before access is checked.
  source.db.batch=(async (statements:(D1PreparedStatement&{query:string})[])=>{
   if(statements[0]!.query.includes('AS hidden')){source.db.batch=batch;await source.score(2);}
   return batch(statements);
  }) as typeof batch;
  const {records,read,finish}=await exportClub(source);
  const ends=(records.collections.scores as {end:number}[]).map(score=>score.end);
  expect(ends).toEqual([1]);
  expect(Math.max(...records.journal.map(row=>row.seq))).toBeLessThanOrEqual(records.revision);
  await source.score(3);
  expect((await read('page')).status).toBe(200);
  await source.score(4);
  source.r2.beforeRead=()=>{source.r2.beforeRead=undefined;source.sql.exec("UPDATE site SET revision=revision+1");};
  expect((await read('cut-out')).status).toBe(200);
  expect((await finish()).status).toBe(200);
  // The time shown is when the records were copied, not when the ZIP was ready.
  expect(await source.lastExport()).toBe(records.createdAt);
  expect((await site(source.db)).revision).toBeGreaterThan(records.revision);
 });

 it('never replaces a newer export with an older one that finishes late',async()=>{
  const source=await sourceClub(),older=await exportClub(source);
  source.sql.exec("UPDATE club_exports SET snapshot_at='2026-01-01T00:00:00.000Z'");
  const newer=await exportClub(source);
  expect((await newer.finish()).status).toBe(200);
  expect((await older.finish()).status).toBe(200);
  expect(await source.lastExport()).toBe(newer.records.createdAt);
 });

 it.each<[string,Partial<Grant>]>([['keeps a record',{}],['enters someone else’s record',{keeperId:'someone'}],['keeps a record someone else enters',{userId:'someone'}]])
 ('stops when the administrator %s in a double-scored round, even during a file',async(_,grant)=>{
  const source=await sourceClub(),{read,finish}=await exportClub(source);
  await source.score(2);
  // The assignment is saved after the file was opened and before it is sent.
  const get=source.r2.get.bind(source.r2);
  source.r2.get=async key=>{const object=await get(key);await source.keepHidden(grant);return object;};
  const during=await read('page');
  source.r2.get=get;
  for(const response of [during,await read('page'),await finish()]){
   expect(response.status).toBe(403);
   expect(response.headers.get('Content-Type')).toContain('application/json');
   expect(await response.text()).toContain('two records');
  }
  expect(await source.lastExport()).toBeNull();
  expect(source.sql.prepare('SELECT finished_at FROM club_exports').get()!.finished_at).toBeNull();
 });

 it('stops when a round the administrator already scores gets a second record',async()=>{
  const source=await sourceClub(),{read}=await exportClub(source),{event,user}=source;
  const round=(policy:'single'|'double')=>({id:policy,policy,kind:'initial',effectiveAt:new Date().toISOString(),actorId:user.id,scope:'whole-round'});
  const body={id:event.id,eventId:event.id,name:'Round 1',ordinal:1,presetId:event.presetId,presetVersion:event.presetVersion,status:'open',policyDeclarations:[round('single')]};
  const before=await get(source.db,1,'rounds',event.id);
  expect(await commit(source.db,await site(source.db),user,[{collection:'rounds',id:event.id,before,body}])).toBe(true);
  expect((await read('page')).status).toBe(200);
  // A later single-record ruling doesn't undo the earlier promise.
  expect(await commit(source.db,await site(source.db),user,[{collection:'rounds',id:event.id,before:await get(source.db,1,'rounds',event.id),
   body:{...body,policyDeclarations:[round('single'),round('double'),{...round('single'),id:'later'}]}}])).toBe(true);
  expect((await read('page')).status).toBe(403);
 });

 it('hides scores by the same rule as the older export, from this person’s own assignments',async()=>{
  const cases:[Partial<Grant>,('stored'|'legacy'),number][]=[
   [{},'stored',403],[{userId:'someone'},'stored',403],[{keeperId:'someone'},'stored',403],[{userId:'a',keeperId:'b'},'stored',200],
   [{revoked:true},'stored',200],[{expiresAt:'2020-01-01T00:00:00Z'},'stored',200],[{actions:['check-in']},'stored',200],[{actions:['check-in','score']},'stored',403],
   [{userId:'someone',keeperId:'own-profile',mode:'paper'},'stored',403],[{userId:'someone',keeperId:'another-profile',mode:'paper'},'stored',200],
   [{roundId:'unknown'},'stored',200],[{},'legacy',403],[{revoked:true},'legacy',200],
  ];
  for(const [changes,kind,status] of cases){
   const source=await sourceClub('parity');
   // A paper keeper can be named by their archer profile instead of their account.
   const profile=source.sql.prepare('INSERT INTO archer_profiles(generation,user_id,code,person_id) VALUES(1,?,?,?)');
   profile.run(source.user.id,'ABCDEF','own-profile');profile.run('someone','GHJKLM','another-profile');
   if(kind==='stored')await source.keepHidden(changes);
   else{
    // An older event with no saved round uses its own policy.
    const event={...source.event,id:'older',recordPolicy:'double' as const};
    await source.add(event.id,'events',event);
    await source.add('older-grant','grants',{...source.grant,id:'older-grant',eventId:event.id,entryIds:['any'],...changes});
   }
   source.refill();
   const prepare=vi.spyOn(source.db,'prepare');
   expect((await source.post('/api/export/start',{})).status,JSON.stringify([changes,kind])).toBe(status);
   const query=prepare.mock.calls.map(([sql])=>sql).find(sql=>sql.includes('AS hidden'))!;
   prepare.mockRestore();
   source.refill();
   expect((await source.request('/api/export')).status,JSON.stringify([changes,kind])).toBe(status);
   const plan=source.sql.prepare('EXPLAIN QUERY PLAN '+query).all().map(row=>row.detail).join('\n');
   expect(plan).toContain('aggregate_grant_user');expect(plan).toContain('aggregate_grant_keeper');
  }
 });

 it('sends no photo once its deletion is saved, even during the read',async()=>{
  const source=await sourceClub();
  for(const id of ['early','late'])await source.kept(id,new Uint8Array([0x89,0x50,0x4e,0x47,id.length]),{kind:'photo',slot:null});
  const {read}=await exportClub(source),deletion={id:'cleanup',requestedAt:new Date().toISOString()};
  await source.change('early',{deletion});
  // Cleanup may not have reached the stored bytes yet.
  expect((await read('early')).status).toBe(412);
  const get=source.r2.get.bind(source.r2);
  source.r2.get=async key=>{const object=await get(key);await source.change('late',{deletion});return object;};
  const response=await read('late');
  expect(response.status).toBe(412);
  expect(response.headers.get('Content-Type')).toContain('application/json');
 });

 it('keeps to the files in its snapshot, including one withdrawn or paused later',async()=>{
  const source=await sourceClub(),{read}=await exportClub(source),at=new Date().toISOString();
  await source.kept('added-later',new Uint8Array([0x89,0x50,0x4e,0x47,1]));
  expect((await read('added-later')).status).toBe(404);
  // An administrator who isn't scoring the round can still open these in the app.
  expect(await commit(source.db,await site(source.db),source.user,[{collection:'grants',id:source.grant.id,before:await get(source.db,1,'grants',source.grant.id),body:{...source.grant,revoked:true}}])).toBe(true);
  await source.change('page',{pauseSharing:{reason:'wrong-archer',actorId:source.user.id,at,originalVersion:1}});
  await source.change('cut-out',{withdrawal:{reason:'wrong-archer',actorId:source.user.id,at,originalVersion:1}} as Partial<Evidence>);
  for(const id of ['page','cut-out']){
   expect((await source.request(`/api/evidence/${id}/file`)).status,id).toBe(200);
   expect((await read(id)).status,id).toBe(200);
  }
 });

 it.each([
  ['signs out',`DELETE FROM "session" WHERE id='source-owner-session'`,403],
  ['stops being an administrator',`UPDATE members SET roles='["scorer"]' WHERE user_id='source-owner'`,403],
  ['is removed',`UPDATE members SET active=0 WHERE user_id='source-owner'`,403],
  ['is on a replaced site',"UPDATE site SET generation=generation+1",409],
 ])('sends no file when the administrator %s while it is being read, and can’t finish',async(_,change,status)=>{
  const source=await sourceClub(),{ticket,read,finish}=await exportClub(source);
  await source.score(2);
  source.r2.beforeRead=()=>{source.r2.beforeRead=undefined;source.sql.exec(change);};
  const response=await read('page');
  expect(response.status).toBe(status);
  expect(response.headers.get('Content-Type')).toContain('application/json');
  // Signing in is checked before the route. Ask the finish itself as well.
  await expect(finishClubExport(source.env,source.user,{ticket})).rejects.toMatchObject({status});
  expect((await finish()).status).toBeGreaterThanOrEqual(400);
  expect(await source.lastExport()).toBeNull();
 });

 it('refuses everyone but an administrator, and requests from another site',async()=>{
  const source=await sourceClub(),{ticket}=await exportClub(source),scorer=await source.member('scorer',['scorer']),other=await source.member('second',['admin']);
  source.refill();
  const file=`/api/export/file?ticket=${ticket}&id=page`;
  for(const cookie of [scorer.cookie,'']){
   const denied=cookie?403:401;
   expect((await source.post('/api/export/start',{},cookie)).status).toBe(denied);
   expect((await source.request(file,{},cookie)).status).toBe(denied);
   expect((await source.post('/api/export/finish',{ticket},cookie)).status).toBe(denied);
  }
  // A ticket belongs to the administrator who started it.
  expect((await source.request(file,{},other.cookie)).status).toBe(410);
  expect((await source.post('/api/export/finish',{ticket},other.cookie)).status).toBe(410);
  for(const path of ['/api/export/start','/api/export/finish'])
   expect((await source.request(path,{method:'POST',body:'{}',headers:{'Content-Type':'application/json',Origin:'https://elsewhere.example'}})).status).toBe(403);
  expect(await source.lastExport()).toBeNull();
 });

 it('refuses an administrator who is keeping a hidden score',async()=>{
  const source=await sourceClub(),{entry}=source;
  await source.keepHidden();
  const response=await source.post('/api/export/start',{});
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain(entry.name);
  expect(source.sql.prepare('SELECT count(*) n FROM club_exports').get()!.n).toBe(0);
 });

 it('needs every file downloaded, and stops for a missing, damaged or unlisted one',async()=>{
  const source=await sourceClub();
  source.refill();
  const {ticket,records}=await (await source.post('/api/export/start',{})).json() as {ticket:string;records:ClubRecords};
  const read=(id:string)=>source.request(`/api/export/file?ticket=${ticket}&id=${id}`),finish=()=>source.post('/api/export/finish',{ticket});
  expect((await finish()).status).toBe(400);
  // Two reads of one scan aren't two scans.
  for(let i=0;i<2;i++)expect((await read('page')).status).toBe(200);
  expect((await finish()).status).toBe(400);
  const key=(records.collections.evidence as {id:string;objectKey:string}[]).find(item=>item.id==='cut-out')!.objectKey;
  const original=source.r2.objects.get(key)!;
  source.r2.objects.set(key,original.slice(1));
  expect((await read('cut-out')).status).toBe(404);
  source.r2.objects.delete(key);
  expect((await read('cut-out')).status).toBe(404);
  expect((await read('unknown')).status).toBe(404);
  // A file that couldn't be sent doesn't count either.
  expect((await finish()).status).toBe(400);
  expect(await source.lastExport()).toBeNull();
  source.r2.objects.set(key,original);
  expect((await read('cut-out')).status).toBe(200);
  expect((await finish()).status).toBe(200);
 });

 it('ends with its time or its reads, and rejects made-up tickets',async()=>{
  const source=await sourceClub(),{ticket,read,finish}=await exportClub(source);
  for(const bad of ['nope',crypto.randomUUID()]){
   expect((await source.request(`/api/export/file?ticket=${bad}&id=page`)).status).toBe(410);
   expect((await source.post('/api/export/finish',{ticket:bad})).status).toBe(410);
  }
  let reads=2;
  while((await read('page')).status===200)reads++;
  expect(reads).toBe(2*3+10);
  source.sql.prepare('UPDATE club_exports SET reads=2,expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z',ticket);
  expect((await read('page')).status).toBe(410);
  expect((await finish()).status).toBe(410);
  expect(await source.lastExport()).toBeNull();
 });

 it('charges once for a whole export, however many files it has',async()=>{
  const source=await sourceClub();
  for(let i=0;i<150;i++)await source.kept('scan-'+i,new Uint8Array([0x89,0x50,0x4e,0x47,i]));
  const {contents,finish}=await exportClub(source);
  expect(contents.size).toBe(152);
  expect((await finish()).status).toBe(200);
  expect(source.sql.prepare("SELECT count FROM rate_limits WHERE key LIKE '%actor%'").get()!.count).toBe(OPTIONAL_WORK_BUDGET.costs.export);
  expect(FILES_PER_UNIT).toBeGreaterThan(1);
 });

 it('keeps the older single-file export for existing callers',async()=>{
  const source=await sourceClub(),response=await source.request('/api/export'),bundle=await response.json() as Bundle;
  expect(response.status).toBe(200);
  expect(bundle.version).toBe(1);
  expect(bundle.evidenceFiles.map(file=>Object.keys(file).sort())).toEqual([['base64','hash','id'],['base64','hash','id']]);
  expect(await source.lastExport()).toBeTruthy();
 });

 it('tells System health whether this site can take an import',async()=>{
  const health=async(target:Awaited<ReturnType<typeof club>>)=>(await (await target.request('/api/health')).json() as Health).canImport;
  const source=await sourceClub(),empty=await club('empty');
  expect(await health(source)).toBe(false);
  expect(await health(empty)).toBe(true);
  await empty.member('helper',['scorer']);
  expect(await health(empty)).toBe(false);
 });
});
