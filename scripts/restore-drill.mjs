/** Disposable local API recovery drill. No deployment, provider credentials or ordinary
 * .wrangler state are used. Every run (including the first failure) is retained. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {cp,mkdir,mkdtemp,open,readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join,relative} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {request} from '@playwright/test';
import {PDFDocument,StandardFonts} from 'pdf-lib';
import {build} from 'esbuild';

const root=fileURLToPath(new URL('../',import.meta.url));
const wrangler=join(root,'node_modules/wrangler/bin/wrangler.js');
const base=join(root,'.local/restore-drill');
await mkdir(base,{recursive:true});
const run=await mkdtemp(join(base,'run-'));
const code=join(run,'application'),assets=join(run,'assets');
const env={...process.env,CI:'true',WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:join(run,'wrangler-logs'),NO_COLOR:'1'};
for(const key of ['CLOUDFLARE_API_TOKEN','CLOUDFLARE_API_KEY','CLOUDFLARE_EMAIL','CLOUDFLARE_ACCOUNT_ID'])delete env[key];
const report={status:'running',scope:'Local Worker/D1/R2 API drill; no browser, physical-device or deployed-provider verification',startedAt:new Date().toISOString(),runDirectory:relative(root,run),steps:[],checks:{}};
const sides=[{name:'source',port:4181},{name:'target',port:4182}].map(side=>({...side,origin:'http://localhost:'+side.port,persist:join(run,side.name+'-state')}));
const children=[],contexts=[];
let stage='prepare';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
async function saveReport(){await writeFile(join(run,'report.json'),JSON.stringify(report,null,2)+'\n');}
async function step(name){stage=name;report.steps.push({name,at:new Date().toISOString()});await saveReport();console.log('[restore-drill] '+name);}
async function freePort(port){await new Promise((resolve,reject)=>{const server=createServer();server.once('error',error=>reject(Error(error.code==='EADDRINUSE'?'Local test port '+port+' is already in use. No existing process was stopped.':'Local test listener failed: '+error.code+' '+error.message)));server.listen(port,'127.0.0.1',()=>server.close(error=>error?reject(error):resolve()));});}
async function command(args,logName,{background=false}={}){
  const [stdout,stderr]=await Promise.all([open(join(run,logName),'a'),open(join(run,logName+'.stderr.log'),'a')]);
  const child=spawn(process.execPath,[wrangler,...args],{cwd:code,env,stdio:['ignore',stdout.fd,stderr.fd],detached:process.platform!=='win32'});
  const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(status,signal)=>status===0?resolve():reject(Error(logName+' exited '+(status??signal)+'. See the preserved local logs.')));});
  void done.catch(()=>{});
  await Promise.all([stdout.close(),stderr.close()]);
  if(background){children.push({child,done});return child;}
  await done;
}
async function stopChildren(){
  await Promise.all(children.map(async({child,done})=>{
    if(child.exitCode!==null||child.signalCode!==null)return;
    const stop=signal=>{try{if(process.platform==='win32')child.kill(signal);else process.kill(-child.pid,signal);}catch{}};
    stop('SIGTERM');const timer=setTimeout(()=>stop('SIGKILL'),4000);
    try{await done.catch(()=>{});}finally{clearTimeout(timer);}
  }));
}
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{report.status='interrupted';report.failure={stage,message:'Interrupted; local state and logs retained.'};void saveReport().finally(()=>stopChildren()).finally(()=>process.exit(130));});
async function waitReady(side,child){
  const deadline=Date.now()+60000;
  while(Date.now()<deadline){
    if(child.exitCode!==null||child.signalCode!==null)throw Error(side.name+' Worker stopped before readiness.');
    try{const response=await fetch(side.origin+'/api/ready',{signal:AbortSignal.timeout(1000)});if(response.ok&&(await response.json()).ok)return;}catch{}
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  throw Error(side.name+' Worker did not become ready within 60 seconds.');
}
async function client(origin,storageState){
  const value=await request.newContext({baseURL:origin,extraHTTPHeaders:{Origin:origin},storageState,timeout:20000});contexts.push(value);return value;
}
async function api(side,path,body,expected=200){
  const options={headers:side.user?{'X-OpenNock-User':side.user.id}:{},...(body===undefined?{}:{data:body})};
  const response=body===undefined?await side.client.get('/api'+path,options):await side.client.post('/api'+path,options);
  assert.equal(response.status(),expected,side.name+' '+path+' HTTP status (details retained in Worker log)');
  assert.match(response.headers()['content-type']??'',/^application\/json/);
  return response.json();
}
const sameBundleState=bundle=>{const {checksum,createdAt,...state}=bundle;return state;};
function assertBundleChecksum(bundle){const {checksum,...body}=bundle;assert.equal(checksum,digest(JSON.stringify(body)),'Export checksum');}
function byId(values){return [...values].sort((a,b)=>a.id.localeCompare(b.id));}
async function originalBytes(side,evidenceId){const response=await side.client.get('/api/evidence/'+evidenceId+'/file',{headers:{'X-OpenNock-User':side.user.id}});assert.equal(response.status(),200);return response.body();}

try{
  await step('prepare-isolated-snapshot');
  for(const side of sides)for(const port of [side.port,side.port+10000])await freePort(port);
  await mkdir(code,{recursive:true});await mkdir(assets,{recursive:true});
  await Promise.all([cp(join(root,'src'),join(code,'src'),{recursive:true}),cp(join(root,'migrations'),join(code,'migrations'),{recursive:true}),cp(join(root,'wrangler.jsonc'),join(code,'wrangler.jsonc'))]);
  await writeFile(join(assets,'index.html'),'<!doctype html><title>Disposable local restore drill</title><p>API verification only.</p>');
  report.sourceFiles={portability:digest(await readFile(join(code,'src/server/portability.ts'))),worker:digest(await readFile(join(code,'src/server/index.ts'))),classification:digest(await readFile(join(code,'src/server/classification.ts'))),classificationRules:digest(await readFile(join(code,'src/domain/classification.ts'))),coaching:digest(await readFile(join(code,'src/server/coaching.ts'))),coachingRules:digest(await readFile(join(code,'src/domain/coaching.ts'))),cohorts:digest(await readFile(join(code,'src/server/cohorts.ts'))),cohortRules:digest(await readFile(join(code,'src/domain/cohorts.ts'))),cohortPortability:digest(await readFile(join(code,'src/server/cohort-portability.ts')))};
  const scoringProjection=join(run,'scoring-projection.mjs');
  await build({entryPoints:[join(code,'src/domain/scoring.ts')],bundle:true,platform:'node',format:'esm',outfile:scoringProjection,logLevel:'silent'});
  const {standings}=await import(pathToFileURL(scoringProjection).href);
  const comparisonProjection=join(run,'comparison-projection.mjs');
  await build({entryPoints:[join(code,'src/domain/cohorts.ts')],bundle:true,platform:'node',format:'esm',outfile:comparisonProjection,logLevel:'silent'});
  const {evaluateComparisonView,membershipAt}=await import(pathToFileURL(comparisonProjection).href);
  for(const side of sides){
    await step('start-'+side.name);
    await mkdir(side.persist,{recursive:true});
    await command(['d1','migrations','apply','opennock-local','--config',join(code,'wrangler.jsonc'),'--local','--persist-to',side.persist],side.name+'-migrations.log');
    const child=await command(['dev','--config',join(code,'wrangler.jsonc'),'--assets',assets,'--local','--ip','127.0.0.1','--port',String(side.port),'--inspector-port',String(side.port+10000),'--persist-to',side.persist,'--log-level','warn','--var','APP_ORIGIN:'+side.origin,'--var','BETTER_AUTH_SECRET:local-restore-drill-'+side.name+'-synthetic-secret-1234567890'],side.name+'-worker.log',{background:true});
    await waitReady(side,child);side.client=await client(side.origin);
    side.credentials={name:'Synthetic '+side.name+' owner',email:side.name+'@restore-drill.test',password:'Synthetic-'+side.name+'-password-1234567890'};
    const setup=await api(side,'/setup',side.credentials);side.user=setup.user;
  }
  const [source,target]=sides;
  const targetBefore=await api(target,'/bootstrap');
  assert.equal(targetBefore.people.length,0);assert.equal(targetBefore.scores.length,0);
  await step('source-score-and-original-evidence');
  await api(source,'/admin/seed',{});
  const boot=await api(source,'/bootstrap');
  assert.notEqual(boot.siteId,targetBefore.siteId,'Disposable installs must have distinct site identities');
  const sample=boot.events.find(event=>boot.presets.some(p=>p.id===event.presetId&&p.version===event.presetVersion&&p.arrowsPerEnd===3));
  assert.ok(sample,'Synthetic three-arrow preset exists');
  const {item:preparedEvent}=await api(source,'/admin/events',{item:{...sample,status:'active'}});
  const {event}=await api(source,'/events/'+preparedEvent.id+'/audiences',{commandId:randomUUID(),expectedVersion:preparedEvent._version,reason:'Enable the synthetic recovery audiences through their attributed workflow.',participantLive:true,spectatorLive:true,venueLive:true,spectatorIdentity:'numbers',venueIdentity:'numbers',settings:{spectatorSharing:true,venueSharing:true,participantPublished:true,spectatorPublished:true,venuePublished:true,pageSize:4,dwellSeconds:15,reducedMotion:true}});
  const [digitalEntry,paperEntry]=boot.entries.filter(entry=>entry.eventId===event.id);
  await step('source-roster-and-check-in');
  const rosterInput={source:'synthetic-restore-roster',rows:[{row:2,externalId:'00007',name:'Synthetic imported archer',bowTypes:['Recurve'],fields:{Club:'Synthetic only'}}]};
  const rosterPreview=await api(source,'/admin/import/preview',rosterInput);
  assert.equal(rosterPreview.created,1);
  const rosterResult=await api(source,'/admin/import',{...rosterInput,approval:rosterPreview.approval});
  assert.equal(rosterResult.created,1);
  await api(source,'/arrivals',{eventId:event.id,archerId:digitalEntry.archerId,arrived:true,notes:'Synthetic recovery arrival',expectedVersion:0});
  await api(source,'/check-in',{entryId:digitalEntry.id,expectedVersion:digitalEntry._version,bow:digitalEntry.bow,arrowsBrought:12,ready:true,checks:{},notes:'Synthetic recovery equipment check'});
  const paperKeeper=boot.people.find(person=>person.id!==paperEntry.archerId);
  assert.ok(paperKeeper);
  const grants=[{id:randomUUID(),mode:'digital',keeperId:source.user.id,keeperName:source.user.name,entryIds:[digitalEntry.id]},{id:randomUUID(),mode:'paper',keeperId:paperKeeper.id,keeperName:paperKeeper.name,entryIds:[paperEntry.id]}].map(grant=>({...grant,userId:source.user.id,eventId:event.id,slot:'A',expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false}));
  for(const item of grants)await api(source,'/admin/grants',{item});
  const pdf=await PDFDocument.create(),font=await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText('Synthetic original scorecard: 10, unreadable, 8. Human review resolves the second mark to 9.',{x:30,y:700,size:10,font});
  pdf.addPage().drawText('Synthetic reverse page. Reviewed and excluded as blank.',{x:30,y:700,size:10,font});
  const original=Buffer.from(await pdf.save());await writeFile(join(run,'synthetic-original.pdf'),original);
  const upload=await source.client.post('/api/evidence',{headers:{'X-OpenNock-User':source.user.id},multipart:{eventId:event.id,entryId:paperEntry.id,slot:'A',kind:'scorecard',file:{name:'synthetic-original.pdf',mimeType:'application/pdf',buffer:original}}});
  assert.equal(upload.status(),200,'Original evidence upload');
  const {evidence}=await upload.json();assert.equal(evidence.pageCount,2);assert.equal(evidence.hash,digest(original));
  await api(source,'/evidence/'+evidence.id,{_version:evidence._version,keep:true,pages:[{page:1,status:'bound',entryId:paperEntry.id},{page:2,status:'excluded',note:'Synthetic blank reverse reviewed.'}]});
  function operation(grant,entry,symbols,changes={}){return {id:randomUUID(),siteId:boot.siteId,generation:boot.generation,deviceId:'restore-drill-device',grantId:grant.id,eventId:event.id,entryId:entry.id,keeperId:grant.keeperId,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:symbols.map(symbol=>({id:randomUUID(),symbol})),orderKnown:true,outOfOrder:false,kind:'marks',source:grant.mode==='paper'?'paper':'digital',clientAt:new Date().toISOString(),...changes};}
  const prepared=await api(source,'/bootstrap');
  const originalVisit=prepared.laneVisits.find(visit=>visit.entryId===digitalEntry.id&&(visit.roundId??visit.eventId)===event.id);assert.ok(originalVisit);
  const digital1=operation(grants[0],digitalEntry,['9','X','8'],{laneVisitId:originalVisit.id});
  const digital2=operation(grants[0],digitalEntry,[],{laneVisitId:originalVisit.id,baseRevision:1,predecessorId:digital1.id,marks:digital1.marks.map((mark,index)=>index===0?{...mark,symbol:'10'}:mark)});
  const paper1=operation(grants[1],paperEntry,['10','?','8'],{evidenceId:evidence.id,evidencePage:1,writtenTotal:27});
  const paper2=operation(grants[1],paperEntry,[],{baseRevision:1,predecessorId:paper1.id,marks:paper1.marks.map((mark,index)=>index===1?{...mark,symbol:'9'}:mark),evidenceId:evidence.id,evidencePage:1,writtenTotal:27});
  for(const op of [digital1,digital2,paper1,paper2]){
    const result=await api(source,'/operations',{operations:[op]});
    assert.equal(result.receipts[0]?.status,'received','Source scoring command must receive a durable receipt');
    assert.equal(result.receipts[0].revision,op.baseRevision+1);
  }
  await step('source-movement-and-late-context-review');
  const late=operation(grants[0],digitalEntry,['8','8','7'],{end:2,laneVisitId:originalVisit.id});
  const {item:destination}=await api(source,'/admin/lanes',{item:{id:randomUUID(),name:'Synthetic second lane',distance:30,unit:'yd',face:'60 cm'}});
  const move={id:randomUUID(),eventId:event.id,roundId:event.id,kind:'entry-assignment',entryId:digitalEntry.id,groupId:null,laneId:destination.id,firstEnd:2,reason:'Synthetic explicit individual move for recovery verification.',entries:[{entryId:digitalEntry.id,expectedVisitId:originalVisit.id,bow:originalVisit.setup.bow,division:originalVisit.setup.division,distance:originalVisit.distance,unit:originalVisit.unit,face:originalVisit.face}]};
  const movement=await api(source,'/movements',move);assert.equal(movement.visits.length,1);
  assert.deepEqual(await api(source,'/movements',move),movement,'Movement retry returns original committed visit');
  assert.equal((await api(source,'/operations',{operations:[late]})).receipts[0].status,'received');
  const lateScore=(await api(source,'/bootstrap')).scores.find(score=>score.entryId===digitalEntry.id&&score.end===2&&(score.roundId??score.eventId)===event.id);
  assert.equal(lateScore.laneVisitId,originalVisit.id);assert.equal(lateScore.contextReview.expectedVisitId,movement.visits[0].id);
  const reviewed=await api(source,'/corrections',{operationId:randomUUID(),scoreId:lateScore.id,expectedRevision:lateScore.revision,marks:lateScore.marks,orderKnown:lateScore.orderKnown,outOfOrder:lateScore.outOfOrder,laneVisitId:originalVisit.id,reason:'Synthetic official review confirms the original captured visit.'});
  assert.equal(reviewed.score.laneVisitId,originalVisit.id);assert.equal(reviewed.score.contextReview,undefined);
  assert.deepEqual(reviewed.score.marks,late.marks);
  await step('source-explicit-rounds-and-policy-history');
  const basePreset=boot.presets.find(p=>p.id===event.presetId&&p.version===event.presetVersion);
  const {item:shortPreset}=await api(source,'/admin/presets',{item:{...basePreset,id:randomUUID(),name:'Synthetic two-arrow recovery rules',version:1,ends:1,arrowsPerEnd:2,openingEnds:1,closingEnds:1}});
  const roundIds=[];
  for(const name of ['Afternoon recovery round','Evening recovery round']){
    const {round}=await api(source,'/rounds',{id:randomUUID(),eventId:event.id,name,presetId:shortPreset.id,presetVersion:shortPreset.version,recordPolicy:'single'});roundIds.push(round.id);
    const {item:grant}=await api(source,'/admin/grants',{item:{...grants[0],id:randomUUID(),roundId:round.id}});
    const roundVisit=(await api(source,'/bootstrap')).laneVisits.find(visit=>visit.entryId===digitalEntry.id&&visit.roundId===round.id);assert.ok(roundVisit);
    const op=operation(grant,digitalEntry,['8','10'],{roundId:round.id,policyDeclarationId:grant.policyDeclarationId,laneVisitId:roundVisit.id});
    assert.equal((await api(source,'/operations',{operations:[op]})).receipts[0].status,'received');
    assert.equal((await api(source,'/operations',{operations:[op]})).receipts[0].status,'duplicate');
    const roundNote={commandId:randomUUID(),expectedVersion:0,eventId:event.id,roundId:round.id,entryId:digitalEntry.id,end:1,text:'Synthetic note scoped to '+name};
    const savedRoundNote=await api(source,'/notes',roundNote);assert.deepEqual(await api(source,'/notes',roundNote),savedRoundNote,'An identical note retry retains one durable observation');
    if(roundIds.length===1){
      const opened=(await api(source,'/bootstrap')).rounds.find(r=>r.id===round.id);
      const {round:double}=await api(source,'/rounds/'+round.id+'/policy',{expectedVersion:opened._version,policy:'double',reason:'Synthetic recorded requirement for independent review of the whole round.'});
      await api(source,'/rounds/'+round.id+'/policy',{expectedVersion:double._version,policy:'single',reason:'Synthetic official ruling returns the whole round to its original single-record requirement.'});
    }
    await api(source,'/admin/grants',{item:{...grant,revoked:true}});
  }
  await step('source-typed-classification-and-reasoned-history');
  const ageField={id:randomUUID(),version:1,name:'Synthetic date of birth',description:'Private typed age source for the recovery drill.',type:'date',options:[],scope:'site',placement:'both',editors:['admin']};
  const experienceField={...ageField,id:randomUUID(),name:'Synthetic experience',description:'Versioned experience identities.',type:'choice',options:[{id:'novice',label:'Novice'},{id:'experienced',label:'Experienced'}]};
  for(const field of [ageField,experienceField])await api(source,'/classification/fields',{field});
  await api(source,'/classification/fields',{field:{...ageField,description:'This attempt must not rewrite the original field version.'}},409);
  await api(source,'/classification/profile',{personId:digitalEntry.archerId,fieldId:ageField.id,fieldVersion:1,value:'2012-03-15',expectedVersion:0});
  const {value:initialExperience}=await api(source,'/classification/profile',{personId:digitalEntry.archerId,fieldId:experienceField.id,fieldVersion:1,value:'novice',expectedVersion:0});
  const template={id:randomUUID(),version:1,name:'Synthetic nested Club divisions',referenceDate:'2026-11-21',bindings:[
    {id:'age',label:'Age on reference date',fieldId:ageField.id,fieldVersion:1,source:{fieldId:ageField.id,fieldVersion:1}},
    {id:'experience',label:'Experience',fieldId:experienceField.id,fieldVersion:1,source:{fieldId:experienceField.id,fieldVersion:1}},
  ],nodes:[
    {id:'bow',parentId:null,label:digitalEntry.bow,order:0,conditions:[{bindingId:'$bow',op:'eq',value:digitalEntry.bow}]},
    {id:'junior',parentId:'bow',label:'Junior',order:0,conditions:[{bindingId:'age',op:'age-lte',value:17}]},
    {id:'novice',parentId:'junior',label:'Novice',order:0,conditions:[{bindingId:'experience',op:'eq',value:'novice'}]},
    {id:'experienced',parentId:'junior',label:'Experienced',order:1,conditions:[{bindingId:'experience',op:'eq',value:'experienced'}]},
    {id:'adult',parentId:'bow',label:'Adult',order:1,conditions:[{bindingId:'age',op:'age-gte',value:18}]},
  ]};
  await api(source,'/classification/schemes',{scheme:template});
  const eventScheme={...template,id:randomUUID(),eventId:event.id,name:'Synthetic event division snapshot',sourceTemplate:{id:template.id,version:1}};
  await api(source,'/classification/schemes',{scheme:eventScheme});
  const {round:classifiedRound}=await api(source,'/rounds',{id:randomUUID(),eventId:event.id,name:'Classified recovery round',presetId:shortPreset.id,presetVersion:shortPreset.version,recordPolicy:'single'});
  const beforePolicy=await api(source,'/bootstrap');
  await api(source,'/classification/round-policy',{eventId:event.id,roundId:classifiedRound.id,scheme:{id:eventScheme.id,version:1},expectedRevision:beforePolicy.revision});
  const {item:classifiedGrant}=await api(source,'/admin/grants',{item:{...grants[0],id:randomUUID(),roundId:classifiedRound.id}});
  const classificationPrepared=await api(source,'/bootstrap'),classifiedVisit=classificationPrepared.laneVisits.find(visit=>visit.entryId===digitalEntry.id&&visit.roundId===classifiedRound.id);assert.ok(classifiedVisit);
  const classifiedOperation=operation(classifiedGrant,digitalEntry,['8','10'],{roundId:classifiedRound.id,policyDeclarationId:classifiedGrant.policyDeclarationId,laneVisitId:classifiedVisit.id});
  assert.equal((await api(source,'/operations',{operations:[classifiedOperation]})).receipts[0].status,'received');
  const publicClassificationPath='/public/'+event.publicToken+'?audience=spectator&round='+classifiedRound.id;
  const unresolvedPublic=await api(source,publicClassificationPath),unresolvedRow=unresolvedPublic.rows.find(row=>row.archerNumber===digitalEntry.archerNumber&&row.bow===digitalEntry.bow);
  assert.equal(unresolvedRow.total,18);assert.equal(unresolvedRow.rank,null);assert.equal(unresolvedRow.classificationStatus,'unknown','Configured-but-unclassified scores cannot inherit legacy division labels');
  async function classify(values,reason){
    const input={eventId:event.id,roundId:classifiedRound.id,entryId:digitalEntry.id,values},preview=await api(source,'/classification/preview',input);
    assert.equal(preview.candidate.status,'eligible');
    const command={...input,id:randomUUID(),expectedRevision:preview.revision,expectedPreviousId:preview.previousId,previewHash:preview.previewHash,reason},saved=await api(source,'/classification/assign',command);
    assert.deepEqual(await api(source,'/classification/assign',command),saved,'Classification retries return the original immutable assignment');
    return saved.assignment;
  }
  const initialClassification=await classify({},'Synthetic initial classification captures the private profile values.');
  assert.equal(initialClassification.divisionId,'novice');assert.deepEqual(initialClassification.path,[digitalEntry.bow,'Junior','Novice']);
  assert.ok(initialClassification.values.every(value=>value.source==='profile'&&value.sourceValueId&&value.sourceValueVersion===1));
  const initialPublic=await api(source,publicClassificationPath),initialPublicRow=initialPublic.rows.find(row=>row.archerNumber===digitalEntry.archerNumber&&row.bow===digitalEntry.bow);
  assert.equal(initialPublicRow.total,18);assert.equal(initialPublicRow.rank,1);assert.equal(initialPublicRow.classificationStatus,'eligible');
  const originalCapture=await api(source,'/bootstrap');
  await api(source,'/classification/profile',{personId:digitalEntry.archerId,fieldId:experienceField.id,fieldVersion:1,value:'experienced',expectedVersion:initialExperience._version});
  await api(source,'/classification/fields',{field:{...experienceField,version:2,name:'Synthetic revised experience labels',options:[{id:'novice',label:'Beginning'},{id:'experienced',label:'Established'}]}});
  const afterProfile=await api(source,publicClassificationPath);
  assert.equal(afterProfile.rows.find(row=>row.archerNumber===digitalEntry.archerNumber&&row.bow===digitalEntry.bow).divisionKey,initialPublicRow.divisionKey,'Later profile and field definition edits do not reinterpret the captured division');
  const correctedClassification=await classify({experience:'experienced'},'Synthetic official review records an explicit entry value and preserves the first classification.');
  assert.equal(correctedClassification.previousId,initialClassification.id);assert.equal(correctedClassification.sequence,2);assert.equal(correctedClassification.divisionId,'experienced');
  assert.deepEqual(correctedClassification.path,[digitalEntry.bow,'Junior','Experienced']);
  assert.equal(correctedClassification.values.find(value=>value.bindingId==='experience').source,'entry');
  const correctedPublic=await api(source,publicClassificationPath),correctedPublicRow=correctedPublic.rows.find(row=>row.archerNumber===digitalEntry.archerNumber&&row.bow===digitalEntry.bow);
  assert.equal(correctedPublicRow.total,18);assert.equal(correctedPublicRow.rank,1);assert.notEqual(correctedPublicRow.divisionKey,initialPublicRow.divisionKey);
  assert.equal(JSON.stringify(correctedPublic).includes('2012-03-15'),false,'Anonymous results cannot expose private captured age values');
  const afterClassification=await api(source,'/bootstrap');
  assert.deepEqual(byId(afterClassification.scores),byId(originalCapture.scores),'Classification review never rewrites original score records');
  assert.deepEqual(byId(afterClassification.laneVisits),byId(originalCapture.laneVisits),'Classification review never rewrites original shooting visits');
  assert.equal(afterClassification.classificationAssignments.find(item=>item.id===initialClassification.id).values.find(value=>value.bindingId==='experience').value,'novice');
  await api(source,'/admin/grants',{item:{...classifiedGrant,revoked:true}});
  await step('source-coaching-history-and-defined-goals');
  const declaredInput={id:randomUUID(),eventId:event.id,roundId:classifiedRound.id,environment:'practice',occurredOn:'2026-11-21',reason:'Synthetic explicit practice classification.',expectedPreviousId:null,expectedRevision:(await api(source,'/bootstrap')).revision};
  const {declaration:initialActivity}=await api(source,'/coaching/activity',declaredInput);
  assert.deepEqual((await api(source,'/coaching/activity',declaredInput)).declaration,initialActivity);
  const noteInput={id:randomUUID(),commandId:randomUUID(),expectedVersion:0,eventId:event.id,roundId:classifiedRound.id,entryId:digitalEntry.id,end:1,kind:'reflection',text:'PRIVATE synthetic original coaching observation.'};
  const {note:firstCoachingNote}=await api(source,'/notes',noteInput);
  const noteEdit={...noteInput,commandId:randomUUID(),expectedVersion:firstCoachingNote._version,text:'PRIVATE synthetic amended coaching observation.',reason:'Synthetic clarification preserves the original reflection and captured score context.'};
  const {note:coachingNote}=await api(source,'/notes',noteEdit);
  assert.deepEqual((await api(source,'/notes',noteEdit)).note,coachingNote);
  assert.equal(coachingNote.history.length,2);assert.equal(coachingNote.history[0].text,noteInput.text);
  assert.ok(coachingNote.history.every(revision=>revision.context.total===18&&revision.context.activityDeclarationId===initialActivity.id));
  const scoreGoalInput={id:randomUUID(),commandId:randomUUID(),expectedVersion:0,archerId:digitalEntry.archerId,type:'score',target:18,startsOn:'2026-11-01',due:'2026-12-01',text:'PRIVATE synthetic comparable score goal.',criteria:{presetId:shortPreset.id,presetVersion:shortPreset.version,bow:classifiedVisit.setup.bow,distance:classifiedVisit.distance,unit:classifiedVisit.unit,face:classifiedVisit.face,environments:['practice'],doubleOnly:false}};
  const {goal:scoreGoal}=await api(source,'/goals',scoreGoalInput);
  assert.deepEqual((await api(source,'/goals',scoreGoalInput)).goal,scoreGoal);
  const processGoalInput={id:randomUUID(),commandId:randomUUID(),expectedVersion:0,archerId:digitalEntry.archerId,type:'process',target:3,startsOn:'2026-11-01',due:'2026-12-01',text:'PRIVATE synthetic process goal.',activitySource:'declared',unit:'sessions'};
  const {goal:initialProcessGoal}=await api(source,'/goals',processGoalInput);
  async function declareEvidence(input){const command={...input,expectedRevision:(await api(source,'/bootstrap')).revision},result=await api(source,'/coaching/evidence',command);assert.deepEqual(await api(source,'/coaching/evidence',command),result,'Evidence retries retain the original immutable record');return result.evidence;}
  const evidenceInput={id:randomUUID(),goalId:initialProcessGoal.id,goalVersion:1,quantity:2,unit:'sessions',occurredOn:'2026-11-21',text:'PRIVATE synthetic declared process evidence.',status:'confirmed',reason:'Synthetic initial process evidence.'};
  const originalGoalEvidence=await declareEvidence(evidenceInput);
  const {goal:processGoal}=await api(source,'/goals',{...processGoalInput,commandId:randomUUID(),expectedVersion:initialProcessGoal._version,text:'PRIVATE synthetic clarified process goal.',reason:'Synthetic clarification keeps the original unit and evidence history.'});
  const amendedGoalEvidence=await declareEvidence({...evidenceInput,id:randomUUID(),rootId:originalGoalEvidence.id,previousId:originalGoalEvidence.id,goalVersion:processGoal.revision,quantity:4,reason:'Synthetic correction of the declared session count.'});
  const retractedGoalEvidence=await declareEvidence({...evidenceInput,id:randomUUID(),rootId:originalGoalEvidence.id,previousId:amendedGoalEvidence.id,goalVersion:processGoal.revision,quantity:4,status:'retracted',reason:'Synthetic retraction of duplicate declared practice.'});
  const retainedGoalEvidence=await declareEvidence({...evidenceInput,id:randomUUID(),goalVersion:processGoal.revision,quantity:3,reason:'Synthetic distinct confirmed practice remains eligible.'});
  const {declaration:correctedActivity}=await api(source,'/coaching/activity',{...declaredInput,id:randomUUID(),occurredOn:'2026-11-22',reason:'Synthetic correction of the practice date preserves its original declaration.',expectedPreviousId:initialActivity.id,expectedRevision:(await api(source,'/bootstrap')).revision});
  assert.equal(correctedActivity.sequence,2);assert.equal(correctedActivity.previousId,initialActivity.id);
  await step('source-effective-team-membership-and-private-comparison');
  for(const [index,occurredOn] of ['2026-11-24','2026-11-26'].entries()){
    const command={id:randomUUID(),eventId:event.id,roundId:roundIds[index],environment:'competition',occurredOn,reason:'Synthetic explicit comparison activity.',expectedPreviousId:null,expectedRevision:(await api(source,'/bootstrap')).revision};
    assert.deepEqual(await api(source,'/coaching/activity',command),await api(source,'/coaching/activity',command),'Comparison activity retries preserve one immutable declaration');
  }
  const cohortInput={id:randomUUID(),commandId:randomUUID(),expectedVersion:0,name:'PRIVATE synthetic original team',archerIds:[digitalEntry.archerId],coachIds:[]};
  const {cohort:initialCohort}=await api(source,'/coaching/cohorts',cohortInput);
  assert.deepEqual((await api(source,'/coaching/cohorts',cohortInput)).cohort,initialCohort);
  const memberships=[];
  for(const [index,effectiveOn] of ['2026-11-20','2026-11-23','2026-11-25'].entries()){
    const command={id:randomUUID(),cohortId:initialCohort.id,archerId:digitalEntry.archerId,effectiveOn,member:index!==1,reason:['Synthetic original membership.','Synthetic departure.','Synthetic rejoining.'][index],expectedPreviousId:memberships.at(-1)?.id??null,expectedRevision:(await api(source,'/bootstrap')).revision};
    const result=await api(source,'/coaching/membership',command);assert.deepEqual(await api(source,'/coaching/membership',command),result,'Membership retry preserves the original declaration');memberships.push(result.membership);
  }
  const {cohort}=await api(source,'/coaching/cohorts',{...cohortInput,commandId:randomUUID(),expectedVersion:initialCohort._version,name:'PRIVATE synthetic revised team',archerIds:[digitalEntry.archerId,paperEntry.archerId],reason:'Synthetic current roster addition without invented historical membership.'});
  assert.equal(cohort.history.length,2);assert.deepEqual(cohort.history[0].definition.archerIds,[digitalEntry.archerId]);
  const comparisonDefinition={population:{kind:'cohort',cohortId:cohort.id},from:'2026-11-20',to:'2026-11-27',setup:{presetId:shortPreset.id,presetVersion:shortPreset.version,bow:classifiedVisit.setup.bow,distance:classifiedVisit.distance,unit:classifiedVisit.unit,face:classifiedVisit.face},metrics:{algorithmVersion:'1',earlierPosition:1,laterPosition:2,openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true,precision:2},includeProvisional:false,doubleOnly:false,selection:{kind:'matching'},display:{tab:'archers',sort:'date-asc',columns:['total','positions','coverage']}};
  const viewInput={id:randomUUID(),commandId:randomUUID(),expectedVersion:0,name:'PRIVATE synthetic original comparison',definition:comparisonDefinition};
  const {view:initialView}=await api(source,'/coaching/views',viewInput);
  assert.deepEqual((await api(source,'/coaching/views',viewInput)).view,initialView);
  const {openingEnds,closingEnds,algorithmVersion,...metricOptions}=comparisonDefinition.metrics;
  const explicitMetrics={...metricOptions,algorithmVersion:'2',ranges:{firstHalf:null,secondHalf:null,opening:{from:1,to:1},closing:{from:1,to:1}},halfComparison:'mean-end'};
  const viewEdit={...viewInput,commandId:randomUUID(),expectedVersion:initialView._version,name:'PRIVATE synthetic revised comparison',definition:{...comparisonDefinition,metrics:explicitMetrics,selection:{kind:'explicit',rounds:[...roundIds,classifiedRound.id].map(roundId=>({eventId:event.id,roundId,entryId:digitalEntry.id}))},display:{...comparisonDefinition.display,tab:'rounds',sort:'date-desc'}},reason:'Synthetic explicit ranges and round selection retain the original v1 comparison definition.'};
  const {view:comparisonView}=await api(source,'/coaching/views',viewEdit);
  assert.deepEqual((await api(source,'/coaching/views',viewEdit)).view,comparisonView);assert.equal(comparisonView.history.length,2);
  assert.deepEqual(comparisonView.history[0],initialView.history[0]);assert.deepEqual(comparisonView.history.map(row=>row.definition.metrics.algorithmVersion),['1','2']);
  const sourceComparison=(await api(source,'/coaching/comparison?viewId='+comparisonView.id)).comparison;
  assert.equal(sourceComparison.status,'ready');assert.deepEqual(sourceComparison.included.map(row=>row.roundId),[roundIds[1],classifiedRound.id]);
  assert.deepEqual(sourceComparison.included.map(row=>row.membershipId),[memberships[2].id,memberships[0].id]);
  assert.equal(sourceComparison.comparison.practice.meanScore,18);assert.equal(sourceComparison.comparison.competition.meanScore,18);
  for(const row of sourceComparison.included){
    assert.equal(row.analysis.metricVersion,'2');assert.equal(row.analysis.halves.first,null);assert.equal(row.analysis.halves.second,null);assert.equal(row.analysis.halves.difference,null,'One end never becomes two invented halves');
    for(const range of [row.analysis.opening,row.analysis.closing])assert.deepEqual({from:range.from,to:range.to,total:range.total,mean:range.mean,complete:range.complete},{from:1,to:1,total:18,mean:18,complete:true});
    assert.equal(row.analysis.pairedPosition.difference,2,'Two ordered arrows 8 and 10 differ by two points');
  }
  assert.ok(sourceComparison.excluded.some(row=>row.roundId===roundIds[0]&&row.reason==='The archer was not a declared cohort member on this activity date.'));
  assert.ok(sourceComparison.roster.some(row=>row.archerId===paperEntry.archerId&&row.membership==='unknown'),'Adding a current roster member must not fabricate past membership');
  assert.equal(membershipAt(memberships,{cohortId:cohort.id,archerId:digitalEntry.archerId},'2026-11-22').membership.id,memberships[0].id,'Later departure/rejoining preserves earlier practice affiliation');
  const sourceProgress={score:(await api(source,'/coaching/progress?goalId='+scoreGoal.id)).progress,process:(await api(source,'/coaching/progress?goalId='+processGoal.id)).progress};
  assert.equal(sourceProgress.score.status,'achieved');assert.equal(sourceProgress.score.value,18);assert.equal(sourceProgress.score.qualifying,1);
  assert.equal(sourceProgress.process.status,'achieved');assert.equal(sourceProgress.process.value,3);assert.equal(sourceProgress.process.qualifying,1);
  assert.equal(sourceProgress.process.included[0].id,retainedGoalEvidence.id);assert.ok(sourceProgress.process.excluded.some(item=>item.id===originalGoalEvidence.id&&item.reason.includes('retracted')));
  // Finish the active keeper role before exercising administrator access to a mixed original.
  // Marking its second page excluded never authorizes a scoped keeper to download the full batch.
  const completedCapture=await api(source,'/bootstrap');
  for(const grant of completedCapture.grants.filter(grant=>grants.some(original=>original.id===grant.id)))await api(source,'/admin/grants',{item:{...grant,revoked:true}});
  const scored=await api(source,'/bootstrap');assert.equal(scored.scores.length,6);
  assert.equal(scored.rounds.filter(round=>round.eventId===event.id).length,4);
  assert.deepEqual(byId(scored.scores),byId(afterClassification.scores),'Coaching history and declared goals never alter original scores');
  assert.deepEqual(byId(scored.laneVisits),byId(afterClassification.laneVisits),'Coaching history and declared goals never alter captured visits');
  const exportRound=scored.rounds.find(round=>round.id===classifiedRound.id),exportEvent=scored.events.find(item=>item.id===event.id);
  // This is the same event/round/preset/standings projection downloaded by ResultsView.
  const ordinarySnapshot={event:exportEvent,round:exportRound,preset:shortPreset,standings:standings(scored.entries.filter(entry=>entry.eventId===event.id),scored.scores,shortPreset,'single',classifiedRound.id,scored.laneVisits,{round:exportRound,assignments:scored.classificationAssignments,schemes:scored.classificationSchemes})};
  const ordinaryEncoded=JSON.stringify(ordinarySnapshot),publicEncoded=JSON.stringify(await api(source,publicClassificationPath));
  for(const privateText of [noteInput.text,noteEdit.text,scoreGoalInput.text,processGoalInput.text,processGoal.text,evidenceInput.text,cohortInput.name,cohort.name,viewInput.name,comparisonView.name]){assert.equal(ordinaryEncoded.includes(privateText),false,'Ordinary result downloads exclude private coaching text and evidence');assert.equal(publicEncoded.includes(privateText),false,'Anonymous results exclude private coaching text and evidence');}
  for(const key of ['notes','goals','goalEvidence','activityDeclarations','cohorts','cohortMemberships','comparisonViews'])assert.equal(Object.hasOwn(ordinarySnapshot,key),false);
  await writeFile(join(run,'ordinary-result-snapshot.json'),JSON.stringify(ordinarySnapshot,null,2)+'\n');
  const sourcePaper=scored.scores.find(score=>score.entryId===paperEntry.id);
  assert.equal(sourcePaper.keeperId,paperKeeper.id);assert.equal(sourcePaper.actorId,source.user.id);assert.notEqual(sourcePaper.keeperId,sourcePaper.actorId);
  assert.deepEqual(await originalBytes(source,evidence.id),original);
  const bundle=await api(source,'/export');assertBundleChecksum(bundle);
  await writeFile(join(run,'source-export.json'),JSON.stringify(bundle,null,2)+'\n');
  assert.equal(bundle.operations.length,9);assert.ok(bundle.audit.length>=4);assert.ok(bundle.journal.length>bundle.operations.length);
  assert.deepEqual(bundle.collections.classificationAssignments.find(item=>item.id===initialClassification.id),initialClassification);
  assert.deepEqual(bundle.collections.classificationAssignments.find(item=>item.id===correctedClassification.id),correctedClassification);
  assert.equal(bundle.collections.fieldDefinitions.length,3);assert.equal(bundle.collections.classificationSchemes.length,2);assert.equal(bundle.collections.profileFieldValues.length,2);
  assert.equal(bundle.journal.filter(row=>row.collection==='profileFieldValues').length,3);
  assert.equal(bundle.collections.notes.length,3);assert.equal(bundle.collections.goals.length,2);assert.equal(bundle.collections.activityDeclarations.length,4);assert.equal(bundle.collections.goalEvidence.length,4);
  assert.equal(bundle.collections.cohorts.length,1);assert.equal(bundle.collections.cohortMemberships.length,3);assert.equal(bundle.collections.comparisonViews.length,1);
  assert.equal(bundle.journal.filter(row=>row.collection==='cohorts').length,2);assert.equal(bundle.journal.filter(row=>row.collection==='comparisonViews').length,2);
  assert.equal(bundle.journal.filter(row=>row.collection==='notes').length,4);assert.equal(bundle.journal.filter(row=>row.collection==='goals').length,3);
  assert.equal(bundle.collections.goalEvidence.find(item=>item.id===retractedGoalEvidence.id).status,'retracted');
  assert.equal(bundle.collections.notes.find(item=>item.id===coachingNote.id).history[0].context.activityDeclarationId,initialActivity.id,'An activity amendment cannot reinterpret an earlier note context');
  const serialized=JSON.stringify(bundle);
  for(const side of sides)assert.equal(serialized.includes(side.credentials.password),false,'Synthetic plaintext passwords must not enter domain exports');
  const sourceCookies=await source.client.storageState();
  for(const cookie of sourceCookies.cookies)if(cookie.value)assert.equal(serialized.includes(cookie.value),false,'Source session cookies must not enter domain exports');
  for(const table of ['user','account','session','verification','twoFactor','members','invites'])assert.equal(Object.hasOwn(bundle.collections,table),false,'Authentication tables are not domain collections');
  report.checks.sourceScoring={commands:9,currentScores:6,movements:1,contextCorrections:1,rounds:4,policyRulings:2,journalRows:bundle.journal.length,auditRows:bundle.audit.length,evidenceFiles:bundle.evidenceFiles.length,evidenceBytes:original.length};
  report.checks.classification={typedFieldVersions:3,profileValues:2,profileHistoryRevisions:3,nestedSchemes:2,immutableAssignments:2,reasonedCorrections:1,rankedScore:18,configuredUnknownUnranked:true,laterProfileAndDefinitionChangesPreserveClassification:true,originalScoresAndVisitsUnchanged:true,privateValuesExcludedFromPublicResults:true};
  report.checks.coaching={notes:3,noteJournalRevisions:4,definedGoals:2,goalJournalRevisions:3,activityDeclarations:4,goalEvidenceRecords:4,evidenceAmendments:1,evidenceRetractions:1,scoreGoalValue:18,processGoalValue:3,originalNoteTextAndScoreContextPreserved:true,originalScoresAndVisitsUnchanged:true,ordinaryResultAndPublicExportsExcludePrivateCoaching:true};
  report.checks.cohorts={teams:1,scopeRevisions:2,membershipDeclarations:3,privateViews:1,viewDefinitionRevisions:2,metricVersions:['1','2'],explicitRangeTotal:18,explicitRangeMean:18,oneEndHalfComparisonUnavailable:true,pairedPositionDifference:2,includedPracticeRounds:1,includedCompetitionRounds:1,excludedNonmemberRound:1,practiceMean:18,competitionMean:18,unknownHistoricalMemberShown:true,joinLeaveRejoinPreservesEarlierAffiliation:true,ordinaryResultAndPublicExportsExcludePrivateComparisons:true};
  await step('reject-in-place-source-restore');
  await api(source,'/restore',{bundle},409);
  assert.deepEqual(sameBundleState(await api(source,'/export')),sameBundleState(bundle),'Rejected in-place restore must preserve source domain state');
  await step('restore-into-clean-target');
  const restored=await api(target,'/restore',{bundle});assert.equal(restored.ok,true);
  const targetBoot=await api(target,'/bootstrap');
  assert.equal(targetBoot.user.id,target.user.id);assert.equal(targetBoot.siteId,targetBefore.siteId);assert.equal(targetBoot.generation,targetBefore.generation+1);
  assert.deepEqual(byId(targetBoot.scores),byId(scored.scores),'Latest scores, stable mark IDs, receipts and keeper/actor provenance survive restore');
  assert.deepEqual(await originalBytes(target,evidence.id),original,'Restored original R2 bytes must match exactly');
  assert.ok(targetBoot.grants.length>0);assert.ok(targetBoot.grants.every(grant=>grant.revoked));
  assert.ok(targetBoot.events.every(item=>!item.participantLive&&!item.spectatorLive&&!item.venueLive));
  const targetEvent=targetBoot.events.find(item=>item.id===event.id);assert.ok(targetEvent);
  for(const field of ['publicToken','venueToken']){assert.equal(typeof event[field],'string');assert.ok(event[field]);assert.equal(typeof targetEvent[field],'string');assert.ok(targetEvent[field]);assert.notEqual(targetEvent[field],event[field],'Each audience capability rotates on restore');}
  assert.equal(new Set([event.publicToken,event.venueToken,targetEvent.publicToken,targetEvent.venueToken]).size,4,'Audience capabilities are independent before and after recovery');
  for(const field of ['spectatorSharing','venueSharing','participantPublished','spectatorPublished','venuePublished']){assert.equal(event.audience[field],true,'The source exercises an enabled audience control');assert.equal(targetEvent.audience[field],false,'Recovery disables every sharing and publication control');}
  for(const field of ['pageSize','dwellSeconds','reducedMotion'])assert.equal(targetEvent.audience[field],event.audience[field],'Audience display preferences survive recovery');
  assert.deepEqual({pageSize:targetEvent.audience.pageSize,dwellSeconds:targetEvent.audience.dwellSeconds,reducedMotion:targetEvent.audience.reducedMotion},{pageSize:4,dwellSeconds:15,reducedMotion:true});
  const anonymous=await client(target.origin);
  for(const token of [event.publicToken,event.venueToken,targetEvent.publicToken,targetEvent.venueToken])for(const audience of ['spectator','venue'])assert.equal((await anonymous.get('/api/public/'+token+'?audience='+audience)).status(),404,'Every old and rotated audience capability remains disabled, including cross-audience use');
  assert.equal((await anonymous.get('/api/evidence/'+evidence.id+'/file')).status(),401,'Original evidence remains private');
  await step('verify-owner-auth-and-history');
  assert.equal((await api(target,'/session')).user.id,target.user.id,'Original destination session remains valid');
  const ownerLogin={...target,client:await client(target.origin),user:undefined};
  assert.equal((await api(ownerLogin,'/login',target.credentials)).user.id,target.user.id,'Original destination password remains valid');
  const foreign={...target,client:await client(target.origin),user:undefined};
  await api(foreign,'/login',source.credentials,401);
  await api(foreign,'/login',{...target.credentials,password:source.credentials.password},401);
  const copiedSession={...target,client:await client(target.origin,sourceCookies),user:undefined};
  assert.equal((await api(copiedSession,'/session')).user,null,'Source session cookie grants no destination authority');
  const users=await api(target,'/admin/users');assert.deepEqual(users.users.map(user=>user.id),[target.user.id]);
  const reexport=await api(target,'/export');assertBundleChecksum(reexport);
  await writeFile(join(run,'target-reexport.json'),JSON.stringify(reexport,null,2)+'\n');
  for(const collection of ['fieldDefinitions','profileFieldValues','classificationSchemes','classificationAssignments','people','presets','rounds','entries','groups','lanes','laneVisits','movements','arrivals','rosterImports','scores','notes','goals','activityDeclarations','goalEvidence','cohorts','cohortMemberships','comparisonViews','publications'])assert.deepEqual(byId(reexport.collections[collection]??[]),byId(bundle.collections[collection]??[]),collection+' projection survives');
  const historicalCoaching=bundle=>bundle.journal.filter(row=>['notes','goals','activityDeclarations','goalEvidence'].includes(row.collection)).map(row=>[row.collection,row.entity_id,row.version,row.body]);
  assert.deepEqual(historicalCoaching(reexport),historicalCoaching(bundle),'Every private coaching observation, definition and declaration revision survives exactly');
  const historicalProgress=progress=>{const {sourceRevision,...value}=progress;return value;};
  for(const [name,goal] of [['score',scoreGoal],['process',processGoal]])assert.deepEqual(historicalProgress((await api(target,'/coaching/progress?goalId='+goal.id)).progress),historicalProgress(sourceProgress[name]),'Restored '+name+' goal evaluation and provenance remain equal');
  report.checks.coaching.exactPrivateHistoryAndCapturedContexts=true;report.checks.coaching.restoredGoalEvaluationEqual=true;
  const historicalComparisons=bundle=>bundle.journal.filter(row=>['cohorts','cohortMemberships','comparisonViews'].includes(row.collection)).map(row=>[row.collection,row.entity_id,row.version,row.body]);
  assert.deepEqual(historicalComparisons(reexport),historicalComparisons(bundle),'Every team scope, membership declaration and private comparison revision survives exactly');
  assert.deepEqual(targetBoot.comparisonViews,[],'Destination ownership does not transfer a source author private comparison');
  await api(target,'/coaching/comparison?viewId='+comparisonView.id,undefined,404);
  // Use the restored definition only as computation input, with the target owner's explicit current access.
  const targetComparison=evaluateComparisonView(comparisonView.definition,targetBoot,{archerIds:targetBoot.people.map(person=>person.id),cohortIds:targetBoot.cohorts.map(cohort=>cohort.id)});
  assert.deepEqual(historicalProgress(targetComparison),historicalProgress(sourceComparison),'Restored comparison values, affiliation, exclusions and captured source references remain equal');
  assert.equal(evaluateComparisonView(comparisonView.definition,targetBoot,{archerIds:[],cohortIds:[]}).status,'invalid','A restored definition cannot create coaching authority');
  report.checks.cohorts.exactDefinitionAndMembershipHistory=true;report.checks.cohorts.restoredComparisonEvaluationEqual=true;report.checks.cohorts.sourceAuthorViewRemainsPrivate=true;report.checks.cohorts.currentAccessRequired=true;
  assert.deepEqual(reexport.journal.filter(row=>row.collection==='profileFieldValues').map(row=>[row.entity_id,row.version,row.body]),bundle.journal.filter(row=>row.collection==='profileFieldValues').map(row=>[row.entity_id,row.version,row.body]),'Every private profile value revision survives recovery exactly');
  const restoredClassification=await api(target,'/classification/preview',{eventId:event.id,roundId:classifiedRound.id,entryId:digitalEntry.id,values:{experience:'experienced'}});
  assert.deepEqual(restoredClassification.impact.before,correctedClassification.impact.after,'Restored rule versions and captured classification produce the same numeric rankings');
  assert.equal(restoredClassification.impact.before.find(row=>row.entryId===digitalEntry.id).total,18);
  assert.equal(restoredClassification.impact.before.find(row=>row.entryId===digitalEntry.id).rank,1);
  report.checks.classification.restoredNumericRankingEqual=true;report.checks.classification.exactDefinitionAssignmentAndPrivateValueHistory=true;
  assert.equal(reexport.collections.arrivals.length,1);
  assert.equal(reexport.collections.rosterImports.length,1);
  assert.ok(reexport.collections.people.some(person=>person.source===rosterInput.source&&person.externalId==='00007'));
  assert.ok(bundle.collections.identities.every(identity=>reexport.collections.identities.some(item=>JSON.stringify(item)===JSON.stringify(identity))),'Source historical identities survive without membership');
  assert.ok(reexport.collections.identities.some(identity=>identity.id===target.user.id),'Destination owner remains a current identity');
  const restoreMarker=reexport.journal.find(row=>row.collection==='_commits'&&JSON.parse(row.body).kind==='site-restored');assert.ok(restoreMarker);
  const provenance=JSON.parse(restoreMarker.body),marker=restoreMarker.mutation_id;
  assert.deepEqual({site:provenance.sourceSiteId,generation:provenance.sourceGeneration,revision:provenance.sourceRevision,checksum:provenance.checksum,actor:provenance.actorId},{site:bundle.siteId,generation:bundle.generation,revision:bundle.revision,checksum:bundle.checksum,actor:target.user.id});
  assert.deepEqual(provenance.sourceSequenceMap,bundle.journal.map(row=>[row.seq,marker+':'+row.mutation_id]));
  for(const row of bundle.journal){const {seq,mutation_id,...fields}=row;assert.ok(reexport.journal.some(candidate=>candidate.mutation_id===marker+':'+mutation_id&&Object.entries(fields).every(([key,value])=>candidate[key]===value)),'Every immutable source journal record must remain attributable');}
  for(const row of bundle.audit){const candidate=reexport.audit.find(item=>item.id===marker+':'+row.id);assert.deepEqual(candidate,{...row,id:marker+':'+row.id,mutation_id:row.mutation_id?marker+':'+row.mutation_id:marker},'Audit values and original actor stay intact');}
  for(const row of bundle.operations)assert.deepEqual(reexport.operations.find(item=>item.id===row.id),{...row,mutation_id:row.mutation_id?marker+':'+row.mutation_id:marker},'Original command payload, hash, receipt and actor stay intact');
  assert.deepEqual(reexport.evidenceFiles,bundle.evidenceFiles,'Re-export retains original evidence bytes and hashes');
  const restoredEvidence=reexport.collections.evidence.find(item=>item.id===evidence.id),originalEvidence=bundle.collections.evidence.find(item=>item.id===evidence.id);
  assert.notEqual(restoredEvidence.objectKey,originalEvidence.objectKey);assert.ok(restoredEvidence.objectKey.startsWith(targetBefore.siteId+'/'));
  assert.deepEqual({...restoredEvidence,objectKey:originalEvidence.objectKey},originalEvidence,'Evidence provenance, page review and retention metadata survive relocation');
  await step('reject-populated-target-and-recheck-source');
  await api(target,'/restore',{bundle},409);
  assert.deepEqual(sameBundleState(await api(target,'/export')),sameBundleState(reexport),'Rejected populated restore must preserve destination domain state');
  assert.deepEqual(sameBundleState(await api(source,'/export')),sameBundleState(bundle),'Source domain state must remain unchanged by destination restore');
  assert.deepEqual(await originalBytes(source,evidence.id),original);
  assert.equal((await api(source,'/session')).user.id,source.user.id);
  report.checks.restore={freshTarget:true,sourceDomainUnchanged:true,originalEvidenceBytesEqual:true,historyAndMutationProvenanceRetained:true,destinationOwnerPasswordAndSessionRetained:true,sourceCredentialsAndSessionsRejected:true,sourceIdentitiesHistoricalOnly:true,grantsRevoked:true,audiencesDisabledAndRotated:true,audienceCapabilitiesRotated:2,oldAndRotatedAudienceCapabilityDenials:8,audienceSharingAndPublicationControlsDisabled:5,audienceDisplayPreferencesPreserved:{pageSize:4,dwellSeconds:15,reducedMotion:true},reexportChecksumsValid:true,inPlaceAndPopulatedTargetsRejected:true};
  await step('inspect-destination-auth-counts');
  // Counts only: never read or print password hashes, tokens, sessions or secrets.
  const query='SELECT (SELECT COUNT(*) FROM "user") AS users,(SELECT COUNT(*) FROM account) AS accounts,(SELECT COUNT(*) FROM "user" WHERE id=\''+source.user.id+'\') AS source_users,(SELECT COUNT(*) FROM account WHERE userId=\''+source.user.id+'\') AS source_accounts,(SELECT COUNT(*) FROM "session" WHERE userId=\''+source.user.id+'\') AS source_sessions';
  const authLog='target-auth-counts.json';
  await command(['d1','execute','opennock-local','--config',join(code,'wrangler.jsonc'),'--local','--persist-to',target.persist,'--command',query,'--json'],authLog);
  const authResults=JSON.parse(await readFile(join(run,authLog),'utf8'));
  const counts=authResults.flatMap(result=>result.results??[])[0];
  assert.deepEqual(counts,{users:1,accounts:1,source_users:0,source_accounts:0,source_sessions:0});report.checks.destinationAuthCounts=counts;
  report.status='passed';report.finishedAt=new Date().toISOString();
  report.limitations=['Local emulation and HTTP API exercise only; no UI, trusted LAN HTTPS, physical device, provider deployment or disaster-recovery service verification.','The fixture stays below the synchronous 25 MB evidence / 10,000 history-row restore caps.','Export intentionally updates last_export_at metadata; source domain projections, revisions, evidence and authority remain unchanged.'];
  await saveReport();console.log('[restore-drill] PASSED — '+relative(root,join(run,'report.json')));
}catch(error){
  report.status='failed';report.finishedAt=new Date().toISOString();report.failure={stage,name:error?.name??'Error',message:String(error?.message??error),stack:String(error?.stack??'').split('\n').slice(0,8).join('\n')};
  await saveReport();console.error('[restore-drill] FAILED at '+stage+'; first failure retained in '+relative(root,run));process.exitCode=1;
}finally{
  await Promise.all(contexts.map(context=>context.dispose().catch(()=>{})));
  await stopChildren();
}
