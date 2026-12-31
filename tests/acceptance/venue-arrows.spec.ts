import {expect,type Locator,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';
import {audienceUrl} from '../../src/client/audience-handout';
import {signInOwner,smallEvent} from './small-event-fixture';

// Links stay out of the artifacts. Capture only the scoreboards.
test.use({trace:'off',screenshot:'off',video:'off'});
const sizes=[[1280,720],[1440,900],[1920,1080]] as const;
const names=['Alexandria Montgomery-Featherstonehaugh','Bartholomew van der Westhuizen','Casey Davis','Dominique Fitzgerald-Okonkwo','Evangeline Papadimitriou-Castellanos','Frankie Hall','Guadalupe Hernández de la Cruz','Harper Ingram'];

test('an organizer shows the latest arrows on the venue screen and takes them off again',async({page,emptyOrigin:origin,hasTouch},info)=>{
 const desktop=info.project.name==='desktop-chromium';
 const press=(control:Locator)=>hasTouch?control.tap({timeout:12_000}):control.click({timeout:12_000});
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 await withMobileOwner(origin,async client=>{
  const archers=names.map((name,i)=>({name,bow:i%2?'Compound':'Recurve',division:'Open'}));
  const data=await smallEvent(client,origin,{name:'Autumn Indoor',ends:10,arrowsPerEnd:3,archers}),event=await data.share();
  for(const [i,marks] of [['X','8','9'],['10','9','9'],['9','M','8'],['8','8','8'],['7','8','9'],['7','7','8']].entries()){
   await data.record(i,1,['9','9','9']);await data.record(i,2,marks);
  }
  const venueLink=audienceUrl(origin,event.venueToken!,'venue');
  const board=await page.context().newPage(),other=await page.context().newPage();
  const table=(view:Page)=>view.getByRole('table',{name:'Audience standings'});
  const row=(name:string)=>table(board).getByRole('row').filter({hasText:name});
  const label=board.getByText('Arrows low to high',{exact:true}),arrows=board.locator('.venue-arrows');
  const venue=async()=>JSON.stringify(await(await client.get('/api/public/'+event.venueToken)).json());
  async function capture(name:string){
   for(const [width,height] of desktop?sizes:[[0,0]] as const){
    if(width)await board.setViewportSize({width,height});
    // Let the page size settle for this screen.
    if(width)await expect(table(board).locator('tbody tr')).toHaveCount(6);
    const fit=await board.evaluate(()=>({
     x:document.documentElement.scrollWidth-innerWidth,y:document.documentElement.scrollHeight-innerHeight,
     cut:[...document.querySelectorAll('.venue-rankings td')].filter(cell=>cell.scrollWidth>cell.clientWidth+1).length,
     // Every run of arrows stays on one line.
     broken:[...document.querySelectorAll('.venue-arrows')].filter(item=>new Set([...item.getClientRects()].map(rect=>Math.round(rect.top))).size>1).length,
    }));
    await board.screenshot({path:info.outputPath(name+(width&&width!==1440?'-'+width+'x'+height:'')+'.png'),fullPage:!width,scale:'css',animations:'disabled'});
    expect(fit.x).toBeLessThanOrEqual(1);expect(fit.cut).toBe(0);expect(fit.broken).toBe(0);
    // With the setting off the layout is the earlier one, which these long names overfill slightly.
    if(width&&name!=='off')expect(fit.y).toBeLessThanOrEqual(1);
   }
  }
  // Names are the longest text the screen can show.
  const settings=await client.get('/api/event-management/'+event.id+'/operations/audience');
  const {version,spectatorToken,venueToken,...current}=(await settings.json()).audience;
  expect(current.settings).not.toHaveProperty('venueArrows');
  const named=await client.post('/api/events/'+event.id+'/audiences',{headers:{Origin:origin},data:{...current,venueIdentity:'names',commandId:crypto.randomUUID(),expectedVersion:version,reason:'Show names'}});
  expect(named.status()).toBe(200);

  await board.goto(venueLink);
  await press(board.getByRole('button',{name:'Pause rotation',exact:true}));
  await expect(row('Casey Davis')).toContainText('End 2');
  await expect(arrows).toHaveCount(0);await expect(label).toHaveCount(0);
  expect(await venue()).not.toMatch(/lastArrows|symbols/);
  await capture('off');

  await page.bringToFront();
  await signInOwner(page,origin,!!hasTouch);await expect(page.locator('.topbar')).toBeVisible();
  const show=async(name:string)=>{
   const menu=button('Toggle navigation');
   if(await menu.isVisible())await press(menu);
   await press(page.getByRole('navigation').getByRole('button',{name,exact:true}));
  };
  await show('Results');
  await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(event.id);
  const form=page.getByRole('form',{name:'Audience settings',exact:true}),choice=form.getByRole('checkbox',{name:'Venue latest arrows',exact:true});
  await expect(choice).not.toBeChecked();await press(choice);await expect(choice).toBeChecked();
  await press(form.getByRole('button',{name:'Save audience settings',exact:true}));
  await expect(form.getByText('Saved.',{exact:true})).toBeVisible();await expect(choice).toBeChecked();
  await form.screenshot({path:info.outputPath('control.png'),scale:'css',animations:'disabled'});

  await board.bringToFront();
  await expect(row('Casey Davis')).toContainText('End 2 · M / 8 / 9',{timeout:15000});
  await expect(row('Alexandria')).toContainText('8 / 9 / X');
  await expect(label).toBeVisible();
  await expect(arrows).toHaveCount(6);
  await capture('on');
  // An archer without a counted arrow shows none, on the next page of the rotation.
  await press(board.getByRole('button',{name:'Next page',exact:true}));
  await expect(row('Harper Ingram')).toContainText('No score received');
  await expect(row('Harper Ingram').locator('.venue-arrows')).toHaveCount(0);
  await press(board.getByRole('button',{name:'Previous page',exact:true}));
  await expect(row('Casey Davis')).toBeVisible();
  // Spectators see the same totals and never the arrows.
  await other.goto(audienceUrl(origin,event.publicToken!,'spectator'));
  await expect(table(other).getByRole('row')).toHaveCount(9);
  await expect(table(other)).not.toContainText(/\d \/ \d/);
  expect(JSON.stringify(await(await client.get('/api/public/'+event.publicToken)).json())).not.toMatch(/lastArrows|symbols/);
  await other.close();

  // Correct Casey's miss in the event's own review form.
  await page.bringToFront();
  await show('Events');await press(button('Open event '+event.name));await press(button('Live scoring'));
  const field=page.getByRole('region',{name:'Live scores',exact:true});
  await press(field.locator('tbody tr').filter({hasText:'Casey Davis'}).locator('th button'));
  const detail=page.getByRole('region',{name:'Casey Davis records',exact:true});
  await press(detail.getByRole('button',{name:'Correct score',exact:true}));
  const correction=detail.getByRole('form',{name:'Score correction editor',exact:true});
  await correction.getByRole('combobox',{name:'Corrected arrow 2',exact:true}).selectOption('10');
  await correction.getByRole('textbox',{name:'Reason',exact:true}).fill('The arrow was found in the ten.');
  await press(correction.getByRole('button',{name:'Apply correction',exact:true}));
  await expect.poll(async()=>(await data.scores()).find(score=>score.entryId===data.entries[2].id&&score.end===2)?.revision).toBe(2);
  await board.bringToFront();
  await expect(row('Casey Davis')).toContainText('End 2 · 8 / 9 / 10',{timeout:15000});
  await expect(row('Casey Davis').getByRole('cell').nth(2)).toHaveText('54');

  // Turn it off from the event's audience controls.
  await page.bringToFront();
  await press(button('Event details'));await press(button('Audience controls'));
  const sharing=page.getByRole('form',{name:'Event audience settings',exact:true}),same=sharing.getByRole('checkbox',{name:'Show latest arrows on the venue display',exact:true});
  await expect(same).toBeChecked();await press(same);await expect(same).not.toBeChecked();
  await press(sharing.getByRole('button',{name:'Save audience settings',exact:true}));
  await expect(page.getByText('Event change received.',{exact:true})).toBeVisible();
  expect(await venue()).not.toMatch(/lastArrows|symbols/);
  await board.bringToFront();
  await expect(arrows).toHaveCount(0,{timeout:15000});await expect(label).toHaveCount(0);
  await expect(row('Casey Davis').locator('small')).toHaveText('Recurve · Tied');await expect(row('Casey Davis').getByRole('cell').nth(2)).toHaveText('54');

  if(!desktop)return;
  // Six arrows, two digit values and long names on each display size.
  const six=await smallEvent(client,origin,{name:'Six arrow round',ends:12,arrowsPerEnd:6,archers}),opened=await six.share();
  for(let i=0;i<6;i++)for(let end=1;end<=10;end+=9)await six.record(i,end,i%2?['10','10','X','10','X',i===1?'10':'9']:['10','9',i?'M':'9','10','X','8']);
  const saved=await client.post('/api/events/'+opened.id+'/audiences',{headers:{Origin:origin},data:{commandId:crypto.randomUUID(),expectedVersion:opened._version,reason:'Six arrow screen',participantLive:false,spectatorLive:false,venueLive:true,
   spectatorIdentity:'numbers',venueIdentity:'names',settings:{...opened.audience,reducedMotion:true,venueArrows:true}}});
  expect(saved.status()).toBe(200);
  await board.goto(audienceUrl(origin,opened.venueToken!,'venue'));
  await expect(board.locator('.venue-board.reduced-motion')).toBeVisible();
  await press(board.getByRole('button',{name:'Pause rotation',exact:true}));
  await expect(row('Bartholomew')).toContainText('End 10 · 10 / 10 / 10 / 10 / X / X');
  await expect(row('Casey Davis')).toContainText('M / 8 / 9 / 10 / 10 / X');
  await capture('six');
  // The longest lead change, with its arrows, still fits each screen.
  await six.record(0,11,['X','10','X','10','10','X']);
  const highlights=board.getByRole('complementary',{name:'Division highlights'});
  await expect(highlights).toContainText('takes the lead',{timeout:15000});
  await expect(highlights).toContainText('End 11 received · 10 / 10 / 10 / X / X / X');
  await capture('six-lead');
 });
});
