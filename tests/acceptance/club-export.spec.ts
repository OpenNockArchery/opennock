import {expect,test,type BrowserContext,type Locator,type Page} from '@playwright/test';
import {PDFDocument} from 'pdf-lib';
import {readZip} from '../../src/client/archive';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Entry,Event,Grant,Person,Preset,ScoreOperation} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {snapshot,withRestoreSite} from './group-restore-fixture';
import {downloadName} from '../webkit';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();

test('a club downloads one ZIP and starts a new club from it',async({browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor},info)=>{
 await withRestoreSite(0,source=>withRestoreSite(1,async target=>{
  const contexts:BrowserContext[]=[];
  const press=(element:Locator)=>hasTouch?element.tap():element.click();
  const button=(view:Page,name:string)=>view.getByRole('button',{name,exact:true});
  const fits=(view:Page)=>view.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
  const signIn=async(view:Page)=>{
   await view.goto('/');
   await view.getByLabel('Email',{exact:true}).fill(owner.email);
   await view.getByLabel('Password',{exact:true}).fill(owner.password);
   await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
   await expect(view.locator('.topbar')).toBeVisible();
  };
  const open=async(baseURL:string)=>{
   // In WebKit the app's service worker sends the requests, where a test can't hold them.
   const context=await browser.newContext({baseURL,serviceWorkers:'block',viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,acceptDownloads:true});
   contexts.push(context);context.setDefaultTimeout(20_000);
   const view=await context.newPage();
   await signIn(view);
   return view;
  };
  const health=async(view:Page)=>{
   if(await button(view,'Toggle navigation').isVisible())await press(button(view,'Toggle navigation'));
   for(const [section,label] of [['Main navigation','Clubs'],['Administration sections','Advanced settings'],['Advanced administration sections','System health']] as const)
    await press(view.getByRole('navigation',{name:section,exact:true}).getByRole('button',{name:label,exact:true}));
   await expect(button(view,'Download ZIP')).toBeEnabled();
  };
  try{
   const card=async(text:string)=>{
    const pdf=await PDFDocument.create();
    pdf.addPage([260,148]).drawText(text,{x:14,y:80,size:14});
    return Buffer.from(await pdf.save());
   };
   const scan=await card('Zoë Hart    X  9  M    19'),back=await card('Zoë Hart    back of the card');
   const {evidenceId,operation}=await withMobileOwner(source,async admin=>{
    const send=async<T,>(path:string,data:object)=>{
     const response=await admin.post('/api/'+path,{headers:{Origin:source},data});
     expect(response.status(),path).toBe(200);
     return response.json() as Promise<T>;
    };
    const create=async<T,>(collection:string,item:T)=>(await send<{item:T}>('admin/'+collection,{item})).item;
    const {user}=await snapshot(admin);
    const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Two short ends',ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'single'});
    const event=await create<Event>('events',{id:uuid(),name:'Winter shoot 1/2',date:'2026-12-12',timezone:'UTC',status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',
     participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
    const person=await create<Person>('people',{id:uuid(),name:'Zoë Hart',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
    const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:'101',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',
     groupId:null,laneId:null,status:'accepted',shootingOrder:false});
    const grant=await create<Grant>('grants',{id:uuid(),eventId:event.id,roundId:event.id,userId:user.id,keeperId:user.id,keeperName:user.name,entryIds:[entry.id],slot:'A',mode:'digital',
     expiresAt:new Date(Date.now()+86_400_000).toISOString(),revoked:false});
    const boot=await snapshot(admin),scope={eventId:event.id,roundId:event.id,entryId:entry.id},visit=assignmentAt(boot,{...scope,end:1});
    const operation:ScoreOperation={...scope,id:uuid(),siteId:boot.siteId,generation:boot.generation,deviceId:'club-export',grantId:grant.id,policyDeclarationId:grant.policyDeclarationId,keeperId:user.id,slot:'A',
     end:1,baseRevision:0,predecessorId:null,...(visit.status==='resolved'?{laneVisitId:visit.visit.id}:{}),marks:['X','9','M'].map(symbol=>({id:uuid(),symbol})),orderKnown:false,outOfOrder:false,
     kind:'marks',source:'digital',clientAt:new Date().toISOString()};
    const {receipts}=await send<{receipts:{status:string}[]}>('operations',{operations:[operation]});
    expect(receipts.map(row=>row.status)).toEqual(['received']);
    const upload=async(buffer:Buffer)=>{
     const response=await admin.post('/api/evidence',{headers:{Origin:source},multipart:{file:{name:'card.pdf',mimeType:'application/pdf',buffer},...scope,slot:'A',kind:'scorecard'}});
     expect(response.status()).toBe(200);
     return (await response.json() as {evidence:{id:string}}).evidence.id;
    };
    const evidenceId=await upload(scan);
    await upload(back);
    return {evidenceId,operation};
   });

   // Save the ZIP from a club that already has records. It offers no import.
   const from=await open(source);
   await expect(button(from,'Import a club')).toHaveCount(0);
   await health(from);
   await expect(from.getByRole('region',{name:'Import a club',exact:true})).toHaveCount(0);
   await expect(from.getByLabel('Club export',{exact:true})).toHaveCount(0);
   // Hold the second file. A score arrives before it does.
   let release!:()=>void,waiting!:()=>void,reads=0;
   const gate=new Promise<void>(resolve=>{release=resolve;}),held=new Promise<void>(resolve=>{waiting=resolve;});
   await from.route('**/api/export/file?*',async route=>{
    if(++reads===2){waiting();await gate;}
    await route.continue();
   });
   const downloading=from.waitForEvent('download');
   const exporting=from.getByRole('region',{name:'Export club data',exact:true});
   await press(button(from,'Download ZIP'));
   try{
    await held;
    const revision=await withMobileOwner(source,async admin=>{
     const visit=assignmentAt(await snapshot(admin),{eventId:operation.eventId,roundId:operation.eventId,entryId:operation.entryId,end:2});
     const {laneVisitId:_,...rest}=operation;
     const later:ScoreOperation={...rest,id:uuid(),end:2,...(visit.status==='resolved'?{laneVisitId:visit.visit.id}:{}),marks:['7','7','7'].map(symbol=>({id:uuid(),symbol}))};
     const response=await admin.post('/api/operations',{headers:{Origin:source},data:{operations:[later]}});
     expect((await response.json() as {receipts:{status:string}[]}).receipts.map(row=>row.status)).toEqual(['received']);
     return (await snapshot(admin)).revision;
    });
    // System health shows the new score, and the export carries on.
    await expect(from.getByText(new RegExp('Revision '+revision+'$'))).toBeAttached();
    await expect(exporting.getByRole('status')).toHaveText('Adding file 2 of 2…');
    await expect(exporting.getByRole('button',{name:'Cancel',exact:true})).toBeEnabled();
    expect(await fits(from)).toBeLessThanOrEqual(1);
    await exporting.screenshot({path:info.outputPath('export-progress.png'),animations:'disabled'});
   }finally{release();}
   const download=await downloading,chunks:Buffer[]=[];
   expect(downloadName(download)).toMatch(/^Open Nock club export \d{4}-\d\d-\d\d\.zip$/);
   try{for await(const chunk of await download.createReadStream())chunks.push(chunk as Buffer);}finally{await download.delete();}
   await expect(from.getByRole('status').filter({hasText:'Export downloaded.'})).toBeVisible();
   await expect(from.getByText(/^Last export \d/)).toBeVisible();
   const zip=Buffer.concat(chunks),files=await readZip(new Blob([zip]),{files:100,bytes:20_000_000});
   expect([...files.keys()].slice(0,6)).toEqual(['README.txt','spreadsheets/archers.csv','spreadsheets/events.csv','spreadsheets/scores.csv','spreadsheets/results.csv','open-nock-club.json']);
   const path='scans/2026-12-12 Winter shoot 1 2/Zoë Hart scorecard A.pdf';
   expect([...files.keys()].slice(6)).toEqual([path,'scans/2026-12-12 Winter shoot 1 2/Zoë Hart scorecard A (2).pdf']);
   expect(reads).toBe(2);
   expect(Buffer.from(await files.get(path)!.arrayBuffer()).equals(scan)).toBe(true);
   expect(await files.get('spreadsheets/scores.csv')!.text()).toContain('Zoë Hart,101,Recurve,Open,1,,X,9,M,19,Complete');
   expect(await files.get('spreadsheets/scores.csv')!.text()).not.toContain('7,7,7');
   expect(await files.get('spreadsheets/results.csv')!.text()).toContain('Unofficial, incomplete');

   // A new owner finds the import from the empty home page.
   await withMobileOwner(target,async()=>{});
   const to=await open(target);
   const link=button(to,'Import a club');
   await expect(link).toBeVisible();
   await to.screenshot({path:info.outputPath('empty-home.png'),fullPage:true});
   await link.focus();await to.keyboard.press('Enter');
   const panel=to.getByRole('region',{name:'Import a club',exact:true}),choose=panel.getByLabel('Club export',{exact:true});
   await choose.setInputFiles({name:'photo.zip',mimeType:'application/zip',buffer:Buffer.from('PK not really')});
   await expect(panel.getByRole('alert')).toContainText('damaged or isn’t an Open Nock export');
   await choose.setInputFiles({name:'club.zip',mimeType:'application/zip',buffer:zip});
   await expect(panel.locator('dd')).toHaveText(['1','1','1','2']);
   expect(await fits(to)).toBeLessThanOrEqual(1);
   await panel.screenshot({path:info.outputPath('import-preview.png'),animations:'disabled'});

   // Lose the first file's reply. It carries on by itself.
   let lost=0;
   await to.route('**/api/restore/file?*',async route=>{
    if(lost++)return route.continue();
    await route.fetch();await route.abort('failed');
   });
   const confirm=button(to,'Import club');
   await confirm.focus();await to.keyboard.press('Enter');
   await expect(to.getByRole('status').filter({hasText:'Club imported. Invite members and assign scorers again.'})).toBeVisible({timeout:60_000});
   expect(lost).toBe(3);
   await expect(panel).toHaveCount(0);
   await expect(to.getByRole('heading',{name:/restore|backup/i})).toHaveCount(0);

   // The same end and the same scan are there, and this club can't be imported into again.
   await withMobileOwner(target,async admin=>{
    const after=await snapshot(admin);
    expect(after.scores.map(score=>score.marks.map(mark=>mark.symbol))).toEqual([['X','9','M']]);
    const file=await admin.get(`/api/evidence/${evidenceId}/file`);
    expect(file.status()).toBe(200);expect((await file.body()).equals(scan)).toBe(true);
    const refused=await admin.post('/api/restore/start',{headers:{Origin:target},data:{siteId:after.siteId,generation:after.generation,revision:after.revision,checksum:'0'.repeat(64)}});
    expect(refused.status()).toBe(409);
   });
   if(await button(to,'Toggle navigation').isVisible())await press(button(to,'Toggle navigation'));
   await press(to.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Results',exact:true}));
   await expect(to.getByRole('table',{name:'Round standings'})).toContainText('Zoë Hart');
   await expect(to.getByRole('table',{name:'Round standings'})).toContainText('19');
  }finally{for(const context of contexts)await context.close();}
 }));
});
