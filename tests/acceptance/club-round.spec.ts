import {test,expect,type Page,type Locator} from '@playwright/test';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from '../mobile/owner-fixture';
import type {Bootstrap} from '../../src/domain/types';

// A paper tally, independent of the application scoring and sorting functions.
// Four distinct series include a miss, a zero-point end, X, ties and duplicates.
const cards=[
  {name:'Lee',ends:['8 10 9','9 X 10','8 8 8','7 8 10','10 9 9','8 X 9','9 7 8','10 10 8','8 9 10','X X 10'],total:269},
  {name:'Maya',ends:['7 M 8','7 8 8','8 9 10','X 9 8','9 9 10','10 8 10','7 6 9','9 8 8','7 9 9','10 9 X'],total:249},
  {name:'Owen',ends:['M M M','8 8 9','7 9 6','8 9 9','M 7 9','7 7 9','9 9 9','8 10 7','6 8 9','9 8 10'],total:214},
  {name:'Priya',ends:['10 X 9','10 8 9','9 10 X','9 9 9','8 10 10','X 10 8','9 10 10','9 X 10','10 9 X','10 10 X'],total:285},
];
const value=(s:string)=>s==='M'?0:s==='X'?10:Number(s);
const sum=(s:string)=>s.split(' ').reduce((n,symbol)=>n+value(symbol),0);
const keyOrder=['M','1','2','3','4','5','6','7','8','9','10','X'];

async function layout(page:Page){
  const sizes=await page.evaluate(()=>{
    const root=document.documentElement;
    const small=Array.from(document.querySelectorAll('.scoring button, .scoring select, .scoring input, .scoring summary')).filter(e=>{
      const rect=e.getBoundingClientRect();
      return !!rect.width && !!rect.height && (rect.width<43.99||rect.height<43.99);
    }).map(e=>e.getAttribute('aria-label')??e.textContent?.slice(0,32));
    return {overflow:root.scrollWidth-root.clientWidth,small};
  });
  expect(sizes.overflow).toBeLessThanOrEqual(1);
  expect(sizes.small).toEqual([]);
}

test('club setup to published ten-end scorecards with offline restart and recovery',async({page,context,baseURL},info)=>{
  if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use the isolated local Worker.');
  for(const card of cards)expect(card.ends.reduce((n,s)=>n+sum(s),0),card.name).toBe(card.total);
  page.setDefaultTimeout(16000);
  const pageErrors:string[]=[];
  page.on('pageerror',error=>pageErrors.push(error.name));
  const project=info.project.name;
  const initial=String.fromCharCode(65+info.config.projects.findIndex(p=>p.name===project));
  const names=cards.map(c=>c.name+' '+initial+'.');
  const eventName='Autumn practice '+initial;
  const email='keeper-'+crypto.randomUUID()+'@acceptance.test',password=crypto.randomUUID()+'a9!';
  const user={email,name:'Jamie K.'};
  // Only enrollment uses fixture APIs. All setup, scoring, edits and publication
  // happen through the same controls a keeper or organizer uses.
  const invitation=await withMobileOwner(baseURL,async owner=>{
    const result=await owner.post('/api/admin/invites',{headers:{Origin:baseURL},data:{...user,roles:['admin']}});
    expect(result.status()).toBe(200);return result.json() as Promise<{token:string}>;
  });
  const accepted=await page.request.post('/api/invites/accept',{headers:{Origin:baseURL},data:{...user,password,token:invitation.token}});
  expect(accepted.status()).toBe(200);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const press=async(target:Locator)=>{if(info.project.use.hasTouch)await target.tap();else await target.click();};
  const capture=async(name:string)=>{
    await layout(page);
    await page.screenshot({path:info.outputPath(name+'.png'),fullPage:!(await page.getByRole('dialog').isVisible()),scale:'css',animations:'disabled'});
  };
  const navigate=async(name:string)=>{
    if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
    await press(button(name));
  };
  const snapshot=async()=>{
    const r=await page.request.get('/api/bootstrap');expect(r.status()).toBe(200);return await r.json() as Bootstrap;
  };
  const login=async(offline=false)=>{
    await page.getByLabel('Email',{exact:true}).fill(email);
    await page.getByLabel('Password',{exact:true}).fill(password);
    if(offline)await press(button('Sign in'));else await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
    await expect(page.locator('.topbar')).toBeVisible();
  };
  await page.goto('/');await login();
  if(await button('Set up a practice').isVisible())await press(button('Set up a practice'));
  else {await navigate('Clubs');await press(button('Set up a practice'));}
  const guide=page.getByRole('region',{name:'Club setup guide'});
  await expect(guide.getByRole('button',{name:/Create club|Continue to archers/})).toBeVisible();
  if(await guide.getByRole('combobox',{name:'Club',exact:true}).count())await guide.getByRole('combobox',{name:'Club',exact:true}).selectOption('');
  await guide.getByLabel('Club name',{exact:true}).fill('Autumn Archers '+initial);
  await expect(guide.getByRole('button',{name:'Create club'})).toBeEnabled();
  await capture('00-club');
  await press(guide.getByRole('button',{name:'Create club',exact:true}));
  await expect(guide.getByRole('heading',{name:'Who’s shooting?'})).toBeVisible();
  if(await guide.getByRole('button',{name:'Add names'}).isVisible())await press(guide.getByRole('button',{name:'Add names'}));
  const bows=['Recurve','Compound','Barebow','Recurve'];
  for(const [i,name] of names.entries()){
   if(i)await press(guide.getByRole('button',{name:'Add another archer'}));
   await guide.getByLabel('Archer '+(i+1),{exact:true}).fill(name);
   await guide.getByRole('combobox',{name:'Bow for '+name,exact:true}).selectOption(bows[i]);
  }
  await capture('00-archers');
  await press(guide.getByRole('button',{name:'Review names'}));
  await expect(guide.getByRole('listitem').filter({hasText:names[0]})).toHaveCount(1);
  await expect(guide.getByRole('button',{name:'Add 4 archers and continue'})).toBeEnabled();
  await capture('00-review');
  await press(guide.getByRole('button',{name:'Add 4 archers and continue'}));
  await expect(guide.getByText(names.join(', '),{exact:true})).toBeVisible();
  await expect(guide.getByText('You’re scoring')).toBeVisible();
  await expect(guide.getByLabel('Distance',{exact:true})).toBeEmpty();
  await guide.getByLabel('Distance',{exact:true}).fill('18');
  await expect(guide.getByRole('button',{name:'Start scoring'})).toBeEnabled();
  await capture('01-setup');
  await press(guide.getByText('Edit practice',{exact:true}));
  await guide.getByLabel('Practice name',{exact:true}).fill(eventName);
  await guide.getByLabel('Shared division (optional)').fill('Open');
  await press(guide.getByText('Edit practice',{exact:true}));
  await expect(guide.getByText('10 ends of 3 arrows · Open')).toBeVisible();
  await press(guide.getByRole('button',{name:'Start scoring',exact:true}));
  await expect(button('Next Archer')).toBeVisible({timeout:30000});
  const data=await snapshot(),event=data.events.find(e=>e.name===eventName)!;
  const entries=data.entries.filter(e=>e.eventId===event.id);
  expect(entries).toHaveLength(4);
  const group=data.groups.find(g=>g.eventId===event.id)!;
  const users=entries.map(e=>data.people.find(person=>person.id===e.archerId));
  expect(users.map(p=>p?.name).sort()).toEqual([...names].sort());
  for(const [i,name] of names.entries())expect(entries.find(e=>e.name===name)?.bow).toBe(bows[i]);
  expect(users.every(p=>p?.source==='quick-archers')).toBe(true);
  await press(page.locator('.connection'));
  await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
  await press(button('Close device status'));
  await press(page.getByRole('button',{name:/^Change group,/}));
  const groups=page.getByRole('dialog',{name:'Change group'});
  await groups.getByLabel('Find a group').fill(group.name);
  await capture('01-groups');
  await press(groups.getByRole('button').filter({hasText:group.name}));
  await expect(page.getByRole('button',{name:'Change group, '+group.name})).toBeVisible();
  await expect(page.getByRole('group',{name:'Arrow value keypad'}).getByRole('button')).toHaveText(keyOrder);
  const heading=page.locator('.score-card h2');
  const marks=page.getByLabel('Current end marks').getByRole('button');
  const saved=page.getByRole('status',{name:'Current end save status'});
  const key=(symbol:string)=>page.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true});
  const current=page.getByLabel('Current end',{exact:true});
  const rows=async()=>(await snapshot()).scores.filter(s=>s.eventId===event.id);
  await expect(heading).toBeVisible();
  const order:string[]=[];
  for(let end=1;end<=10;end++){
    await expect(current).toHaveValue(String(end));
    for(let index=0;index<4;index++){
      if(end===1)order.push((await heading.innerText()).trim());
      const name=order[index],which=names.indexOf(name);
      expect(which).toBeGreaterThanOrEqual(0);
      await expect(heading).toHaveText(name);
      const card=cards[which],symbols=card.ends[end-1].split(' ');
      await expect(marks).toHaveCount(0);
      if(end===3&&index===0){
        // A reload can send a request before the browser applies offline mode again.
        await context.route('**/api/**',route=>route.abort('internetdisconnected'));
        await context.setOffline(true);
      }
      if(end===1&&index===0){
        await press(key('1'));await expect(marks).toHaveText(['1']);
        await press(button('Next end'));
        const unfinished=page.getByRole('dialog',{name:'Finish end 1'});
        await expect(unfinished).toBeVisible();
        await expect(unfinished.getByRole('button').filter({hasText:name})).toContainText('1 of 3 arrows');
        await expect(unfinished).toContainText('0/4 complete');
        await press(button('Back to scoring'));
        await expect(current).toHaveValue('1');await expect(marks).toHaveText(['1']);
        await press(button('Undo'));await expect(marks).toHaveCount(0);
        await press(key('2'));await expect(marks).toHaveText(['2']);
        await press(button('Edit mark 2, entered position 1'));
      }
      for(let m=0;m<3;m++){
        await press(key(symbols[m]));
        await expect(marks).toHaveText(symbols.slice(0,m+1).sort((a,b)=>keyOrder.indexOf(a)-keyOrder.indexOf(b)));
        if(end===3&&index===1&&m===0){
          await expect(saved).toContainText('Saved on this device');
          await press(button('Next Archer'));await expect(heading).toHaveText(order[2]);
          await expect(marks).toHaveCount(0);
          const picker=page.getByLabel('Choose archer',{exact:true});
          if(await picker.isVisible())await picker.selectOption(entries.find(e=>e.name===name)!.id);
          else await press(page.locator('.archer-option').filter({hasText:name}));
          await expect(marks).toHaveText([symbols[0]]);
          await page.reload();await login(true);
          await expect(heading).toHaveText(name);await expect(current).toHaveValue('3');
          await expect(marks).toHaveText([symbols[0]]);await expect(saved).toContainText('Saved on this device');
          await capture('02-offline');
        }
      }
      await expect(heading).toHaveText(name);
      await expect(page.locator('.end-total strong')).toHaveText(String(sum(card.ends[end-1])));
      await expect(saved).toContainText(end===3?'Saved on this device':'Received by server');
      if(end===3&&index===3){
        // The browser is offline, while the independent request client can still
        // verify that no score from this end has reached the local server yet.
        expect((await rows()).filter(s=>s.end===3)).toHaveLength(0);
        await context.unroute('**/api/**');await context.setOffline(false);
        await expect(saved).toContainText('Received by server',{timeout:30000});
        await press(page.locator('.connection'));
        await expect(page.getByRole('status',{name:'Delivery status'})).toContainText('All changes synced',{timeout:30000});
        await press(button('Close device status'));
        expect((await rows()).filter(s=>s.end===3&&s.marks.length===3)).toHaveLength(4);
      }
      const subtotal=card.ends.slice(0,end).reduce((n,s)=>n+sum(s),0);
      await expect(page.locator('.running-line')).toContainText('Round total '+subtotal);
      if(end===9&&index===2){
        await capture('03-scoring');
        await press(button('View full scorecard'));
        const cardView=page.getByRole('dialog',{name:name+' · Scorecard'});
        await expect(cardView.locator('button.card-line')).toHaveCount(10);
        await expect(cardView.getByText(subtotal+' checked · 9 of 10 ends')).toBeVisible();
        await press(cardView.getByRole('button',{name:'Entered order'}));
        await expect(cardView.locator('button.card-line').nth(8)).toContainText(symbols.join(' · '));
        await capture('04-card');
        await press(cardView.getByRole('button',{name:'Back to scoring'}));
        await expect(current).toHaveValue('9');await expect(heading).toHaveText(name);
        await expect(marks).toHaveText(symbols);
        await press(button('Low to high'));
      }
      if(index===0&&end===1){
        const before=await rows();await press(button('Next Archer'));
        expect(await rows()).toEqual(before);
      }else if(index<3)await press(button('Next Archer'));
      else{
        // Everyone has finished, so the last archer leads on to the next end.
        await expect(button('Next Archer')).toHaveCount(0);
        const before=await rows();
        if(end<10){
          await press(button('Go to end '+(end+1)));
          await expect(current).toHaveValue(String(end+1));
        }else{
          await press(button('Review scorecard'));
          const cardView=page.getByRole('dialog',{name:name+' · Scorecard'});
          await expect(cardView.locator('button.card-line')).toHaveCount(10);
          await press(cardView.getByRole('button',{name:'Back to scoring'}));
          await expect(heading).toHaveText(name);
        }
        expect(await rows()).toEqual(before);
      }
      if(end<10||index<3)await expect(heading).not.toHaveText(name);
    }
    expect(new Set(order).size).toBe(4);
    if(end<10)await expect(heading).toHaveText(order[0]);
  }
  await expect.poll(async()=>(await rows()).filter(s=>s.marks.length===3&&s.receivedAt).length).toBe(40);
  const delivered=await rows();expect(delivered).toHaveLength(40);
  for(const [i,name] of names.entries()){
    const id=entries.find(e=>e.name===name)!.id;
    const scores=delivered.filter(s=>s.entryId===id).sort((a,b)=>a.end-b.end);
    expect(scores.map(s=>s.end)).toEqual([1,2,3,4,5,6,7,8,9,10]);
    expect(scores.map(s=>s.marks.map(m=>m.symbol).join(' '))).toEqual(cards[i].ends);
    expect(scores.every(s=>s.keeperId===data.user.id&&s.actorId===data.user.id&&s.slot==='A'&&s.source==='digital'&&!s.conflict)).toBe(true);
  }
  expect(new Set(delivered.flatMap(s=>s.marks.map(m=>m.id))).size).toBe(120);
  await navigate('Results');
  await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(event.id);
  await press(button('Refresh'));
  await expect(page.getByText('Results refreshed.',{exact:true})).toBeVisible();
  for(const [i,name] of names.entries()){
    const row=page.getByRole('row').filter({hasText:name});
    await expect(row.locator('td').nth(3)).toHaveText(String(cards[i].total));
    await expect(row.locator('td').nth(4)).toHaveText('10');
    await expect(row.locator('td').nth(5)).toContainText('Complete');
  }
  const standings=page.getByRole('table',{name:'Round standings'});
  const search=page.getByRole('searchbox',{name:'Find an entry'});
  await search.fill(names[2]);await expect(standings.locator('tbody tr')).toHaveCount(1);
  await expect(standings.locator('tbody tr')).toContainText('214');
  await search.fill('');await expect(standings.locator('tbody tr')).toHaveCount(4);
  expect(await page.locator('.result-standings').evaluate(e=>e.scrollWidth-e.clientWidth)).toBeLessThanOrEqual(1);
  await press(button('Publish official results'));
  await expect(page.getByText(/^Official round snapshot published /)).toBeVisible();
  await capture('05-results');
  expect((await snapshot()).rounds?.find(r=>r.eventId===event.id)?.publication).toBeTruthy();
  expect(pageErrors).toEqual([]);
});
