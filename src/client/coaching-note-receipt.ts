import type {Note} from '../domain/types';
import {roundIdOf} from '../domain/types';

export interface NoteScope {entryId:string;eventId:string;roundId:string;end:number|null}
export interface NoteCommand extends NoteScope {id:string;commandId:string;expectedVersion:number;kind:'observation'|'reflection'|'trigger';text:string;reason:string;side?:'archer'|'coach';shared?:boolean}
export type ReceivedNote=Note&{_version:number};

/** Replays may return a newer head, but must contain this exact committed revision. */
export function checkedNoteReceipt(value:unknown,request:NoteCommand,authorId:string):{note:ReceivedNote}{
 const fail=()=>{throw new Error('The note receipt could not be verified. The original command remains saved for retry.');};
 if(!value||typeof value!=='object'||!('note' in value))return fail();
 const note=(value as {note:ReceivedNote}).note;
 if(!note||typeof note!=='object'||note.id!==request.id||note.authorId!==authorId||note.entryId!==request.entryId||note.eventId!==request.eventId||roundIdOf(note)!==request.roundId||note.end!==request.end||note.kind!==request.kind||request.side&&(note.side??'coach')!==request.side||!Array.isArray(note.history)||!Number.isSafeInteger(note._version)||note._version!==note.revision)return fail();
 if(note.history.some(item=>!item||typeof item!=='object'))return fail();
 const revisions=note.history.filter(item=>item.id===request.commandId),revision=revisions[0],head=note.history.at(-1);
 if(revisions.length!==1||!revision||revision.version!==request.expectedVersion+1||revision.actorId!==authorId||revision.text!==request.text.trim()||revision.reason!==(request.reason.trim()||'Initial observation')||!!revision.shared!==!!request.shared||!head||!!head.shared!==!!note.shared||head.version!==note._version||head.text!==note.text||note._version<revision.version)return fail();
 return {note};
}
