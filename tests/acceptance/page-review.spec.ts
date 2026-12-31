import {test,expect} from '@playwright/test';
import {PDFDocument,rgb,StandardFonts} from 'pdf-lib';
import {paperCardFixture} from './paper-card-fixture';
import {withRestoreSite,snapshot} from './group-restore-fixture';
import {withMobileOwner} from '../mobile/owner-fixture';
import type {Evidence,Entry,Person} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';

test.use({trace:'off',video:'off',screenshot:'off'});

async function buildBatch(maya:Buffer){
 const pdf=await PDFDocument.create(),bold=await pdf.embedFont(StandardFonts.HelveticaBold);
 const cover=pdf.addPage([456,300]);
 cover.drawText('Indoor practice',{x:20,y:232,size:26,font:bold});
 cover.drawText('Staff copy   /   12 December',{x:20,y:194,size:16});
 const [copy]=await pdf.copyPages(await PDFDocument.load(maya),[0]);
 pdf.addPage(copy);
 for(const damaged of [true,false]){
  const sheet=pdf.addPage([456,300]);
  const ink=rgb(.08,.16,.27),line=rgb(.78,.82,.88);
  const text=(value:string,x:number,y:number,size:number,strong=false)=>
   sheet.drawText(value,{x,y,size,...(strong?{font:bold}:{}),color:ink});
  sheet.drawRectangle({x:20,y:272,width:416,height:8,color:rgb(.03,.38,.34)});
  text('Avery Chen',20,232,23,true);text('Indoor practice',276,234,18,true);
  text('No. 86    /    Compound    /    18 m',20,207,15);
  const cols=[30,130,208,285,377];
  ['End','1','2','3','Total'].forEach((v,i)=>text(v,cols[i],169,16,true));
  for(const y of [159,118,77,36])sheet.drawLine({start:{x:20,y},end:{x:436,y},color:line,thickness:1});
  [['1','7','10','8','25'],['2','8','8','8','24'],['3','10','9','9','28']].forEach((row,i)=>
   row.forEach((val,c)=>text(val,cols[c],131-i*41,19,c===4)));
  if(damaged)sheet.drawRectangle({x:262,y:20,width:176,height:96,color:rgb(.85,.86,.88)});
 }
 pdf.addPage([456,300]);
 return Buffer.from(await pdf.save());
}

test('four decisions on a five-page upload survive a reload, a partial review and a restore',async({
 browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 await withRestoreSite(0,async origin=>{
  const context=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
  try{
   const page=await context.newPage();page.setDefaultTimeout(16000);
   const f=await paperCardFixture(page,origin,info),{press,button,box,uuid}=f;
   const person=await f.create<Person>('people',{id:uuid(),name:'Avery Chen',bowTypes:['Compound'],coachIds:[],guardianIds:[],fields:{}});
   const entry=await f.create<Entry>('entries',{id:uuid(),archerId:person.id,name:person.name,archerNumber:'86',bow:'Compound',
    division:'Open',distance:18,unit:'m',face:'40 cm',status:'accepted',eventId:f.event.id,groupId:null,laneId:null,shootingOrder:false});
   const before=await f.scores();
   const name='Indoor practice.pdf',buffer=await buildBatch(f.bytes);
   const open=async()=>{await f.nav('Paper & photos');await box('Event').selectOption(f.event.id);};
   await page.goto('/');await f.enter(true);await open();
   await press(page.getByText('Upload a score sheet or photo',{exact:true}));
   await box('Entry (optional for shared pages)').selectOption('');
   await box('Record copy').selectOption('B');
   await page.getByLabel('Original file',{exact:true}).setInputFiles({name,mimeType:'application/pdf',buffer});
   const saved=page.waitForResponse(res=>res.url()===origin+'/api/evidence'&&res.request().method()==='POST');
   await press(button('Upload original'));
   const response=await saved;expect(response.status()).toBe(200);
   const {evidence:source}=await response.json() as {evidence:Evidence};
   expect(source.pageCount).toBe(5);
   const batch=page.getByRole('region',{name:'Original uploads'});
   const review=page.getByRole('form',{name:'Review '+name});
   const combo=(label:string)=>review.getByRole('combobox',{name:label,exact:true});
   const tally=review.getByRole('group',{name:'Pages reviewed'});
   const step=(number:number)=>combo('Review page').selectOption(String(number));
   const decide=(number:number,how:string)=>combo('Page '+number+' status').selectOption(how);
   const preview=(title:string,number:number)=>review.getByRole('region',{name:title,exact:true})
     .getByRole('img',{name:'Original scorecard, page '+number});
   await expect(batch).toContainText('1 of 6 reviewed');
   await press(button('Continue review'));await expect(review).toBeVisible();
   await expect(preview('Selected page',1)).toBeVisible();
   await decide(1,'excluded');
   await press(button('Next to review'));
   await expect(combo('Review page')).toHaveValue('2');
   await decide(2,'duplicate');
   const save=button('Save evidence review');
   await expect(save).toBeDisabled();
   const maya=combo('Original page').getByRole('option',{name:/winter-indoor.pdf.*Maya Reed/});
   await expect(maya).toHaveCount(1);
   await combo('Original page').selectOption({label:(await maya.innerText()).trim()});
   await expect(preview('Selected page',2)).toBeVisible();
   await expect(preview('Page to keep',1)).toBeVisible();
   await expect(tally).toContainText('2 of 5 reviewed');
   await f.capture('75-original-page',review);
   // Draft remains on the device. No file review has been sent.
   const head=async()=>(await f.snapshot()).evidence.find(file=>file.id===source.id)!;
   expect((await head()).pages.every(p=>p.status==='pending')).toBe(true);
   await page.reload();await expect(page.locator('.topbar')).toBeVisible();await open();
   await press(button('Continue review'));
   await expect(combo('Review page')).toHaveValue('2');
   await expect(tally).toContainText('2 of 5 reviewed');
   await expect(preview('Page to keep',1)).toBeVisible();
   const commit=async()=>{
    const saving=page.waitForResponse(r=>r.url()===origin+'/api/evidence/'+source.id&&r.request().method()==='POST');
    await press(save);const reply=await saving;expect(reply.status()).toBe(200);
    await expect(review.getByText('Evidence review saved.',{exact:true})).toBeVisible();
    return (await reply.json()).evidence as Evidence;
   };
   const partial=await commit();
   expect(partial.jobStatus).toBe('review');
   expect(partial.pages[1].linkedPage).toEqual({evidenceId:f.evidenceId,page:1,version:f.evidenceVersion});
   await expect(batch).toContainText('3 of 6 reviewed');
   await step(4);await decide(4,'bound');await combo('Page 4 entry').selectOption(entry.id);
   await step(3);await decide(3,'replaced');await expect(save).toBeDisabled();
   const clear=combo('Replacement page').getByRole('option',{name:/This file.*Page 4.*Avery Chen/});
   await combo('Replacement page').selectOption({label:(await clear.innerText()).trim()});
   // A choice too long for the closed select is written out beneath it.
   if(viewport!.width<=360)await expect(review.locator('.full-choice')).toHaveText('This file · Page 4 · Avery Chen · B');
   await expect(preview('Selected page',3)).toBeVisible();await expect(preview('Page to keep',4)).toBeVisible();
   await f.capture('76-replacement-page',review);
   await step(5);await decide(5,'excluded');
   await step(4);await decide(4,'pending');await expect(save).toBeDisabled();
   await decide(4,'bound');await combo('Page 4 entry').selectOption(entry.id);
   await expect(save).toBeEnabled();
   const done=await commit();
   expect(done.jobStatus).toBe('complete');
   expect(done.pages.map(p=>p.status)).toEqual(['excluded','duplicate','replaced','bound','excluded']);
   expect(done.pages[2].linkedPage).toEqual({evidenceId:source.id,page:4,version:3});
   expect(done.pages[2].entryId).toBe(entry.id);
   await expect(batch).toContainText('6 of 6 reviewed');
   await expect(button('Continue review')).toHaveCount(0);
   await f.capture('77-reviewed-pages',batch);
   expect(await f.scores()).toEqual(before);
   const bundle=await f.send<Bundle>('/export');
   expect(bundle.audit.filter(a=>a.kind==='evidence-reviewed'&&JSON.parse(a.after_json!).id===source.id)).toHaveLength(2);
   await withRestoreSite(1,target=>withMobileOwner(target,async owner=>{
    const result=await owner.post('/api/restore',{headers:{Origin:target},data:{bundle}});
    expect(result.status(),await result.text()).toBe(200);
    const data=await snapshot(owner);
    expect(data.evidence.find(e=>e.id===source.id)?.pages).toEqual(done.pages);
    expect(data.scores).toHaveLength(before.length);
    const bytes=await owner.get('/api/evidence/'+source.id+'/file');
    expect(bytes.status()).toBe(200);expect(await bytes.body()).toEqual(buffer);
   }));
  }finally{await context.close();}
 });
});
