import 'fake-indexeddb/auto';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {openCoachingDraft} from '../src/client/coaching-drafts';
import {continueNote,editNote,freshNote,noteCommand,noteSide,readersChanged,type NoteDraft,type NoteHead} from '../src/client/coaching-note-draft';
import {checkedNoteReceipt,type NoteCommand,type NoteScope} from '../src/client/coaching-note-receipt';
import {post} from '../src/client/api';
import {Vault} from '../src/client/persistence';
import {CoachingNotes} from '../src/client/views/CoachingNotes';
import type {Bootstrap,Person,User} from '../src/domain/types';
import {eventId,recurve,visitingArcherFixture} from './visiting-archer-fixture';

afterEach(()=>vi.unstubAllGlobals());
const scope:NoteScope={entryId:recurve.id,eventId,roundId:eventId,end:1};
const keyFor=(data:Bootstrap)=>'coaching-note:'+JSON.stringify([data.siteId,data.generation,data.user.id,eventId,eventId,recurve.id,1,'new']);

/** Pat looks after Nora and coaches them. The device, its stored drafts and the server routes are real. */
async function pat(){
 const f=await visitingArcherFixture();await f.enter('Open');await f.deliver(await f.operations(await f.assign()));
 const user=f.account('pat-'+crypto.randomUUID(),'Pat Lake','participant');
 user.roles=['participant','coach'];f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run(JSON.stringify(user.roles),user.id);
 const coaches=async(...coachIds:string[])=>{const nora=(await f.boot()).people.find(row=>row.id===f.nora.id)!;await f.post(f.admin,'admin/people',{item:{...nora,coachIds,guardianIds:[...new Set([...nora.guardianIds,user.id])]} satisfies Person});};
 await coaches(user.id);
 let vault=await Vault.unlock(user.email,'Synthetic-device-password-1',await f.boot(user));
 const online=()=>vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>f.send(user,url.replace(/^\/api\//,''),JSON.parse(String(init.body)) as object));
 const offline=()=>vi.stubGlobal('fetch',async()=>{throw new TypeError('Failed to fetch');});
 /** What the note form does, over the same stored draft. */
 const form=()=>{
  const data=vault.state.bootstrap,controller=openCoachingDraft<NoteDraft>(vault,keyFor(data),()=>freshNote()),side=noteSide(data,scope);
  return {controller,side,draft:()=>controller.snapshot().value,
   type:(text:string)=>controller.edit(editNote(controller.snapshot().value,{text},side)),
   send:()=>controller.send(value=>({...noteCommand(value,scope,side)}),async request=>checkedNoteReceipt(await post<unknown>('/api/notes',request),request as unknown as NoteCommand,user.id),()=>freshNote()),
   html:()=>renderToStaticMarkup(createElement(CoachingNotes,{data,scope,vault,refresh:async()=>{}}))};
 };
 const restart=async()=>{await vault.lock();vault=await Vault.unlock(user.email,'Synthetic-device-password-1');};
 const refresh=async()=>vault.refresh(await f.boot(user));
 const texts=async(reader:User)=>(await f.boot(reader)).notes.map(note=>note.text);
 return {...f,user,coaches,online,offline,form,restart,refresh,texts,vault:()=>vault};
}
const saveButton=(html:string)=>[...html.matchAll(/<button class="btn primary"([^>]*)>([^<]*)</g)].map(match=>[match[2],/disabled/.test(match[1])]);

describe('a note waiting on a device while coaching access ends',()=>{
 it('stays private when it was already waiting to be sent',async()=>{
  const f=await pat(),text='Private worry about an injury.';
  await f.form().type(text);
  f.offline();await expect(f.form().send()).rejects.toThrow();
  await f.restart();expect(f.form().draft().submitted).toMatchObject({text,side:'coach',shared:false});

  await f.coaches();f.online();
  await expect(f.form().send()).rejects.toMatchObject({status:409});
  expect(await f.texts(f.guest)).toEqual([]);expect(await f.texts(f.admin)).toEqual([]);

  await f.refresh();await f.restart();
  expect(f.form().draft()).toMatchObject({text,rejection:expect.stringContaining('Who can read this note has changed')});
  await f.form().controller.review();
  expect(f.form().html()).toContain(text);expect(f.form().html()).toContain('you can’t coach this archer now');
  expect(saveButton(f.form().html())).toEqual([['Add note',true]]);
  // Typing more doesn't count as agreeing.
  await f.form().type(text+' More.');expect(readersChanged(f.form().draft(),'archer')).toBe(true);
  await expect(f.form().send()).rejects.toMatchObject({status:409});await f.form().controller.review();
  expect(await f.texts(f.guest)).toEqual([]);

  // The author agrees, and only then can Nora read it.
  await f.form().controller.edit({side:'archer',shared:false});
  expect(saveButton(f.form().html())).toEqual([['Add note',false]]);
  await f.form().send();expect(await f.texts(f.guest)).toEqual([text+' More.']);
  await f.vault().lock();
 });

 it('asks before a draft typed as a coach becomes a note the archer can read',async()=>{
  const f=await pat();
  expect(f.form().html()).toContain('Share with archer');
  await f.form().type('Not for Nora.');
  await f.coaches();await f.refresh();
  const html=f.form().html();
  expect(html).toContain('Not for Nora.');expect(html).toContain('Let the archer read it');expect(html).not.toContain('type="checkbox"');
  expect(saveButton(html)).toEqual([['Add note',true]]);
  // Once the text is gone, new text is for the archer's side.
  await f.form().type('');await f.form().type('Slept badly.');
  expect(f.form().draft().side).toBe('archer');expect(f.form().html()).not.toContain('Let the archer read it');
  await f.vault().lock();
 });

 it('asks about a draft from an older version, which doesn’t say who it was for',async()=>{
  const f=await pat(),{side:_side,sharedBefore:_before,...older}={...freshNote(),text:'Older draft'};
  await f.vault().saveDraft(keyFor(f.vault().state.bootstrap),older);
  await f.coaches();await f.refresh();await f.restart();
  expect(f.form().html()).toContain('This draft doesn’t say who it was for.');expect(saveButton(f.form().html())).toEqual([['Add note',true]]);
  await f.vault().lock();
 });

 it('asks a guardian who starts coaching, instead of quietly making their note private',async()=>{
  const f=await pat();await f.coaches();await f.refresh();
  await f.form().type('Slept badly.');expect(saveButton(f.form().html())).toEqual([['Add note',false]]);
  await f.coaches(f.user.id);await f.refresh();
  const html=f.form().html();
  expect(html).toContain('You can coach them now');expect(html).toContain('Keep it private');expect(saveButton(html)[0][1]).toBe(true);
  f.online();await expect(f.form().send()).rejects.toMatchObject({status:409});await f.form().controller.review();
  expect(f.form().draft().text).toBe('Slept badly.');
  await f.form().controller.edit({side:'coach',shared:true});await f.form().send();
  expect(await f.texts(f.guest)).toEqual(['Slept badly.']);
  await f.vault().lock();
 });
});

describe('continuing from the latest version of a note',()=>{
 const at='2026-12-12T10:00:00.000Z';
 const head=(version:number,shared:boolean):NoteHead=>({id:'note',entryId:recurve.id,eventId,roundId:eventId,end:1,authorId:'pat',authorName:'Pat',text:'Version '+version,createdAt:at,updatedAt:at,kind:'observation',side:'coach',_version:version,...(shared?{shared:true as const}:{})});
 const after=(draft:NoteDraft,note:NoteHead):NoteDraft=>({...draft,...continueNote(draft,note)});
 it('doesn’t share a note again after it was unshared on another device',()=>{
  const draft=after({...freshNote(head(1,true)),text:'Edited here'},head(2,false));
  expect(draft).toMatchObject({text:'Edited here',expectedVersion:2,shared:false});
  expect(noteCommand(draft,scope,'coach',head(2,false))).toMatchObject({shared:false,side:'coach',expectedVersion:2});
  // A draft from an older version can't say whether the coach chose to share.
  expect(after({...freshNote(head(1,true)),sharedBefore:undefined},head(2,false)).shared).toBe(false);
 });
 it('keeps a choice the coach made in this draft',()=>{
  const ticked={...freshNote(head(1,false)),shared:true},unticked={...freshNote(head(1,true)),shared:false};
  expect(after(ticked,head(2,false)).shared).toBe(true);expect(after(unticked,head(2,true)).shared).toBe(false);
  // Sharing after taking the latest version is a new choice, and survives another change.
  const again={...after(freshNote(head(1,true)),head(2,false)),shared:true};
  expect(after(again,head(3,false)).shared).toBe(true);
 });
 it('never shares text that was written as private just because the note is shared now',()=>{
  expect(after({...freshNote(head(1,false)),text:'Private wording'},head(2,true)).shared).toBe(false);
 });
});
