import {expect,type Locator,type Page,type TestInfo} from '@playwright/test';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from '../mobile/owner-fixture';
import type {Bootstrap} from '../../src/domain/types';

/** Screen sizes can share one site, so each uses its own event name. */
export function named(info:TestInfo,name:string){
 const names=['Autumn','Winter','Spring','Summer','Harvest','Evening','Weekend'],sizes=['small-phone-chromium','compact-chromium','iphone-webkit','android-chromium','tablet-webkit','landscape-webkit','desktop-chromium'];
 return (names[sizes.indexOf(info.project.name)]??info.project.name)+' '+name;
}
/** Phones show one coaching section at a time. Wider screens show them all. */
export async function openSection(view:Page,name:string){
 await expect(view.locator('#progress-overview')).toBeVisible();
 const tab=view.getByRole('navigation',{name:'Coaching sections'}).getByRole('button',{name,exact:true});
 if(await tab.isVisible())await tab.click();
}
export async function workspace(page:Page,baseURL:string|undefined,info:TestInfo){
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('An isolated local Worker is required.');
 const client=page.request,uuid=()=>crypto.randomUUID(),user={email:uuid()+'@season.test',name:'Jordan C.',password:uuid()+'84Af!'};
 async function send<T>(path:string,body?:object):Promise<T>{
  const response=body?await client.post('/api'+path,{headers:{Origin:baseURL!},data:body}):await client.get('/api'+path);
  expect(response.status(),path).toBe(200);
  return response.json();
 }
 const snapshot=()=>send<Bootstrap>('/bootstrap');
 const create=async<T extends {id:string}>(collection:string,item:T)=>(await send<{item:T}>('/admin/'+collection,{item})).item;
 const invitation=await withMobileOwner(baseURL,async owner=>{
  const response=await owner.post('/api/admin/invites',{headers:{Origin:baseURL},data:{email:user.email,name:user.name,roles:['admin']}});
  expect(response.status()).toBe(200);return await response.json() as {token:string};
 });
 await send('/invites/accept',{...user,token:invitation.token});
 const boot=await snapshot();
 const press=async(l:Locator)=>{if(info.project.use.hasTouch)await l.tap();else await l.click();};
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const box=(name:string)=>page.getByRole('combobox',{name,exact:true});
 const nav=async(name:string)=>{
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(button(name));
 };
 const enter=async(offline=false,view=page)=>{
  await view.getByLabel('Email',{exact:true}).fill(user.email);await view.getByLabel('Password',{exact:true}).fill(user.password);
  if(offline)await press(view.getByRole('button',{name:'Sign in',exact:true}));else await submitOnlineAuthentication(view,'Sign in',false,!!info.project.use.hasTouch);
  await expect(view.locator('.topbar')).toBeVisible();
 };
 const overview=page.getByRole('region',{name:'Season progress'});
 const chart=overview.getByRole('group',{name:'Score history'});
 const review=page.getByRole('region',{name:'Individual round review'});
 const capture=async(name:string,element:Locator)=>{
  const layout=await element.evaluate(el=>{
   const small=[...el.querySelectorAll('button,select,summary,input,a')].filter(control=>{const target=control.matches('input[type=checkbox]')?control.closest('label')??control:control;const r=target.getBoundingClientRect();return !!r.width&&!!r.height&&(r.width<43.95||r.height<43.95);});
   return {body:document.documentElement.scrollWidth-innerWidth,section:el.scrollWidth-el.clientWidth,small:small.map(c=>[c.tagName,c.closest('label')?.textContent?.slice(0,40),c.getBoundingClientRect().width,c.getBoundingClientRect().height])};
  });
  expect(layout.body).toBeLessThanOrEqual(1);expect(layout.section).toBeLessThanOrEqual(1);expect(layout.small).toEqual([]);
  await element.screenshot({path:info.outputPath(name+'.png'),animations:'disabled',scale:'css'});
 };
 return {boot,uuid,send,create,snapshot,press,button,box,nav,enter,overview,chart,review,capture};
}
