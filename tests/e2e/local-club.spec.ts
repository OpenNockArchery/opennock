import {submitOnlineAuthentication} from '../auth-browser';
import {test,expect} from '@playwright/test';
import type {Bootstrap} from '../../src/domain/types';
import {reloadOffline} from '../offline-reload';

test('owner enrollment, explicit sample setup, actual scoring, offline restart and delivery',async({page,context},testInfo)=>{
  const password='Local-test-password-18349';let email='owner@local-club.test';
  const reentry=await page.request.get('/api/access/reauth?return=https://another-origin.invalid/',{maxRedirects:0});
  expect(reentry.status()).toBe(303);
  expect(reentry.headers().location).toBe('/');
  expect(reentry.headers()['cache-control']).toContain('no-store');
  const initialized=(await (await page.request.get('/api/session')).json()).initialized as boolean;
  await page.goto('/');
  await expect(page.getByRole('heading',{name:initialized?'Welcome back':'Create your account'})).toBeVisible();
  if(!initialized)await page.getByLabel('Your name').fill('Local Test Owner');
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByLabel('Password',{exact:true}).fill(password);
  if(initialized)await submitOnlineAuthentication(page);else await page.getByRole('button',{name:'Create account',exact:true}).click();
  await expect(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Home',exact:true})).toBeVisible();
  // Keep this journey's repeated online unlocks independent of other fixtures' owner login quota.
  email=`local-scoring-admin-${crypto.randomUUID()}@local-club.test`;
  const origin=new URL(page.url()).origin,name='Local Scoring Administrator';
  const invitation=await page.request.post('/api/admin/invites',{headers:{Origin:origin},data:{email,name,roles:['admin']}});
  expect(invitation.status()).toBe(200);const {token}=await invitation.json();
  await page.getByRole('button',{name:'Lock and sign out',exact:true}).click();await expect(page.getByLabel('Email',{exact:true})).toBeVisible();
  const acceptance=await page.request.post('/api/invites/accept',{headers:{Origin:origin},data:{token,email,name,password}});expect(acceptance.status()).toBe(200);
  await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);
  await submitOnlineAuthentication(page);await expect(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true})).toBeVisible();
  const response=await page.evaluate(async()=>{const r=await fetch('/api/admin/seed',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});return {status:r.status,body:await r.json()};});
  expect(response.status).toBe(200);
  const prepared=await page.evaluate(async()=>{
    const data=await (await fetch('/api/bootstrap')).json() as Bootstrap;
    const event=data.events.find(e=>e.name==='Sample club practice')!;
    const item={id:crypto.randomUUID(),userId:data.user.id,keeperId:data.user.id,keeperName:data.user.name,eventId:event.id,entryIds:data.entries.filter((e:{eventId:string})=>e.eventId===event.id).map((e:{id:string})=>e.id),slot:'A',expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false};
    const r=await fetch('/api/admin/grants',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({item})});return {status:r.status,body:await r.json()};
  });
  expect(prepared.status,JSON.stringify(prepared.body)).toBe(200);
  await page.getByRole('button',{name:'Score',exact:true}).click();
  await page.getByLabel('Scoring event').selectOption({label:'Sample club practice'});
  await expect(page.getByRole('heading',{name:'Sample club practice'})).toBeVisible();
  // A transient CAS race must retry automatically with the exact command, not
  // turn a locally saved score into a permanently blocked outbox entry.
  let transientCommand:string|undefined,retryCount=0;
  await page.route('**/api/operations',async route=>{
    const body=route.request().postDataJSON();
    if(!transientCommand){transientCommand=JSON.stringify(body.operations[0]);await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({receipts:body.operations.map((op:{id:string})=>({operationId:op.id,status:'blocked',retry:'concurrent-change',reason:'Synthetic concurrent write; retry unchanged.'}))})});return;}
    expect(JSON.stringify(body.operations[0])).toBe(transientCommand);retryCount++;
    await route.continue();
  });
  await page.getByRole('button',{name:'9',exact:true}).click();
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  expect(retryCount).toBe(1);await page.unroute('**/api/operations');
  await page.getByRole('button',{name:'8',exact:true}).click();
  await page.getByRole('button',{name:'10',exact:true}).click();
  await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['8','9','10']);
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  const originalMarks=await page.evaluate(async()=>{const data=await (await fetch('/api/bootstrap')).json() as Bootstrap;const entry=data.entries.find(e=>e.name==='Sample Archer 1'&&data.events.some(event=>event.id===e.eventId&&event.name==='Sample club practice'))!;return data.scores.find(s=>s.entryId===entry.id&&s.keeperId===data.user.id&&s.end===1)!.marks;});
  // Receiving our own edits must preserve Undo across refresh and an online unlock.
  await page.reload();
  await expect(page.locator('.topbar')).toBeVisible();
  await expect(page.getByRole('button',{name:'Undo',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['8','9']);
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  await page.getByRole('button',{name:'10',exact:true}).click();
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  const editedMarks=await page.evaluate(async()=>{const data=await (await fetch('/api/bootstrap')).json() as Bootstrap;const entry=data.entries.find(e=>e.name==='Sample Archer 1'&&data.events.some(event=>event.id===e.eventId&&event.name==='Sample club practice'))!;return data.scores.find(s=>s.entryId===entry.id&&s.keeperId===data.user.id&&s.end===1)!.marks;});
  expect(editedMarks.slice(0,2)).toEqual(originalMarks.slice(0,2));
  expect(editedMarks[2].id).not.toBe(originalMarks[2].id);
  await page.screenshot({path:testInfo.outputPath('scoring.png'),fullPage:true});
  // A completed end does not navigate itself, and Next Archer makes no score command.
  await expect(page.locator('.score-card h2')).toHaveText('Sample Archer 1');
  const before=await page.evaluate(async()=>{const data=await (await fetch('/api/bootstrap')).json() as Bootstrap;return data.scores;});
  await page.getByRole('button',{name:'Next Archer',exact:true}).click();
  await expect(page.locator('.score-card h2')).toHaveText('Sample Archer 2');
  const after=await page.evaluate(async()=>{const data=await (await fetch('/api/bootstrap')).json() as Bootstrap;return data.scores;});
  expect(after).toEqual(before);
  await page.evaluate(async()=>{await navigator.serviceWorker.ready;});
  await page.locator('.connection').click();
  await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
  const cachedIcon=await page.evaluate(async()=>{
    const names=(await caches.keys()).filter(name=>name.startsWith('opennock-shell-'));
    if(names.length!==1)throw Error('Expected one active shell cache in this isolated fixture.');
    const cache=await caches.open(names[0]),response=await cache.match('/icon.svg');
    if(!response)throw Error('Expected the prepared public icon.');
    const saved={cache:names[0],body:await response.text(),contentType:response.headers.get('Content-Type')??'image/svg+xml'};
    if(!await cache.delete('/icon.svg'))throw Error('Could not remove the test cache entry.');
    return saved;
  });
  await page.reload();
  await expect(page.locator('.topbar')).toBeVisible();
  await page.locator('.connection').click();
  await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Cached app assets are incomplete');
  await expect(page.getByRole('status',{name:'Offline preparation'})).not.toContainText('Offline app prepared');
  await page.evaluate(async saved=>{
    const cache=await caches.open(saved.cache);
    await cache.put('/icon.svg',new Response(saved.body,{headers:{'Content-Type':saved.contentType}}));
  },cachedIcon);
  await page.reload();
  await expect(page.locator('.topbar')).toBeVisible();
  await page.locator('.connection').click();
  await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
  await page.getByRole('button',{name:'Close device status'}).click();
  await page.reload();
  await expect(page.locator('.topbar')).toBeVisible();
  await expect(page.locator('.score-card h2')).toHaveText('Sample Archer 2');
  await context.setOffline(true);
  await page.getByRole('button',{name:'7',exact:true}).click();
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
  await page.getByRole('button',{name:'Out of order for this end',exact:true}).click();
  await expect(page.getByRole('button',{name:'Out of order declared',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(page.getByRole('button',{name:'Out of order for this end',exact:true})).toBeVisible();
  await reloadOffline(page);
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByLabel('Password',{exact:true}).fill(password);
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7']);
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  const final=await page.evaluate(async()=>{const data=await (await fetch('/api/bootstrap')).json() as Bootstrap;const entry=data.entries.find(e=>e.name==='Sample Archer 2'&&data.events.some(event=>event.id===e.eventId&&event.name==='Sample club practice'))!;return data.scores.filter(s=>s.entryId===entry.id&&s.keeperId===data.user.id&&s.end===1);});
  const second=final[0];
  expect(second).toMatchObject({outOfOrder:false,revision:3});
  // Model an expired edge login returning successful HTML. It must never clear the outbox.
  await page.route('**/api/operations',route=>route.fulfill({status:200,contentType:'text/html',body:'<html>Sign in to continue</html>'}));
  await page.getByRole('button',{name:'6',exact:true}).click();
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
  await page.getByRole('button',{name:/^Device and sync/}).click();
  await expect(page.getByRole('status',{name:'Delivery status'})).toContainText('1 unsynced change');
  await expect(page.getByText(/did not return an application response/)).toBeVisible();
  await page.route('**/api/access/reauth',route=>route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><h1>Secure access gate fixture</h1>'}));
  await page.route('**/cdn-cgi/access/login',route=>route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><h1>Secure access gate fixture</h1>'}));
  const reauthNavigation=page.waitForRequest(request=>request.isNavigationRequest()&&new URL(request.url()).pathname==='/api/access/reauth');
  await page.getByRole('button',{name:'Reconnect',exact:true}).click();
  await reauthNavigation;
  await expect(page.getByRole('heading',{name:'Secure access gate fixture'})).toBeVisible();
  // Exercise the reserved path as a separate navigation: Playwright does not reroute redirect-chain URLs.
  await page.goto('/cdn-cgi/access/login');
  await expect(page.getByRole('heading',{name:'Secure access gate fixture'})).toBeVisible();
  await context.setOffline(true);
  // Interrupted edge reauthentication must not remove the independently encrypted app vault.
  await page.goto('/');
  await page.getByLabel('Email',{exact:true}).fill(email);
  await page.getByLabel('Password',{exact:true}).fill(password);
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  // This is a fresh visit after a separate secure access page, not a reload
  // of the scoring history entry. Reopen the saved round from Home.
  await expect(page.getByRole('heading',{name:'Home',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Score',exact:true}).click();
  await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['6','7']);
  await page.unroute('**/api/operations');
  await page.unroute('**/api/access/reauth');
  await page.unroute('**/cdn-cgi/access/login');
  await context.setOffline(false);
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  const recovered=await page.evaluate(async()=>{const data=await (await fetch('/api/bootstrap')).json() as Bootstrap;return data.scores;});
  expect(recovered.find(s=>s.entryId===second!.entryId&&s.end===1)).toMatchObject({revision:4,marks:[{symbol:'7'},{symbol:'6'}]});
  await page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true}).click();
  await page.getByRole('navigation',{name:'Administration sections',exact:true}).getByRole('button',{name:'Advanced settings',exact:true}).click();
  await page.getByRole('navigation',{name:'Advanced administration sections',exact:true}).getByRole('button',{name:'System health',exact:true}).click();
  await expect(page.getByRole('heading',{name:'System health',exact:true})).toBeVisible();
});
