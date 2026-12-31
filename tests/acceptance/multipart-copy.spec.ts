import {expect,test,type Locator,type Page} from '@playwright/test';
import type {Evidence} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';
import {submitOnlineAuthentication} from '../auth-browser';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {snapshot,withRestoreSite} from './group-restore-fixture';
import {checkPreview,prepareParts,verifyPdf} from './multipart-copy-fixture';
import {openSection} from './progress-fixture';

test.use({trace:'off',screenshot:'off',video:'off',timezoneId:'America/Los_Angeles'});

test('share two parts privately, retry the ordered PDF and restore both crops',async({
 page,browser,browserName,viewport,hasTouch,isMobile,userAgent,deviceScaleFactor
},info)=>{
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const button=(name:string,where:Locator|Page=page)=>where.getByRole('button',{name,exact:true});
 async function download(view:Page,control:Locator,name:string){
  const pending=view.waitForEvent('download');
  await press(control);
  const file=await pending,chunks:Buffer[]=[];
  try{
   expect(file.suggestedFilename()).toBe(name);
   for await(const chunk of await file.createReadStream())chunks.push(chunk);
   return Buffer.concat(chunks);
  }finally{await file.delete();}
 }
 async function capture(section:Locator,name:string){
  await expect(section).toBeVisible();
  expect(await section.innerText()).not.toMatch(/@|[0-9a-f]{8}-[0-9a-f]{4}-|[a-f0-9]{64}|Private indoor|Staff desk|Avery Chen/i);
  const bounds=await section.evaluate(element=>({
   overflow:Math.max(document.documentElement.scrollWidth-innerWidth,element.scrollWidth-element.clientWidth),
   small:[...element.querySelectorAll('button,a,summary,select')].filter(node=>node.getClientRects().length&&
    Math.min(node.getBoundingClientRect().height,node.getBoundingClientRect().width)<43.9).map(node=>node.textContent?.slice(0,22))
  }));
  expect(bounds.overflow).toBeLessThanOrEqual(1);expect(bounds.small).toEqual([]);
  await section.screenshot({path:info.outputPath(name+'.png'),animations:'disabled',scale:'css'});
 }
 await withRestoreSite(0,origin=>withMobileOwner(origin,async admin=>{
  const settings={baseURL:origin,viewport,hasTouch,isMobile,userAgent,deviceScaleFactor};
  const archer=await browser.newContext(settings),guardian=await browser.newContext(settings),other=await browser.newContext(settings);
  async function open(view:Page,account:{email:string;password:string},destination:string){
   await view.bringToFront();await view.goto(origin);
   await view.getByLabel('Email',{exact:true}).fill(account.email);
   await view.getByLabel('Password',{exact:true}).fill(account.password);
   await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
   await expect(view.locator('.topbar')).toBeVisible();
   if(await button('Toggle navigation',view).isVisible())await press(button('Toggle navigation',view));
   await press(button(destination,view.getByRole('navigation',{name:'Main navigation',exact:true})));
  }
  try{
   const f=await prepareParts(origin,admin,archer.request,guardian.request,other.request);
   const {binding,card,entry,source,parts}=f;
   const originalPath='/api/evidence/'+source.id+'/file';
   const copyPath=(crop:Evidence)=>'/api/card-copies/'+crop.id;
   const recipientView=async(view:Page,account:{email:string;password:string})=>{
    await open(view,account,'Progress');
    await openSection(view,'Round');
    const review=view.locator('#round-review');
    await expect(review.getByRole('combobox',{name:'Individual entry',exact:true})).toHaveValue(entry.id);
    await expect(review).not.toContainText(f.other.name);
    return review.getByRole('region',{name:'Paper scorecards',exact:true});
   };
   async function issued(count:number){
    const data=await snapshot(admin);
    expect(data.evidence).toHaveLength(count+1);
    expect(data.scores).toHaveLength(0);
    const crops=data.evidence.filter(file=>file.cardPart).sort((a,b)=>a.cardPart!.number-b.cardPart!.number);
    expect(crops).toHaveLength(count);
    for(const [index,crop] of crops.entries()){
     expect(crop).toMatchObject({...binding,entryId:entry.id,mimeType:'image/png',extract:parts[index],
      cardPart:{cardId:card.id,revision:card.revision,captureId:card.captureId,number:index+1,total:2}});
    }
    const first={...binding,entryId:entry.id,id:crops[0].id,page:2};
    const expected=count===1?{...first,part:{number:1,total:2}}:{
     ...first,version:expect.any(String),parts:crops.map((file,i)=>({id:file.id,page:parts[i].page}))
    };
    for(const client of [archer.request,guardian.request,other.request]){
     const data=await snapshot(client),permitted=client!==other.request;
     expect(data.cardCopies??[]).toEqual(permitted?[expected]:[]);
     expect(data.evidence).toEqual([]);
     for(const hidden of [source.name,source.id,source.hash,card.id,card.captureId])expect(JSON.stringify(data)).not.toContain(hidden);
     expect((await client.get(originalPath)).status()).toBe(404);
     for(const crop of crops){
      const response=await client.get(copyPath(crop));
      expect(response.status()).toBe(permitted?200:404);
      if(!permitted)continue;
      expect(response.headers()['cache-control']).toContain('no-store');
      if(count===2){
       const version=data.cardCopies![0].version;
       expect(version).toBeTruthy();
       expect(response.headers()['x-opennock-card-version']).toBe(version);
      }
     }
    }
    return crops;
   }

   await open(page,owner,'Paper & photos');
   await page.getByRole('combobox',{name:'Event',exact:true}).selectOption(binding.eventId);
   const cards=page.getByRole('region',{name:'Paper cards',exact:true});
   await press(button('Share card',cards.getByRole('article').filter({hasText:entry.name})));
   const share=cards.getByRole('region',{name:'Share card',exact:true});
   await expect(share).toContainText(entry.name+' · Record B');
   await expect(share).toContainText('Part 1 of 2');
   await expect(button('Previous part',share)).toBeDisabled();
   await checkPreview(share.getByRole('img',{name:'Part 1',exact:true}),1);
   await press(button('Zoom in',share));
   await expect(share).toContainText('200%');
   // Even when zoomed, only the confirmed full crop is queued. No archer
   // sees a part until the server has received its flattened image.
   await page.context().setOffline(true);
   try{
    await press(button('Share part 1',share));
    await expect(share).toContainText('Part 1 queued');
    await expect(share).not.toContainText('Part 1 shared');
    expect((await snapshot(admin)).evidence).toHaveLength(1);
    expect((await snapshot(archer.request)).cardCopies??[]).toHaveLength(0);
   }finally{await page.context().setOffline(false);}
   await expect(share).toContainText('Part 1 shared',{timeout:20000});
   await expect(button('Share part 1',share)).toHaveCount(0);
   const [first]=await issued(1);
   const parent=await guardian.newPage(),partial=await recipientView(parent,f.parent);
   await press(button('Record B · Part 1 of 2 · Page 2',partial));
   await checkPreview(partial.getByRole('img',{name:entry.name+' · Record B · Part 1 of 2 · Page 2',exact:true}),1);
   await expect(button('Download PDF',partial)).toHaveCount(0);
   await expect(button('Next part',partial)).toHaveCount(0);
   const single=await download(parent,partial.getByRole('link',{name:'Download',exact:true}),'Scorecard-B-page-2.png');
   expect(single.equals(await (await guardian.request.get(copyPath(first))).body())).toBe(true);

   await page.bringToFront();
   await press(button('Next part',share));
   await expect(share).toContainText('Part 2 of 2');
   await expect(button('Next part',share)).toBeDisabled();
   await checkPreview(share.getByRole('img',{name:'Part 2',exact:true}),2);
   await capture(share,'78-share-parts');
   await press(button('Share part 2',share));
   await expect(share).toContainText('Part 2 shared');
   await expect(share).toContainText('2 of 2 shared');
   await press(button('Done',share));
   const crops=await issued(2);
   expect(crops[0].id).toBe(first.id);
   const images=await Promise.all(crops.map(async file=>(await archer.request.get(copyPath(file))).body()));
   expect(images[0].equals(images[1])).toBe(false);

   const view=await archer.newPage(),complete=await recipientView(view,f.maya);
   await expect(complete.getByRole('img')).toHaveCount(0);
   await expect(complete.getByRole('button')).toHaveCount(1);
   await press(button('Record B · 2 parts',complete));
   async function preview(number:number){
    const label='Part '+number+' of 2 · Page '+parts[number-1].page;
    await expect(complete).toContainText(label);
    await checkPreview(complete.getByRole('img',{name:entry.name+' · Record B · '+label,exact:true}),number);
    await expect(complete.getByRole('link',{name:'Download part',exact:true})).toHaveAttribute('href',copyPath(crops[number-1]));
   }
   await preview(1);
   await expect(button('Previous part',complete)).toBeDisabled();
   const panel=complete.locator('.round-card');
   await capture(panel,'79-view-parts');
   await press(button('Next part',complete));
   await preview(2);
   await expect(button('Next part',complete)).toBeDisabled();
   // The last part is already on screen. Recheck every part during export.
   // Chromium loses only the second reply; WebKit loses its connection.
   const downloads:string[]=[];
   view.on('download',file=>downloads.push(file.suggestedFilename()));
   const disconnect=browserName==='webkit';
   let interrupted=false;
   if(disconnect)await archer.setOffline(true);
   else await view.route(origin+copyPath(crops[1]),async route=>{
    interrupted=true;
    await route.fulfill({status:503,body:''});
   },{times:1});
   try{
    await press(button('Download PDF',complete));
    await expect(complete.getByRole('alert')).toContainText('Can’t download the PDF. Try again.');
    if(!disconnect)expect(interrupted).toBe(true);
   }finally{if(disconnect)await archer.setOffline(false);}
   await expect(button('Retry',complete)).toBeEnabled();
   expect(downloads).toHaveLength(0);
   await capture(panel,'80-retry-pdf');
   const pdf=await download(view,button('Retry',complete),'Scorecard-B.pdf');
   expect(downloads).toEqual(['Scorecard-B.pdf']);
   await verifyPdf(pdf,images,[source.name,source.id,source.hash,card.id,card.captureId]);

   // The local server can close a connection that sat unused.
   const exported=await admin.get('/api/export',{maxRetries:2});
   expect(exported.status()).toBe(200);
   const bundle=await exported.json() as Bundle;
   expect(bundle.evidenceFiles).toHaveLength(3);
   expect(bundle.collections.paperCards).toHaveLength(1);
   expect(bundle.collections.paperCaptures).toHaveLength(1);
   await withRestoreSite(1,target=>withMobileOwner(target,async restored=>{
    const before=await snapshot(restored);
    expect(before.evidence).toHaveLength(0);
    const restore=await restored.post('/api/restore',{headers:{Origin:target},data:{bundle}});
    expect(restore.status()).toBe(200);
    const after=await snapshot(restored);
    expect(after.generation).toBe(before.generation+1);expect(after.siteId).not.toBe(bundle.siteId);
    expect(after.evidence).toHaveLength(3);expect(after.scores).toHaveLength(0);
    const original=await restored.get(originalPath);
    expect(original.status()).toBe(200);expect((await original.body()).equals(f.original)).toBe(true);
    const record=await restored.get('/api/paper-cards/'+card.id);
    expect(record.status()).toBe(200);
    expect(await record.json()).toMatchObject({card,capture:{id:card.captureId,parts}});
    for(const [i,crop] of crops.entries()){
     expect(after.evidence.find(e=>e.id===crop.id)).toMatchObject({hash:crop.hash,entryId:entry.id,extract:crop.extract,cardPart:crop.cardPart});
     const image=await restored.get(copyPath(crop));
     expect(image.status()).toBe(200);
     expect((await image.body()).equals(images[i])).toBe(true);
    }
   }));
  }finally{await archer.close();await guardian.close();await other.close();}
 }));
});
