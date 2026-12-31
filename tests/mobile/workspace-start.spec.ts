import {test} from '../empty-workspace';
import {expect,type APIRequestContext,type Page} from '@playwright/test';
import {withMobileOwner} from './owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import type {Bootstrap} from '../../src/domain/types';

const password='Synthetic-mobile-test-password-83917';

async function noOverflow(page:Page){expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);}
async function returnHome(page:Page){await page.locator('.topbar .brand').tap();await expect(page.getByRole('heading',{name:'Home',exact:true})).toBeVisible();await expect(page.getByRole('heading',{name:'Welcome back',exact:true})).toHaveCount(0);}

test('owner home routes to club tasks without exposing them to a participant',async({page,emptyOrigin:origin},info)=>{
 test.setTimeout(120000);
 if(!origin||!/^http:\/\/localhost:\d+$/.test(origin))throw Error('Expected an isolated onboarding Worker.');
 async function json<T=any>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
  const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});
  expect(response.status(),path).toBe(200);
  return response.json();
 }
 await withMobileOwner(origin,async owner=>{const initial=await json<Bootstrap>(owner,'/bootstrap');expect(initial.user.roles).toContain('admin');expect(initial.scores).toHaveLength(0);});
 await page.goto(origin+'/');
 await page.getByLabel('Email',{exact:true}).fill('owner@mobile.test');
 await page.getByLabel('Password',{exact:true}).fill(password);
 await submitOnlineAuthentication(page,'Sign in',false,true);
 await expect(page.locator('.topbar')).toBeVisible();
 // Section changes update browser history. Only a new document would
 // interrupt this offline session.
 let documentNavigations=0;page.on('load',()=>{documentNavigations++;});
 const boot=await json<Bootstrap>(page.request,'/bootstrap');
 expect(boot.user.roles).toContain('admin');
 expect(boot.scores).toHaveLength(0);
 await expect(page.getByRole('heading',{name:'Home',exact:true})).toBeVisible();
 for(const label of ['Open events','Set up a practice','Add archer','Import roster','Open coaching'])await expect(page.getByRole('button',{name:label,exact:true})).toBeVisible();
 const clubTabs=page.getByRole('navigation',{name:'Administration sections',exact:true});
 await expect(page.getByText('Ready for the range',{exact:false})).toHaveCount(0);
 await expect(page.getByText('Every scorer uses',{exact:false})).toHaveCount(0);
 await noOverflow(page);
 await page.screenshot({path:info.outputPath('workspace-start.png'),fullPage:true});
 if(info.project.name==='android-chromium'){const phone=page.viewportSize()!;await page.setViewportSize({width:1280,height:900});await noOverflow(page);await page.screenshot({path:info.outputPath('workspace-start-wide.png'),fullPage:true});await page.setViewportSize(phone);await noOverflow(page);}

 await page.getByRole('button',{name:'Open events',exact:true}).tap();
 await expect(page.getByRole('heading',{name:'Events',exact:true})).toBeVisible();
 await noOverflow(page);
 await returnHome(page);

 await page.getByRole('button',{name:'Add archer',exact:true}).tap();
 await expect(clubTabs.getByRole('button',{name:'People',exact:true})).toHaveAttribute('aria-pressed','true');
 for(const name of ['Club list','Set up a practice','Import roster','Invitations','Advanced settings'])await expect(clubTabs.getByRole('button',{name,exact:true})).toBeVisible();
 await expect(page.getByLabel('Full name',{exact:true})).toBeVisible();
 await noOverflow(page);
 await returnHome(page);

 await page.getByRole('button',{name:'Import roster',exact:true}).tap();
 await expect(clubTabs.getByRole('button',{name:'Import roster',exact:true})).toHaveAttribute('aria-pressed','true');
 await expect(page.getByRole('heading',{name:'Import roster',exact:true})).toBeVisible();
 await noOverflow(page);
 await returnHome(page);

 await page.getByRole('button',{name:'Open coaching',exact:true}).tap();
 await expect(page.getByRole('heading',{name:'Coaching and progress',exact:true})).toBeVisible();
 await noOverflow(page);
 await page.context().setOffline(true);
 await returnHome(page);
 expect(documentNavigations).toBe(0);
 await page.context().setOffline(false);

 const email=`workspace-start-${crypto.randomUUID()}@mobile.test`,name='Synthetic Non-admin Member';
 const invitation=await withMobileOwner(origin,owner=>json<{token:string}>(owner,'/admin/invites',{email,name,roles:['participant']}));
 await page.getByRole('button',{name:'Lock and sign out',exact:true}).tap();
 await expect(page.getByLabel('Email',{exact:true})).toBeVisible();
 await page.goto(origin+'/');
 await page.evaluate(token=>{location.hash='invite='+encodeURIComponent(token);},invitation.token);
 await page.reload();
 await expect(page.getByRole('heading',{name:'Accept your invitation',exact:true})).toBeVisible();
 await page.getByLabel('Your name',{exact:true}).fill(name);
 await page.getByLabel('Email',{exact:true}).fill(email);
 await page.getByLabel('Password',{exact:true}).fill(password);
 const accepted=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname==='/api/invites/accept');
 await page.getByRole('button',{name:'Create account',exact:true}).tap();
 expect((await accepted).status()).toBe(200);
 await expect(page.locator('.topbar')).toBeVisible();
 await expect(page.getByRole('heading',{name:'Home',exact:true})).toBeVisible();
 await expect(clubTabs).toHaveCount(0);
 for(const label of ['Set up a practice','Add archer','Import roster','Open coaching','Advanced settings'])await expect(page.getByRole('button',{name:label,exact:true})).toHaveCount(0);
 await noOverflow(page);
 const toggle=page.getByRole('button',{name:'Toggle navigation',exact:true});
 if(await toggle.isVisible())await toggle.tap();
 const menu=page.getByRole('navigation',{name:'Main navigation'});
 await expect(menu).toBeVisible();
 for(const name of ['Clubs','Club setup','System health'])await expect(menu.getByRole('button',{name,exact:true})).toHaveCount(0);
 await noOverflow(page);
});
