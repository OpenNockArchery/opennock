import {describe,expect,it} from 'vitest';
import type {Evidence,Grant,ScoreEnd,User} from '../src/domain/types';
import {entryResult,compareEnds,receivedComparison} from '../src/domain/scoring';
import {filterBootstrap,rawBootstrap} from '../src/server/access';
import {get,site} from '../src/server/db';
import {savePaperCardCheck,savePaperCheck} from '../src/server/paper-check';
import {readScoreHistory} from '../src/server/score-history';
import {readEventReview,saveEventReview} from '../src/server/event-review';
import {eventReviewFixture} from './event-review-fixture';

async function setup(){
 const f=await eventReviewFixture();
 const card:Evidence={id:'card',eventId:f.event.id,roundId:f.round.id,entryId:f.entry.id,slot:'B',kind:'scorecard',
  name:'original.pdf',mimeType:'application/pdf',bytes:42,hash:'f'.repeat(64),pageCount:1,
  pages:[{page:1,status:'bound',entryId:f.entry.id}],createdAt:new Date().toISOString(),expiresAt:null,
  hold:false,keep:true,jobStatus:'complete',actorId:f.other.id};
 const score=(slot:'A'|'B')=>get<ScoreEnd>(f.db,1,'scores','score-'+slot).then(row=>row!.body);
 async function change(slot:'A'|'B',patch:Partial<ScoreEnd>={}){
  const id='score-'+slot,before=await get<ScoreEnd>(f.db,1,'scores',id);
  await f.seed([{collection:'scores',id,before,body:{...before!.body,...patch,revision:before!.body.revision+1}}]);
 }
 await f.seed([{collection:'people',id:f.entry.archerId,before:null,body:{
  id:f.entry.archerId,name:f.entry.name,bowTypes:[f.entry.bow],fields:{},coachIds:[],guardianIds:[]
 }}]);
 await f.seed([{collection:'evidence',id:card.id,before:null,body:{...card,objectKey:'original-page'}}]);
 await change('B',{source:'paper',evidenceId:card.id,evidencePage:1,writtenTotal:10});
 const command={id:crypto.randomUUID(),paperId:'score-B',paperRevision:2,otherId:'score-A',otherRevision:1,evidenceVersion:1};
 const save=(patch:Partial<typeof command>={},user=f.owner)=>savePaperCheck(f.env,user,{...command,...patch});
 const view=async (user=f.owner)=>filterBootstrap(await rawBootstrap(f.db,await site(f.db),user),user);
 const result=(scores:ScoreEnd[])=>entryResult(f.entry,scores,f.preset,'double',f.round.id);
 async function assign(user:User,slot:'A'|'B',actions:Grant['actions'],expiresAt=new Date(Date.now()+3600_000).toISOString()){
  const keeper=await score(slot);
  const grant:Grant={id:user.id+slot,userId:user.id,eventId:f.event.id,roundId:f.round.id,entryIds:[f.entry.id],
   slot,keeperId:keeper.keeperId,keeperName:keeper.keeperName,expiresAt,revoked:false,actions,mode:slot==='B'?'paper':'digital'};
  await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
 }
 return {...f,card,score,change,save,view,result,assign,command};
}

describe('reviewing a paper score alongside a digital score',()=>{
 it('requires a human check of both received records and preserves the original recorder, marks and receipt',async()=>{
  const f=await setup(),paper=await f.score('B'),other=await f.score('A');
  expect(compareEnds(paper,other,f.preset).status).toBe('agreed');
  expect(receivedComparison(other,paper,f.preset,'double')).toMatchObject({status:'awaiting',scoreAgrees:true});
  expect(f.result((await f.view()).scores)).toMatchObject({total:10,status:'awaiting'});
  const {check}=await f.save();
  expect(check).toMatchObject({actorId:f.owner.id,checkerName:f.owner.name,paperRevision:3,otherRevision:1,otherId:other.id,evidenceVersion:1});
  const reviewed=await f.score('B');
  expect(reviewed).toEqual({...paper,revision:3,paperCheck:check});
  expect(await f.score('A')).toEqual(other);
  expect(f.result((await f.view()).scores)).toMatchObject({total:10,status:'valid'});
  expect((await readScoreHistory(f.db,1,reviewed,undefined,true)).rows[0]).toMatchObject({
   kind:'paper-check',checker:f.owner.name,checkedAt:check.at,at:paper.receivedAt,symbols:['10'],keeper:paper.keeperName
  });
  expect((await readScoreHistory(f.db,1,reviewed)).rows[0]).not.toHaveProperty('checker');
  const counts=f.counts();
  expect(await f.save()).toEqual({check});
  await expect(f.save({id:crypto.randomUUID()})).rejects.toMatchObject({status:409});
  expect(f.counts()).toEqual(counts);
 });
 it('never imports a client-supplied reviewer, timestamp or grant',async()=>{
  const f=await setup(),counts=f.counts();
  await expect(savePaperCheck(f.env,f.owner,{...f.command,actorId:'other',at:new Date().toISOString(),canCheckPaper:true})).rejects.toMatchObject({status:400});
  for(const patch of [{otherRevision:2},{paperRevision:1},{evidenceVersion:2}])await expect(f.save(patch)).rejects.toMatchObject({status:409});
  for(const patch of [{paperId:'score-A',otherId:'score-B'},{otherId:'score-B'},{paperId:'missing'}])await expect(f.save(patch)).rejects.toMatchObject({status:403});
  expect(f.counts()).toEqual(counts);
 });
 it('does not let event access or overlapping roles bypass a blind scoring assignment',async()=>{
  const f=await setup();
  await expect(f.save({},f.manager)).rejects.toMatchObject({status:403});
  await f.assign(f.manager,'A',['score']);
  await f.assign(f.manager,'B',['correct']);
  await f.assign(f.other,'B',['correct','score']);
  await expect(f.save({},f.manager)).rejects.toMatchObject({status:403});
  await f.save({},f.other);
  const scores=(await f.view(f.manager)).scores;
  expect(scores.find(s=>s.source==='paper')?.visibleCheck).toEqual({paperRevision:3,otherRevision:1,otherId:'score-A'});
  expect(JSON.stringify(scores)).not.toMatch(/checkerName|paperCheck|canCheckPaper|evidenceVersion/);
  expect(f.result(scores).status).toBe('valid');
  await expect(f.save()).rejects.toMatchObject({status:409});
  await f.change('A',{marks:[]});
  expect((await f.view(f.manager)).scores.map(s=>s.id)).toEqual(['score-A']);
 });
 it('reopens on a partner edit even if the same values return, without erasing the earlier check',async()=>{
  const f=await setup(),first=await f.save();
  await f.change('A');
  const rows=(await f.view()).scores;
  expect(f.result(rows).status).toBe('awaiting');
  expect(rows.find(r=>r.slot==='B')?.paperCheck).toBeUndefined();
  await expect(f.save()).rejects.toMatchObject({status:409});
  const next=await f.save({id:crypto.randomUUID(),paperRevision:3,otherRevision:2});
  expect(next.check.otherRevision).toBe(2);
  await f.change('B',{paperCheck:undefined});
  await expect(f.save({paperRevision:5,otherRevision:2})).rejects.toMatchObject({status:409});
  expect(f.result((await f.view()).scores).status).toBe('awaiting');
  const history=await readScoreHistory(f.db,1,await f.score('B'),undefined,true);
  expect(history.rows.flatMap(r=>r.checkedAt??[])).toEqual([next.check.at,first.check.at]);
 });
 it.each([
  ['a different arrow of equal value',{marks:[{id:'arrow-B',symbol:'X'}]}],
  ['a partial score',{marks:[]}],['an incorrect total',{writtenTotal:8}],['a conflict',{conflict:true}]
 ] as const)('rejects %s',async(_,patch)=>{
  const f=await setup();
  await f.change('B',structuredClone(patch) as Partial<ScoreEnd>);
  const counts=f.counts();
  await expect(f.save({paperRevision:3})).rejects.toMatchObject({status:409});
  expect(f.counts()).toEqual(counts);
 });
 it('cannot check against a different page or with an expired correction grant',async()=>{
  const f=await setup();
  await f.assign(f.other,'B',['correct','score'],new Date(Date.now()-1000).toISOString());
  await expect(f.save({},f.other)).rejects.toMatchObject({status:403});
  await f.change('B',{evidencePage:2});
  await expect(f.save({paperRevision:3})).rejects.toMatchObject({status:403});
 });
 it.each(['session','access','score','original','review'] as const)('rejects a race with a change to the %s',async what=>{
  const f=await setup(),counts=f.counts();
  f.before(async()=>{
   if(what==='session')f.sql.prepare('UPDATE "session" SET expiresAt=0 WHERE userId=?').run(f.owner.id);
   if(what==='access')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.owner.id);
   if(what==='score')await f.change('A');
   if(what==='original'){
    const before=await get<Evidence>(f.db,1,'evidence',f.card.id);
    await f.seed([{collection:'evidence',id:f.card.id,before,body:{...before!.body,hold:true}}]);
   }
   if(what==='review')await f.save({id:crypto.randomUUID()});
  });
  await expect(f.save()).rejects.toMatchObject({status:409});
  expect(f.counts().audit-counts.audit).toBe(what==='review'?1:0);
  expect((await f.score('B')).revision).toBe(what==='review'?3:2);
 });
 it('rolls back a failed audit write and safely retries a lost response',async()=>{
  const f=await setup(),counts=f.counts();
  f.fail(3);
  await expect(f.save()).rejects.toThrow();
  expect(f.counts()).toEqual(counts);
  f.lose();
  await expect(f.save()).rejects.toThrow();
  const saved=f.counts();
  expect(saved.audit-counts.audit).toBe(1);
  expect((await f.save()).check.id).toBe(f.command.id);
  expect(f.counts()).toEqual(saved);
 });
 it('uses a recorded whole-round ruling for matching records without inventing a paper check',async()=>{
  const f=await setup();
  await f.assign(f.manager,'A',['score']);
  async function preview(){
   const view=await readEventReview(f.env,f.manager,f.event.id,{kind:'publish',roundId:f.round.id});
   if(view.kind!=='publish'||!view.preview)throw Error('Missing publication preview');
   return view.preview;
  }
  expect((await preview()).ready).toBe(false);
  const before=await get(f.db,1,'rounds',f.round.id),original=await f.score('B');
  const ruling={id:'single-ruling',policy:'single',kind:'ruling',scope:'whole-round',effectiveAt:new Date().toISOString(),
   actorId:f.owner.id,reason:'Use a single record for this round.'};
  await f.seed([{collection:'rounds',id:f.round.id,before,body:{...f.round,policyDeclarations:[...f.round.policyDeclarations,ruling]}}]);
  await expect(f.save()).rejects.toMatchObject({status:403});
  const next=await preview();
  expect(next.ready).toBe(true);
  await saveEventReview(f.env,f.manager,f.event.id,{commandId:crypto.randomUUID(),eventId:f.event.id,expectedGeneration:1,kind:'publish',
   input:{roundId:f.round.id,expectedVersion:next.roundVersion,expectedRevision:next.snapshotRevision,reason:'Reviewed both scores and the ruling.'}});
  expect(await f.score('B')).toEqual(original);
  const published=await get<typeof f.round>(f.db,1,'rounds',f.round.id);
  expect(published?.body.publication).toBeDefined();
  expect(published?.body.policyDeclarations.at(-1)).toEqual(ruling);
 });
 it('keeps a retained paper discrepancy, missing receipt or incorrect sum unresolved under single scoring',async()=>{
  const f=await setup(),digital=await f.score('A'),paper=await f.score('B');
  const status=(patch:Partial<ScoreEnd>)=>entryResult(f.entry,[digital,{...paper,...patch}],f.preset,'single',f.round.id).status;
  expect(status({marks:[{id:'arrow-B',symbol:'9'}],writtenTotal:9})).toBe('disputed');
  expect(status({receivedAt:undefined})).toBe('awaiting');
  expect(status({writtenTotal:8})).toBe('invalid');
 });
 it('keeps single paper and two independent digital records valid without this check',async()=>{
  const f=await setup(),paper=await f.score('B');
  expect(entryResult(f.entry,[paper],f.preset,'single',f.round.id).status).toBe('valid');
  expect(f.result([await f.score('A'),{...paper,source:'digital',evidenceId:undefined,evidencePage:undefined}]).status).toBe('valid');
 });
});

async function setupCard(ends=3) {
 const f=await setup();
 const [paper,digital]=await Promise.all([f.score('B'),f.score('A')]);
 const preset={...f.preset,ends},before=await get(f.db,1,'presets','rules@1');
 const checks=[f.command];
 const additional:ScoreEnd[]=[];
 for(let end=2;end<=ends;end++){
  const add=(base:ScoreEnd)=>{
   const row={...base,id:base.id+'-'+end,revision:1,end,lastOperationId:base.lastOperationId+'-'+end,
    marks:base.marks.map(m=>({...m,id:m.id+'-'+end}))};
   additional.push(row);
   return row.id;
  };
  checks.push({...f.command,id:crypto.randomUUID(),paperId:add(paper),paperRevision:1,otherId:add(digital)});
 }
 await f.seed([{collection:'presets',id:'rules@1',before,body:preset},
  ...additional.map(body=>({collection:'scores',id:body.id,before:null,body}))]);
 const submit=(selection=checks,user=f.owner)=>savePaperCardCheck(f.env,user,{checks:selection});
 const load=async()=>entryResult(f.entry,(await f.view()).scores,preset,'double',f.round.id);
 async function edit(id:string,patch:Partial<ScoreEnd>={}){
  const before=await get<ScoreEnd>(f.db,1,'scores',id);
  await f.seed([{collection:'scores',id,before,body:{...before!.body,...patch,revision:before!.body.revision+1}}]);
 }
 return {...f,checks,submit,load,edit};
}

describe('checking several ends against a single original',()=>{
 it('records one dated check across a selected subset, preserving scores and unselected ends',async()=>{
  const f=await setupCard(),prior=await f.view(),counts=f.counts();
  const {checks}=await f.submit([f.checks[2],f.checks[0]]);
  expect(checks.map(c=>c.id)).toEqual([f.command.id,f.checks[2].id]);
  expect(new Set(checks.map(c=>c.at)).size).toBe(1);
  expect(f.counts()).toMatchObject({aggregates:counts.aggregates,mutations:counts.mutations+1,audit:counts.audit+1,journal:counts.journal+3});
  const rows=(await f.view()).scores;
  for(const before of prior.scores){
   const row=rows.find(r=>r.id===before.id);
   if(before.slot==='A'||before.end===2)expect(row).toEqual(before);
   else expect(row).toMatchObject({revision:before.revision+1,marks:before.marks,keeperId:before.keeperId,actorId:before.actorId,
    receivedAt:before.receivedAt,lastOperationId:before.lastOperationId,paperCheck:checks[before.end===1?0:1]});
  }
  const result=await f.load();
  expect(result.total).toBe(30);
  expect(result.ends.map(e=>e.comparison.status)).toEqual(['agreed','awaiting','agreed']);
  await f.save(f.checks[1]);
  expect((await f.load()).status).toBe('valid');
  await f.edit(f.checks[1].otherId);
  expect((await f.load()).ends.map(e=>e.comparison.status)).toEqual(['agreed','awaiting','agreed']);
 });
 it('retains a lost receipt, including the exact selected set, without duplicating checks',async()=>{
  const f=await setupCard();
  f.lose();
  await expect(f.submit()).rejects.toThrow();
  const counts=f.counts();
  const result=await f.submit([...f.checks].reverse());
  expect(result.checks.map(c=>c.id)).toEqual(f.checks.map(c=>c.id));
  await expect(f.submit(f.checks.slice(1))).rejects.toMatchObject({status:409});
  await expect(f.save()).rejects.toMatchObject({status:409});
  await expect(f.submit(f.checks.map(c=>({...c,id:crypto.randomUUID()})))).rejects.toMatchObject({status:409});
  expect(f.counts()).toEqual(counts);
 });
 it('refuses to combine separate checks, or reuse an ID after an edit in either direction',async()=>{
  const f=await setupCard();
  await f.submit(f.checks.slice(1));
  await f.save();
  await expect(f.submit()).rejects.toMatchObject({status:409});
  await f.change('B',{paperCheck:undefined});
  await f.edit(f.checks[1].paperId,{paperCheck:undefined});
  const first={...f.command,id:crypto.randomUUID(),paperRevision:4};
  const next={...f.checks[1],id:crypto.randomUUID(),paperRevision:3};
  const counts=f.counts();
  await expect(f.save({...first,id:f.checks[1].id})).rejects.toMatchObject({status:409});
  await expect(f.submit([first,{...next,id:f.command.id}])).rejects.toMatchObject({status:409});
  await expect(f.submit([{...first,id:f.checks[2].id},next])).rejects.toMatchObject({status:409});
  expect(f.counts()).toEqual(counts);
  await f.submit([first,next]);
  expect((await f.load()).status).toBe('valid');
 });
 it('rejects empty, duplicate, foreign and malformed selections without changing an end',async()=>{
  const f=await setupCard(),counts=f.counts(),[first,second]=f.checks;
  for(const batch of [[],[first],[first,{...first,id:crypto.randomUUID()}],[first,{...second,id:first.id}]])
   await expect(f.submit(batch)).rejects.toMatchObject({status:400});
  await expect(savePaperCardCheck(f.env,f.owner,{checks:[first,{...second,checkerName:'Someone else'}]})).rejects.toMatchObject({status:400});
  for(const patch of [{paperId:'not-available'},{otherId:first.otherId},{paperId:second.otherId,otherId:second.paperId}]){
   await expect(f.submit([first,{...second,...patch}])).rejects.toMatchObject({status:403});
  }
  await expect(f.submit(f.checks,f.manager)).rejects.toMatchObject({status:403});
  expect(f.counts()).toEqual(counts);
 });
 it.each(['page','source','keeper','entry','missing','disagreement','different total','conflict','stale partner','stale evidence'] as const)
 ('does not certify the rest when a selected end has a different or unavailable %s',async what=>{
  const f=await setupCard(),target=f.checks[1];
  const patch:Partial<ScoreEnd>={};
  const source=await get<Evidence>(f.db,1,'evidence',f.card.id);
  if(what==='page'||what==='entry'){
   const otherEntry=what==='entry'?{...f.entry,id:'another'}:f.entry;
   const pages=[...f.card.pages,{page:2,status:'bound',entryId:otherEntry.id}];
   await f.seed([{collection:'evidence',id:f.card.id,before:source,body:{...source!.body,entryId:undefined,pageCount:2,pages}}]);
   f.checks.forEach(c=>{c.evidenceVersion=2;});
   patch.evidencePage=2;
   if(what==='entry'){
    await f.seed([{collection:'entries',id:otherEntry.id,before:null,body:otherEntry}]);
    patch.entryId=otherEntry.id;
    await f.edit(target.otherId,{entryId:otherEntry.id});target.otherRevision++;
   }
  }
  if(what==='source'){
   await f.seed([{collection:'evidence',id:'different',before:null,body:{...source!.body,id:'different'}}]);
   patch.evidenceId='different';
  }
  if(what==='keeper')patch.keeperId='someone-else';
  if(what==='missing')patch.marks=[];
  if(what==='disagreement')patch.marks=[{id:'other',symbol:'X'}];
  if(what==='different total')patch.writtenTotal=9;
  if(what==='conflict')patch.conflict=true;
  if(what==='stale partner')target.otherRevision++;
  if(what==='stale evidence')target.evidenceVersion++;
  if(Object.keys(patch).length){await f.edit(target.paperId,patch);target.paperRevision++;}
  const counts=f.counts();
  await expect(f.submit()).rejects.toMatchObject({status:what==='source'?403:['page','entry','keeper'].includes(what)?400:409});
  expect(f.counts()).toEqual(counts);
  expect((await f.view()).scores.some(r=>r.paperCheck)).toBe(false);
 });
 it.each(['changed digital','changed paper','another reviewer','session expired','failed audit'] as const)
 ('handles a concurrent save or failure without a partial card — %s',async what=>{
  const f=await setupCard(),counts=f.counts();
  f.before(async()=>{
   if(what==='changed digital')await f.edit(f.checks[2].otherId);
   if(what==='changed paper')await f.edit(f.checks[2].paperId);
   if(what==='another reviewer')await f.save(f.checks[1]);
   if(what==='session expired')f.sql.prepare('UPDATE "session" SET expiresAt=0 WHERE userId=?').run(f.owner.id);
   if(what==='failed audit')f.fail(7);
  });
  if(what==='failed audit')await expect(f.submit()).rejects.toThrow();
  else await expect(f.submit()).rejects.toMatchObject({status:409});
  const expected=what==='another reviewer'?1:0;
  expect(f.counts().audit-counts.audit).toBe(expected);
  expect((await f.view()).scores.filter(s=>s.paperCheck)).toHaveLength(expected);
 });
 it('rejects an oversized history row before saving any check and accepts the same ends in smaller sets',async()=>{
  const ends=48,arrowsPerEnd=100;
  const f=await setupCard(ends),before=await get(f.db,1,'presets','rules@1');
  await f.seed([{collection:'presets',id:'rules@1',before,body:{...f.preset,ends,arrowsPerEnd}}]);
  for(const check of f.checks){
   for(const id of [check.paperId,check.otherId]){
    const marks=Array.from({length:arrowsPerEnd},(_,index)=>({id:(id+'-'+index).padEnd(190,'a'),symbol:'10'}));
    await f.edit(id,id===check.paperId?{marks,writtenTotal:1000}:{marks});
   }
   check.paperRevision++;
   check.otherRevision++;
  }
  const counts=f.counts();
  await expect(f.submit()).rejects.toMatchObject({status:413});
  expect(f.counts()).toEqual(counts);
  expect((await f.view()).scores.every(score=>!score.paperCheck)).toBe(true);
  for(const start of [0,24]){
   const result=await f.submit(f.checks.slice(start,start+24));
   expect(result.checks).toHaveLength(24);
  }
  expect((await f.view()).scores.filter(score=>score.paperCheck)).toHaveLength(ends);
 });
 it('accepts a long page, with different digital keepers, in one guarded write below the SQL binding limit',async()=>{
  const f=await setupCard(40),target=f.checks[30];
  await f.edit(target.otherId,{keeperId:'next-keeper'});target.otherRevision++;
  const counts=f.counts();
  const saved=await f.submit();
  expect(saved.checks).toHaveLength(40);
  expect(f.counts().mutations-counts.mutations).toBe(1);
  expect((await f.load()).status).toBe('valid');
 });
});
