import {expect,type APIRequestContext,type Locator,type Page,type TestInfo} from '@playwright/test';
import {PDFDocument,rgb,StandardFonts} from 'pdf-lib';
import {test} from '../empty-workspace';
import {withRestoreSite,snapshot} from './group-restore-fixture';
import {withMobileOwner,owner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Evidence,Person,Preset,User} from '../../src/domain/types';
import {validateCardRaster} from '../../src/domain/card-raster';
import {openSection} from './progress-fixture';

test.use({trace:'off',screenshot:'off',video:'off',timezoneId:'America/Los_Angeles'});

// Each area has a unique ink colour. The downloaded pixels must contain the
// selected card, with none of the other archer's ink or the PDF's metadata.
async function sharedPage(count:2|3=2){
 const pdf=await PDFDocument.create(),sheet=pdf.addPage([432,228*count]);
 pdf.setTitle('Private batch title');
 const normal=await pdf.embedFont(StandardFonts.Helvetica),bold=await pdf.embedFont(StandardFonts.HelveticaBold);
 const ink=rgb(.08,.16,.27),line=rgb(.78,.82,.88);
 for(const [i,name] of ['Maya Reed','Avery Chen','Jo Ruiz'].slice(0,count).entries()){
  const bottom=(count-i-1)*228,tone=[rgb(.1,.27,.85),rgb(.84,.13,.08),rgb(.02,.55,.39)][i];
  const text=(value:string,x:number,y:number,size:number,strong=false)=>sheet.drawText(value,{x,y:bottom+y,size,font:strong?bold:normal,color:ink});
  sheet.drawRectangle({x:24,y:bottom+26,width:384,height:176,borderColor:line,borderWidth:1});
  sheet.drawRectangle({x:24,y:bottom+194,width:384,height:8,color:tone});
  text(name,40,163,20,true);text('Indoor practice',274,164,15);
  text(['Recurve     #85','Compound     #86','Barebow     #87'][i]+'     /     18 m',40,141,13);
  for(const y of [130,100,65])sheet.drawLine({start:{x:24,y:bottom+y},end:{x:408,y:bottom+y},color:line,thickness:1});
  const cols=[40,117,190,265,337];
  ['End','1','2','3','Total'].forEach((v,n)=>text(v,cols[n],109,13,true));
  const scores=[
   [['1','9','8','10','27'],['2','9','9','8','26']],
   [['1','7','10','8','25'],['2','8','8','8','24']],
   [['1','8','9','10','27'],['2','9','8','9','26']]
  ];
  scores[i].forEach((row,k)=>
   row.forEach((v,n)=>text(v,cols[n],76-k*36,16,n===4)));
 }
 return Buffer.from(await pdf.save());
}

function sheetTools(page:Page,origin:string,hasTouch:boolean|undefined,info:TestInfo){
 const id=()=>crypto.randomUUID();
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const button=(name:string,where:Locator|Page=page)=>where.getByRole('button',{name,exact:true});
 const combo=(name:string,where:Locator|Page=page)=>where.getByRole('combobox',{name,exact:true});
 async function post<T>(client:APIRequestContext,path:string,data:object):Promise<T>{
  const response=await client.post(origin+'/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return response.json();
 }
 async function boot(client:APIRequestContext){
  const response=await client.get(origin+'/api/bootstrap');
  expect(response.ok()).toBeTruthy();
  return await response.json() as Bootstrap;
 }
 async function navigate(view:Page,destination:string){
  await expect(view.locator('.topbar')).toBeVisible();
  if(await button('Toggle navigation',view).isVisible())await press(button('Toggle navigation',view));
  await press(button(destination,view.getByRole('navigation',{name:'Main navigation',exact:true})));
 }
 async function open(view:Page,credentials:{email:string;password:string},destination:string){
  await view.bringToFront();await view.goto(origin);
  await view.getByLabel('Email',{exact:true}).fill(credentials.email);
  await view.getByLabel('Password',{exact:true}).fill(credentials.password);
  await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
  await navigate(view,destination);
 }
 async function capture(el:Locator,name:string){
  await expect(el).toBeVisible();
  expect(await el.innerText()).not.toMatch(/@|[0-9a-f]{8}-[0-9a-f]{4}-|Private batch title|staff-only/i);
  const size=await el.evaluate(element=>({
   overflow:Math.max(document.documentElement.scrollWidth-innerWidth,element.scrollWidth-element.clientWidth),
   small:[...element.querySelectorAll('button,a,summary,select,input[type=number]')].filter(node=>node.getClientRects().length&&Math.min(node.getBoundingClientRect().height,node.getBoundingClientRect().width)<43.9)
    .map(node=>[node.tagName,node.textContent?.slice(0,22)])
  }));
  expect(size.overflow).toBeLessThanOrEqual(1);expect(size.small).toEqual([]);
  await el.screenshot({path:info.outputPath(name+'.png'),animations:'disabled',scale:'css'});
 }
 return {id,press,button,combo,post,boot,open,navigate,capture};
}

test('two archers on one page receive only their own card after the sheet is reviewed',async({page,browser,request,emptyOrigin:origin,viewport,hasTouch,isMobile,userAgent,deviceScaleFactor},info)=>{
 const {id,press,button,combo,post,boot,open,capture}=sheetTools(page,origin,hasTouch,info);
 await withMobileOwner(origin,async admin=>{
  const settings={baseURL:origin,viewport,hasTouch,isMobile,userAgent,deviceScaleFactor};
  const archer=await browser.newContext(settings),guardian=await browser.newContext(settings);
  try{
   async function enroll(client:APIRequestContext,name:string,role='participant'){
    const account={email:id()+'@example.test',password:id()+'7sA!',name};
    const {token}=await post<{token:string}>(admin,'admin/invites',{name,email:account.email,roles:[role]});
    const {user}=await post<{user:User}>(client,'invites/accept',{token,...account});
    return {...account,id:user.id};
   }
   const maya=await enroll(archer.request,'Maya Reed'),parent=await enroll(guardian.request,'Pat Chen'),coach=await enroll(request,'Robin Lane','coach');
   const {siteId,generation,user}=await boot(admin),club=id();
   await post(admin,'clubs',{id:club,commandId:id(),expectedVersion:0,expectedGeneration:generation,definition:{name:'Sage Archery',active:true},reason:'Club practice'});
   const {token}=await post<{token:string}>(archer.request,'archer-profile',{siteId,generation,actor:maya.id,action:'issue',kind:'CLUB',bow:'Recurve'});
   const path='clubs/'+club+'/archer',join={siteId,generation,actor:user.id,token};
   const {code}=await post<{code:string}>(admin,path,{...join,confirm:false});
   await post(admin,path,{...join,confirm:true,code});
   const create=async<T,>(collection:string,item:T)=>(await post<{item:T}>(admin,'admin/'+collection,{item})).item;
   const linked=(await boot(admin)).people.find(p=>p.name===maya.name)!;
   const people=[
    await create<Person>('people',{...linked,coachIds:[coach.id]}),
    await create<Person>('people',{id:id(),name:'Avery Chen',guardianIds:[parent.id],coachIds:[],bowTypes:['Compound'],fields:{}}),
   ];
   const preset=await create<Preset>('presets',{...defaultPreset,id:id(),name:'Indoor practice',ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'single'});
   const event=await create<Event>('events',{id:id(),name:'Indoor practice',date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,
    presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
   const entries:Entry[]=[];
   for(const [index,p] of people.entries())entries.push(await create<Entry>('entries',{id:id(),eventId:event.id,archerId:p.id,name:p.name,
    archerNumber:String(85+index),bow:p.bowTypes[0],division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false}));
   await open(page,owner,'Paper & photos');
   await combo('Event').selectOption(event.id);
   await combo('Entry (optional for shared pages)').selectOption('');
   await combo('Record copy').selectOption('A');
   const sourceBytes=await sharedPage(),name='Indoor practice.pdf';
   await page.getByLabel('Original file',{exact:true}).setInputFiles({name,mimeType:'application/pdf',buffer:sourceBytes});
   const uploaded=()=>page.waitForResponse(r=>r.url()===origin+'/api/evidence'&&r.request().method()==='POST');
   const upload=uploaded();await press(button('Upload original'));
   const response=await upload;expect(response.status()).toBe(200);
   const source=(await response.json()).evidence as Evidence;
   expect(source.pageCount).toBe(1);
   const sheet=page.getByRole('article').filter({has:page.getByRole('heading',{name,exact:true})});
   const copies:Evidence[]=[];
   for(const [index,entry] of entries.entries()){
    await press(button('Create card copy',sheet));
    const editor=sheet.getByRole('region',{name:'Card copy',exact:true});
    const surface=editor.getByLabel('Source page; drag to select one card');
    await expect(surface).toBeVisible();
    await surface.scrollIntoViewIfNeeded();
    const box=(await surface.boundingBox())!;
    for(const [x,y] of [[.025,.035+index*.5],[.975,.465+index*.5]]){
     const position={x:Math.floor(box.width*x),y:Math.floor(box.height*y)};
     if(hasTouch)await surface.tap({position});else await surface.click({position});
    }
    await expect(editor.getByLabel('Selected card preview')).toBeVisible();
    const recipient=combo('Card archer',editor);
    await expect(recipient).toHaveValue('');
    await recipient.selectOption(entry.id);
    await expect(combo('Card record',editor)).toHaveValue('A');
    if(!index)await capture(editor,'67-choose-card');
    const saved=uploaded();await press(button('Share with '+entry.name,editor));
    const result=await saved;expect(result.status()).toBe(200);
    const copy=(await result.json()).evidence as Evidence;
    expect(copy).toMatchObject({entryId:entry.id,slot:'A',extract:{originalId:source.id,page:1,originalHash:source.hash}});
    copies.push(copy);
    await expect(sheet.getByRole('region',{name:'Individual card copies'})).toContainText(entry.name);
   }
   await expect(sheet.getByText(/When all cards are ready/)).toBeVisible();

   // Skipping the whole sheet leaves both issued copies private and intact.
   await press(sheet.getByText('Page review',{exact:true}));
   await combo('Page 1 status',sheet).selectOption('excluded');
   const skipping=page.waitForResponse(r=>r.url()===origin+'/api/evidence/'+source.id&&r.request().method()==='POST');
   await press(button('Save evidence review',sheet));
   expect((await skipping).status()).toBe(200);
   await expect(sheet.getByText('Evidence review saved.',{exact:true})).toBeVisible();
   expect((await boot(admin)).evidence.find(e=>e.id===source.id)?.pages).toMatchObject([{page:1,status:'excluded'}]);
   for(const [client,index] of [[archer.request,0],[guardian.request,1]] as const){
    expect((await client.get(origin+'/api/evidence/'+source.id+'/file')).status()).toBe(404);
    expect((await client.get(origin+'/api/card-copies/'+copies[index].id)).status()).toBe(200);
    expect((await client.get(origin+'/api/card-copies/'+copies[1-index].id)).status()).toBe(404);
   }

   // Label the whole page for Maya. That must not expose Avery's half to her
   // coach, or make Avery's issued copy disappear from the guardian's view.
   await combo('Archer',sheet).selectOption(entries[0].id);
   await combo('Page 1 status',sheet).selectOption('bound');
   await combo('Page 1 entry',sheet).selectOption(entries[0].id);
   await sheet.getByLabel('Page 1 review note').fill('Staff-only review');
   await press(button('Save evidence review',sheet));
   await expect(sheet.getByText('Evidence review saved.',{exact:true})).toBeVisible();
   const original='/api/evidence/'+source.id+'/file';
   expect(await (await admin.get(origin+original)).body()).toEqual(sourceBytes);
   for(const [client,index] of [[archer.request,0],[guardian.request,1],[request,0]] as const){
    const view=await boot(client),mine=copies[index],other=copies[1-index];
    expect(view.cardCopies).toEqual([{id:mine.id,eventId:event.id,roundId:event.id,entryId:entries[index].id,slot:'A',page:1}]);
    expect(view.evidence.some(e=>e.id===source.id||e.id===other.id)).toBe(false);
    expect(JSON.stringify(view)).not.toContain('Staff-only review');
    expect((await client.get(origin+original)).status()).toBe(404);
    expect((await client.get(origin+'/api/evidence/'+other.id+'/file')).status()).toBe(404);
    expect((await client.get(origin+'/api/card-copies/'+other.id)).status()).toBe(404);
    expect((await client.get(origin+'/api/card-copies/'+mine.id)).status()).toBe(200);
   }
   // After that review, the admin can record both cards on a shared page.
   await combo('Page 1 status',sheet).selectOption({label:'Cards separated'});
   await expect(combo('Archer',sheet)).toBeDisabled();
   await expect(combo('Archer',sheet)).toHaveValue('');
   await expect(combo('Page 1 entry',sheet)).toHaveCount(0);
   const areas=sheet.getByRole('spinbutton',{name:'Areas on page 1',exact:true});
   const shared=sheet.getByRole('region',{name:'Shared page 1',exact:true});
   const save=button('Save evidence review',sheet);
   await expect(shared.getByRole('img',{name:'Original scorecard, page 1',exact:true})).toBeVisible();
   await expect(areas).toHaveValue('');
   await expect(save).toBeDisabled();
   await areas.fill('3');
   await expect(shared).toContainText('1 missing');
   await expect(save).toBeDisabled();
   await areas.fill('2');
   await expect(shared).toContainText('2 of 2 areas saved');
   await expect(save).toBeEnabled();
   const split=page.waitForResponse(r=>r.url()===origin+'/api/evidence/'+source.id&&r.request().method()==='POST');
   await press(button('Save evidence review',sheet));
   const update=await split;expect(update.status()).toBe(200);
   const reviewed=(await update.json()).evidence as Evidence;
   expect(reviewed).toMatchObject({entryId:null,jobStatus:'complete',
    pages:[{page:1,status:'split',areas:{count:2,copyIds:copies.map(file=>file.id).sort()}}]});
   expect(reviewed.pages[0].entryId).toBeUndefined();
   await expect(sheet.locator(':scope > header')).toContainText('Cards separated');
   await press(sheet.getByText('Page review',{exact:true}));
   await expect(sheet.locator('form:visible')).toHaveCount(0);
   await capture(sheet,'68-two-copies');
   expect((await boot(admin)).scores).toHaveLength(0);
   expect((await request.get(origin+original)).status()).toBe(404);
   const profiles=[archer,guardian],accounts=[maya,parent];
   for(const [index,device] of profiles.entries()){
    const view=await device.newPage(),entry=entries[index],copy=copies[index];
    await open(view,accounts[index],'Progress');
    await openSection(view,'Round');
    const review=view.locator('#round-review'),cards=review.getByRole('region',{name:'Paper scorecards',exact:true});
    await expect(combo('Individual entry',review)).toHaveValue(entry.id);
    await expect(cards.locator('img')).toHaveCount(0);
    await expect(cards.getByRole('button')).toHaveCount(1);
    const preview=button('Record A · Page 1',cards);
    await press(preview);
    const image=cards.getByRole('img',{name:entry.name+' · Record A · Page 1'});
    await expect(image).toBeVisible();
    await expect(review).not.toContainText(entries[1-index].name);
    if(index===0)await capture(review,'69-my-card');
    const download=view.waitForEvent('download');
    await press(cards.getByRole('link',{name:'Download',exact:true}));
    const file=await download,chunks:Buffer[]=[];
    try{for await(const chunk of await file.createReadStream())chunks.push(chunk);}
    finally{await file.delete();}
    const actual=Buffer.concat(chunks);
    await validateCardRaster(new Uint8Array(actual),copy.extract!.width,copy.extract!.height);
    const read=await device.request.get(origin+'/api/card-copies/'+copy.id);
    expect(read.headers()['cache-control']).toContain('no-store');
    expect(actual.equals(await read.body())).toBe(true);
    expect(actual.includes(Buffer.from('Private batch title'))).toBe(false);
    const pixels=await image.evaluate((img:HTMLImageElement)=>{
     const canvas=document.createElement('canvas');
     canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
     const context=canvas.getContext('2d')!;context.drawImage(img,0,0);
     const data=context.getImageData(0,0,canvas.width,canvas.height).data;
     // Each card has a solid bar in its own colour. Linux also tints the edges of small text, so match the bar itself.
     const like=(i:number,bar:number[])=>bar.every((value,n)=>Math.abs(data[i+n]-value)<=30);
     let red=0,blue=0;
     for(let i=0;i<data.length;i+=4){
      if(like(i,[214,33,20]))red++;
      if(like(i,[26,69,217]))blue++;
     }
     return {red,blue};
    });
    expect(index===0?pixels.blue:pixels.red).toBeGreaterThan(100);
    expect(index===0?pixels.red:pixels.blue).toBe(0);
    if(index===1){
     const current=(await boot(admin)).people.find(p=>p.id===entry.archerId)!;
     await create<Person>('people',{...current,guardianIds:[]});
     expect((await device.request.get(origin+'/api/card-copies/'+copy.id)).status()).toBe(404);
     await expect(image).toHaveCount(0,{timeout:20000});
     expect((await archer.request.get(origin+'/api/card-copies/'+copies[0].id)).status()).toBe(200);
    }
   }
   // Move the three files into a clean, isolated Worker. Verify the original
   // and both crops still have the original hashes, bindings and bytes.
   const exported=await admin.get(origin+'/api/export',{maxRetries:2});
   expect(exported.status()).toBe(200);
   const bundle=await exported.json();
   expect(bundle.evidenceFiles).toHaveLength(3);
   await withRestoreSite(1,target=>withMobileOwner(target,async restored=>{
    const before=await snapshot(restored);
    const result=await restored.post('/api/restore',{headers:{Origin:target},data:{bundle}});
    expect(result.status(),result.status()===200?'restore':(await result.json()).error).toBe(200);
    const after=await snapshot(restored);
    expect(after.generation).toBe(before.generation+1);
    expect(after.scores).toHaveLength(0);expect(after.evidence).toHaveLength(3);
    expect(after.evidence.find(e=>e.id===source.id)).toMatchObject({entryId:null,pages:[{page:1,status:'split'}]});
    expect((await (await restored.get(original)).body()).equals(sourceBytes)).toBe(true);
    for(const issued of copies){
     expect(after.evidence.find(e=>e.id===issued.id)).toMatchObject({entryId:issued.entryId,hash:issued.hash,extract:issued.extract});
     const file='/api/card-copies/'+issued.id,previous=await admin.get(origin+file),moved=await restored.get(file);
     expect(previous.status()).toBe(200);expect(moved.status()).toBe(200);
     expect((await previous.body()).equals(await moved.body())).toBe(true);
    }
   }));
  }finally{await archer.close();await guardian.close();}
 });
});

test('resume a missing area, withdraw a misdirected copy and restore the three reviewed cards',async({
 page,browser,viewport,hasTouch,isMobile,userAgent,deviceScaleFactor
},info)=>{
 await withRestoreSite(0,origin=>withMobileOwner(origin,async admin=>{
  const {id,press,button,combo,post,boot,open,navigate,capture}=sheetTools(page,origin,hasTouch,info);
  const settings={baseURL:origin,viewport,hasTouch,isMobile,userAgent,deviceScaleFactor};
  const devices=await Promise.all([0,1,2].map(()=>browser.newContext(settings)));
  try{
   const {siteId,generation,user}=await boot(admin),club=id();
   await post(admin,'clubs',{id:club,commandId:id(),expectedVersion:0,expectedGeneration:generation,
    definition:{name:'Sage Archery',active:true},reason:'Club practice'});
   const create=async<T,>(collection:string,item:T)=>(await post<{item:T}>(admin,'admin/'+collection,{item})).item;
   const preset=await create<Preset>('presets',{...defaultPreset,id:id(),name:'Indoor practice',ends:2,
    arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'single'});
   const event=await create<Event>('events',{id:id(),name:'Indoor practice',date:'2026-12-12',timezone:'America/Los_Angeles',
    status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,
    spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
   const entries:Entry[]=[],accounts:{email:string;password:string}[]=[];
   for(const [index,device] of devices.entries()){
    const name=['Maya Reed','Avery Chen','Jo Ruiz'][index],bow=['Recurve','Compound','Barebow'][index];
    const account={name,email:id()+'@example.test',password:id()+'7sA!'};
    accounts.push(account);
    const invite=await post<{token:string}>(admin,'admin/invites',{name,email:account.email,roles:['participant']});
    const {user:participant}=await post<{user:User}>(device.request,'invites/accept',{...account,token:invite.token});
    const {token}=await post<{token:string}>(device.request,'archer-profile',{siteId,generation,actor:participant.id,action:'issue',kind:'CLUB',bow});
    const path='clubs/'+club+'/archer',join={siteId,generation,actor:user.id,token};
    const {code}=await post<{code:string}>(admin,path,{...join,confirm:false});
    await post(admin,path,{...join,confirm:true,code});
    const person=(await boot(admin)).people.find(p=>p.guardianIds.includes(participant.id))!;
    entries.push(await create<Entry>('entries',{id:id(),eventId:event.id,archerId:person.id,name,
     archerNumber:String(85+index),bow,division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,
     status:'accepted',shootingOrder:false}));
   }
   const sourceBytes=await sharedPage(3),filename='Three archers.pdf';
   const upload=await admin.post('/api/evidence',{headers:{Origin:origin},multipart:{eventId:event.id,
    roundId:event.id,slot:'A',kind:'scorecard',file:{name:filename,mimeType:'application/pdf',buffer:sourceBytes}}});
   expect(upload.status()).toBe(200);
   const source=(await upload.json()).evidence as Evidence;
   const sheet=page.getByRole('article').filter({has:page.getByRole('heading',{name:filename,exact:true})});
   const pageReview=sheet.getByText('Page review',{exact:true});
   const shared=sheet.getByRole('region',{name:'Shared page 1',exact:true});
   const count=shared.getByRole('spinbutton',{name:'Areas on page 1',exact:true});
   const save=button('Save evidence review',sheet);
   const records=sheet.getByRole('region',{name:'Individual card copies'});
   const copyUrl=(file:Evidence)=>'/api/card-copies/'+file.id;
   const fileUrl=(file:Evidence)=>'/api/evidence/'+file.id+'/file';
   async function issue(area:number,recipient:Entry){
    await press(button('Create card copy',sheet));
    const editor=sheet.getByRole('region',{name:'Card copy',exact:true});
    await expect(editor.getByLabel('Source page; drag to select one card')).toBeVisible();
    // Use the fine adjustments to reissue the identical pixels at every
    // viewport size, including when the review panel changes the layout.
    await press(editor.getByText('Adjust selection',{exact:true}));
    const rect={Left:20,Top:20+area*456,Width:824,Height:416};
    for(const [name,value] of Object.entries(rect)){
     const input=editor.getByRole('spinbutton',{name,exact:true});
     await input.fill(String(value));await input.blur();
    }
    await expect(editor.getByLabel('Selected card preview')).toBeVisible();
    await combo('Card archer',editor).selectOption(recipient.id);
    const result=page.waitForResponse(r=>r.url()===origin+'/api/evidence'&&r.request().method()==='POST');
    await press(button('Share with '+recipient.name,editor));
    const response=await result;
    expect(response.status()).toBe(200);
    const copy=(await response.json()).evidence as Evidence;
    expect(copy).toMatchObject({entryId:recipient.id,slot:'A',extract:{originalId:source.id,originalHash:source.hash,
     page:1,x:rect.Left,y:rect.Top,width:rect.Width,height:rect.Height}});
    await expect(records).toContainText(recipient.name);
    return copy;
   }
   async function checkAreas(owners:Entry[]){
    const list=shared.getByRole('list',{name:'Saved areas',exact:true});
    const outlines=shared.locator('.paper-photo .area-outline');
    await expect(shared.getByRole('img',{name:'Original scorecard, page 1',exact:true})).toBeVisible();
    await expect(outlines).toHaveCount(owners.length);
    await expect(list.getByRole('listitem')).toHaveCount(owners.length);
    for(const [index,entry] of owners.entries()){
     await expect(list.getByRole('listitem').nth(index)).toContainText(entry.name+' · #'+entry.archerNumber);
     const top=await outlines.nth(index).evaluate(node=>parseFloat((node as HTMLElement).style.top));
     expect(top).toBeCloseTo(100*(20+index*456)/1368,1);
    }
   }
   await open(page,owner,'Paper & photos');
   await combo('Event').selectOption(event.id);
   const first=await issue(0,entries[0]),wrong=await issue(1,entries[2]);
   await press(pageReview);
   await combo('Page 1 status',sheet).selectOption({label:'Cards separated'});
   await expect(count).toHaveValue('');
   await count.fill('3');
   await checkAreas([entries[0],entries[2]]);
   await expect(shared).toContainText('2 of 3 areas saved');
   await expect(shared).toContainText('1 missing');
   await expect(save).toBeDisabled();
   await press(button('Hide outlines',shared));
   await expect(shared.locator('.area-outline:visible')).toHaveCount(0);
   await press(button('Show outlines',shared));
   await checkAreas([entries[0],entries[2]]);
   await capture(shared,'81-missing-area');
   await page.reload();await navigate(page,'Paper & photos');
   await combo('Event').selectOption(event.id);
   await press(pageReview);
   await expect(count).toHaveValue('3');
   await expect(shared).toContainText('1 missing');
   await expect(save).toBeDisabled();
   expect((await boot(admin)).evidence.find(e=>e.id===source.id)?.pages[0].status).toBe('pending');

   // A wrong recipient really can open the mistakenly issued PNG. Stopping
   // sharing must remove that preview and block the old URL, permanently.
   const oldDevice=devices[2],oldView=await oldDevice.newPage();
   await open(oldView,accounts[2],'Progress');
   await openSection(oldView,'Round');
   const oldPanel=oldView.getByRole('region',{name:'Paper scorecards',exact:true});
   await press(button('Record A · Page 1',oldPanel));
   await expect(oldPanel.getByRole('img')).toBeVisible();
   const before=await oldDevice.request.get(copyUrl(wrong));
   expect(before.status()).toBe(200);
   const previousBytes=await before.body();
   await validateCardRaster(new Uint8Array(previousBytes),824,416);
   await page.bringToFront();
   const label='Jo Ruiz · #87 · Record A · Page 1';
   const group=records.getByRole('group',{name:label,exact:true});
   await press(button('Stop sharing',group));
   const stop=group.getByRole('region',{name:'Stop sharing this copy',exact:true});
   const confirm=button('Stop sharing',stop);
   await expect(stop.getByRole('img',{name:'Copy for '+label,exact:true})).toBeVisible();
   await expect(confirm).toBeDisabled();
   await press(button('Cancel',stop));
   await expect(stop).toHaveCount(0);
   expect((await oldDevice.request.get(copyUrl(wrong))).status()).toBe(200);
   await press(button('Stop sharing',group));
   await combo('Reason',stop).selectOption('wrong-archer');
   await expect(confirm).toBeEnabled();
   await capture(stop,'82-stop-sharing');
   await press(confirm);
   await expect(group).toContainText('Sharing stopped');
   const retired=(await boot(admin)).evidence.find(file=>file.id===wrong.id)!;
   expect(retired.withdrawal).toMatchObject({reason:'wrong-archer',actorId:user.id,at:expect.any(String)});
   expect((await oldDevice.request.get(copyUrl(wrong))).status()).toBe(404);
   expect((await oldDevice.request.get(fileUrl(wrong))).status()).toBe(404);
   expect((await boot(oldDevice.request)).cardCopies??[]).toEqual([]);
   await oldView.bringToFront();
   await expect(oldPanel.getByRole('img')).toHaveCount(0,{timeout:20000});
   await page.bringToFront();
   await expect(save).toBeDisabled();
   await press(button('Load current review',sheet));
   await expect(combo('Page 1 status',sheet)).toHaveValue('pending');

   const corrected=await issue(1,entries[1]);
   expect(corrected.id).not.toBe(wrong.id);
   expect(corrected.hash).toBe(wrong.hash);
   expect(corrected.extract!.originalVersion).toBe(wrong.extract!.originalVersion+1);
   expect((await oldDevice.request.get(copyUrl(wrong))).status()).toBe(404);
   expect((await oldDevice.request.get(copyUrl(corrected))).status()).toBe(404);
   const right=await devices[1].request.get(copyUrl(corrected));
   expect(right.status()).toBe(200);
   expect((await right.body()).equals(previousBytes)).toBe(true);
   await combo('Page 1 status',sheet).selectOption({label:'Cards separated'});
   await count.fill('3');
   await expect(shared).toContainText('1 missing');
   await expect(save).toBeDisabled();
   const last=await issue(2,entries[2]);
   const active=[first,corrected,last];
   await checkAreas(entries);
   await expect(shared).toContainText('3 of 3 areas saved');
   await expect(save).toBeDisabled();
   await press(button('Confirm updated areas',shared));
   await expect(save).toBeEnabled();
   await capture(shared,'83-reviewed-areas');
   const receipt=page.waitForResponse(r=>r.url()===origin+'/api/evidence/'+source.id&&r.request().method()==='POST');
   await press(save);
   const saved=await receipt;
   expect(saved.status()).toBe(200);
   const areas={count:3,copyIds:active.map(c=>c.id).sort()};
   expect((await saved.json()).evidence).toMatchObject({jobStatus:'complete',entryId:null,pages:[{page:1,status:'split',areas}]});
   await expect(sheet.locator(':scope > header')).toContainText('Cards separated');
   for(const [index,device] of devices.entries()){
    const data=await boot(device.request),mine=active[index];
    expect(data.cardCopies).toEqual([{id:mine.id,eventId:event.id,roundId:event.id,entryId:entries[index].id,slot:'A',page:1}]);
    expect(data.evidence).toEqual([]);
    expect((await device.request.get(fileUrl(source))).status()).toBe(404);
    for(const file of [...active,wrong]){
     const read=await device.request.get(copyUrl(file));
     expect(read.status()).toBe(file.id===mine.id?200:404);
     if(read.ok())await validateCardRaster(new Uint8Array(await read.body()),824,416);
    }
   }
   // The local server can close a connection that sat unused.
   const exported=await admin.get('/api/export',{maxRetries:2});
   expect(exported.status()).toBe(200);
   const bundle=await exported.json();
   expect(bundle.evidenceFiles).toHaveLength(5);
   await withRestoreSite(1,target=>withMobileOwner(target,async restored=>{
    const start=await snapshot(restored);
    expect(start.evidence).toHaveLength(0);
    const response=await restored.post('/api/restore',{headers:{Origin:target},data:{bundle}});
    expect(response.status(),response.ok()?'restore':(await response.json()).error).toBe(200);
    const after=await snapshot(restored);
    expect(after.generation).toBe(start.generation+1);
    expect(after.scores).toHaveLength(0);
    expect(after.evidence).toHaveLength(5);
    expect(after.evidence.find(file=>file.id===source.id)?.pages).toMatchObject([{page:1,status:'split',areas}]);
    expect((await (await restored.get(fileUrl(source))).body()).equals(sourceBytes)).toBe(true);
    for(const file of [...active,retired]){
     expect(after.evidence.find(e=>e.id===file.id)).toMatchObject({hash:file.hash,extract:file.extract,entryId:file.entryId,
      ...(file.id===wrong.id?{withdrawal:retired.withdrawal}:{})});
     const moved=await restored.get(fileUrl(file));
     expect(moved.status()).toBe(200);
     expect((await moved.body()).equals(await (await admin.get(fileUrl(file))).body())).toBe(true);
    }
   }));
  }finally{await Promise.all(devices.map(device=>device.close()));}
 }));
});
