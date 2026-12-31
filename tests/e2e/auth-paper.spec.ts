import {postFixtureLogin,submitOnlineAuthentication,totp} from '../auth-browser';
import {test,expect,type APIRequestContext,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {PDFDocument,StandardFonts} from 'pdf-lib';
import type {Bootstrap,Evidence,Grant,Person,User} from '../../src/domain/types';

const origin='http://localhost:'+(process.env.OPENNOCK_TEST_PORT??4173);
const password='Local-test-password-18349';
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
  const response=body===undefined?await client.get('/api'+path):path==='/login'?await postFixtureLogin(client,{data:body}):await client.post('/api'+path,{data:body});
  expect(response.ok(),path+': HTTP '+response.status()).toBe(true);
  return response.json() as Promise<T>;
}
async function initializeOwner(owner:APIRequestContext){
  const state=await json<{initialized:boolean}>(owner,'/session');
  await json(owner,state.initialized?'/login':'/setup',{name:'Local Test Owner',email:'owner@local-club.test',password});
}
async function signIn(page:Page,email:string,online=false){
  await expect(page.getByRole('heading',{name:'Welcome back',exact:true})).toBeVisible();
  await page.goto('/');
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByLabel('Password',{exact:true}).fill(password);
  await submitOnlineAuthentication(page,'Sign in',false,false,online);
}
async function enroll(page:Page,owner:APIRequestContext,name:string){
  const email='fixture-'+randomUUID()+'@local-club.test';
  const invitation=await json<{token:string}>(owner,'/admin/invites',{email,name,roles:['scorer']});
  await page.goto('/?invite='+encodeURIComponent(invitation.token));
  await page.getByLabel('Your name',{exact:true}).fill(name);
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByLabel('Password',{exact:true}).fill(password);
  await page.getByRole('button',{name:'Create account',exact:true}).click();
  await expect(page.getByRole('button',{name:'Account security',exact:true})).toBeVisible();
  const boot=await json<Bootstrap>(page.request,'/bootstrap');
  return {email,user:boot.user};
}
test('invited account enrolls an authenticator and signs in with TOTP and one-use recovery codes',async({page,playwright,browser})=>{
  const owner=await playwright.request.newContext({baseURL:origin,extraHTTPHeaders:{Origin:origin}});
  try{
    await initializeOwner(owner);
    const account=await enroll(page,owner,'Synthetic MFA Keeper');
    await page.getByRole('button',{name:'Account security',exact:true}).click();
    await page.getByLabel('Current password',{exact:true}).fill(password);
    const enrollmentResponse=page.waitForResponse(r=>r.url().endsWith('/api/auth/two-factor/enable')&&r.request().method()==='POST');
    await page.getByRole('button',{name:'Set up authenticator',exact:true}).click();
    const response=await enrollmentResponse;expect(response.ok()).toBe(true);
    const enrollment=await response.json() as {totpURI:string;backupCodes:string[]};
    expect(enrollment.backupCodes.length).toBeGreaterThanOrEqual(2);
    await expect(page.getByAltText('Authenticator setup QR code')).toBeVisible();
    await page.getByLabel('I saved my recovery codes privately.').check();
    await page.getByLabel('Authenticator code',{exact:true}).fill(totp(enrollment.totpURI));
    await page.getByRole('button',{name:'Confirm authenticator',exact:true}).click();
    // Confirming signs out, so the first sign-in with a code proves that it works.
    await expect(page.getByText('Your authenticator is on. Sign in with your password and a new code.',{exact:true})).toBeVisible();
    expect((await page.request.get('/api/bootstrap')).status()).toBe(401);
    await signIn(page,account.email);
    await page.getByLabel('Authenticator code',{exact:true}).fill(totp(enrollment.totpURI));
    await submitOnlineAuthentication(page,'Verify',true);
    await page.getByRole('button',{name:'Account security',exact:true}).click();
    await expect(page.getByText('Your online sign-in requires your authenticator or a saved recovery code.',{exact:false})).toBeVisible();
    expect((await json<{user:User&{twoFactorEnabled:boolean}}>(page.request,'/auth/get-session')).user.twoFactorEnabled).toBe(true);
    let releaseLogout!:()=>void;
    const logoutGate=new Promise<void>(resolve=>{releaseLogout=resolve;});
    await page.route('**/api/logout',async route=>{await logoutGate;await route.continue();});
    const logoutResponse=page.waitForResponse(r=>r.url().endsWith('/api/logout'));
    await page.getByRole('button',{name:'Lock and sign out',exact:true}).click();
    await expect(page.getByText('Device locked. Finishing sign-out…',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Account security',exact:true})).not.toBeVisible();
    await expect(page.getByRole('heading',{name:'Welcome back',exact:true})).not.toBeVisible();
    releaseLogout();expect((await logoutResponse).ok()).toBe(true);
    await page.unroute('**/api/logout');
    await signIn(page,account.email);
    await expect(page.getByRole('heading',{name:'Verify your sign-in',exact:true})).toBeVisible();
    await page.getByLabel('Authenticator code',{exact:true}).fill(totp(enrollment.totpURI));
    await page.context().setOffline(true);
    await page.getByRole('button',{name:'Verify',exact:true}).click();
    await expect(page.getByText('Reconnect to finish verifying your sign-in.',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Account security',exact:true})).not.toBeVisible();
    await page.context().setOffline(false);
    const code=totp(enrollment.totpURI),wrong=code.slice(0,-1)+(Number(code.at(-1))+1)%10;
    await page.getByLabel('Authenticator code',{exact:true}).fill(wrong);
    await submitOnlineAuthentication(page,'Verify',true);
    await expect(page.getByRole('alert')).toBeVisible();
    await page.getByLabel('Authenticator code',{exact:true}).fill(totp(enrollment.totpURI));
    await submitOnlineAuthentication(page,'Verify',true);
    await expect(page.getByRole('button',{name:'Account security',exact:true})).toBeVisible();
    await page.getByRole('button',{name:'Lock and sign out',exact:true}).click();
    await signIn(page,account.email);
    await page.getByRole('button',{name:'Use a recovery code',exact:true}).click();
    await page.getByLabel('Recovery code',{exact:true}).fill(enrollment.backupCodes[0]);
    await submitOnlineAuthentication(page,'Verify',true);
    await expect(page.getByRole('button',{name:'Account security',exact:true})).toBeVisible();
    await page.getByRole('button',{name:'Lock and sign out',exact:true}).click();
    await signIn(page,account.email);
    await page.getByRole('button',{name:'Use a recovery code',exact:true}).click();
    await page.getByLabel('Recovery code',{exact:true}).fill(enrollment.backupCodes[0]);
    await submitOnlineAuthentication(page,'Verify',true);
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('heading',{name:'Verify your sign-in',exact:true})).toBeVisible();
    await page.getByLabel('Recovery code',{exact:true}).fill(enrollment.backupCodes[1]);
    await submitOnlineAuthentication(page,'Verify',true);
    await expect(page.getByRole('button',{name:'Account security',exact:true})).toBeVisible();
    // A browser can wrongly report that it is offline. A new device can still finish both steps.
    const context=await browser.newContext({baseURL:origin});
    try{
      await context.addInitScript(()=>Object.defineProperty(navigator,'onLine',{get:()=>false}));
      const other=await context.newPage();await other.goto('/');await signIn(other,account.email,true);
      await expect(other.getByRole('heading',{name:'Verify your sign-in',exact:true})).toBeVisible();
      await other.getByLabel('Authenticator code',{exact:true}).fill(totp(enrollment.totpURI));
      await submitOnlineAuthentication(other,'Verify',true,false,true);
      await expect(other.getByRole('button',{name:'Account security',exact:true})).toBeVisible();
    }finally{await context.close();}
  }finally{await owner.dispose();}
});

test('original paper is counted, bound, privately retained and transcribed with distinct keeper and actor identities',async({page,playwright})=>{
  const owner=await playwright.request.newContext({baseURL:origin,extraHTTPHeaders:{Origin:origin}});
  const anonymous=await playwright.request.newContext({baseURL:origin});
  try{
    await initializeOwner(owner);
    await json(owner,'/admin/seed',{});
    const boot=await json<Bootstrap>(owner,'/bootstrap'),uid=randomUUID();
    const sample=boot.events.find(e=>boot.presets.some(p=>p.id===e.presetId&&p.version===e.presetVersion&&p.arrowsPerEnd===3))!;
    const event={...sample,id:'paper-event-'+uid,name:'Paper transcription fixture',recordPolicy:'single' as const,status:'active' as const};
    await json(owner,'/admin/events',{item:event});
    const group={id:'paper-group-'+uid,eventId:event.id,name:'Group 7',laneId:null,entryIds:[]};
    await json(owner,'/admin/groups',{item:group});
    const entry={...boot.entries.find(e=>e.eventId===sample.id)!,id:'paper-entry-'+uid,eventId:event.id,groupId:group.id,laneId:null};
    await json(owner,'/admin/entries',{item:entry});
    const keeper:Person={id:'paper-keeper-'+uid,name:'Original Paper Keeper',bowTypes:[],fields:{},coachIds:[],guardianIds:[]};
    await json(owner,'/admin/people',{item:keeper});
    const account=await enroll(page,owner,'Synthetic Paper Transcriber');
    const grant:Grant={id:'paper-grant-'+uid,userId:account.user.id,keeperId:keeper.id,keeperName:keeper.name,eventId:event.id,entryIds:[entry.id],slot:'A',expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false,mode:'paper'};
    await json(owner,'/admin/grants',{item:grant});
    await page.reload();
  await expect(page.locator('.topbar')).toBeVisible();
    await page.getByRole('button',{name:'Paper & photos',exact:true}).click();
    await page.getByRole('combobox',{name:'Event',exact:true}).selectOption(event.id);
    await page.getByRole('combobox',{name:'Entry (optional for shared pages)',exact:true}).selectOption(entry.id);
    await page.getByRole('combobox',{name:'Record copy',exact:true}).selectOption('A');
    const document=await PDFDocument.create(),font=await document.embedFont(StandardFonts.Helvetica);
    document.addPage().drawText('Synthetic original card: keeper Original Paper Keeper; end 1: 9, 8, 10; total 27.',{x:30,y:700,size:12,font});
    document.addPage().drawText('Synthetic blank reverse page: excluded after human review.',{x:30,y:700,size:12,font});
    const bytes=Buffer.from(await document.save()),fileName='original-paper-'+uid+'.pdf';
    await page.getByLabel('Original file',{exact:true}).setInputFiles({name:fileName,mimeType:'application/pdf',buffer:bytes});
    const uploadResponse=page.waitForResponse(r=>r.url().endsWith('/api/evidence')&&r.request().method()==='POST');
    await page.getByRole('button',{name:'Upload original',exact:true}).click();
    const response=await uploadResponse;expect(response.ok()).toBe(true);
    const {evidence}=await response.json() as {evidence:Evidence};expect(evidence.pageCount).toBe(2);
    const card=page.locator('article').filter({has:page.getByRole('heading',{name:fileName,exact:true})});
    await expect(card).toBeVisible();
    await card.getByText('Page review',{exact:true}).click();
    await card.getByRole('combobox',{name:'Page 1 status',exact:true}).selectOption('bound');
    await card.getByRole('combobox',{name:'Page 1 entry',exact:true}).selectOption(entry.id);
    await card.getByRole('combobox',{name:'Page 2 status',exact:true}).selectOption('excluded');
    await card.getByLabel('Page 2 review note',{exact:true}).fill('Blank reverse page reviewed.');
    await card.getByRole('button',{name:'Save evidence review',exact:true}).click();
    await expect(card.getByText('Evidence review saved.',{exact:true})).toBeVisible();
    // A scoped reader cannot download a batch merely because its first page is assigned.
    // Excluding a page is not proof that the original PDF contains no unrelated private content.
    expect((await page.request.get('/api/evidence/'+evidence.id+'/file')).status()).toBe(404);
    const original=await owner.get('/api/evidence/'+evidence.id+'/file');
    expect(original.ok()).toBe(true);expect(await original.body()).toEqual(bytes);
    expect([401,403,404]).toContain((await anonymous.get('/api/evidence/'+evidence.id+'/file')).status());
    const capture=page.locator('section').filter({has:page.getByRole('heading',{name:'Transcribe a paper record',exact:true})});
    await capture.getByRole('combobox',{name:'Paper event',exact:true}).selectOption(event.id);
    await capture.getByRole('combobox',{name:'Paper keeper assignment',exact:true}).selectOption(grant.id);
    await capture.getByRole('combobox',{name:'Paper entry',exact:true}).selectOption(entry.id);
    await capture.getByRole('combobox',{name:'Original paper evidence',exact:true}).selectOption(evidence.id);
    await expect(capture.getByRole('combobox',{name:'Source page',exact:true}).getByRole('option')).toHaveText(['1']);
    const setup=capture.getByRole('combobox',{name:'Shooting setup (optional)',exact:true});
    await expect(setup).toHaveValue('');
    const visit=setup.getByRole('option',{name:/^Group 7 ·/});
    await expect(visit).toHaveCount(1);
    await expect(visit).not.toHaveText(/lane|unassigned/i);
    const visitId=await visit.getAttribute('value');
    expect(visitId).toBeTruthy();
    await setup.selectOption(visitId!);
    const keypad=capture.locator('[aria-label="Paper scoring keypad"]');
    for(const [i,symbol]of ['9','8','10'].entries()){
      await keypad.getByRole('button',{name:symbol,exact:true}).click();
      await expect(capture.getByRole('combobox',{name:'Value for paper arrow entered position '+(i+1),exact:true})).toHaveValue(symbol);
    }
    await capture.getByLabel('Written end total (optional)',{exact:true}).fill('27');
    // The checked value follows the durable local commit rather than the initial pointer event.
    const orderDeclaration=capture.getByLabel('Paper explicitly declares actual shooting order',{exact:true});
    await orderDeclaration.click();
    await expect(orderDeclaration).toBeChecked();
    await expect.poll(async()=>{
      const data=await json<Bootstrap>(page.request,'/bootstrap');
      const score=data.scores.find(s=>s.entryId===entry.id&&s.end===1);
      return score&&{source:score.source,keeperId:score.keeperId,keeperName:score.keeperName,actorId:score.actorId,slot:score.slot,evidenceId:score.evidenceId,evidencePage:score.evidencePage,marks:score.marks.map(m=>m.symbol),writtenTotal:score.writtenTotal,orderKnown:score.orderKnown,outOfOrder:score.outOfOrder};
    }).toEqual({source:'paper',keeperId:keeper.id,keeperName:keeper.name,actorId:account.user.id,slot:'A',evidenceId:evidence.id,evidencePage:1,marks:['9','8','10'],writtenTotal:27,orderKnown:true,outOfOrder:false});
    await expect(capture.getByRole('status')).toHaveText(/received/i);
    await capture.getByRole('button',{name:'Next end',exact:true}).click();
    await expect(capture.getByRole('combobox',{name:'Paper end',exact:true})).toHaveValue('2');
    const final=await json<Bootstrap>(page.request,'/bootstrap');
    expect(final.scores.filter(s=>s.entryId===entry.id)).toHaveLength(1);
    expect(final.scores.find(s=>s.entryId===entry.id)?.laneVisitId).toBe(visitId);
    expect(final.laneVisits.find(v=>v.id===visitId)).toMatchObject({groupId:group.id,laneId:null});
    await expect(setup).toHaveValue('');
    expect(final.evidence.find(e=>e.id===evidence.id)?.pages.map(p=>p.status)).toEqual(['bound','excluded']);
  }finally{await owner.dispose();await anonymous.dispose();}
});
