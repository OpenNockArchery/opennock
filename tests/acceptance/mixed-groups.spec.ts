import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import type {Bootstrap} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
test('score two mixed-bow groups in the same round without mixing their arrows',async({page,emptyOrigin:origin},info)=>{
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const snapshot=async()=>await (await page.request.get(origin+'/api/bootstrap')).json() as Bootstrap;
 await withMobileOwner(origin,async()=>{});
 await page.goto(origin);
 await page.getByLabel('Email',{exact:true}).fill(owner.email);
 await page.getByLabel('Password',{exact:true}).fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
 await press(button('Set up a practice'));
 await press(button('Continue without a club'));
 const guide=page.getByRole('region',{name:'Club setup guide'});
 await expect(guide.getByRole('combobox',{name:'Bow type',exact:true})).toHaveCount(0);
 await expect(guide.locator('textarea:visible')).toHaveCount(0);
 const people=[['Robin','Recurve','1','10'],['Ali','Compound','2','9'],['Kai','Barebow','1','8'],['Sol','Recurve','2','7']];
 for(const [index,[name,bow]] of people.entries()){
  if(index)await press(button('Add another archer'));
  await guide.getByLabel('Archer '+(index+1),{exact:true}).fill(name);
  await guide.getByRole('combobox',{name:'Bow for '+name,exact:true}).selectOption(bow);
 }
 await press(button('Review names'));await press(button('Add 4 archers and continue'));
 await guide.getByLabel('Distance',{exact:true}).fill('18');
 await press(guide.getByText('Edit groups',{exact:true}));
 for(const [name,,group] of people)if(group==='2')await guide.getByRole('combobox',{name:'Group for '+name}).selectOption(group);
 await expect(guide.getByText('2 scoring groups')).toBeVisible();
 await expect(guide.getByLabel(/time\s*slot|lane time|group time/i)).toHaveCount(0);
 await expect(guide.locator('input[type="time"]:visible,input[type="datetime-local"]:visible')).toHaveCount(0);
 await expect(button('Start scoring')).toBeEnabled();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
 // Let the mobile tap highlight fade before capturing the settled layout.
 if(info.project.use.hasTouch)await page.waitForTimeout(350);
 await page.screenshot({path:info.outputPath('22-groups.png'),fullPage:true,animations:'disabled',scale:'css'});
 await press(guide.getByText('Edit practice',{exact:true}));
 await guide.getByLabel('Ends',{exact:true}).fill('1');
 await guide.getByLabel('Arrows per end',{exact:true}).fill('1');
 await press(button('Start scoring'));await expect(button('Next Archer')).toBeVisible({timeout:35000});
 const data=await snapshot();
 expect(data.groups).toHaveLength(2);
 expect(data.groups.every(g=>g.laneId===null)).toBe(true);
 expect(data.laneVisits.length).toBeGreaterThan(0);
 expect(data.laneVisits.every(v=>v.laneId===null)).toBe(true);
 expect(data.entries).toHaveLength(4);
 expect(new Set(data.groups.map(g=>g.eventId)).size).toBe(1);
 for(const [name,bow,group] of people){
  const entry=data.entries.find(e=>e.name===name)!;
  expect(entry.bow).toBe(bow);
  expect(data.groups.filter(g=>g.entryIds.includes(entry.id)).map(g=>g.name)).toEqual(['Group '+group]);
 }
 await press(page.locator('.topbar .brand'));
 await expect(page.getByRole('heading',{name:'Home',exact:true})).toBeVisible();
 await expect(page.getByText('Club workspace')).toHaveCount(0);
 await page.screenshot({path:info.outputPath('23-home.png'),fullPage:true,animations:'disabled',scale:'css'});
 await press(button('Resume scoring'));
 const scored=new Set<string>();
 for(const group of ['1','2']){
  await press(page.getByRole('button',{name:/^Change group,/}));
  await press(page.getByRole('dialog',{name:'Change group'}).getByRole('button').filter({hasText:'Group '+group}));
  await expect(button('Change group, Group '+group)).toBeVisible();
  const details=page.locator('.entry-summary');
  await press(details.locator('summary'));
  await expect(details).toContainText('Group '+group+' · 18m');
  await expect(details).not.toContainText(/unassigned|lane unknown/i);
  await press(details.locator('summary'));
  for(let i=0;i<2;i++){
   const name=(await page.locator('.score-card h2').innerText()).trim();
   const archer=people.find(p=>p[0]===name)!;
   expect(archer[2]).toBe(group);expect(scored.has(name)).toBe(false);
   await press(page.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:archer[3],exact:true}));
   await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText([archer[3]]);
   scored.add(name);
   if(i===0){
    await press(button('Next Archer'));
    await expect(page.locator('.score-card h2')).not.toHaveText(name);
   }
  }
 }
 expect(scored.size).toBe(4);
 await expect.poll(async()=>(await snapshot()).scores.length).toBe(4);
 const final=await snapshot();
 for(const [name,,,mark] of people){
  const id=data.entries.find(e=>e.name===name)!.id;
  expect(final.scores.find(s=>s.entryId===id)?.marks.map(mark=>mark.symbol)).toEqual([mark]);
 }
});
