import {test as base,expect,type APIRequestContext,type Page} from '@playwright/test';
import {withMobileOwner} from './owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Event} from '../../src/domain/types';
import {createFaultGateway} from './fault-gateway';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`;
const password='Synthetic-mobile-test-password-83917';
type Gateway=Awaited<ReturnType<typeof createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({gateway:async({},use)=>{const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},baseURL:async({gateway},use)=>use(gateway.origin)});

async function json<T=any>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
 const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});
 expect(response.status(),path+' '+await response.text()).toBe(200);return response.json();
}
async function noOverflow(page:Page){expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);}
async function readableMarkControls(page:Page){
 const rows=page.locator('.mark-editor-row');
 expect(await rows.count()).toBeGreaterThan(0);
 for(const row of await rows.all()){
  const geometry=await row.evaluate(element=>{
   const bounds=element.getBoundingClientRect();
   const button=element.querySelector('button')!;
   const range=document.createRange();range.selectNodeContents(button);
   const text=range.getBoundingClientRect(),rect=button.getBoundingClientRect();
   const style=getComputedStyle(button),lineHeight=parseFloat(style.lineHeight);
   return {textHeight:text.height,lineHeight,buttonHeight:rect.height,buttonWidth:rect.width,
    textFits:text.left>=rect.left&&text.right<=rect.right,
    controlsFit:[...element.querySelectorAll('input,button')].every(control=>{const r=control.getBoundingClientRect();return r.left>=bounds.left&&r.right<=bounds.right&&r.height>=44;})};
  });
  expect(geometry.textHeight).toBeLessThanOrEqual(geometry.lineHeight+1);
  expect(geometry.buttonHeight).toBeGreaterThanOrEqual(44);
  expect(geometry.buttonWidth).toBeGreaterThanOrEqual(44);
  expect(geometry.textFits).toBe(true);expect(geometry.controlsFit).toBe(true);
 }
 await expect(page.getByRole('spinbutton',{name:/display order|tie order|rule version/i})).toHaveCount(0);
}
async function openClubs(page:Page){
 const toggle=page.getByRole('button',{name:'Toggle navigation',exact:true});
 if(await toggle.isVisible())await toggle.tap();
 await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Clubs',exact:true}).tap();
}
async function signIn(page:Page){
 await page.getByLabel('Email',{exact:true}).fill('owner@mobile.test');
 await page.getByLabel('Password',{exact:true}).fill(password);
 await submitOnlineAuthentication(page,'Sign in',false,true);
 await expect(page.locator('.topbar')).toBeVisible();
}
async function openPresets(page:Page){
 const advanced=page.getByRole('navigation',{name:'Administration sections',exact:true}).getByRole('button',{name:'Advanced settings',exact:true});
 await expect(advanced).toBeVisible();
 const tools=page.getByRole('navigation',{name:'Advanced administration sections',exact:true});
 if(!await tools.isVisible())await advanced.tap();
 await tools.getByRole('button',{name:'Scoring presets',exact:true}).tap();
}

test('phone preset editing creates a pinned version and recovers a lost save response',async({page,gateway},info)=>{
 test.setTimeout(180000);page.setDefaultTimeout(20000);
 const token=crypto.randomUUID(),presetId=`preset-${token}`,eventId=`event-${token}`;
 const original={...defaultPreset,id:presetId,name:`Synthetic rules ${token.slice(0,8)}`,version:1,marks:defaultPreset.marks.map(mark=>({...mark}))};
 const event:Event={id:eventId,name:`Synthetic pinned event ${token.slice(0,8)}`,date:new Date().toISOString().slice(0,10),timezone:'UTC',status:'draft',presetId,presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'};
 let pinnedRoundId='';
 await withMobileOwner(origin,async owner=>{
  await json(owner,'/admin/presets',{item:original});
  await json(owner,'/admin/events',{item:event});
  const data=await json<Bootstrap>(owner,'/bootstrap');
  expect(data.presets.filter(row=>row.id===presetId&&row.version===1)).toHaveLength(1);
  const round=data.rounds?.find(row=>row.eventId===eventId);
  expect(round,'the synthetic event should create its first round').toBeTruthy();
  expect(round).toMatchObject({presetId, presetVersion:1});
  pinnedRoundId=round!.id;
 });

 await page.setViewportSize({width:390,height:844});
 await page.goto('/');await signIn(page);await openClubs(page);await openPresets(page);
 const chooser=page.getByRole('combobox',{name:'Choose a format',exact:true});
 await chooser.selectOption(`${presetId}@1`);
 const form=page.locator('form').filter({has:page.getByLabel('Format name',{exact:true})});
 await expect(form.getByLabel('Version',{exact:true})).toHaveCount(0);
 await expect(form.getByLabel('Format name',{exact:true})).toHaveValue(original.name);
 await form.getByLabel('Format name',{exact:true}).fill(original.name+' revised');
 await form.getByLabel('Ends',{exact:true}).fill('8');
 await form.getByText('Advanced format settings',{exact:true}).click();
 await expect(form.getByLabel('Mark 1 symbol',{exact:true})).toHaveValue('X');
 await noOverflow(page);await readableMarkControls(page);
 await page.screenshot({path:info.outputPath('presets-marks-390.png'),fullPage:true});
 await page.setViewportSize({width:320,height:760});
 await noOverflow(page);await readableMarkControls(page);
 await page.screenshot({path:info.outputPath('presets-marks-320.png'),fullPage:true});
 await page.locator('.mark-editor-row').first().screenshot({path:info.outputPath('presets-first-mark-row-320.png')});

 // Drop the committed POST below browser routing so service-worker traffic is
 // included. Keep follow-up reads unavailable until pending state is visible.
 const posted:unknown[]=[];
 gateway.setFault('/api/admin/presets','drop-after-commit-then-hold','POST',()=>gateway.setFault('/api/bootstrap','offline','GET'));
 await form.getByRole('button',{name:'Save new format',exact:true}).tap();
 await expect.poll(()=>gateway.requests('/api/admin/presets').filter(row=>row.method==='POST'&&row.upstreamStatus===200&&row.dropped).length,{timeout:45000}).toBe(1);
 const postRecord=gateway.requests('/api/admin/presets').find(row=>row.method==='POST'&&row.dropped)!;
 posted.push(JSON.parse(postRecord.body));
 await expect.poll(()=>postRecord.upstreamStatus,{timeout:45000}).toBe(200);
 await expect.poll(()=>gateway.requests('/api/bootstrap').filter(row=>row.method==='GET'&&row.fault==='offline'&&row.dropped).length,{timeout:45000}).toBeGreaterThanOrEqual(1);
 await expect(form.getByRole('button',{name:'Retry format confirmation',exact:true})).toBeEnabled({timeout:45000});
 expect(postRecord.dropped).toBe(true);
 expect(posted).toHaveLength(1);
 expect(posted[0]).toMatchObject({item:{id:presetId,version:2,name:original.name+' revised',ends:8}});
 expect((posted[0] as {item:Record<string,unknown>}).item).not.toHaveProperty('_version');

 const committedData=await withMobileOwner(origin,owner=>json<Bootstrap>(owner,'/bootstrap'));
 expect(committedData.presets.filter(row=>row.id===presetId&&row.version===2)).toHaveLength(1);
 expect(committedData.presets.find(row=>row.id===presetId&&row.version===1)).toMatchObject({name:original.name,ends:original.ends,marks:original.marks});
 expect(committedData.presets.find(row=>row.id===presetId&&row.version===2)).toMatchObject({name:original.name+' revised',ends:8});
 expect(committedData.events.find(row=>row.id===eventId)).toMatchObject({presetId,presetVersion:1});
 expect(committedData.rounds?.find(row=>row.id===pinnedRoundId)).toMatchObject({presetId,presetVersion:1});

 gateway.setFault('/api/bootstrap',null,'GET');
 await page.reload();
 gateway.setFault('/api/admin/presets',null,'POST');
 await expect(page.locator('.topbar')).toBeVisible();
 await openPresets(page);
 const restoredChooser=page.getByRole('combobox',{name:'Choose a format',exact:true});
 await expect(restoredChooser).toHaveValue(`${presetId}@2`);
 await expect(restoredChooser.locator('option:checked')).toContainText('pending confirmation');
 const restoredForm=page.locator('form').filter({has:page.getByLabel('Format name',{exact:true})});
 await expect(restoredForm.getByRole('button',{name:'Retry format confirmation',exact:true})).toBeEnabled();
 await restoredForm.getByRole('button',{name:'Retry format confirmation',exact:true}).tap();
 await expect(restoredForm.getByRole('button',{name:'Save new format',exact:true})).toBeVisible();
 expect(posted).toHaveLength(1);

 const finalData=await withMobileOwner(origin,owner=>json<Bootstrap>(owner,'/bootstrap'));
 expect(finalData.presets.filter(row=>row.id===presetId&&row.version===2)).toHaveLength(1);
 expect(finalData.presets.find(row=>row.id===presetId&&row.version===1)).toMatchObject({name:original.name,ends:original.ends});
 expect(finalData.events.find(row=>row.id===eventId)).toMatchObject({presetId,presetVersion:1});
 expect(finalData.rounds?.find(row=>row.id===pinnedRoundId)).toMatchObject({presetId,presetVersion:1});
 const attempts=gateway.requests('/api/admin/presets').filter(row=>row.method==='POST');
 // Browsers may retry a socket closed before headers. Those attempts are held
 // below the application; only one POST reaches the server and every transport
 // attempt retains the exact original command.
 expect(attempts.filter(row=>row.upstreamStatus!==undefined)).toHaveLength(1);
 for(const attempt of attempts)expect(JSON.parse(attempt.body)).toEqual(posted[0]);
 await noOverflow(page);
});
