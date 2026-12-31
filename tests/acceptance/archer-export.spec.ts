import {expect,request,type APIRequestContext,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {readZip} from '../../src/client/archive';
import {archerExportSchema} from '../../src/domain/archer-export';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Grant,Person,Preset,ScoreOperation,User} from '../../src/domain/types';
import {downloadName} from '../webkit';

// In WebKit the app's service worker sends the requests, where a test can't answer them.
test.use({trace:'off',screenshot:'off',video:'off',serviceWorkers:'block'});
const uuid=()=>crypto.randomUUID();
// June 10+10+9+8 = 37. Theo 5+4+3+2 = 14.
const children=[{name:'June Hale',number:'21',ends:[['10','10'],['9','8']],total:37},{name:'Theo Hale',number:'22',ends:[['5','4'],['3','2']],total:14}] as const;

test('an archer downloads their own scores, then picks a child they look after',async({page,context,emptyOrigin:origin},info)=>{
 page.setDefaultTimeout(15_000);
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 await withMobileOwner(origin,async admin=>{
  async function send<T>(client:APIRequestContext,path:string,data?:object){
   const response=data?await client.post(origin+'/api/'+path,{headers:{Origin:origin},data}):await client.get(origin+'/api/'+path);
   expect(response.status(),path).toBe(200);
   return response.json() as Promise<T>;
  }
  const boot=()=>send<Bootstrap>(admin,'bootstrap');
  const create=async<T,>(collection:string,item:T)=>(await send<{item:T}>(admin,'admin/'+collection,{item})).item;
  const parentContext=await request.newContext({baseURL:origin});
  try{
   const parent={name:'Pat Hale',email:'pat@family.test',password:uuid()+'7sA!'};
   const {token}=await send<{token:string}>(admin,'admin/invites',{name:parent.name,email:parent.email,roles:['participant']});
   const {user}=await send<{user:User}>(parentContext,'invites/accept',{token,...parent});
   const {siteId,generation,user:owner}=await boot();

   // Both children shoot one event.
   const people:Person[]=[];
   for(const child of children)people.push(await create<Person>('people',{id:uuid(),name:child.name,fields:{},bowTypes:['Recurve'],coachIds:[],guardianIds:[user.id]}));
   const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Two ends',ends:2,arrowsPerEnd:2,openingEnds:1,closingEnds:1,recordPolicy:'single'});
   const club=uuid(),eventId=uuid(),entries=[uuid(),uuid()];
   const command=(id:string,definition:object)=>({id,commandId:uuid(),expectedVersion:0,expectedGeneration:generation,reason:'Family shoot',definition});
   await send(admin,'clubs',command(club,{name:'Harbor Archers',active:true}));
   await send(admin,'event-management/configuration',{...command(eventId,{name:'Family shoot',date:'2026-12-12',timezone:'UTC',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single'}),
    host:{kind:'club',clubId:club,clubVersion:1,name:'Harbor Archers'},registrationOpen:true});
   for(const [i,child] of children.entries())await send(admin,'event-management/registration',command(uuid(),{eventId,entryId:entries[i],personId:people[i].id,bow:'Recurve',state:'accepted',
    hostRef:{id:eventId,version:1},representation:{kind:'independent'},representationSource:{kind:'declared'},decisionReason:null,
    setup:{name:child.name,archerNumber:child.number,division:'Open',distance:18,unit:'m',face:'40 cm',shootingOrder:false}}));
   const grant=await create<Grant>('grants',{id:uuid(),userId:owner.id,keeperId:owner.id,keeperName:owner.name,eventId,roundId:eventId,entryIds:entries,slot:'A',mode:'digital',
    expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
   const state=await boot();
   const operations=children.flatMap((child,index)=>child.ends.map((symbols,end):ScoreOperation=>({id:uuid(),siteId,generation,deviceId:'family-test',grantId:grant.id,
    eventId,roundId:eventId,entryId:entries[index],keeperId:owner.id,slot:'A',end:end+1,baseRevision:0,predecessorId:null,marks:symbols.map(symbol=>({id:uuid(),symbol})),
    source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),policyDeclarationId:grant.policyDeclarationId,
    laneVisitId:state.laneVisits.find(visit=>visit.entryId===entries[index])!.id})));
   const {receipts}=await send<{receipts:{status:string}[]}>(admin,'operations',{operations});
   expect(receipts.map(row=>row.status)).toEqual(operations.map(()=>'received'));

   // Pat has a practice card of their own, scored beside a friend.
   const at=Date.now()-60_000,change=(code:string,values:string[])=>values.map((_,i)=>({id:uuid(),at:at+i+1,code,end:1,values:values.slice(0,i+1),kind:'enter'}));
   await send(parentContext,'quick-practice',{action:'save',siteId,generation,actor:user.id,practice:{id:uuid(),created:at,ends:1,perEnd:3,distance:18,unit:'m',finished:true,
    guests:[{name:'Hidden Friend',code:'H4K7'},{name:'Pat Hale',code:'A3C4',self:true}],changes:[...change('H4K7',['1','2','3']),...change('A3C4',['X','10','M'])]}});

   await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(parent.email);
   await page.getByLabel('Password',{exact:true}).fill(parent.password);
   await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
   await expect(page.locator('.topbar')).toBeVisible();
   if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
   await press(button('My shooting'));
   // The panel opens from the keyboard.
   await button('Download my scores').focus();await page.keyboard.press('Enter');
   const panel=page.getByRole('region',{name:'Download my scores',exact:true}),who=panel.getByRole('combobox',{name:'Whose scores',exact:true}),save=panel.getByRole('button',{name:'Download ZIP',exact:true});
   await expect(who.locator('option')).toHaveText(['Pat Hale (me)','June Hale','Theo Hale']);
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
   await page.screenshot({path:info.outputPath('download-my-scores.png'),fullPage:true,scale:'css',animations:'disabled'});

   async function zip(){
    const downloading=page.waitForEvent('download');await press(save);
    const file=await downloading,chunks:Buffer[]=[];
    try{for await(const chunk of await file.createReadStream())chunks.push(chunk);}finally{await file.delete();}
    expect(downloadName(file)).toMatch(/^Open Nock .+ \d{4}-\d{2}-\d{2}\.zip$/);
    await expect(panel.getByText('Saved '+downloadName(file)+'.',{exact:true})).toBeVisible();
    const files=await readZip(new Blob([Buffer.concat(chunks)]),{files:50,bytes:20_000_000});
    expect([...files.keys()].sort()).toEqual(['README.txt','notes-and-goals.csv','open-nock-archer.json','practice.csv','results.csv','scores.csv']);
    const text=(await Promise.all([...files.values()].map(blob=>blob.text()))).join('\n');
    return {text,readme:await files.get('README.txt')!.text(),json:archerExportSchema.parse(JSON.parse(await files.get('open-nock-archer.json')!.text()))};
   }
   const own=await zip();
   expect(own.json).toMatchObject({site:{id:siteId,previousIds:[]},archer:{self:true,name:'Pat Hale'},results:[],practice:[{unofficial:true,ends:[['X','10','M']],total:20}]});
   expect(own.readme).toContain('Open Nock scores for Pat Hale');
   expect(own.text).not.toMatch(/Hidden Friend|H4K7|June|Theo/);

   await who.selectOption({label:'June Hale'});
   const june=await zip();
   expect(june.json.archer).toMatchObject({self:false,name:'June Hale'});
   expect(june.json.results.map(row=>[row.ref.id,row.total,row.status,row.ends.map(end=>end.arrows)])).toEqual([[entries[0],children[0].total,'unofficial',children[0].ends]]);
   expect(june.text).not.toMatch(/Theo|Hidden Friend|Pat Hale/);

   await context.setOffline(true);
   await expect(panel.getByText('You’re offline. Connect to download your scores.',{exact:true})).toBeVisible();
   await expect(save).toBeDisabled();
   await context.setOffline(false);
   await expect(save).toBeEnabled();
   // A busy server means waiting, which the person can stop.
   await page.route('**/api/archer-export?**',route=>route.fulfill({status:429,headers:{'Retry-After':'60'},json:{error:'Please try again shortly.'}}));
   await press(save);
   await expect(panel.getByText('Waiting for a turn…',{exact:true})).toBeVisible();
   await press(panel.getByRole('button',{name:'Cancel',exact:true}));
   await expect(panel.getByText('Download cancelled. No file was saved.',{exact:true})).toBeVisible();
   await expect(save).toBeEnabled();
   await page.unroute('**/api/archer-export?**');
   // A failed request leaves a plain message and a way to try again.
   await page.route('**/api/archer-export?**',route=>route.fulfill({status:500,json:{error:'Internal error'}}));
   await press(save);
   await expect(panel.getByRole('alert')).toHaveText('Couldn’t make your file. Try again.');
   await page.unroute('**/api/archer-export?**');
   const again=page.waitForEvent('download');await press(panel.getByRole('button',{name:'Retry',exact:true}));
   await (await again).delete();
   await expect(panel.getByRole('alert')).toHaveCount(0);
  }finally{await parentContext.dispose();}
 });
});
