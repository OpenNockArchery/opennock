import {expect,request,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {PDFDocument} from 'pdf-lib';
import {test} from '../empty-workspace';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from '../mobile/owner-fixture';
import {audienceUrl} from '../../src/client/audience-handout';
import {assignmentAt} from '../../src/domain/assignments';
import {audienceSettings,type AudienceResults,type ResultsAudience} from '../../src/domain/audiences';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Person,Preset,ScoreOperation,User} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID(),audiences=['spectator','venue','participant'] as const;
type VersionedEvent=Event&{_version:number};

test('independently hide and restore pending paper totals without exposing either keeper',async({page,browser,emptyOrigin:origin,isMobile,hasTouch,deviceScaleFactor,userAgent},info)=>{
 await withMobileOwner(origin,async owner=>{
  const headers={Origin:origin};
  const press=(control:Locator)=>hasTouch?control.tap():control.click();
  page.setDefaultTimeout(15000);
  const digital=await request.newContext({baseURL:origin}),paper=await request.newContext({baseURL:origin});
  const anonymous=await browser.newContext({baseURL:origin,viewport:page.viewportSize(),isMobile,hasTouch,deviceScaleFactor,userAgent});
  anonymous.setDefaultTimeout(15000);
  try{
   async function send<T>(client:APIRequestContext,path:string,data?:unknown):Promise<T>{
    let response=data?await client.post(origin+'/api'+path,{headers,data}):await client.get(origin+'/api'+path);
    // Results ask a viewer to come back while they are rebuilt. Wait as the app does.
    for(let tries=0;!data&&tries<5&&response.status()===503&&response.headers()['retry-after'];tries++){
     await new Promise(resolve=>setTimeout(resolve,Number(response.headers()['retry-after'])*1000));response=await client.get(origin+'/api'+path);
    }
    expect(response.status(),'Local audience fixture operation').toBe(200);
    return response.json();
   }
   async function create<T>(collection:string,item:T){
    return (await send<{item:T&{_version:number}}>(owner,'/admin/'+collection,{item})).item;
   }
   async function accept(client:APIRequestContext,name:string,role:'scorer'|'participant'){
    const email=uuid()+'@fixture.test',password=uuid()+'39!',
     {token}=await send<{token:string}>(owner,'/admin/invites',{name,email,roles:[role]});
    const {user}=await send<{user:User}>(client,'/invites/accept',{token,email,name,password});
    return {user,email,password};
   }
   const {user:a}=await accept(digital,'Hidden Digital','scorer'),{user:b}=await accept(paper,'Hidden Scribe','scorer');
   const participant=await accept(page.request,'Guardian User','participant');
   const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor three',recordPolicy:'double',ends:1,openingEnds:1,closingEnds:1,arrowsPerEnd:3});
   let event=await create<Event>('events',{id:uuid(),name:'Indoor Finals',date:'2026-11-07',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
    recordPolicy:'double',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
   async function live(...allowed:ResultsAudience[]){
    const next=await send<{event:VersionedEvent}>(owner,'/events/'+event.id+'/audiences',{
     commandId:uuid(),expectedVersion:event._version,reason:'Audience access test',participantLive:allowed.includes('participant'),
     spectatorLive:allowed.includes('spectator'),venueLive:allowed.includes('venue'),spectatorIdentity:'numbers',venueIdentity:'numbers',
     settings:{...audienceSettings(event),spectatorSharing:true,venueSharing:true,participantPublished:false,spectatorPublished:false,venuePublished:false}
    });
    event=next.event;
   }
   await live(...audiences);
   if(!event.publicToken||!event.venueToken)throw new Error('Expected separate sharing links');
   const links={spectator:audienceUrl(origin,event.publicToken,'spectator'),venue:audienceUrl(origin,event.venueToken,'venue')};
   const archer=await create<Person>('people',{id:uuid(),name:'Avery Field',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[participant.user.id]});
   const keeper=await create<Person>('people',{id:uuid(),name:'Hidden Keeper',bowTypes:[],fields:{},coachIds:[],guardianIds:[]});
   const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:archer.id,name:archer.name,archerNumber:'62',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false});
   const context={eventId:event.id,roundId:event.id},scope={...context,entryId:entry.id,end:1};
   const assignment={...context,entryIds:[entry.id],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false};
   const first=await create<Grant>('grants',{...assignment,id:uuid(),userId:a.id,keeperId:a.id,keeperName:a.name,slot:'A',mode:'digital',actions:['score','correct']});
   const second=await create<Grant>('grants',{...assignment,id:uuid(),userId:b.id,keeperId:keeper.id,keeperName:keeper.name,slot:'B',mode:'paper',actions:['score','correct']});
   const pdf=await PDFDocument.create();
   pdf.addPage([240,160]).drawText('Avery Field    10 9 8    27',{x:10,y:95,size:14});
   const upload=await owner.post('/api/evidence',{headers,multipart:{file:{name:'private-original.pdf',mimeType:'application/pdf',buffer:Buffer.from(await pdf.save())},...context,entryId:entry.id,slot:'B',kind:'scorecard'}});
   expect(upload.status()).toBe(200);
   const {evidence}=await upload.json() as {evidence:{id:string;_version:number}};
   const {evidence:bound}=await send<{evidence:{_version:number}}>(owner,'/evidence/'+evidence.id,{_version:evidence._version,entryId:entry.id,slot:'B',pages:[{page:1,status:'bound',entryId:entry.id}],hold:false,keep:true});
   const boot=await send<Bootstrap>(owner,'/bootstrap'),visit=assignmentAt(boot,scope);
   if(visit.status!=='resolved')throw Error('Missing fixture assignment.');
   const laneVisitId=visit.visit.id;
   async function record(client:APIRequestContext,grant:Grant){
    const op:ScoreOperation={...scope,id:uuid(),siteId:boot.siteId,generation:boot.generation,deviceId:uuid(),grantId:grant.id,policyDeclarationId:grant.policyDeclarationId,
     keeperId:grant.keeperId,slot:grant.slot,baseRevision:0,predecessorId:null,laneVisitId,marks:['10','9','8'].map(symbol=>({id:uuid(),symbol})),orderKnown:false,outOfOrder:false,
     kind:'marks',source:grant.mode!,clientAt:new Date().toISOString(),...(grant.mode==='paper'?{writtenTotal:27,evidenceId:evidence.id,evidencePage:1}:{})};
    const {receipts}=await send<{receipts:{status:string}[]}>(client,'/operations',{operations:[op]});
    expect(receipts[0].status).toBe('received');
   }
   const paths={participant:'/events/'+event.id+'/results',spectator:'/public/'+event.publicToken+'?audience=spectator',venue:'/public/'+event.venueToken+'?audience=venue'};
   async function checkAudience(audience:ResultsAudience,state:'blind'|'pending'|'closed'|'checked'){
    const personal=audience==='participant';
    const data=await send<AudienceResults>(personal?page.request:anonymous.request,paths[audience]);
    expect(data.audience).toBe(audience);
    const body=JSON.stringify(data);
    expect(body).not.toMatch(/hidden|keeper|evidence|checker|paperCheck|visibleCheck|reviewer|actorId|writtenTotal|operationId|comparison|marks|@fixture/i);
    for(const value of [a.id,b.id,archer.id,keeper.id,first.id,second.id,evidence.id,entry.id,participant.user.id])expect(body.includes(value)).toBe(false);
    if(!personal||state==='closed')expect(body).not.toContain(archer.name);
    if(state==='closed'){
     expect(data).toMatchObject({mode:'information',rows:[],lastReceivedAt:null});
     expect(body).not.toContain('provisional');
    }else{
     expect(data.mode).toBe('live');expect(data.rows).toHaveLength(1);
     if(state==='blind'){
      expect(data.rows[0]).toMatchObject({total:null,rank:null,gap:null,completeEnds:0,lastRecordedEnd:null});
      expect(data.rows[0].provisional).toBeUndefined();
      expect(data.lastReceivedAt).toBeNull();
     }else if(state==='checked'){
      expect(data.rows[0]).toMatchObject({total:27,rank:1,completeEnds:1,status:'valid',identity:personal?archer.name:'Archer 62',myEntry:personal});
      expect(data.rows[0].provisional).toBeUndefined();
     }else expect(data.rows[0]).toMatchObject({total:27,rank:1,completeEnds:1,provisional:true,status:'awaiting',identity:personal?archer.name:'Archer 62',myEntry:personal});
    }
   }
   await record(digital,first);
   for(const audience of audiences)await checkAudience(audience,'blind');
   await record(paper,second);
   const publish=()=>owner.post('/api/publish',{headers,data:{eventId:event.id,roundId:context.roundId}});
   expect((await publish()).status(),'A match alone cannot publish the round').toBe(409);
   for(const audience of audiences)await checkAudience(audience,'pending');
   for(const scorer of [digital,paper]){
    expect((await scorer.get('/api'+paths.spectator)).status()).toBe(403);
    expect((await scorer.get('/api'+paths.venue)).status()).toBe(403);
   }
   // Real authenticated keeper cookies must override anonymous validators,
   // including for links that already have a materialized response.
   for(const audience of ['spectator','venue'] as const){
    const link='/api'+paths[audience],warm=await anonymous.request.get(link);
    expect(warm.status()).toBe(200);
    const validator={'If-None-Match':warm.headers().etag,'X-OpenNock-Audience-Access':warm.headers()['x-opennock-audience-access']};
    expect(validator['If-None-Match']).toBeTruthy();
    expect(validator['X-OpenNock-Audience-Access']).toBeTruthy();
    const same=await anonymous.request.get(link,{headers:validator});
    expect(same.status()).toBe(304);
    expect(await same.text()).toBe('');
    for(const scorer of [digital,paper]){
     const denied=await scorer.get(link,{headers:validator});
     expect(denied.status()).toBe(403);
     expect(denied.headers().etag).toBeUndefined();
     expect(await denied.text()).not.toMatch(/Avery Field|Archer 62|Provisional/);
    }
   }
   await live();
   await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(participant.email);
   await page.getByLabel('Password',{exact:true}).fill(participant.password);
   await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
   await expect(page.locator('.topbar')).toBeVisible();
   const nav=page.getByRole('button',{name:'Toggle navigation',exact:true});
   if(await nav.isVisible())await press(nav);
   await press(page.getByRole('button',{name:'Results',exact:true}));
   const publicPage=await anonymous.newPage();
   const table=(view:Page)=>view.getByRole('table',{name:'Audience standings'});
   for(const audience of audiences){
    const view=audience==='participant'?page:publicPage;
    await view.bringToFront();
    if(audience!=='participant')await view.goto(links[audience]);
    await expect(view.getByText(/Results appear here when the organizer shares them/)).toBeVisible();
    await live(audience);
    await press(view.getByRole('button',{name:'Refresh audience results'}));
    await expect(table(view)).toContainText('Provisional',{timeout:15000});
    await expect(table(view)).toContainText(audience==='participant'?archer.name:'Archer 62');
    await expect(table(view).getByRole('row').nth(1).getByRole('cell').nth(2)).toContainText('27');
    await expect(table(view)).not.toContainText(/valid|comparison|cross.check|paper|keeper|hidden|checker/i);
    if(audience==='venue')await expect(view.getByRole('region',{name:'Division leader'})).toContainText('Provisional');
    if(audience==='spectator')await view.screenshot({path:info.outputPath('38-pending.png'),animations:'disabled',scale:'css',fullPage:true});
    for(const current of audiences)await checkAudience(current,current===audience?'pending':'closed');
    await live();
    await press(view.getByRole('button',{name:'Refresh audience results'}));
    await expect(table(view)).toHaveCount(0,{timeout:15000});
    await expect(view.getByText(/Results appear here when the organizer shares them/)).toBeVisible();
    await expect(view.locator('body')).not.toContainText(/Avery Field|Archer 62|Provisional/);
    await checkAudience(audience,'closed');
   }
   // Reopen each audience while the organizer checks this exact pair.
   await live(...audiences);
   await press(page.getByRole('button',{name:'Refresh audience results'}));
   await expect(table(page)).toContainText('Provisional');
   const snapshot=await send<Bootstrap>(owner,'/bootstrap');
   const secondRecord=snapshot.scores.find(s=>s.entryId===entry.id&&s.slot==='B')!;
   const firstRecord=snapshot.scores.find(s=>s.entryId===entry.id&&s.slot==='A')!;
   expect(secondRecord.canCheckPaper).toBe(true);
   await send(owner,'/paper-checks',{id:uuid(),paperId:secondRecord.id,paperRevision:secondRecord.revision,
    otherId:firstRecord.id,otherRevision:firstRecord.revision,evidenceVersion:bound._version});
   for(const audience of audiences){
    await checkAudience(audience,'checked');
    const view=audience==='participant'?page:publicPage;
    await view.bringToFront();
    if(audience!=='participant')await view.goto(links[audience]);
    else await press(view.getByRole('button',{name:'Refresh audience results'}));
    await expect(table(view)).toContainText('27');
    await expect(table(view)).not.toContainText(/Provisional|keeper|paper|checker|hidden/i);
    if(audience==='venue')await expect(view.getByRole('region',{name:'Division leader'})).not.toContainText('Provisional');
    if(audience==='spectator')await view.screenshot({path:info.outputPath('39-checked.png'),animations:'disabled',scale:'css',fullPage:true});
   }
   expect((await publish()).status(),'A checked and complete round can be published').toBe(200);
   const published=await send<Bootstrap>(owner,'/bootstrap');
   expect(published.rounds?.find(r=>r.id===context.roundId)?.publication?.snapshotId).toBeTruthy();
   expect(published.scores.find(s=>s.id===secondRecord.id)?.canCheckPaper).toBeUndefined();
  }finally{await anonymous.close();await digital.dispose();await paper.dispose();}
 });
});
