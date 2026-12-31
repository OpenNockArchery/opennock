import {expect,request,type APIRequestContext,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {EventRegistrationDefinition} from '../../src/domain/event-management';
import {openSection} from './progress-fixture';
import type {Bootstrap,Grant,Person,Preset,ScoreOperation,User} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();

// June 10+10+9+8 = 37. Theo 5+4+3+2 = 14. No arrow value appears on both cards.
const children=[
 {name:'June Hale',number:'21',ends:[['10','10'],['9','8']],first:'10 · 10',total:37,note:'June held the sight still.'},
 {name:'Theo Hale',number:'22',ends:[['5','4'],['3','2']],first:'4 · 5',total:14,note:'Theo stopped early.'},
] as const;

test('a guardian switches between two children and keeps each child’s entry, scores and notes apart',async({page,emptyOrigin:origin},info)=>{
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const fits=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 const navigate=async(destination:string)=>{
  await expect(page.locator('.topbar')).toBeVisible();
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:destination,exact:true}));
 };
 await withMobileOwner(origin,async admin=>{
  async function send<T>(client:APIRequestContext,path:string,data?:object){
   const response=data?await client.post(origin+'/api/'+path,{headers:{Origin:origin},data}):await client.get(origin+'/api/'+path);
   expect(response.status(),path).toBe(200);
   return response.json() as Promise<T>;
  }
  const boot=(client=admin)=>send<Bootstrap>(client,'bootstrap');
  const create=async<T,>(collection:string,item:T)=>(await send<{item:T}>(admin,'admin/'+collection,{item})).item;
  const parentContext=await request.newContext({baseURL:origin});
  try{
   const parent={name:'Pat Hale',email:'pat@family.test',password:uuid()+'7sA!'};
   const {token}=await send<{token:string}>(admin,'admin/invites',{name:parent.name,email:parent.email,roles:['participant']});
   const {user:parentUser}=await send<{user:User}>(parentContext,'invites/accept',{token,...parent});
   const {generation,user:owner}=await boot();
   const people:Person[]=[];
   for(const child of children)people.push(await create<Person>('people',{id:uuid(),name:child.name,fields:{},bowTypes:['Recurve'],coachIds:[],guardianIds:[parentUser.id]}));
   // Another family's child must never appear.
   await create<Person>('people',{id:uuid(),name:'Kit Finch',fields:{},bowTypes:['Recurve'],coachIds:[],guardianIds:[]});
   const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Two ends',ends:2,arrowsPerEnd:2,openingEnds:1,closingEnds:1,recordPolicy:'single'});
   const club=uuid(),eventId=uuid(),eventName='Family shoot';
   const command=(id:string,definition:object,expectedVersion=0)=>({id,commandId:uuid(),expectedVersion,expectedGeneration:generation,reason:'Family shoot',definition});
   await send(admin,'clubs',command(club,{name:'Harbor Archers',active:true}));
   await send(admin,'event-management/configuration',{...command(eventId,{name:eventName,date:'2026-12-12',timezone:'UTC',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single'}),
    host:{kind:'club',clubId:club,clubVersion:1,name:'Harbor Archers'},registrationOpen:true});

   await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(parent.email);
   await page.getByLabel('Password',{exact:true}).fill(parent.password);
   await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);

   // Register both children from one account.
   await navigate('Events');
   await press(button('Open event '+eventName));
   await press(button('Registrations'));
   const registrations=page.getByRole('region',{name:'Event registrations',exact:true});
   const who=registrations.getByRole('combobox',{name:'Existing archer',exact:true});
   const editor=registrations.getByRole('form',{name:'Registration editor',exact:true});
   const number=editor.getByRole('textbox',{name:'Archer number',exact:true});
   await expect(who.locator('option')).toHaveCount(3);
   expect((await who.locator('option').allTextContents()).sort()).toEqual(['Choose an archer',...children.map(child=>child.name)]);
   // A number typed for one child stays with that child.
   await who.selectOption(people[0].id);
   await expect(editor.getByRole('heading',{name:'June Hale · Recurve',exact:true})).toBeVisible();
   await number.fill(children[0].number);
   await who.selectOption(people[1].id);
   await expect(editor.getByRole('heading',{name:'Theo Hale · Recurve',exact:true})).toBeVisible();
   await expect(number).toHaveValue('');
   await who.selectOption(people[0].id);
   await expect(editor.getByRole('heading',{name:'June Hale · Recurve',exact:true})).toBeVisible();
   await expect(number).toHaveValue(children[0].number);
   for(const [index,child] of children.entries()){
    await who.selectOption(people[index].id);
    await expect(editor.getByRole('heading',{name:child.name+' · Recurve',exact:true})).toBeVisible();
    await number.fill(child.number);
    await press(editor.getByRole('button',{name:'Save registration',exact:true}));
    // Wait for the saved entry, not the editor's heading, before switching child.
    await expect(registrations.locator('article').filter({hasText:child.name+' · Recurve'})).toContainText('Requested');
   }
   await expect(registrations.locator('article')).toHaveCount(2);
   await fits('family-registrations');

   // The organizer accepts both, a keeper records them and the round counts as practice.
   const {registrations:requested}=await send<{registrations:(EventRegistrationDefinition&{id:string;revision:number})[]}>(admin,'event-management/'+eventId);
   expect(requested.map(row=>[row.personId,row.state]).sort()).toEqual(people.map(p=>[p.id,'requested']).sort());
   for(const row of requested){
    const {eventId:event,entryId,personId,bow,hostRef,representation,representationSource,decisionReason,setup}=row;
    await send(admin,'event-management/registration',command(row.id,{eventId:event,entryId,personId,bow,state:'accepted',hostRef,representation,representationSource,decisionReason,
     setup:{...setup,division:'Open'}},row.revision));
   }
   const entries=people.map(p=>requested.find(row=>row.personId===p.id)!.entryId);
   const grant=await create<Grant>('grants',{id:uuid(),userId:owner.id,keeperId:owner.id,keeperName:owner.name,eventId,roundId:eventId,entryIds:entries,slot:'A',mode:'digital',
    expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
   const state=await boot();
   const operations=children.flatMap((child,index)=>child.ends.map((symbols,end):ScoreOperation=>({id:uuid(),siteId:state.siteId,generation,deviceId:'family-test',grantId:grant.id,
    eventId,roundId:eventId,entryId:entries[index],keeperId:owner.id,slot:'A',end:end+1,baseRevision:0,predecessorId:null,marks:symbols.map(symbol=>({id:uuid(),symbol})),
    source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),policyDeclarationId:grant.policyDeclarationId,
    laneVisitId:state.laneVisits.find(visit=>visit.entryId===entries[index])!.id})));
   const {receipts}=await send<{receipts:{status:string}[]}>(admin,'operations',{operations});
   expect(receipts.map(r=>r.status)).toEqual(operations.map(()=>'received'));
   await send(admin,'coaching/activity',{id:uuid(),eventId,roundId:eventId,environment:'practice',occurredOn:'2026-12-12',expectedPreviousId:null,reason:'Family practice',expectedRevision:(await boot()).revision});

   await page.reload();
   await navigate('Progress');
   const archer=page.getByRole('combobox',{name:'Archer',exact:true});
   await expect(archer.locator('option')).toHaveCount(2);
   expect((await archer.locator('option').allTextContents()).sort()).toEqual(children.map(child=>child.name));
   const record=page.getByRole('article',{name:'Record A · '+owner.name,exact:true});
   const notes=page.getByRole('region',{name:'End notes',exact:true});
   const text=notes.getByRole('textbox',{name:'Note',exact:true});
   async function show(index:number){
    await archer.selectOption(people[index].id);
    await expect(page.getByRole('heading',{level:1,name:children[index].name+' · Progress',exact:true})).toBeVisible();
    await openSection(page,'Round');
    await expect(page.getByRole('heading',{name:'Round review · '+children[index].name,exact:true})).toBeVisible();
    await openSection(page,'Notes');
   }
   async function shows(index:number){
    const child=children[index],other=children[1-index];
    await expect(record).toHaveCount(1);
    await expect(record).toContainText(child.first);
    await expect(record).not.toContainText(other.first);
    await openSection(page,'Season');
    await expect(page.getByRole('button',{name:new RegExp('^Review .* · '+child.total+' points$')})).toBeVisible();
    await expect(page.getByRole('button',{name:new RegExp('^Review .* · '+other.total+' points$')})).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText(other.note);
    await expect(page.locator('main')).not.toContainText('Kit Finch');
    await openSection(page,'Notes');
   }
   await show(0);await shows(0);
   // An unsaved note belongs to the child it was typed for.
   await text.fill(children[0].note);
   await expect(notes.getByRole('status',{name:'Note draft status'})).toHaveText('Note draft saved on this device.');
   await show(1);
   await expect(text).toHaveValue('');
   await shows(1);
   await text.fill(children[1].note);
   await press(notes.getByRole('button',{name:'Add note',exact:true}));
   await expect(notes.locator('..').getByText('Note saved.',{exact:true})).toBeVisible();
   await show(0);
   await expect(text).toHaveValue(children[0].note);
   await shows(0);
   await press(notes.getByRole('button',{name:'Add note',exact:true}));
   await expect(notes.locator('..').getByText('Note saved.',{exact:true})).toBeVisible();
   await fits('family-june');
   await show(1);await shows(1);
   const saved=await boot(parentContext);
   expect(saved.notes.map(note=>[note.entryId,note.text]).sort()).toEqual(children.map((child,index)=>[entries[index],child.note]).sort());
   await fits('family-theo');

   // The organizer removes the link to June. Theo's records stay where they are.
   const june=(await boot()).people.find(p=>p.id===people[0].id)!;
   await create<Person>('people',{...june,guardianIds:[]});
   await page.reload();
   await navigate('Progress');
   await expect(page.getByRole('heading',{level:1,name:'Theo Hale · Progress',exact:true})).toBeVisible();
   await expect(archer.locator('option')).toHaveText(['Theo Hale']);
   await expect(page.locator('body')).not.toContainText('June');
   await openSection(page,'Notes');await expect(record).toContainText(children[1].first);
   await navigate('Events');
   await press(button('Open event '+eventName));
   await press(button('Registrations'));
   await expect(registrations.locator('article')).toHaveCount(1);
   await expect(registrations.getByRole('heading',{level:3})).toHaveText('Theo Hale · Recurve');
   await expect(page.locator('body')).not.toContainText('June');
   await fits('family-one-child');
  }finally{await parentContext.dispose();}
 });
});
