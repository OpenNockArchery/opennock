import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {snapshot} from './group-restore-fixture';
import {defaultPreset} from '../../src/domain/seed';
import {encodeCardRaster} from '../../src/domain/card-raster';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,User} from '../../src/domain/types';

test.use({trace:'off',video:'off',screenshot:'off'});

// A pair of synthetic targets with no people, text, filenames or camera metadata.
function twoTargets(){
 const width=400,height=200,rgba=new Uint8Array(width*height*4);
 const rings=[[255,206,31],[197,43,45],[48,136,205],[34,39,51],[248,248,245],[210,214,222]];
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const u=x%200-100,v=y-100,r=Math.hypot(u,v);
  const hit=Math.hypot(u-(x<200?9:-23),v-7)<4;
  const color=hit||r<90&&r%9<1?[24,26,32]:rings[Math.min(5,Math.floor(r/18))];
  rgba.set([...color,255],(y*width+x)*4);
 }
 return Buffer.from(encodeCardRaster(rgba,width,height));
}

test('queue a group photo offline without a lane and keep only the selected archers',async({
 page,context,request,emptyOrigin:origin,hasTouch,
},info)=>{
 await withMobileOwner(origin,async admin=>{
  const id=()=>crypto.randomUUID();
  async function create<T>(collection:string,item:T){
   const response=await admin.post('/api/admin/'+collection,{headers:{Origin:origin},data:{item}});
   expect(response.status(),collection).toBe(200);
   return (await response.json() as {item:T}).item;
  }
  const preset=await create<Preset>('presets',{...defaultPreset,id:id(),name:'Indoor practice',ends:2,openingEnds:1,closingEnds:1});
  const event=await create<Event>('events',{id:id(),name:'Saturday practice',date:'2026-12-12',timezone:'America/Los_Angeles',
   status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,
   spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const groups:Group[]=[],entries:Entry[]=[];
  for(const number of [6,7])groups.push(await create<Group>('groups',{id:id(),eventId:event.id,name:'Group '+number,laneId:null,entryIds:[]}));
  for(const [index,name] of ['Ali Hall','Blair Moss','Casey Hart','Drew Cole','Eli Song'].entries()){
   const bow=index%2?'Compound':'Recurve';
   const person=await create<Person>('people',{id:id(),name,bowTypes:[bow],fields:{},coachIds:[],guardianIds:[]});
   entries.push(await create<Entry>('entries',{id:id(),eventId:event.id,archerId:person.id,name,archerNumber:String(81+index),bow,
    division:'Open',distance:18,unit:'m',face:'40 cm',groupId:groups[index<3?0:1].id,laneId:null,status:'accepted',shootingOrder:false}));
  }
  const before=await snapshot(admin);
  expect(before.lanes).toHaveLength(0);
  expect(before.laneVisits).toHaveLength(entries.length);
  const assignmentIds=entries.map(entry=>{
   const assignment=before.laneVisits.find(value=>value.entryId===entry.id);
   expect(assignment).toMatchObject({kind:'assignment',groupId:entry.groupId,laneId:null,firstEnd:1});
   return assignment!.id;
  });
  const press=(control:Locator)=>hasTouch?control.tap():control.click();
  async function capture(panel:Locator,name:string){
   const text=await panel.innerText();
   expect(text).not.toMatch(/@|[a-f0-9]{8}-[a-f0-9]{4}-|assignmentIds|laneId|groupId|actorId|https?:/i);
   const {overflow,small}=await panel.evaluate(element=>{
    const bounds=element.getBoundingClientRect();
    const visible=Array.from(element.querySelectorAll('button,select,input,a,summary')).filter(control=>control.getClientRects().length);
    return {
     overflow:Math.max(document.documentElement.scrollWidth-innerWidth,element.scrollWidth-element.clientWidth,-bounds.left,bounds.right-innerWidth),
     small:visible.filter(control=>{
      const hit=control.matches('input[type=checkbox]')?control.closest('label')??control:control;
      const rect=hit.getBoundingClientRect();
      return Math.min(rect.width,rect.height)<44;
     }).map(control=>control.tagName+' '+control.getAttribute('type')),
    };
   });
   expect(overflow).toBeLessThanOrEqual(1);
   expect(small).toEqual([]);
   await panel.screenshot({path:info.outputPath(name+'.png'),animations:'disabled',scale:'css'});
  }

  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,!!hasTouch);
  await expect(page.locator('.topbar')).toBeVisible();
  const menu=page.getByRole('button',{name:'Toggle navigation',exact:true});
  if(await menu.isVisible())await press(menu);
  await press(page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Paper & photos',exact:true}));
  const form=page.getByRole('form',{name:'Upload original',exact:true});
  const combo=(name:string)=>form.getByRole('combobox',{name,exact:true});
  await combo('Event').selectOption(event.id);
  await combo('Round').selectOption(event.id);
  if(!await combo('File type').isVisible())await press(form.getByText('Upload a score sheet or photo',{exact:true}));
  await combo('File type').selectOption('photo');
  await combo('Photo is of').selectOption({value:'group',label:'Group'});
  const group=combo('Group'),end=form.getByRole('spinbutton',{name:'End',exact:true});
  const members=form.getByRole('group',{name:'Archers in this photo',exact:true});
  const choice=(index:number)=>members.getByRole('checkbox',{name:new RegExp(entries[index].name)});
  const upload=form.getByRole('button',{name:'Upload photo',exact:true});
  const filename='Indoor targets.png',buffer=twoTargets();
  await group.selectOption({value:groups[0].id,label:'Group 6'});
  await expect(end).toHaveValue('1');
  await form.getByLabel('Original file',{exact:true}).setInputFiles({name:filename,mimeType:'image/png',buffer});

  async function expectCleared(indices:number[]){
   await expect(members.getByRole('checkbox')).toHaveCount(indices.length);
   for(const index of indices)await expect(choice(index)).not.toBeChecked();
   await expect(upload).toBeDisabled();
  }
  await expectCleared([0,1,2]);
  await press(choice(0));await expect(upload).toBeDisabled();
  await press(choice(1));await expect(upload).toBeEnabled();
  await group.selectOption({value:groups[1].id,label:'Group 7'});
  await expectCleared([3,4]);
  await press(choice(3));await press(choice(4));await expect(upload).toBeEnabled();
  await group.selectOption(groups[0].id);
  await expectCleared([0,1,2]);
  await press(choice(0));await press(choice(1));await expect(upload).toBeEnabled();
  await end.fill('2');await expect(end).toHaveValue('2');
  await expectCleared([0,1,2]);
  await press(choice(1));await press(choice(2));await expect(upload).toBeEnabled();
  await end.fill('1');await expect(end).toHaveValue('1');
  await expectCleared([0,1,2]);
  await press(choice(0));await expect(upload).toBeDisabled();
  await press(choice(2));await expect(upload).toBeEnabled();
  await expect(choice(1)).not.toBeChecked();
  await expect(form).not.toContainText(/Drew Cole|Eli Song|\blane\b/i);
  await capture(form,'84-group-photo');

  const pending=page.getByRole('region',{name:'Pending uploads'});
  const saved=page.locator('.photo-card').filter({has:page.getByRole('heading',{name:filename,exact:true})});
  await context.setOffline(true);
  try{
   await press(upload);
   await expect(pending).toContainText(filename);
   await expect(pending).toContainText('Waiting for connection.');
   await expect(saved).toHaveCount(0);
   expect((await snapshot(admin)).evidence).toHaveLength(0);
  }finally{await context.setOffline(false);}
  await expect(saved).toBeVisible({timeout:45000});
  await expect(pending).toHaveCount(0);
  for(const text of ['Group 6','End 1',entries[0].name,entries[2].name])await expect(saved).toContainText(text);
  await expect(saved).not.toContainText(/Blair Moss|Drew Cole|Eli Song|Group 7|End 2|\blane\b/i);
  await capture(saved,'85-saved-group-photo');

  const after=await snapshot(admin);
  expect(after.evidence).toHaveLength(1);
  const [photo]=after.evidence;
  expect(photo).toMatchObject({kind:'photo',name:filename,eventId:event.id,roundId:event.id,entryId:null,slot:null});
  expect(photo.photoContext).toEqual({kind:'group',groupId:groups[0].id,end:1,
   assignmentIds:expect.arrayContaining([assignmentIds[0],assignmentIds[2]])});
  expect(photo.photoContext).toHaveProperty('assignmentIds.length',2);
  expect(after.scores).toHaveLength(0);
  const file=await admin.get('/api/evidence/'+photo.id+'/file');
  expect(file.status()).toBe(200);
  expect((await file.body()).equals(buffer)).toBe(true);

  // A scorer for just one of the two subjects must not receive the photo,
  // even when assigned another member of the very same group.
  const headers={Origin:origin},email=id()+'@scorer.test';
  const invitation=await admin.post('/api/admin/invites',{headers,data:{name:'Pat Green',email,roles:['scorer']}});
  expect(invitation.status()).toBe(200);
  const {token}=await invitation.json() as {token:string};
  const accepted=await request.post(origin+'/api/invites/accept',{headers,data:{token,email,name:'Pat Green',password:id()+'37Mf!'}});
  expect(accepted.status()).toBe(200);
  const {user}=await accepted.json() as {user:User};
  await create<Grant>('grants',{id:id(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,roundId:event.id,
   slot:'A',mode:'digital',actions:['score'],entryIds:[entries[0].id,entries[1].id],
   revoked:false,expiresAt:new Date(Date.now()+86400000).toISOString()});
  const limited=await request.get(origin+'/api/bootstrap');
  expect(limited.status()).toBe(200);
  const view=await limited.json() as Bootstrap;
  expect(view.user.id).toBe(user.id);
  expect(view.evidence).toHaveLength(0);
  expect(JSON.stringify(view)).not.toContain(photo.id);
  expect((await request.get(origin+'/api/evidence/'+photo.id+'/file')).status()).toBe(404);
 });
});
