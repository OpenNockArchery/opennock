import 'fake-indexeddb/auto';
import {describe,expect,it,vi} from 'vitest';
import {checkInDraftKey,storedCheckIns,type CheckInDraft} from '../src/client/check-in-drafts';
import {CoachingDraft} from '../src/client/coaching-drafts';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap} from '../src/domain/types';

type Arrival=CheckInDraft<{notes:string}>;
const draft=(notes:string):Arrival=>({commandId:crypto.randomUUID(),value:{notes},versions:[1],from:{notes:''}});
async function fixture(){
 const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),siteId:'site-'+id,generation:4,revision:20,user:{id,email:id+'@example.test',name:'Desk helper',roles:['scorer']}};
 return {data,vault:await Vault.unlock(data.user.email,'Synthetic-local-password',data)};
}
describe('check-in drafts',()=>{
 it('belong to one account, site generation, event, archer and form',()=>{
  const data={siteId:'site',generation:4,user:{id:'one',email:'',name:'',roles:[]}},key=checkInDraftKey(data,'event','archer','arrival');
  const others=[checkInDraftKey({...data,siteId:'other'},'event','archer','arrival'),checkInDraftKey({...data,generation:5},'event','archer','arrival'),checkInDraftKey({...data,user:{...data.user,id:'two'}},'event','archer','arrival')];
  const mine=[key,checkInDraftKey(data,'event 2','archer','arrival'),checkInDraftKey(data,'event','archer 2','arrival'),checkInDraftKey(data,'event','archer','equipment:entry'),checkInDraftKey(data,'event','archer','equipment:entry 2')];
  expect(new Set([...others,...mine]).size).toBe(8);
  const stored=(keys:string[])=>[...storedCheckIns(data,Object.fromEntries(keys.map(key=>[key,{}])))];
  expect(stored([...others,'practice-format','event-command:[]'])).toEqual([]);
  expect(stored([...others,...mine])).toEqual(['["event","archer"]','["event 2","archer"]','["event","archer 2"]']);
 });
 it('stay stored and on screen when the device cannot delete them',async()=>{
  const f=await fixture(),controller=new CoachingDraft<Arrival>(f.vault,'check-in',()=>draft(''));await controller.persist(draft('Parking'));
  vi.spyOn(f.vault,'saveDraft').mockRejectedValueOnce(new Error('Device storage is full.'));
  await expect(controller.discard(draft('From the server'))).rejects.toThrow('full');
  expect(controller.snapshot()).toMatchObject({value:{value:{notes:'Parking'}},saving:false,error:'Device storage is full.'});expect(controller.unedited()).toBe(false);
  expect(f.vault.readDraft<Arrival>('check-in')?.value.notes).toBe('Parking');
  await controller.discard(draft('From the server'));
  expect(f.vault.readDraft('check-in')).toBeUndefined();expect(controller.snapshot().value.value.notes).toBe('From the server');expect(controller.unedited()).toBe(true);
  await f.vault.lock();
 });
 it('keep typing that arrives while an earlier draft is being discarded',async()=>{
  const f=await fixture(),controller=new CoachingDraft<Arrival>(f.vault,'check-in',()=>draft(''));await controller.persist(draft('One'));
  await Promise.all([controller.discard(draft('')),controller.persist(draft('Two'))]);
  expect(controller.snapshot()).toMatchObject({value:{value:{notes:'Two'}},saved:true});expect(f.vault.readDraft<Arrival>('check-in')?.value.notes).toBe('Two');await f.vault.lock();
 });
});
