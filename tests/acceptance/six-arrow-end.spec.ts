import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {entryResult} from '../../src/domain/scoring';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import type {Bootstrap,Entry,ScoreEnd} from '../../src/domain/types';
import {workspace} from './progress-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

test('score six arrows, edit a sorted duplicate and return from the scorecard',async({
 browser,emptyOrigin:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 const context=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
 try{
  const page=await context.newPage();
  page.setDefaultTimeout(18000);
  const {boot,enter,button,press,snapshot,capture,send}=await workspace(page,origin,info);
  await page.goto('/');await enter(!!hasTouch);
  await press(button('Set up a practice'));
  await press(button('Continue without a club'));
  const guide=page.getByRole('region',{name:'Club setup guide'});
  const people=[['Eva Brooks','Recurve'],['Leo James','Compound']];
  for(const [index,[name,bow]] of people.entries()){
   if(index)await press(button('Add another archer'));
   await guide.getByLabel('Archer '+(index+1),{exact:true}).fill(name);
   await guide.getByRole('combobox',{name:'Bow for '+name,exact:true}).selectOption(bow);
  }
  await press(button('Review names'));await press(button('Add 2 archers and continue'));
  await guide.getByLabel('Distance',{exact:true}).fill('30');
  await press(guide.getByText('Edit practice',{exact:true}));
  await guide.getByLabel('Practice name',{exact:true}).fill('Sunday target practice');
  await guide.getByLabel('Ends',{exact:true}).fill('2');
  await guide.getByLabel('Arrows per end',{exact:true}).fill('6');
  await guide.getByRole('combobox',{name:'Target face (optional)',exact:true}).selectOption('80 cm');
  await expect(guide.getByLabel(/time slot|lane time|group time/i)).toHaveCount(0);
  await expect(guide.locator('input[type=time]:visible,input[type=datetime-local]:visible')).toHaveCount(0);
  const next=button('Next Archer');
  await press(button('Start scoring'));await expect(next).toBeVisible({timeout:35000});

  const data=await snapshot(),event=data.events[0],group=data.groups[0];
  const preset=data.presets.find(p=>p.id===event.presetId)!;
  expect(preset).toMatchObject({arrowsPerEnd:6,ends:2});
  expect(data.groups).toHaveLength(1);
  expect(group).toMatchObject({eventId:event.id,name:'Group 1',laneId:null});
  expect(data.lanes).toHaveLength(0);
  expect(data.entries).toHaveLength(2);
  for(const [name,bow] of people){
   const entry=data.entries.find(e=>e.name===name)!;
   expect(entry).toMatchObject({eventId:event.id,bow,distance:30,unit:'m',face:'80 cm',laneId:null});
   expect(group.entryIds).toContain(entry.id);
   expect(data.laneVisits.some(v=>v.entryId===entry.id&&v.groupId===group.id&&v.laneId===null)).toBe(true);
  }
  const panel=page.locator('.scoring');
  const heading=panel.locator('.score-card h2');
  const end=panel.getByLabel('Current end',{exact:true});
  const keypad=panel.getByRole('group',{name:'Arrow value keypad'});
  const arrow=(name:string)=>keypad.getByRole('button',{name,exact:true});
  const values=panel.getByLabel('Current end marks');
  const marks=values.getByRole('button');
  const roster=panel.getByRole('complementary',{name:'Assigned archers'});
  const recent=panel.getByRole('region',{name:'Previous ends'});
  const total=panel.locator('.end-total strong');
  const running=panel.locator('.running-line strong');
  const card=page.getByRole('dialog');
  await press(page.getByRole('button',{name:/^Change group,/}));
  await press(card.getByRole('button').filter({hasText:group.name}));
  await expect(button('Change group, Group 1')).toBeVisible();
  const name=await heading.innerText();
  const first=data.entries.find(e=>e.name===name)!;
  const second=data.entries.find(e=>e.name!==name)!;
  const rosterRow=(entry:Entry)=>roster.getByRole('button',{name:new RegExp('^'+entry.name+',')});
  const show=(symbols:string[])=>symbols.join(' · ');
  const low=button('Low to high'),entered=button('Entered order');
  const full=button('View full scorecard');

  async function reviewImage(name:string,scope:Locator){
   await expect(scope).toBeVisible();
   expect(await scope.innerText()).not.toMatch(/@|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}|[a-f0-9]{64}/i);
   // capture also checks the viewport, the panel and every visible 44px control.
   await capture(name,scope);
  }
  async function active(entry:Entry,number:number,symbols:string[],points:number|null){
   await expect(heading).toHaveText(entry.name);
   await expect(panel.locator('.active-archer')).toContainText('Single record');
   await expect(end).toHaveValue(String(number));
   await expect(rosterRow(entry)).toHaveAttribute('aria-current','true');
   await expect(marks).toHaveText(symbols);
   await expect(total).toHaveText(points===null?'—':String(points));
   expect(await panel.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth))).toBeLessThanOrEqual(1);
  }
  async function rosterValues(entry:Entry,symbols:string[],points:number){
   if((viewport?.width??0)<700)return;
   const row=rosterRow(entry);
   const arrows=row.getByText(show(symbols),{exact:true});
   await expect(arrows).toBeVisible();
   await expect(row.getByText(String(points),{exact:true})).toBeVisible();
   expect(await arrows.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,el.scrollHeight-el.clientHeight))).toBeLessThanOrEqual(1);
  }
  async function sixPositions(enlarged=false){
   // Inspect the rendered targets, including the second digit of 10. A
   // button existing in the DOM says nothing about a sticky header over it.
   await values.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
   const layout=await marks.evaluateAll(buttons=>{
    const rows=new Map<number,number>();
    const boxes=buttons.map(b=>b.getBoundingClientRect());
    let hidden=0,overlaps=0;
    boxes.forEach((box,i)=>{
     const y=Math.round(box.top);
     rows.set(y,(rows.get(y)??0)+1);
     const button=buttons[i],range=document.createRange();
     range.selectNodeContents(button);
     const text=range.getBoundingClientRect();
     if(!button.contains(document.elementFromPoint(box.left+box.width/2,box.top+box.height/2))||
        box.left<0||box.right>innerWidth+1||box.top<0||box.bottom>innerHeight+1||
        text.left<box.left-1||text.right>box.right+1||text.top<box.top-1||text.bottom>box.bottom+1)hidden++;
     if(boxes.slice(i+1).some(b=>b.left<box.right&&b.right>box.left&&b.top<box.bottom&&b.bottom>box.top))overlaps++;
    });
    return {hidden,overlaps,rows:[...rows.values()]};
   });
   expect(layout.hidden).toBe(0);expect(layout.overlaps).toBe(0);
   expect(layout.rows.reduce((sum,n)=>sum+n,0)).toBe(6);
   expect(Math.max(...layout.rows)-Math.min(...layout.rows)).toBe(0);
   if(!enlarged&&(viewport?.width??0)<700)expect(layout.rows).toEqual([6]);
   const small=await panel.evaluate(el=>[...el.querySelectorAll('button,select,summary,input,a[href]')]
    .filter(control=>{
     const r=control.getBoundingClientRect();
     return r.width>0&&r.height>0&&(r.width<43.95||r.height<43.95);
    }).map(control=>control.getAttribute('aria-label')||control.textContent?.trim().slice(0,30)));
   expect(small).toEqual([]);
  }
  async function previous(symbols:string[],points:number){
   await expect(recent.getByText(show(symbols),{exact:true})).toBeVisible();
   await expect(recent.getByText(String(points),{exact:true})).toBeVisible();
   await expect(full).toBeEnabled();
  }
  async function score(symbols:string[]){
   for(const symbol of symbols)await press(arrow(symbol));
  }
  // Assert the Worker's record before using any navigation action. A read
  // spanning the write can legitimately fail the revision check with 409.
  async function committed(entry:Entry,number:number,revision:number,symbols:string[]){
   let received:ScoreEnd|undefined;
   await expect.poll(async()=>{
    const response=await page.request.get('/api/bootstrap');
    if(response.status()===409)return 'refresh';
    expect(response.status()).toBe(200);
    const state=await response.json() as Bootstrap;
    received=state.scores.find(s=>s.entryId===entry.id&&s.end===number);
    return received?.revision;
   },{timeout:18000}).toBe(revision);
   if(!received)throw Error('Missing score after delivery.');
   expect(received).toMatchObject({actorId:boot.user.id,keeperId:boot.user.id,slot:'A',source:'digital',
    orderKnown:false,receivedAt:expect.any(String)});
   expect(received.marks.map(m=>m.symbol)).toEqual(symbols);
   expect(new Set(received.marks.map(m=>m.id)).size).toBe(symbols.length);
   return received;
  }

  await active(first,1,[],null);
  await expect(low).toHaveAttribute('aria-pressed','true');
  const original=['X','9','10','M','9','8'],corrected=['X','9','10','M','7','8'];
  const firstLow=['M','7','8','9','10','X'];
  await score(original);
  await active(first,1,['M','8','9','9','10','X'],46);
  const prior=await committed(first,1,6,original);
  // The fourth displayed arrow was entered fifth. Retain this selection
  // while switching both ways, then correct it from the sorted view.
  const secondNine=values.getByRole('button',{name:'Edit mark 9, entered position 5',exact:true});
  await expect(marks.nth(3)).toHaveAccessibleName('Edit mark 9, entered position 5');
  await press(secondNine);
  await press(entered);
  await active(first,1,original,46);
  await expect(marks.nth(4)).toHaveAttribute('aria-pressed','true');
  await press(low);
  await expect(marks.nth(3)).toHaveAttribute('aria-pressed','true');
  expect((await snapshot()).scores).toEqual([prior]);
  await press(arrow('7'));
  await active(first,1,firstLow,44);
  const updated=await committed(first,1,7,corrected);
  expect(updated.marks).toEqual(prior.marks.map((mark,i)=>i===4?{...mark,symbol:'7'}:mark));
  const {rows}=await send<ScoreHistoryPage>('/paper-review?scoreId='+encodeURIComponent(updated.id));
  expect(rows.map(row=>row.revision)).toEqual([7,6,5,4,3,2,1]);
  expect(rows.map(row=>row.symbols)).toEqual([corrected,...original.map((_,i)=>original.slice(0,6-i))]);
  expect(rows.every(row=>row.actor===boot.user.name&&row.keeper===boot.user.name&&Number.isFinite(Date.parse(row.at)))).toBe(true);
  await press(next);
  await active(second,1,[],null);
  expect((await snapshot()).scores).toEqual([updated]);

  const other=['10','8','9','8','X','7'],otherLow=['7','8','8','9','10','X'];
  await score(other);
  await active(second,1,otherLow,52);
  const peer=await committed(second,1,6,other);
  await rosterValues(first,firstLow,44);await rosterValues(second,otherLow,52);
  await press(button('Next end'));
  await active(first,2,[],null);await previous(firstLow,44);
  const partial=['10','X','7'],tail=['8','8','9'];
  await score(partial);
  await active(first,2,['7','10','X'],27);
  const unfinished=await committed(first,2,3,partial);
  await press(next);
  await active(second,2,[],null);await previous(otherLow,52);
  const finalOther=['8','10','8','M','9','X'],lastLow=['M','8','8','9','10','X'];
  await score(finalOther);
  await active(second,2,lastLow,45);
  const peerEnd=await committed(second,2,6,finalOther);
  await previous(otherLow,52);
  await expect(running).toContainText('Round total 97');
  await press(next);
  await active(first,2,['7','10','X'],27);await previous(firstLow,44);
  await expect(running).toContainText('Round total 71 so far');
  await press(full);
  await expect(card).toHaveAccessibleName(first.name+' · Scorecard');
  await expect(card).toContainText('Single record');
  const row=(n:number)=>card.getByRole('button',{name:new RegExp('^Open end '+n+',')});
  await expect(row(1)).toContainText(show(firstLow));await expect(row(2)).toContainText('Partial');
  await expect(row(2)).toHaveAttribute('aria-current','true');
  await expect(card).toContainText('44 checked · 1 of 2 ends');
  await press(card.getByRole('button',{name:'Entered order',exact:true}));
  await expect(row(1)).toContainText(show(corrected));await expect(row(2)).toContainText(show(partial));
  await reviewImage('98-six-history',card);
  await press(card.getByRole('button',{name:'Back to scoring',exact:true}));
  await active(first,2,partial,27);await previous(corrected,44);
  await press(full);await press(row(1));
  await active(first,1,corrected,44);
  await press(full);await press(row(2));
  await active(first,2,partial,27);
  expect(await committed(first,2,3,partial)).toEqual(unfinished);
  await press(low);await score(tail);
  const complete=['7','8','8','9','10','X'];
  await active(first,2,complete,52);
  const final=await committed(first,2,6,[...partial,...tail]);
  expect(final.marks.slice(0,3)).toEqual(unfinished.marks);
  await expect(running).toContainText('Round total 96');
  await previous(firstLow,44);await rosterValues(first,complete,52);await rosterValues(second,lastLow,45);
  await expect(page.getByLabel('Group progress')).toContainText('2/2 complete · 2 received');
  await sixPositions();await reviewImage('97-six-arrows',panel);
  // Simulate a 200% text preference without changing the system or device.
  const normalSize=await page.evaluate(()=>parseFloat(getComputedStyle(document.documentElement).fontSize));
  await page.addStyleTag({content:':root{font-size:'+normalSize*2+'px!important}'});
  expect(await page.evaluate(()=>parseFloat(getComputedStyle(document.documentElement).fontSize))).toBeCloseTo(normalSize*2);
  await active(first,2,complete,52);
  await sixPositions(true);
  await previous(firstLow,44);
  const records=(await snapshot()).scores;
  expect(records).toHaveLength(4);
  expect(records).toEqual(expect.arrayContaining([updated,peer,final,peerEnd]));
  for(const [index,entry] of [first,second].entries()){
   expect(entryResult(entry,records.filter(s=>s.entryId===entry.id),preset,'single')).toMatchObject({
    status:'valid',total:index?97:96,completeEnds:2,receivedEnds:2,
   });
  }
 }finally{await context.close();}
});
