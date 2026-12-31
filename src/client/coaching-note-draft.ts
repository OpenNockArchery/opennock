import {canCoach} from '../domain/coaching';
import type {Bootstrap,Note} from '../domain/types';
import type {CoachingCommandDraft} from './coaching-drafts';
import type {NoteCommand,NoteScope} from './coaching-note-receipt';

export type NoteSide=NonNullable<Note['side']>;
export type NoteHead=Note&{_version?:number};
export interface NoteDraft extends CoachingCommandDraft {
 id:string;expectedVersion:number;kind:NoteCommand['kind'];text:string;reason:string;
 /** Who the text was written as. Missing in drafts saved by an older version. */
 side?:NoteSide;
 /** Missing in drafts saved by an older version, which means private. */
 shared?:boolean;
 /** Whether the note was shared when this draft last took it, so a later choice can be told apart. */
 sharedBefore?:boolean;
}
export const freshNote=(note?:NoteHead):NoteDraft=>({id:note?.id??crypto.randomUUID(),commandId:crypto.randomUUID(),expectedVersion:note?._version??0,
 kind:note?.kind??'observation',text:note?.text??'',reason:'',...(note?{side:note.side??'coach'}:{}),shared:!!note?.shared,sharedBefore:!!note?.shared});

/** Who this person writes as here. A saved note never changes sides. An older one has the coach’s sharing choice. */
export function noteSide(data:Bootstrap,scope:Pick<NoteScope,'entryId'>,note?:NoteHead):NoteSide{
 if(note)return note.side??'coach';
 const archerId=data.entries.find(entry=>entry.id===scope.entryId)?.archerId;
 return canCoach(data.user,data.people.find(person=>person.id===archerId),data)?'coach':'archer';
}
/** Text written for one audience waits for its author before another can read it. An older
 * draft without a side only needs that if the archer would see it. */
export const readersChanged=(draft:NoteDraft,side:NoteSide,note?:NoteHead)=>
 !note&&!draft.submitted&&!!draft.text.trim()&&(draft.side?draft.side!==side:side==='archer');
/** A draft belongs to the side it was started on, until its author chooses again. */
export const editNote=(draft:NoteDraft,patch:Partial<NoteDraft>,side:NoteSide):Partial<NoteDraft>=>
 readersChanged(draft,side)?patch:{side,...patch};
/** Continue from the latest version. Its sharing wins unless the coach shared it in this
 * draft, and text written as private never becomes shared by itself. */
export const continueNote=(draft:NoteDraft,note:NoteHead):Partial<NoteDraft>=>({expectedVersion:note._version??0,
 shared:!!draft.shared&&(!!note.shared||draft.sharedBefore===false),sharedBefore:!!note.shared});

export function noteCommand(value:NoteDraft,scope:NoteScope,side:NoteSide,note?:NoteHead):NoteCommand{
 const writtenAs=note?side:value.side??side,shared=!!value.shared;
 return {...scope,id:value.id,commandId:value.commandId,expectedVersion:value.expectedVersion,kind:value.kind,text:value.text,
  reason:value.reason||(note&&writtenAs==='coach'&&shared!==!!note.shared?shared?'Shared with archer.':'Stopped sharing with archer.':'Update coaching note.'),
  side:writtenAs,...(writtenAs==='coach'?{shared}:{})};
}
