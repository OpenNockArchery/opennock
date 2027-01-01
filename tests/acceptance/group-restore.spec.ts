import {createHash} from 'node:crypto';
import {expect,test,type BrowserContext,type Locator,type Page} from '@playwright/test';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import {strFromU8,unzipSync} from 'fflate';
import type {Bundle,ClubRecords} from '../../src/server/portability';
import type {ScoreEnd,ScoreOperation} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {enroll,prepareGroup,snapshot,withRestoreSite} from './group-restore-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();
const symbols=(score:ScoreEnd)=>score.marks.map(m=>m.symbol);
const digest=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');

test('restore a partially scored group, keeping the device queue private and the two keepers distinct',async({browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor},info)=>{
 await withRestoreSite(0,source=>withRestoreSite(1,async target=>{
  // Cookies follow hosts, not ports. Keep both owners and the shared scoring
  // device in independent browser contexts, including after the restore.
  const contexts:BrowserContext[]=[];
  const open=async(baseURL:string)=>{
   const context=await browser.newContext({baseURL,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,acceptDownloads:true});
   contexts.push(context);context.setDefaultTimeout(16000);
   return context.newPage();
  };
  const from=await open(source),to=await open(target),device=await open(source);
  const press=(element:Locator)=>hasTouch?element.tap():element.click();
  const button=(view:Page,name:string)=>view.getByRole('button',{name,exact:true});
  const admin=async(view:Page,name:string)=>{
   const account={email:uuid()+'@owner.test',password:uuid()+'63Fw!'};
   await view.bringToFront();
   await view.goto('/');
   await view.getByLabel('Your name').fill(name);
   await view.getByLabel('Email',{exact:true}).fill(account.email);
   await view.getByLabel('Password',{exact:true}).fill(account.password);
   await press(button(view,'Create account'));
   await expect(view.locator('.topbar')).toBeVisible();
   if(await button(view,'Toggle navigation').isVisible())await press(button(view,'Toggle navigation'));
   for(const [section,label] of [['Main navigation','Clubs'],['Administration sections','Advanced settings'],['Advanced administration sections','System health']]){
    await press(view.getByRole('navigation',{name:section,exact:true}).getByRole('button',{name:label,exact:true}));
   }
   await expect(button(view,'Download ZIP')).toBeEnabled();
   return account;
  };
  try{
   await admin(from,'Morgan Hill');
   const {a,b,group,event,entries,original,grantA,transcribe}=await prepareGroup(from.request,source);
   const [first,second,third]=entries;
   const email=device.getByLabel('Email',{exact:true}),password=device.getByLabel('Password',{exact:true});
   const card=device.locator('.score-card'),saved=card.getByRole('status',{name:'Current end save status'});
   const marks=card.getByLabel('Current end marks').getByRole('button');
   async function signIn(keeper:typeof a,offline=false){
    await device.bringToFront();
    await email.fill(keeper.email);await password.fill(keeper.password);
    await submitOnlineAuthentication(device,'Sign in',false,hasTouch);
    const open=device.getByRole('button',{name:/^(Open|Resume) scoring$/});
    await expect(open.or(card)).toBeVisible();
    if(await open.isVisible())await press(open);
    if(!offline){
     await press(device.getByRole('button',{name:/^Change group,/}));
     await press(device.getByRole('dialog',{name:'Change group'}).getByRole('button').filter({hasText:group.name}));
    }
    await expect(card).toContainText(keeper.user.name+' · Record '+(keeper===a?'A':'B'));
    await expect(device.getByLabel('Current end',{exact:true})).toHaveValue('1');
   }
   async function handoff(){
    await press(button(device,'Lock and sign out'));
    await expect(password).toBeVisible();
    expect(await email.inputValue()===''&&await password.inputValue()==='').toBe(true);
    await expect(card).toHaveCount(0);
    await expect.poll(async()=>(await device.request.get('/api/bootstrap')).status()).toBe(401);
   }
   async function choose(entry:typeof first){
    const picker=device.getByLabel('Choose archer',{exact:true});
    if(await picker.isVisible())await picker.selectOption(entry.id);
    else await press(device.locator('.archer-option').filter({hasText:entry.name}));
    await expect(card.locator('h2')).toHaveText(entry.name);
   }
   async function enter(arrows:string[],offline=false){
    for(const name of arrows)await press(card.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name,exact:true}));
    await expect(saved).toContainText(offline?'Saved on this device':'Received by server');
   }
   await device.goto('/');
   await signIn(a);await choose(first);
   await press(device.locator('.connection'));
   await expect(device.getByRole('status',{name:'Offline preparation'})).toContainText('Ready to work offline');
   await press(button(device,'Close device status'));
   await press(button(device,'Group options'));
   const options=device.getByRole('region',{name:'Group options'});
   const order=options.getByRole('checkbox',{name:/^Scores entered in shooting order for Ali Hall/});
   await press(order);await expect(order).toBeChecked();
   await press(options.getByRole('button',{name:'Done',exact:true}));
   await expect.poll(async()=>(await snapshot(device.request)).orderPreferences?.some(p=>p.keeperId===a.user.id&&p.archerId===first.archerId&&p.enabled)).toBe(true);
   await enter(['9','10','8']);
   await choose(second);await enter(['10','8','9']);
   await choose(third);await enter(['7']);
   await handoff();

   await signIn(b);
   await expect(card.locator('h2')).toHaveText(first.name);
   await expect(marks).toHaveCount(0);
   const blind=await snapshot(device.request);
   expect(blind.scores).toHaveLength(0);
   expect(blind.orderPreferences).toHaveLength(0);
   expect((await device.request.get('/api/export')).status()).toBe(403);
   await enter(['8','9','10']);
   await expect(card.locator('.receipt-line')).toContainText('Matched');
   const page=await transcribe(device.request);
   await handoff();

   await signIn(a);await choose(third);
   await expect(marks).toHaveText(['7']);
   await device.context().setOffline(true);
   await enter(['X'],true);
   await expect(marks).toHaveText(['7','X']);
   await press(device.locator('.connection'));
   await press(button(device,'Review saved work'));
   const pendingArticle=device.getByRole('region',{name:'Saved work review'}).getByRole('article').filter({hasText:third.name});
   await press(pendingArticle.getByText('Saved details',{exact:true}));
   const {operation:pending}=JSON.parse(await pendingArticle.locator('pre').innerText()) as {operation:ScoreOperation};
   expect(pending).toMatchObject({keeperId:a.user.id,grantId:grantA.id,entryId:third.id,baseRevision:1});
   expect(pending.marks.map(m=>m.symbol)).toEqual(['7','X']);

   // Download the real file from System health while the scorer stays offline.
   await from.bringToFront();
   const downloading=from.waitForEvent('download');
   await press(button(from,'Download ZIP'));
   const download=await downloading,chunks:Buffer[]=[];
   try{for await(const chunk of await download.createReadStream())chunks.push(chunk);}
   finally{await download.delete();}
   const buffer=Buffer.concat(chunks);
   const zip=unzipSync(buffer),records=JSON.parse(strFromU8(zip['open-nock-club.json']!)) as ClubRecords;
   expect(records.evidenceFiles.map(file=>file.id)).toEqual([page.id]);
   expect(Buffer.from(zip[records.evidenceFiles[0]!.path]!).equals(page.buffer)).toBe(true);
   // The older single file has the same records.
   const single=await from.request.get('/api/export');
   expect(single.status()).toBe(200);
   const archive=await single.json() as Bundle;
   expect(digest(archive.collections)).toBe(digest(records.collections));
   expect(digest([archive.journal,archive.audit,archive.operations])).toBe(digest([records.journal,records.audit,records.operations]));
   const text=Object.values(zip).map(body=>Buffer.from(body));
   expect([a.password,b.password,pending.id,pending.marks[1].id].some(value=>text.some(body=>body.includes(value)))).toBe(false);
   expect(archive.evidenceFiles.map(f=>f.id)).toEqual([page.id]);
   expect(archive.collections.scores).toHaveLength(5);
   expect(archive.collections.orderChanges).toHaveLength(1);
   expect(archive.collections.orderPreferences).toHaveLength(1);

   const account=await admin(to,'Riley Shaw');
   const before=await snapshot(to.request);
   // Omit only the PDF and recompute the envelope, to exercise reference
   // validation rather than stopping at the integrity check.
   const {checksum:_old,...incomplete}={...archive,evidenceFiles:[]};
   const rejected=await to.request.post('/api/restore',{headers:{Origin:target},data:{bundle:{...incomplete,checksum:digest(incomplete)}}});
   expect(rejected.status()).toBe(400);
   expect((await rejected.json()).error).toMatch(/missing evidence files/i);
   const fresh=await snapshot(to.request);
   expect(fresh.generation).toBe(before.generation);
   expect(fresh.scores).toHaveLength(0);
   expect(fresh.evidence).toHaveLength(0);

   await to.getByLabel('Club export',{exact:true}).setInputFiles({name:'group.zip',mimeType:'application/zip',buffer});
   const restore=button(to,'Import club');
   await expect(restore).toBeEnabled();
   const preview=to.getByRole('region',{name:'Import a club',exact:true});
   // One event, three archers and the paper scorekeeper, three ends kept as five records, one page.
   await expect(preview.locator('dd')).toHaveText(['1','4','3','1']);
   expect(await preview.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth))).toBeLessThanOrEqual(1);
   await preview.screenshot({path:info.outputPath('55-import.png'),scale:'css',animations:'disabled'});
   const activation=to.waitForResponse(r=>r.url()===target+'/api/restore/finish'&&r.request().method()==='POST');
   await press(restore);
   const response=await activation;
   expect(response.status()).toBe(200);
   expect(await response.json()).toMatchObject({ok:true,report:{generation:before.generation+1,sourceRevision:records.revision,evidenceFiles:1}});
   const success=to.getByRole('status').filter({hasText:'Club imported. Invite members and assign scorers again.'});
   await expect(success).toHaveText('Club imported. Invite members and assign scorers again.');
   await expect(restore).toHaveCount(0);
   // A club with records offers no import.
   await expect(to.getByLabel('Club export',{exact:true})).toHaveCount(0);
   await expect(to.getByRole('region',{name:'Import a club',exact:true})).toHaveCount(0);
   await expect(button(to,'Download ZIP')).toBeEnabled();
   const visible=await to.locator('body').innerText();
   expect([archive.siteId,archive.checksum,archive.evidenceFiles[0].base64.slice(0,40),'sourceRevision'].some(field=>visible.includes(field))).toBe(false);
   await to.reload();
   await to.getByLabel('Email',{exact:true}).fill(account.email);
   await to.getByLabel('Password',{exact:true}).fill(account.password);
   await submitOnlineAuthentication(to,'Sign in',false,hasTouch);
   await expect(to.locator('.topbar')).toBeVisible();
   const after=await snapshot(to.request);
   expect(after.siteId).toBe(before.siteId);
   expect(after.siteId).not.toBe(archive.siteId);
   expect(after.generation).toBe(before.generation+1);
   expect(after.scores).toHaveLength(5);
   expect(after.entries.filter(e=>e.groupId===group.id&&e.eventId===event.id).map(e=>e.id).sort()).toEqual(entries.map(e=>e.id));
   const score=(entry:typeof first,slot:'A'|'B')=>after.scores.find(s=>s.entryId===entry.id&&s.slot===slot&&s.end===1)!;
   const a1=score(first,'A'),b1=score(first,'B'),paper=score(second,'B'),partial=score(third,'A');
   expect(a1).toMatchObject({actorId:a.user.id,keeperId:a.user.id,revision:3,orderKnown:true});
   expect(b1).toMatchObject({actorId:b.user.id,keeperId:b.user.id,revision:3,orderKnown:false});
   expect(symbols(a1)).toEqual(['9','10','8']);
   expect(symbols(b1)).toEqual(['8','9','10']);
   expect(symbols(score(second,'A'))).toEqual(['10','8','9']);
   expect(paper).toMatchObject({revision:2,keeperId:original.id,keeperName:original.name,source:'paper',orderKnown:false,writtenTotal:27,evidenceId:page.id,evidencePage:1});
   expect(symbols(paper)).toEqual(['9','8','10']);
   expect(paper.paperCardOrder?.marks.map(m=>m.symbol)).toEqual(['8','10','9']);
   expect(partial).toMatchObject({actorId:a.user.id,keeperId:a.user.id,revision:1});
   expect(symbols(partial)).toEqual(['7']);
   expect(score(third,'B')).toBeUndefined();

   const file='/api/evidence/'+page.id+'/file';
   const attachment=await to.request.get(file);
   expect(attachment.status()).toBe(200);
   expect((await attachment.body()).equals(page.buffer)).toBe(true);
   const reExport=await to.request.get('/api/export');
   expect(reExport.status()).toBe(200);
   const restored=await reExport.json() as Bundle;
   for(const key of ['entries','groups','laneVisits','scores','orderPreferences','orderRecords','orderChanges']){
    expect(digest(restored.collections[key]),key).toBe(digest(archive.collections[key]));
   }
   const history=(bundle:Bundle)=>bundle.operations.map(({mutation_id,...record})=>record);
   expect(digest(history(restored))).toBe(digest(history(archive)));
   const versions=restored.journal.filter(row=>row.collection==='scores'&&row.entity_id===paper.id).map(row=>JSON.parse(row.body) as ScoreEnd);
   expect(versions.map(s=>s.actorId)).toEqual([b.user.id,b.user.id]);
   expect(versions.map(s=>s.revision)).toEqual([1,2]);
   for(const [record,keeper,actor] of [[a1,a.user.name,a.user.name],[b1,b.user.name,b.user.name],[paper,original.name,b.user.name]] as const){
    const log=await to.request.get('/api/paper-review?scoreId='+encodeURIComponent(record.id));
    expect(log.status()).toBe(200);
    const {rows}=await log.json() as ScoreHistoryPage;
    expect(rows.map(row=>row.revision)).toEqual(Array.from({length:record.revision},(_,i)=>record.revision-i));
    expect(rows.every(row=>row.keeper===keeper&&row.actor===actor)).toBe(true);
    expect(rows[0].symbols).toEqual(symbols(record));
   }
   expect(restored.collections.grants).toHaveLength(3);
   expect(restored.collections.grants.every(g=>g.revoked)).toBe(true);
   const outsider=await enroll(to.request,target,'Cameron Lee');
   const limited=await open(target);
   const oldLogin=await limited.request.post('/api/login',{headers:{Origin:target},data:{email:a.email,password:a.password}});
   expect(oldLogin.status()).toBe(401);
   expect((await limited.request.get('/api/bootstrap')).status()).toBe(401);
   await limited.goto('/');
   await limited.getByLabel('Email',{exact:true}).fill(outsider.email);
   await limited.getByLabel('Password',{exact:true}).fill(outsider.password);
   await submitOnlineAuthentication(limited,'Sign in',false,hasTouch);
   await expect(limited.locator('.topbar')).toBeVisible();
   const privateView=await snapshot(limited.request);
   expect(privateView.scores).toHaveLength(0);
   expect(privateView.evidence).toHaveLength(0);
   expect((await limited.request.get(file)).status()).toBe(404);
   expect((await limited.request.get('/api/export')).status()).toBe(403);

   // An offline reboot must recover the queued arrow on the original
   // device. Its eventual receipt must never modify the independent copy.
   await device.bringToFront();await device.reload();
   await signIn(a,true);await choose(third);
   await expect(marks).toHaveText(['7','X']);
   await expect(saved).toContainText('Saved on this device');
   await device.context().setOffline(false);
   await expect(saved).toContainText('Received by server');
   const current=(await snapshot(from.request)).scores.find(s=>s.id===partial.id)!;
   expect(current).toMatchObject({lastOperationId:pending.id,revision:2,actorId:a.user.id,keeperId:a.user.id});
   expect(symbols(current)).toEqual(['7','X']);
   expect((await snapshot(to.request)).scores.find(s=>s.id===partial.id)).toEqual(partial);
  }finally{
   await Promise.all(contexts.map(context=>context.close()));
  }
 }));
});
