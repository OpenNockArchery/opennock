import {describe,expect,it} from 'vitest';
import {checkedNoteReceipt,type NoteCommand,type ReceivedNote} from '../src/client/coaching-note-receipt';
import {CoachingDraft,type CoachingCommandDraft} from '../src/client/coaching-drafts';

const command:NoteCommand={id:'note',commandId:'original',expectedVersion:0,entryId:'entry',eventId:'event',roundId:'round',end:null,kind:'reflection',text:'  Keep the observed routine.  ',reason:''};
const at='2026-11-22T00:00:00.000Z';
function receipt():{note:ReceivedNote}{return {note:{id:'note',entryId:'entry',eventId:'event',roundId:'round',end:null,kind:'reflection',authorId:'author',authorName:'Coach',text:'Keep the observed routine.',createdAt:at,updatedAt:at,revision:1,_version:1,history:[{id:'original',version:1,text:'Keep the observed routine.',actorId:'author',actorName:'Coach',at,reason:'Initial observation',requestHash:'hash',context:{sourceRevision:10,scoreRefs:[],total:null,status:'partial'}}]}};}

describe('private note receipt integrity',()=>{
 it('requires the exact scope, author and committed command before clearing a draft',()=>{
  expect(checkedNoteReceipt(receipt(),command,'author').note.id).toBe('note');
  const damaged:unknown[]=[{},null,{note:null},{note:{...receipt().note,id:'unrelated'}},{note:{...receipt().note,end:1}},{note:{...receipt().note,roundId:'other'}},{note:{...receipt().note,authorId:'other'}},{note:{...receipt().note,kind:'trigger'}},{note:{...receipt().note,_version:2}},{note:{...receipt().note,history:[null]}}];
  for(const field of ['id','version','actorId','text','reason'] as const){const value=receipt();Object.assign(value.note.history![0],{[field]:field==='version'?2:'different'});damaged.push(value);}
  const duplicated=receipt();duplicated.note.history!.push({...duplicated.note.history![0]});damaged.push(duplicated);
  for(const value of damaged)expect(()=>checkedNoteReceipt(value,command,'author')).toThrow('couldn’t confirm your note was saved');
 });
 it('checks that the sharing choice was saved as sent',()=>{
  const shared=receipt();shared.note.shared=true;shared.note.history![0].shared=true;
  expect(checkedNoteReceipt(shared,{...command,shared:true},'author').note.shared).toBe(true);
  // An older draft has no choice, which means private.
  for(const choice of [undefined,false]){
   expect(checkedNoteReceipt(receipt(),{...command,shared:choice},'author').note.shared).toBeUndefined();
   expect(()=>checkedNoteReceipt(shared,{...command,shared:choice},'author')).toThrow('couldn’t confirm your note');
  }
  expect(()=>checkedNoteReceipt(receipt(),{...command,shared:true},'author')).toThrow('couldn’t confirm your note');
  const mixed=receipt();mixed.note.shared=true;
  expect(()=>checkedNoteReceipt(mixed,command,'author')).toThrow('couldn’t confirm your note');
 });
 it('checks that the note was saved for the side it was written as',()=>{
  const saved=(side?:'archer'|'coach')=>{const value=receipt();if(side)value.note.side=side;return value;};
  for(const side of ['archer','coach'] as const)expect(checkedNoteReceipt(saved(side),{...command,side},'author').note.side).toBe(side);
  expect(()=>checkedNoteReceipt(saved('archer'),{...command,side:'coach'},'author')).toThrow('couldn’t confirm your note');
  // An older note has no side, and its author had a coach's choice.
  expect(checkedNoteReceipt(saved(),{...command,side:'coach'},'author').note.id).toBe('note');
  expect(()=>checkedNoteReceipt(saved(),{...command,side:'archer'},'author')).toThrow('couldn’t confirm your note');
 });
 it('accepts the original command in a newer replay head without requiring the author to discard later revisions',()=>{
  const value=receipt();value.note.history!.push({...value.note.history![0],id:'later',version:2,text:'A later clarification.',reason:'Clarify'});Object.assign(value.note,{text:'A later clarification.',revision:2,_version:2});
  expect(checkedNoteReceipt(value,command,'author').note.revision).toBe(2);
  expect(()=>checkedNoteReceipt(value,{...command,end:1},'author')).toThrow('couldn’t confirm your note');
 });
 it('retains an exact round command after malformed success and clears only after a matching replay',async()=>{
  interface Draft extends CoachingCommandDraft {text:string}
  let stored:unknown;
  const vault={readDraft:<T,>()=>stored as T|undefined,saveDraft:async(_key:string,value:unknown)=>{stored=structuredClone(value);}};
  const fresh=():Draft=>({commandId:command.commandId,text:command.text});
  const draft=new CoachingDraft(vault,'private-round-note',fresh);
  await expect(draft.send(()=>({...command}),async request=>checkedNoteReceipt({note:{id:'wrong'}},request as unknown as NoteCommand,'author'),fresh)).rejects.toThrow('couldn’t confirm your note');
  expect((stored as Draft).submitted).toEqual(command);
  const reopened=new CoachingDraft(vault,'private-round-note',fresh);
  await reopened.send(()=>{throw Error('Must retry original request');},async request=>checkedNoteReceipt(receipt(),request as unknown as NoteCommand,'author'),fresh);
  expect(stored).toBeUndefined();
 });
});
