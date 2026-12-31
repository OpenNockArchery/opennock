import {expect,request,type Locator,type Page} from '@playwright/test';
import {submitOnlineAuthentication} from '../auth-browser';
import type {Grant,User} from '../../src/domain/types';
import type {paperCardFixture} from './paper-card-fixture';

type Fixture=Awaited<ReturnType<typeof paperCardFixture>>;

// A second transcriber is allowed to work on the same keeper's record.
// This device cannot change originals, review corrections, or enter record A.
export async function assignTranscriber(f:Fixture,origin:string,page:Page,hasTouch:boolean){
 const email=f.uuid()+'@scoring.test',password=f.uuid()+'37Mf!',name='Pat Jordan';
 const {token}=await f.send<{token:string}>('/admin/invites',{name,email,roles:['scorer']});
 const client=await request.newContext({baseURL:origin});
 try{
  const accepted=await client.post('/api/invites/accept',{headers:{Origin:origin},data:{name,email,password,token}});
  expect(accepted.status()).toBe(200);
  const {user}=await accepted.json() as {user:User};
  const grant=await f.create<Grant>('grants',{id:f.uuid(),userId:user.id,keeperId:f.keeper.id,keeperName:f.keeper.name,
   eventId:f.event.id,roundId:f.event.id,entryIds:[f.entry.id],slot:'B',mode:'paper',actions:['score'],
   revoked:false,expiresAt:new Date(Date.now()+86400000).toISOString()});
  async function signIn(offline=false){
   const button=(name:string)=>page.getByRole('button',{name,exact:true});
   const box=(name:string)=>page.getByRole('combobox',{name,exact:true});
   if(offline)await page.reload();else await page.goto('/');
   await page.getByLabel('Email',{exact:true}).fill(email);
   await page.getByLabel('Password',{exact:true}).fill(password);
   if(offline)await f.press(button('Sign in'));else await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
   await expect(page.locator('.topbar')).toBeVisible();
   if(await button('Toggle navigation').isVisible())await f.press(button('Toggle navigation'));
   await f.press(button('Paper & photos'));
   await expect(box('Paper keeper assignment')).toHaveValue(grant.id);
   await expect(box('Paper entry')).toHaveValue(f.entry.id);
  }
  return {user,grant,signIn};
 }finally{await client.dispose();}
}

export async function paperGuideCapture(f:Fixture,name:string,part:Locator){
 expect(await part.innerText()).not.toMatch(/@|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{64}/i);
 await expect(part.locator('pre')).not.toBeVisible();
 await f.capture(name,part);
}
