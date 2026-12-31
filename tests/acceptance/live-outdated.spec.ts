import {expect,request,type APIRequestContext,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Person,Preset,ScoreOperation,User} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();

test('the live table says when it is out of date and clears a conflicting record once an official settles it',async({page,context,emptyOrigin:origin},info)=>{
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const fits=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await withMobileOwner(origin,async admin=>{
  async function send<T>(client:APIRequestContext,path:string,data?:object){
   const response=data?await client.post(origin+'/api/'+path,{headers:{Origin:origin},data}):await client.get(origin+'/api/'+path);
   expect(response.status(),path).toBe(200);
   return response.json() as Promise<T>;
  }
  const boot=()=>send<Bootstrap>(admin,'bootstrap');
  const create=async<T,>(collection:string,item:T)=>(await send<{item:T}>(admin,'admin/'+collection,{item})).item;
  const clients=[await request.newContext({baseURL:origin}),await request.newContext({baseURL:origin})];
  try{
   const keepers:User[]=[];
   for(const [index,name] of ['Alex Keeper','Bo Keeper'].entries()){
    const account={name,email:'keeper'+index+'@live.test',password:uuid()+'7sA!'};
    const {token}=await send<{token:string}>(admin,'admin/invites',{name,email:account.email,roles:['scorer']});
    keepers.push((await send<{user:User}>(clients[index],'invites/accept',{token,...account})).user);
   }
   const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Two ends',ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'double'});
   const event=await create<Event>('events',{id:uuid(),name:'Range day',date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,
    presetVersion:preset.version,recordPolicy:'double',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
   const names=['Ali Park','Blair Hall','Chris Cole'],entries:Entry[]=[];
   for(const [index,name] of names.entries()){
    const person=await create<Person>('people',{id:uuid(),name,fields:{},bowTypes:['Recurve'],coachIds:[],guardianIds:[]});
    entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(101+index),bow:'Recurve',
     division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false}));
   }
   const grants:Grant[]=[];
   for(const [index,keeper] of keepers.entries())grants.push(await create<Grant>('grants',{id:uuid(),userId:keeper.id,keeperId:keeper.id,keeperName:keeper.name,
    eventId:event.id,entryIds:entries.map(e=>e.id),slot:index?'B':'A',mode:'digital',expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false}));
   /** One keeper's phone delivers one end. A second phone repeating it makes a conflicting edit. */
   async function record(keeper:0|1,entry:number,end:number,arrows:string[],device='phone',expected='received'){
    const state=await boot(),grant=grants[keeper];
    const operation:ScoreOperation={id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:device+'-'+keeper,grantId:grant.id,eventId:event.id,roundId:event.id,
     entryId:entries[entry].id,keeperId:keepers[keeper].id,slot:grant.slot,end,baseRevision:0,predecessorId:null,marks:arrows.map(symbol=>({id:uuid(),symbol})),
     source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),
     laneVisitId:state.laneVisits.find(visit=>visit.entryId===entries[entry].id)!.id,policyDeclarationId:grant.policyDeclarationId};
    const {receipts}=await send<{receipts:{status:string}[]}>(clients[keeper],'operations',{operations:[operation]});
    expect(receipts.map(r=>r.status)).toEqual([expected]);
   }
   // Ali's two keepers disagree. Blair's first keeper has two versions of one end. Chris matches.
   await record(0,0,1,['9','9','9']);await record(1,0,1,['9','9','8']);
   await record(0,1,1,['10','10','10']);await record(0,1,1,['5','5','5'],'tablet','conflict');await record(1,1,1,['10','10','10']);
   await record(0,2,1,['8','8','8']);await record(1,2,1,['8','8','8']);

   await page.clock.install();
   await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(owner.email);
   await page.getByLabel('Password',{exact:true}).fill(owner.password);
   await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
   await press(button('Open events'));
   await press(button('Open event '+event.name));await press(button('Live scoring'));
   const field=page.getByRole('region',{name:'Live scoring',exact:true});
   const rows=field.getByRole('region',{name:'Live scores',exact:true}).locator('tbody tr');
   const row=(name:string)=>rows.filter({hasText:name});
   const total=(name:string)=>row(name).locator('[data-label="Total"]');
   const state=(name:string)=>row(name).locator('[data-label="Record"]');
   const outdated=field.getByRole('alert').filter({hasText:'Trying to reconnect.'});
   const header=field.locator('.live-title p');
   const updated=async()=>(await header.innerText()).replace(/^.*Updated /,'');
   const refresh=async()=>press(button('Refresh scores'));
   await expect(rows).toHaveCount(3);

   // Conflicting records are named in the table and in the archer's records.
   await expect(state(names[0])).toContainText('Records differ');
   await expect(state(names[1])).toContainText('Needs review');
   await expect(state(names[2])).toContainText('Matched');
   await expect(total(names[1])).toHaveText('30');
   await expect(button('Needs review · 2')).toBeVisible();
   await press(button('Inspect Ali Park 101'));
   const ali=field.getByRole('region',{name:'Ali Park records'});
   const record1=ali.getByRole('article',{name:'Record A',exact:true}),record2=ali.getByRole('article',{name:'Record B',exact:true});
   await expect(record1).toContainText('Records differ');await expect(record1).toContainText('9 / 9 / 9');
   await expect(record2).toContainText('Records differ');await expect(record2).toContainText('8 / 9 / 9');
   await fits('live-records-differ');

   // The connection drops. A newer end reaches the server in the meantime.
   await context.setOffline(true);
   await record(0,2,2,['10','10','10']);await record(1,2,2,['10','10','10']);
   await refresh();
   // Nothing that needs the latest record can be opened or changed while refreshing fails.
   await expect(record1.getByRole('button',{name:'Correct score',exact:true})).toBeDisabled();
   await expect(record1.getByRole('button',{name:'View history',exact:true})).toBeDisabled();
   await expect(total(names[2])).toHaveText('24');
   const last=await updated();
   await page.clock.fastForward('01:00');
   await expect(outdated).toHaveCount(0);
   await page.clock.fastForward('01:05');
   await expect(outdated).toHaveText('Showing scores from '+last+'. Trying to reconnect.');
   await expect(total(names[2])).toHaveText('24');
   await fits('live-outdated');
   // Another archer's records are never filled in from the last one opened.
   await press(button('Inspect Blair Hall 102'));
   await expect(field.getByRole('region',{name:'Ali Park records'})).toHaveCount(0);
   await expect(field.getByRole('region',{name:'Blair Hall records'})).toHaveCount(0);
   await expect(field.getByText('Couldn’t update live scores.')).toBeVisible();

   await context.setOffline(false);
   await expect(total(names[2])).toHaveText('54',{timeout:20000});
   await expect(outdated).toHaveCount(0);
   await expect(field.getByRole('region',{name:'Blair Hall records'})).toBeVisible();

   // A phone or laptop that slept holds old scores. The first failed refresh says so at once.
   await context.setOffline(true);
   await page.clock.fastForward('10:00');
   await refresh();
   await expect(outdated).toBeVisible({timeout:8000});
   await context.setOffline(false);
   await expect(outdated).toHaveCount(0,{timeout:20000});

   // An official settles the two versions of Blair's end.
   const blair=field.getByRole('region',{name:'Blair Hall records'});
   const first=blair.getByRole('article',{name:'Record A',exact:true});
   await expect(first).toContainText('Needs review');
   await press(first.getByRole('button',{name:'Correct score',exact:true}));
   const form=blair.getByRole('form',{name:'Score correction editor'});
   await expect(form.getByRole('region',{name:'Conflicting scores'})).toContainText('Other version');
   await form.getByRole('textbox',{name:'Reason',exact:true}).fill('Target checked. All three arrows are tens.');
   await press(form.getByRole('button',{name:'Apply correction',exact:true}));
   await expect(state(names[1])).toContainText('Matched',{timeout:20000});
   await expect(total(names[1])).toHaveText('30');
   await expect(first).not.toContainText('Needs review');
   await expect(blair.getByRole('region',{name:'Conflicting scores'})).toHaveCount(0);
   await expect(button('Needs review · 1')).toBeVisible();

   // And the two keepers' disagreement on Ali's end.
   await press(button('Inspect Ali Park 101'));
   await press(record2.getByRole('button',{name:'Correct score',exact:true}));
   const change=ali.getByRole('form',{name:'Score correction editor'});
   await change.getByRole('combobox',{name:'Corrected arrow 3',exact:true}).selectOption('9');
   await change.getByRole('textbox',{name:'Reason',exact:true}).fill('Third arrow is a nine.');
   await press(change.getByRole('button',{name:'Apply correction',exact:true}));
   await expect(state(names[0])).toContainText('Matched',{timeout:20000});
   await expect(total(names[0])).toHaveText('27');
   await expect(record1).not.toContainText('Records differ');await expect(record2).not.toContainText('Records differ');
   await expect(record2).toContainText('9 / 9 / 9');
   await expect(field.getByRole('button',{name:/^Needs review · /})).toHaveCount(0);
   await fits('live-settled');
  }finally{for(const client of clients)await client.dispose();}
 });
});
