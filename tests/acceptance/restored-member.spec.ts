import {expect,request,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import {withRestoreSite} from './group-restore-fixture';
import {owner as organizer,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Grant,Person,Preset,ScoreOperation,User} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();
const note='Nora: the clicker felt late.';
// Nora 10+10+9+8 = 37. The other Nora Lake 5+4+3+2 = 14.
const own=[['10','10'],['9','8']],namesakes=[['5','4'],['3','2']];
type Account={name:string;email:string;password:string};
type Receipts={receipts:{status:string}[]};

test('a member invited again after a restore gets back their own history only when an organizer links it',async({browser,emptyOrigin:source,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor},info)=>{
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const clients:APIRequestContext[]=[];
 const client=async(origin:string,storageState?:Awaited<ReturnType<APIRequestContext['storageState']>>)=>{
  const value=await request.newContext({baseURL:origin,storageState});clients.push(value);return value;
 };
 // Writes must carry the origin of the workspace the client belongs to.
 const origins=new Map<APIRequestContext,string>();
 const call=(who:APIRequestContext,path:string,data?:object)=>data?
  who.post('/api/'+path,{headers:{Origin:origins.get(who)!},data}):who.get('/api/'+path);
 async function send<T>(who:APIRequestContext,path:string,data?:object){
  const response=await call(who,path,data);
  expect(response.status(),path).toBe(200);
  return response.json() as Promise<T>;
 }
 const boot=(who:APIRequestContext)=>send<Bootstrap>(who,'bootstrap');
 async function join(owner:APIRequestContext,origin:string,account:Account,roles:User['roles']){
  const {token}=await send<{token:string}>(owner,'admin/invites',{name:account.name,email:account.email,roles});
  const who=await client(origin);origins.set(who,origin);
  const {user}=await send<{user:User}>(who,'invites/accept',{token,name:account.name,password:account.password});
  return {who,user};
 }
 const nora={name:'Nora Lake',email:'nora@family.test',password:uuid()+'4qK!'};
 const unrelated={name:'Nora Lake',email:'nora.lake@elsewhere.test',password:uuid()+'8vR!'};
 try{
  await withRestoreSite(1,async target=>{
   // The club as it was.
   const saved=await withMobileOwner(source,async owner=>{
    origins.set(owner,source);
    const member=await join(owner,source,nora,['participant','scorer']);
    const {generation,user:host}=await boot(owner);
    const create=async<T,>(collection:string,item:T)=>(await send<{item:T}>(owner,'admin/'+collection,{item})).item;
    const person=(name:string,bow:string,guardianIds:string[])=>create<Person>('people',{id:uuid(),name,fields:{},bowTypes:[bow],coachIds:[],guardianIds});
    const mine=await person('Nora Lake','Recurve',[member.user.id]),namesake=await person('Nora Lake','Compound',[]),kit=await person('Kit Finch','Recurve',[]);
    const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Two ends',ends:2,arrowsPerEnd:2,openingEnds:1,closingEnds:1,recordPolicy:'single'});
    const club=uuid(),eventId=uuid();
    const command=(id:string,definition:object,expectedVersion=0)=>({id,commandId:uuid(),expectedVersion,expectedGeneration:generation,reason:'Club shoot',definition});
    await send(owner,'clubs',command(club,{name:'Harbor Archers',active:true}));
    await send(owner,'event-management/configuration',{...command(eventId,{name:'Club shoot',date:'2026-12-12',timezone:'UTC',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',allowSelfScoring:true}),
     host:{kind:'club',clubId:club,clubVersion:1,name:'Harbor Archers'},registrationOpen:true});
    const entries:string[]=[];
    for(const [index,archer] of [mine,namesake,kit].entries()){
     const entryId=uuid();entries.push(entryId);
     await send(owner,'event-management/registration',command(uuid(),{eventId,entryId,personId:archer.id,bow:archer.bowTypes[0],state:'accepted',hostRef:{id:eventId,version:1},
      representation:{kind:'independent'},representationSource:{kind:'declared'},decisionReason:null,
      setup:{name:archer.name,archerNumber:String(41+index),division:'Open',distance:18,unit:'m',face:'40 cm',shootingOrder:false}}));
    }
    const grant=(userId:string,name:string,entryIds:string[])=>create<Grant>('grants',{id:uuid(),userId,keeperId:userId,keeperName:name,eventId,roundId:eventId,entryIds,slot:'A',mode:'digital',
     expiresAt:'2099-01-01T00:00:00.000Z',revoked:false});
    const scoring=await grant(host.id,host.name,entries.slice(0,2));
    const memberGrant=await grant(member.user.id,nora.name,[entries[2]]);
    const state=await boot(owner);
    const operations=[own,namesakes].flatMap((card,index)=>card.map((symbols,end):ScoreOperation=>({id:uuid(),siteId:state.siteId,generation,deviceId:'club-phone',grantId:scoring.id,
     eventId,roundId:eventId,entryId:entries[index],keeperId:host.id,slot:'A',end:end+1,baseRevision:0,predecessorId:null,marks:symbols.map(symbol=>({id:uuid(),symbol})),
     source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),policyDeclarationId:scoring.policyDeclarationId,
     laneVisitId:state.laneVisits.find(visit=>visit.entryId===entries[index])!.id})));
    expect((await send<Receipts>(owner,'operations',{operations})).receipts.map(r=>r.status)).toEqual(operations.map(()=>'received'));
    await send(owner,'coaching/activity',{id:uuid(),eventId,roundId:eventId,environment:'practice',occurredOn:'2026-12-12',expectedPreviousId:null,reason:'Club practice',expectedRevision:(await boot(owner)).revision});
    await send(member.who,'notes',{commandId:uuid(),entryId:entries[0],eventId,roundId:eventId,end:null,text:note,kind:'reflection'});
    const before=await boot(member.who);
    expect(before.grants.map(g=>[g.id,g.revoked])).toEqual([[memberGrant.id,false]]);
    expect(before.notes.map(n=>n.text)).toEqual([note]);
    // Someone else was invited and had not joined when the backup was taken.
    const unused=await send<{token:string}>(owner,'admin/invites',{name:'Lee Stone',email:'lee@family.test',roles:['scorer']});
    const session=await member.who.storageState();
    const bundle=await send<Bundle>(owner,'export');
    const file=JSON.stringify(bundle);
    const secrets=[nora.password,unused.token,...session.cookies.map(cookie=>decodeURIComponent(cookie.value).split('.')[0])];
    expect(secrets.length).toBeGreaterThan(2);
    for(const secret of secrets)expect(file.includes(secret)).toBe(false);
    return {bundle,session,unused:unused.token,oldId:member.user.id,member:member.who,mine,namesake,entries,eventId,memberGrant};
   });

   await withMobileOwner(target,async owner=>{
    origins.set(owner,target);
    await send(owner,'restore',{bundle:saved.bundle});

    // Nothing that let someone in, or let them score, came across.
    expect((await saved.member.get('/api/bootstrap')).status()).toBe(200);
    const stale=await client(target,saved.session);
    expect((await stale.get('/api/bootstrap')).status()).toBe(401);
    const visitor=await client(target);origins.set(visitor,target);
    expect((await call(visitor,'login',{email:nora.email,password:nora.password})).status()).toBe(401);
    expect((await call(visitor,'invites/accept',{token:saved.unused,name:'Lee Stone',password:uuid()+'2dF!'})).status()).toBe(400);
    expect((await send<{invitations:unknown[]}>(owner,'admin/invites')).invitations).toEqual([]);
    const restored=await boot(owner);
    expect(restored.grants.map(g=>g.revoked)).toEqual([true,true]);
    expect(restored.people.find(p=>p.id===saved.mine.id)!.guardianIds).toEqual([saved.oldId]);

    // Invited again under the same email, and a stranger with the same name.
    const again=await join(owner,target,nora,['participant','scorer']);
    const stranger=await join(owner,target,unrelated,['participant','scorer']);
    expect(again.user.id).not.toBe(saved.oldId);
    const nothing=async(who:APIRequestContext)=>{
     const data=await boot(who);
     expect([data.people,data.entries,data.scores,data.notes,data.goals,data.grants]).toEqual([[],[],[],[],[],[]]);
    };
    await nothing(again.who);await nothing(stranger.who);
    // Neither can claim the history for themselves.
    const profile=restored.people.find(p=>p.id===saved.mine.id)!;
    for(const account of [again,stranger])
     expect((await call(account.who,'admin/people',{item:{...profile,guardianIds:[...profile.guardianIds,account.user.id]}})).status()).toBe(403);

    // The organizer links the right one of the two archers called Nora Lake.
    const context=await browser.newContext({baseURL:target,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
    try{
     const screen=await context.newPage();
     const signIn=async(view:Page,account:{email:string;password:string})=>{
      await view.goto(target);
      await view.getByLabel('Email',{exact:true}).fill(account.email);
      await view.getByLabel('Password',{exact:true}).fill(account.password);
      await submitOnlineAuthentication(view,'Sign in',false,!!info.project.use.hasTouch);
      await expect(view.locator('.topbar')).toBeVisible();
     };
     const navigate=async(view:Page,destination:string)=>{
      const toggle=view.getByRole('button',{name:'Toggle navigation',exact:true});
      if(await toggle.isVisible())await press(toggle);
      await press(view.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:destination,exact:true}));
     };
     await signIn(screen,organizer);
     await navigate(screen,'Clubs');
     await press(screen.getByRole('navigation',{name:'Administration sections',exact:true}).getByRole('button',{name:'People',exact:true}));
     // Two archers share this name. The list says which one shoots recurve.
     const named=await screen.getByRole('combobox',{name:'Archer',exact:true}).locator('option').filter({hasText:'Nora Lake'}).allTextContents();
     expect(named.sort()).toEqual(['Nora Lake · Compound','Nora Lake · Recurve']);
     await screen.getByRole('combobox',{name:'Archer',exact:true}).selectOption(saved.mine.id);
     await expect(screen.getByRole('checkbox',{name:'Recurve',exact:true})).toBeChecked();
     await press(screen.getByText(/^Account access/));
     const accounts=screen.getByRole('group',{name:'Archer or guardian',exact:true});
     // The former account is still recorded, but it is nobody in this workspace.
     await expect(accounts).toContainText('1 unavailable account is still linked.');
     await expect(accounts.getByRole('checkbox',{checked:true})).toHaveCount(0);
     await press(accounts.getByRole('checkbox',{name:new RegExp(nora.email.replaceAll('.','\\.'))}));
     await press(screen.getByRole('button',{name:'Save archer',exact:true}));
     await expect.poll(async()=>(await boot(owner)).people.find(p=>p.id===saved.mine.id)!.guardianIds.sort()).toEqual([saved.oldId,again.user.id].sort());

     // Their history, under their profile, and none of the namesake's.
     const history=await boot(again.who);
     expect(history.people.map(p=>p.id)).toEqual([saved.mine.id]);
     expect(history.entries.map(e=>e.id)).toEqual([saved.entries[0]]);
     expect(history.scores.map(s=>[s.entryId,s.end,s.marks.map(m=>m.symbol)]).sort()).toEqual(own.map((symbols,end)=>[saved.entries[0],end+1,symbols]));
     expect(history.notes.map(n=>[n.text,n.authorId])).toEqual([[note,saved.oldId]]);
     await nothing(stranger.who);
     // Seeing the history again does not bring back permission to score.
     expect(history.grants).toEqual([]);
     const current=await boot(owner);
     // Nor self-scoring: the backup does not record which profile was an account's own,
     // and linking an account does not make the old profile its own again.
     expect(current.events.find(e=>e.id===saved.eventId)?.allowSelfScoring).toBe(true);
     const self=await call(owner,'admin/grants',{item:{id:uuid(),userId:again.user.id,keeperId:again.user.id,keeperName:nora.name,eventId:saved.eventId,roundId:saved.eventId,
      entryIds:[saved.entries[0]],slot:'A',mode:'digital',actions:['score'],selfScoring:true,expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}});
     expect([self.status(),(await self.json() as {error:string}).error]).toEqual([403,'Choose the linked archer for this entry.']);
     const late:ScoreOperation={id:uuid(),siteId:current.siteId,generation:current.generation,deviceId:'old-phone',grantId:saved.memberGrant.id,eventId:saved.eventId,roundId:saved.eventId,
      entryId:saved.entries[2],keeperId:again.user.id,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:[{id:uuid(),symbol:'10'},{id:uuid(),symbol:'10'}],
      source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),policyDeclarationId:saved.memberGrant.policyDeclarationId,
      laneVisitId:current.laneVisits.find(visit=>visit.entryId===saved.entries[2])!.id};
     expect((await send<Receipts>(again.who,'operations',{operations:[late]})).receipts.map(r=>r.status)).toEqual(['rejected']);
     expect((await boot(owner)).scores.filter(s=>s.entryId===saved.entries[2])).toEqual([]);

     const mine=await browser.newContext({baseURL:target,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
     try{
      const view=await mine.newPage();
      await signIn(view,nora);
      await navigate(view,'Progress');
      await expect(view.getByRole('heading',{level:1,name:'Nora Lake · Progress',exact:true})).toBeVisible();
      await expect(view.getByRole('button',{name:/^Review .* · 37 points$/})).toBeVisible();
      await expect(view.getByRole('button',{name:/^Review .* · 14 points$/})).toHaveCount(0);
      await expect(view.locator('main')).toContainText(note);
      expect(await view.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
      await view.screenshot({path:info.outputPath('restored-member.png'),fullPage:true,scale:'css',animations:'disabled'});
     }finally{await mine.close();}
    }finally{await context.close();}
   });
  });
 }finally{for(const value of clients)await value.dispose();}
});
