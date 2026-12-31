import {expect,test,type Page} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {Entry,Event,Person,Preset} from '../../src/domain/types';
import {openSection,workspace} from './progress-fixture';

test('analysis settings for a round follow the person and never replace a different choice unseen',async({page,browser,baseURL},info)=>{
 const first=await workspace(page,baseURL,info),{boot,uuid,create,snapshot}=first;
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Ten ends',ends:10,arrowsPerEnd:3});
 const event=await create<Event>('events',{id:uuid(),name:'Thursday practice',date:'2026-12-10',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'names',venueIdentity:'names'});
 const person=await create<Person>('people',{id:uuid(),name:'Robin T.',bowTypes:['Recurve'],fields:{},coachIds:[boot.user.id],guardianIds:[]});
 await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:'12',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:true});
 const other=await browser.newContext(info.project.use),laptop=await other.newPage();
 try{
  const tools=(view:Page)=>{
   const review=view.getByRole('region',{name:'Individual round review'}),form=review.locator('#review-definitions');
   const press=async(l:ReturnType<Page['locator']>)=>{if(info.project.use.hasTouch)await l.tap();else await l.click();};
   return {review,form,press,choice:review.getByRole('region',{name:'Choose analysis settings'}),
    threshold:form.getByLabel('Diagnostic low-shot threshold'),summary:review.getByText(/^Highlighted arrows scored/),
    apply:async(value:string)=>{
     await form.getByLabel('Diagnostic low-shot threshold').fill(value);
     await expect(form.getByLabel('Diagnostic low-shot threshold')).toHaveValue(value);
     await press(form.getByRole('button',{name:'Apply diagnostic definitions'}));
     await expect(form.getByRole('status',{name:'Diagnostic settings status'})).toHaveText('Diagnostic definitions applied and saved on this device.');
    }};
  };
  const open=async(view:Page,tool:ReturnType<typeof tools>)=>{
   const button=(name:string)=>view.getByRole('button',{name,exact:true});
   if(await button('Toggle navigation').isVisible())await tool.press(button('Toggle navigation'));
   await tool.press(button('Coaching'));
   await view.getByRole('combobox',{name:'Archer',exact:true}).selectOption(person.id);
   await openSection(view,'Round');await tool.press(tool.form.locator('> summary'));
  };
  await page.goto('/');await first.enter();
  const phone=tools(page);await open(page,phone);
  // The second device signs in to the same account.
  await laptop.goto('/');
  await first.enter(false,laptop);
  const second=tools(laptop);await open(laptop,second);

  const saved=async()=>(await snapshot()).reviewSettings!.map(s=>[s.revision,s.metrics.lowShotThreshold]);
  await phone.form.getByLabel('Opening start end').fill('2');
  await phone.apply('4');
  await expect.poll(saved).toEqual([[1,4]]);
  // Nothing to do on the other device.
  await expect(second.summary).toContainText('scored 4 points or fewer');
  await expect(second.threshold).toHaveValue('4');
  await expect(second.form.getByLabel('Opening start end')).toHaveValue('2');
  await expect(second.choice).toHaveCount(0);

  // The phone goes offline and applies its own. The laptop saves something else.
  await page.context().setOffline(true);
  await phone.apply('3');
  await expect(phone.summary).toContainText('scored 3 points or fewer');
  await second.apply('7');
  await expect.poll(saved).toEqual([[2,7]]);
  await page.context().setOffline(false);
  await expect(phone.choice).toBeVisible();
  await expect(phone.summary).toContainText('scored 3 points or fewer');
  await expect(phone.choice.getByRole('row')).toHaveText(['SettingThis deviceYour account','Low-shot threshold37']);
  expect(await saved()).toEqual([[2,7]]);
  await phone.choice.scrollIntoViewIfNeeded();
  await first.capture('settings-choice',phone.choice);
  await page.screenshot({path:info.outputPath('settings-choice-page.png'),animations:'disabled',scale:'css'});
  await phone.press(phone.choice.getByRole('button',{name:'Keep this device’s settings'}));
  await expect(phone.choice).toHaveCount(0);
  await expect.poll(saved).toEqual([[3,3]]);
  await expect(second.summary).toContainText('scored 3 points or fewer');

  // The other answer: take the account's settings, with nothing more to save.
  await page.context().setOffline(true);
  await phone.apply('1');
  await second.apply('6');
  await expect.poll(saved).toEqual([[4,6]]);
  await page.context().setOffline(false);
  await phone.press(phone.choice.getByRole('button',{name:'Use your account’s settings'}));
  await expect(phone.choice).toHaveCount(0);
  await expect(phone.summary).toContainText('scored 6 points or fewer');
  await expect(phone.threshold).toHaveValue('6');
  expect(await saved()).toEqual([[4,6]]);
  await phone.form.screenshot({path:info.outputPath('settings-form.png'),animations:'disabled',scale:'css'});
 }finally{await other.close();}
});
