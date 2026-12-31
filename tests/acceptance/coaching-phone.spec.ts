import {expect,test,type Locator} from '@playwright/test';
import {coachingFixture} from './coaching-fixture';
import {workspace} from './progress-fixture';

test.use({trace:'off',video:'off',screenshot:'off'});
test('coaching opens straight on an archer, goal or note and keeps typing between sections',async({page,baseURL},info)=>{
 page.setDefaultTimeout(16000);
 const tools=await workspace(page,baseURL,info),{enter,nav,box,button,press}=tools,f=await coachingFixture(tools);
 const phone=page.viewportSize()!.width<=730;
 const sections=page.getByRole('navigation',{name:'Coaching sections'}),tab=(name:string)=>sections.getByRole('button',{name,exact:true});
 const season=page.getByRole('region',{name:'Season progress'}),detail=page.locator('#end-detail'),roundNotes=page.locator('#round-notes');
 const comparison=page.locator('#practice-comparison'),tracker=page.locator('#team-tracker'),goals=page.locator('#progress-goals');
 const review=page.getByRole('region',{name:'Individual round review'});
 const fits=async()=>expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
 const shot=async(name:string)=>{await fits();await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});};
 const only=async(name:string,shown:Locator)=>{
  await expect(tab(name)).toHaveAttribute('aria-pressed','true');await expect(sections.locator('[aria-pressed=true]')).toHaveCount(1);
  for(const part of [season,detail,comparison,tracker,goals])await expect(part).toBeVisible({visible:part===shown});
 };
 await page.goto('/');await enter();await nav('Coaching');await box('Archer').selectOption(f.first.id);
 const endNote=page.getByRole('textbox',{name:'Note',exact:true}),target=page.getByRole('spinbutton',{name:'Target',exact:true}),chooser=box('Goal to create or revise');
 if(!phone){
  // Wider screens keep everything on one page.
  await expect(sections).toBeHidden();await expect(page.getByRole('navigation',{name:'Progress views'})).toBeVisible();
  for(const part of [season,detail,comparison,tracker,goals,review])await expect(part).toBeVisible();
  await shot('season');
  await expect(page.getByText(/^Find a note/)).toBeHidden();
  await chooser.selectOption(f.goalId);await expect(target).toBeVisible();await expect(button('Edit goal')).toBeHidden();
  await fits();return;
 }
 await only('Season',season);
 expect(await page.evaluate(()=>document.documentElement.scrollHeight)).toBeLessThan(2600);
 for(const item of await sections.getByRole('button').all()){const size=(await item.boundingBox())!;expect(Math.min(size.width,size.height)).toBeGreaterThanOrEqual(44);}
 await shot('season');

 // A note is found by its words, whichever round, bow or end it belongs to.
 await press(tab('Notes'));await only('Notes',detail);
 await press(page.getByText('Find a note · 2',{exact:true}));await shot('notes');
 await press(button('Open end 3 note'));
 await expect(box('Individual entry')).toHaveValue(f.recurve.id);await expect(box('Individual round')).toHaveValue(f.rounds[2]);await expect(box('End')).toHaveValue('3');
 await expect(detail).toBeFocused();await expect(detail).toBeInViewport();await expect(detail).toContainText('Bow hand dropped on the last arrow.');
 await press(button('Open round note'));await expect(roundNotes).toBeFocused();await expect(roundNotes).toContainText('Steady pace all evening.');

 // Switching hides a section. It never clears what someone typed there.
 await endNote.fill('Half a thought');
 await press(tab('Goals'));await only('Goals',goals);await target.fill('288');
 await tab('Compare').focus();await page.keyboard.press('Enter');await only('Compare',comparison);await expect(tab('Compare')).toBeFocused();
 await press(tab('Goals'));await expect(target).toHaveValue('288');
 await press(tab('Notes'));await expect(endNote).toHaveValue('Half a thought');

 // Links between sections still land on, and focus, their target.
 await press(tab('Round'));await expect(review).toBeVisible();await shot('round');
 const links=review.getByRole('navigation',{name:'Round review sections'});
 await links.getByRole('link',{name:'Selected end and notes'}).focus();await page.keyboard.press('Enter');
 await only('Notes',detail);await expect(detail).toBeInViewport();await expect(detail).toBeFocused();
 await press(tab('Round'));await press(button('Review end 3 notes'));await only('Notes',detail);await expect(detail).toBeFocused();await expect(box('End')).toHaveValue('3');
 await press(tab('Round'));await press(links.getByRole('link',{name:'All ends'}));
 await links.getByRole('link',{name:'Selected end and notes'}).click();await only('Notes',detail);
 await page.goBack();await expect(tab('Round')).toHaveAttribute('aria-pressed','true');await expect(page.locator('#round-worksheet')).toBeInViewport();
 await press(tab('Round'));await press(links.getByRole('link',{name:'Practice comparison'}));await only('Compare',comparison);
 await press(comparison.getByRole('link',{name:'Season and setup'}));await only('Season',season);

 // A saved goal opens on its progress. Its form is one press away and stays open around a draft.
 await press(season.getByRole('button',{name:'Review goal'}));await only('Goals',goals);await expect(chooser).toHaveValue(f.goalId);
 await expect(page.getByRole('region',{name:'Goal progress'})).toBeVisible();await expect(target).toBeHidden();await shot('goal');
 await press(button('Edit goal'));await target.fill('275');
 await chooser.selectOption('');await expect(target).toHaveValue('288');
 await chooser.selectOption(f.goalId);await expect(target).toHaveValue('275');
 await press(button('Close goal editor'));await expect(target).toBeHidden();
 await press(button('Edit goal · Draft'));await expect(target).toHaveValue('275');

 // Turning the phone shows the whole page, then returns to the form in use.
 const size=page.viewportSize()!;
 await page.setViewportSize({width:844,height:size.width});await expect(sections).toBeHidden();
 for(const part of [season,detail,goals])await expect(part).toBeVisible();
 await box('End').selectOption('1');await endNote.focus();await page.setViewportSize(size);await only('Notes',detail);await expect(endNote).toHaveValue('Half a thought');

 // Another archer keeps the section, unless that archer has nothing there.
 await press(tab('Team tracker'));await box('Archer').selectOption(f.second.id);await only('Team tracker',tracker);
 await press(tracker.getByRole('button',{name:'Review Ben Oakes'}));await expect(tab('Round')).toHaveAttribute('aria-pressed','true');
 await expect(box('Individual entry')).toHaveValue(f.ben.id);await fits();
});

test('a two-bow choice, the archers table and the round log say everything they mean',async({page,baseURL},info)=>{
 page.setDefaultTimeout(16000);
 const tools=await workspace(page,baseURL,info),{enter,nav,box,button,press}=tools,f=await coachingFixture(tools);
 const width=page.viewportSize()!.width,tracker=page.locator('#team-tracker');
 await page.goto('/');await enter();await nav('Coaching');await box('Archer').selectOption(f.first.id);
 const tab=page.getByRole('navigation',{name:'Coaching sections'}).getByRole('button',{name:'Team tracker',exact:true});
 if(await tab.isVisible())await press(tab);
 await press(tracker.getByText('Comparison settings',{exact:true}));await press(button('All permitted archers'));
 const table=tracker.getByRole('table',{name:'Archers overview'});await expect.poll(()=>table.locator('tbody tr').count()).toBeGreaterThan(1);
 // Every cell in a row, including the name, sits on the same line.
 if(width>=1440)expect(new Set(await table.locator('tbody tr').first().locator('th,td').evaluateAll(cells=>cells.map(cell=>{const s=getComputedStyle(cell);return s.borderBottomWidth+s.borderBottomStyle+s.borderBottomColor;}))).size).toBe(1);
 await table.screenshot({path:info.outputPath('archers.png'),scale:'css'});
 await press(tracker.getByRole('button',{name:'Rounds',exact:true}));await press(tracker.getByText('Columns',{exact:true}));
 for(const name of ['Second half minus first half','Shot 3 minus shot 1'])await tracker.getByRole('checkbox',{name,exact:true}).check();
 const row=tracker.getByRole('table',{name:'Completed benchmark rounds'}).locator('tbody tr').filter({hasText:'Round 1'}).filter({hasText:f.first.name}).first();
 // 251 falls as 9s in the first eleven arrows, then 8s.
 await expect(row.locator('[data-label="Second half minus first half"]')).toHaveText('-11.00');
 await expect(tracker.locator('.tracker-rounds')).not.toContainText(/Half difference|Position difference/);
 await tracker.locator('.tracker-rounds').screenshot({path:info.outputPath('round-log.png'),scale:'css'});

 await nav('Score');const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/}),card=page.locator('.score-card');
 await expect(open.or(card).first()).toBeVisible();if(await open.isVisible())await press(open);
 const toggle=button('Change scoring context');
 if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')==='false')await press(toggle);
 const context=page.locator('#scoring-context'),choice=context.getByRole('combobox',{name:'Scoring assignment',exact:true}),full='Annabelle Featherstone #104 · Traditional longbow · Single record';
 await choice.selectOption({label:full});
 // Written out only where the closed select has no room.
 const written=context.locator('.full-choice');
 if(width<=430){
  await expect(written).toHaveText(full);await expect(written).toBeVisible();
  await choice.selectOption({label:'Ben Oakes #105 · Single record'});await expect(written).toBeHidden();await choice.selectOption({label:full});
 }
 expect(await context.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
 await context.screenshot({path:info.outputPath('assignment.png'),scale:'css'});
});
