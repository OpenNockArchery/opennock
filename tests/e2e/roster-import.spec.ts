import {submitOnlineAuthentication} from '../auth-browser';
import {test,expect,type APIRequestContext} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {rosterWorkbook} from '../roster-fixture';
import type {Bootstrap} from '../../src/domain/types';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4173}`;
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
  const response=body===undefined?await client.get('/api'+path):await client.post('/api'+path,{headers:{Origin:origin},data:body});
  expect(response.status(),await response.text()).toBe(200);return response.json();
}
test('worksheet selection, eligible-row confirmation and repeat import preserve canonical identities',async({page},testInfo)=>{
  const client=page.request,initialized=(await json<{initialized:boolean}>(client,'/session')).initialized;
  await page.goto('/');
  if(!initialized)await page.getByLabel('Your name').fill('Local Test Owner');
  await page.getByLabel('Email',{exact:true}).fill('owner@local-club.test');
  await page.getByLabel('Password',{exact:true}).fill('Local-test-password-18349');
  if(initialized)await submitOnlineAuthentication(page);else await page.getByRole('button',{name:'Create account',exact:true}).click();
  await page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true}).click();
  await page.getByRole('navigation',{name:'Administration sections',exact:true}).getByRole('button',{name:'Import roster',exact:true}).click();
  const source='roster-ui-'+randomUUID();
  const bytes=rosterWorkbook([
    {name:'Instructions',rows:[['Read me'],['Choose the Members worksheet.']]},
    {name:'Members',rows:[['Member ID','Name','Bow'],['00007','Avery','Recurve'],[8,'Ambiguous numeric ID','Compound'],['00999','Duplicate one',''],['00999','Duplicate two',''],[null,null,null],['00010','Jordan','Barebow']]},
  ]);
  await page.getByLabel('Roster file').setInputFiles({name:'roster.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:Buffer.from(bytes)});
  await expect(page.getByRole('combobox',{name:'Worksheet',exact:true})).toHaveValue('');
  await page.getByRole('combobox',{name:'Worksheet',exact:true}).selectOption({label:'Members (6 data rows)'});
  await page.getByLabel('Source identity',{exact:true}).fill(source);
  await page.getByRole('combobox',{name:'ID column',exact:true}).selectOption('Member ID');
  await expect(page.getByRole('cell',{name:'00007',exact:true})).toBeVisible();
  await expect(page.getByText('6 rows reviewed; 4 excluded.',{exact:false})).toBeVisible();
  const people=async()=>(await json<Bootstrap>(client,'/bootstrap')).people.filter(person=>person.source===source);
  expect(await people()).toHaveLength(0);
  await page.getByRole('button',{name:'Review with server',exact:true}).click();
  await expect(page.getByText('Server review: create 2, update 0, unchanged 0, exclude 4.',{exact:false})).toBeVisible();
  expect(await people()).toHaveLength(0);
  const confirm=page.getByRole('button',{name:'Confirm import of 2 eligible people',exact:true});
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByRole('status').filter({hasText:'Import received:'})).toContainText('Import received: created 2; updated 0; unchanged 0; excluded 4.');
  const imported=await people(),identities=imported.map(person=>[person.externalId,person.id]).sort();
  expect(imported.map(person=>person.externalId).sort()).toEqual(['00007','00010']);
  await page.getByRole('button',{name:'Review with server',exact:true}).click();
  await expect(page.getByText('Server review: create 0, update 0, unchanged 2, exclude 4.',{exact:false})).toBeVisible();
  await confirm.click();
  await expect(page.getByRole('status').filter({hasText:'Import received:'})).toContainText('Import received: created 0; updated 0; unchanged 2; excluded 4.');
  expect((await people()).map(person=>[person.externalId,person.id]).sort()).toEqual(identities);
  await page.screenshot({path:testInfo.outputPath('reviewed-roster-import.png'),fullPage:true});
});
