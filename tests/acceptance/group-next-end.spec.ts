import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';
import {signInOwner,smallEvent} from './small-event-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

test('the last archer in a finished group leads on to the next end',async({page,emptyOrigin:origin,hasTouch},info)=>{
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const heading=page.locator('.score-card h2'),end=page.getByLabel('Current end',{exact:true});
 const marks=page.getByLabel('Current end marks').getByRole('button');
 const saved=page.getByRole('status',{name:'Current end save status'});
 const key=(symbol:string)=>page.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true});
 const main=page.locator('.scoring .next-archer');
 const review=page.getByRole('button',{name:/unfinished · Review group$/});
 await withMobileOwner(origin,async client=>{
  const data=await smallEvent(client,origin,{name:'Saturday practice',ends:2,arrowsPerEnd:1,archers:[
   {name:'Alex Bell',bow:'Recurve',division:'Open'},{name:'Blair Cole',bow:'Compound',division:'Open'},{name:'Casey Davis',bow:'Recurve',division:'Open'}]});
  await signInOwner(page,origin,!!hasTouch);
  const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(heading)).toBeVisible({timeout:16000});
  if(await open.isVisible())await press(open);
  await press(page.getByRole('button',{name:/^Change group,/}));
  await press(page.getByRole('dialog').getByRole('button').filter({hasText:data.group.name}));
  await expect(button('Change group, '+data.group.name)).toBeVisible();
  const names=data.roster;
  async function score(index:number,symbol:string){
   await expect(heading).toHaveText(names[index]);
   await press(key(symbol));
   await expect(marks).toHaveText([symbol]);
   await expect(saved).toContainText('Received by server',{timeout:20000});
   // Finishing an end never moves the keeper on.
   await expect(heading).toHaveText(names[index]);
  }
  // Pressing the main button must leave every record exactly as it was.
  async function onward(label:string){
   const before=await data.scores();
   await expect(main).toHaveText(label);
   await press(button(label));
   return async()=>expect(await data.scores()).toEqual(before);
  }

  await expect(end).toHaveValue('1');
  await score(0,'9');
  await (await onward('Next Archer'))();
  // Skip the second archer, so the last one cannot finish the group.
  await expect(heading).toHaveText(names[1]);
  await press(button('Next Archer'));
  await score(2,'8');
  await expect(main).toHaveText('Next Archer');
  await expect(review).toHaveText('1 unfinished · Review group');
  await press(button('Next Archer'));
  await expect(heading).toHaveText(names[0]);await expect(end).toHaveValue('1');
  await press(button('Next Archer'));
  await score(1,'7');
  // Everyone is finished, but this is not the last archer.
  await expect(main).toHaveText('Next Archer');
  await press(button('Next Archer'));
  await expect(heading).toHaveText(names[2]);
  await expect(main).toHaveText('Go to end 2');
  await expect(review).toHaveCount(0);
  await page.screenshot({path:info.outputPath('group-finished.png'),scale:'css',animations:'disabled'});
  const unchanged=await onward('Go to end 2');
  await expect(end).toHaveValue('2');await expect(heading).toHaveText(names[0]);
  await expect(marks).toHaveCount(0);
  await unchanged();

  for(const [i,symbol] of ['10','9','X'].entries()){
   await score(i,symbol);
   if(i<2)await press(button('Next Archer'));
  }
  // It is on screen where the last arrow was entered, with no scrolling.
  if(info.project.name==='iphone-webkit')await expect(main).toBeInViewport({ratio:1});
  // There is no end 3, so the last action opens the card.
  const card=page.getByRole('dialog',{name:names[2]+' · Scorecard'});
  const untouched=await onward('Review scorecard');
  await expect(card).toBeVisible();
  await press(card.getByRole('button',{name:'Back to scoring'}));
  await expect(heading).toHaveText(names[2]);await expect(end).toHaveValue('2');
  await untouched();
  expect(await data.scores()).toHaveLength(6);
 });
});
