import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';
import {audienceUrl} from '../../src/client/audience-handout';
import {signInOwner,smallEvent} from './small-event-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

test('every view shows the division before the first arrow, and followed archers stay after a reload',async({page,emptyOrigin:origin,hasTouch},info)=>{
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const capture=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await withMobileOwner(origin,async client=>{
  const data=await smallEvent(client,origin,{name:'Autumn Indoor',ends:2,arrowsPerEnd:3,archers:[
   {name:'Alex Bell',bow:'Recurve',division:'Junior'},{name:'Blair Cole',bow:'Compound',division:'Senior'},{name:'Casey Davis',bow:'Barebow',division:''}]});
  const event=await data.share();
  // Alex has part of an end. Nobody else has shot.
  await data.record(0,1,['9','8']);

  const standings=page.getByRole('table',{name:'Audience standings'});
  const row=(number:number)=>standings.getByRole('row').filter({hasText:'Archer '+number});
  async function audience(){
   await expect(row(302)).toContainText('Compound · Senior');
   await expect(row(302)).toContainText('No score received');
   // Showing the division must not rank anyone or count a score of zero.
   await expect(row(302).getByRole('cell').first()).toHaveText('—');
   await expect(row(302).locator('[data-label="Score"]')).toHaveText('—');
   await expect(row(303)).toContainText('Barebow · Awaiting division');
   await expect(row(301).locator('[data-label="Ends"]')).toContainText('0/2');
   await expect(row(301).locator('[data-label="Ends"]')).toContainText('End 1 started');
   await expect(row(302).locator('[data-label="Ends"]')).toHaveText('0/2');
  }
  await page.goto(audienceUrl(origin,event.publicToken!,'spectator'));
  await audience();
  const follow=(number:number)=>row(number).getByRole('button',{name:/^Follow /});
  await press(follow(302));await press(follow(301));await press(follow(301));
  await expect(follow(302)).toHaveAttribute('aria-pressed','true');
  await page.reload();
  await expect(follow(302)).toHaveAttribute('aria-pressed','true');
  await expect(follow(301)).toHaveAttribute('aria-pressed','false');
  await page.getByLabel('Show entries').selectOption('followed');
  await expect(standings.locator('tbody tr')).toHaveCount(1);
  const kept=await page.evaluate(()=>JSON.stringify({...localStorage}));
  for(const secret of [event.publicToken!,'Archer 302','302 ','Compound','Senior'])expect(kept.includes(secret)).toBe(false);
  await page.getByLabel('Show entries').selectOption('all');
  await capture('spectator');

  await page.goto(audienceUrl(origin,event.venueToken!,'venue'));
  await expect(button('Pause rotation')).toBeVisible();
  await press(button('Pause rotation'));
  const divisions:string[]=[];
  for(let i=0;i<3;i++){
   divisions.push(await standings.locator('tbody tr').first().innerText());
   if(divisions[i].includes('302')){
    await expect(page.getByRole('heading',{name:'Senior',exact:true})).toBeVisible();
    await capture('venue');
   }
   if(i<2){
    await press(button('Next page'));
    await expect.poll(()=>standings.locator('tbody tr').first().innerText()).not.toBe(divisions[i]);
   }
  }
  expect(divisions.map(text=>text.match(/30\d/)?.[0]).sort()).toEqual(['301','302','303']);

  await signInOwner(page,origin,!!hasTouch);
  const show=async(name:string)=>{
   const menu=button('Toggle navigation');
   if(await menu.isVisible())await press(menu);
   await press(page.getByRole('navigation').getByRole('button',{name,exact:true}));
  };
  await expect(page.locator('.topbar')).toBeVisible();
  await show('Results');
  await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(event.id);
  const results=page.getByRole('table',{name:'Round standings'}).getByRole('row');
  const blair=results.filter({hasText:'Blair Cole'});
  await expect(blair).toContainText('Senior');await expect(blair).toContainText('No scores');
  await expect(blair.locator('td').first()).toHaveText('—');
  await expect(results.filter({hasText:'Alex Bell'})).toContainText('In progress · End 1 started');
  // The page below also holds the share links, so keep only the standings.
  await page.locator('section.panel').filter({has:page.getByRole('table',{name:'Round standings'})}).screenshot({path:info.outputPath('results.png'),scale:'css',animations:'disabled'});

  await show('Events');
  await press(button('Open event '+event.name));await press(button('Live scoring'));
  const live=page.getByRole('region',{name:'Live scores',exact:true}).locator('tbody tr');
  await expect(live).toHaveCount(3);
  await expect(live.filter({hasText:'Blair Cole'})).toContainText('Compound');
  // Each name starts at the edge of its button, in line with the others.
  const offsets=await page.locator('.live-scroll tbody th button').evaluateAll(items=>items.map(item=>{
   const text=document.createRange();text.selectNodeContents(item.firstChild!);
   return text.getBoundingClientRect().left-item.getBoundingClientRect().left-parseFloat(getComputedStyle(item).paddingLeft);
  }));
  expect(offsets).toHaveLength(3);
  for(const offset of offsets)expect(Math.abs(offset)).toBeLessThan(3);
  await capture('live');
 });
});
