import {expect} from '@playwright/test';
import {test} from '../empty-workspace';
import type {Bootstrap,Grant} from '../../src/domain/types';

test('an earlier health report cannot reopen recovery after a scoring assignment',async({page,emptyOrigin:origin})=>{
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const post=async(path:string,data:unknown)=>{
  const response=await page.request.post(origin+'/api/admin/'+path,{headers:{Origin:origin},data});
  expect(response.ok(),path).toBe(true);
 };
 await page.goto(origin);
 await page.getByLabel('Your name').fill('Health Reviewer');
 await page.getByLabel('Email',{exact:true}).fill('reviewer@local-club.test');
 await page.getByLabel('Password',{exact:true}).fill('Local-test-password-18349');
 await button('Create account').click();
 await page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true}).click();
 await button('Advanced settings').click();
 await button('System health').click();
 const file=page.getByLabel('Club export',{exact:true});
 await expect(file).toBeVisible();
 const archive=await page.request.get(origin+'/api/export');
 expect(archive.ok()).toBe(true);
 await file.setInputFiles({name:'private.json',mimeType:'application/json',buffer:await archive.body()});
 await expect(button('Import club')).toBeVisible();

 // Hold a real full response. Only its delivery is delayed. Subsequent
 // refreshes go straight to the Worker under the new assignment.
 let release!:()=>void,ready!:()=>void,finished!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 const held=new Promise<void>(resolve=>{ready=resolve;});
 const delivered=new Promise<void>(resolve=>{finished=resolve;});
 await page.route('**/api/health',async route=>{
  const response=await route.fetch();
  expect(await response.json()).toMatchObject({alerts:expect.any(Array),requests:expect.any(Array)});
  ready();
  await gate;
  await route.fulfill({response});
  finished();
 },{times:1});
 const limited=page.getByText('Details are hidden while you’re scoring.',{exact:true});
 const checkPrivacy=async()=>{
  await expect(limited).toBeVisible();
  await expect(file).toHaveCount(0);
  await expect(button('Import club')).toHaveCount(0);
  await expect(button('Download ZIP')).toHaveCount(0);
  await expect(page.getByText(/Technical details|Recent requests|Changes received|No alerts\.|^Exported /)).toHaveCount(0);
  await expect(page.getByRole('heading',{name:/^(Import a club|Export club data)$/})).toHaveCount(0);
  await expect(page.getByRole('heading',{name:/^Status /})).toHaveCount(0);
 };
 try{
  await button('Refresh').click();await held;
  await expect(file).toHaveCount(0);
  await expect(button('Import club')).toHaveCount(0);
  await post('seed',{});
  const data=await (await page.request.get(origin+'/api/bootstrap')).json() as Bootstrap;
  const event={...data.events[0],id:'health-double',name:'Double scoring',recordPolicy:'double'};
  await post('events',{item:event});
  const entry={...data.entries[0],id:'health-entry',eventId:event.id,groupId:null,laneId:null};
  await post('entries',{item:entry});
  const grant:Grant={id:'health-grant',eventId:event.id,userId:data.user.id,keeperId:data.user.id,keeperName:data.user.name,
   slot:'A',entryIds:[entry.id],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false};
  await post('grants',{item:grant});
  await button('Refresh').click();
  await checkPrivacy();
 }finally{release();}
 await delivered;
 await checkPrivacy();
});
