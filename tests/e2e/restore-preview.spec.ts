import {test} from '../empty-workspace';
import {withRestoreSite} from '../acceptance/group-restore-fixture';
import {withMobileOwner} from '../mobile/owner-fixture';
import {expect} from '@playwright/test';
import {createHash} from 'node:crypto';

test('import preview accepts supported retention archives without activating them',async({page,emptyOrigin},info)=>{
 // Only a new, empty club offers an import, so the export comes from a separate club.
 let source:Record<string,unknown>={};
 await withRestoreSite(0,origin=>withMobileOwner(origin,async admin=>{
  const seed=await admin.post('/api/admin/seed',{headers:{Origin:origin},data:{}});
  expect(seed.status()).toBe(200);
  expect((await seed.json()).created).toBeGreaterThan(0);
  const response=await admin.get('/api/export');
  expect(response.status()).toBe(200);
  const {checksum:_checksum,...records}=await response.json();
  source=records;
 }));
 await page.goto(emptyOrigin+'/');
 await page.getByLabel('Your name').fill('Local Test Owner');
 await page.getByLabel('Email',{exact:true}).fill('owner@local-club.test');
 await page.getByLabel('Password',{exact:true}).fill('Local-test-password-18349');
 await page.getByRole('button',{name:'Create account',exact:true}).click();
 await page.getByRole('button',{name:'Import a club',exact:true}).click();
 // V3 also supports an archive with no expired-photo exclusions. Preserve
 // real exported records and recompute its checksum for this supported form.
 const body={...source,version:3,evidenceFileExclusions:source.evidenceFileExclusions??[]};
 const archive={...body,checksum:createHash('sha256').update(JSON.stringify(body)).digest('hex')};
 let activations=0;
 page.on('request',request=>{if(request.method()==='POST'&&new URL(request.url()).pathname.startsWith('/api/restore'))activations++;});
 const file=page.getByLabel('Club export',{exact:true});
 await file.setInputFiles({name:'retention-export.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(archive))});
 await expect(page.getByText(/^Exported /)).toBeVisible();
 const restore=page.getByRole('button',{name:'Import club',exact:true});
 await expect(restore).toBeEnabled();
 await page.screenshot({path:info.outputPath('supported-import-preview.png'),fullPage:true});
 await file.setInputFiles({name:'future-export.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({...archive,version:99}))});
 await expect(page.getByText('Choose a complete Open Nock export from a supported version.',{exact:true})).toBeVisible();
 await expect(restore).toHaveCount(0);
 await file.setInputFiles({name:'damaged.json',mimeType:'application/json',buffer:Buffer.from('private-example-invalid-json')});
 await expect(page.getByText('Choose an Open Nock export file.',{exact:true})).toBeVisible();
 await expect(page.locator('body')).not.toContainText('private-example-invalid-json');
 await expect(restore).toHaveCount(0);
 expect(activations).toBe(0);
});
