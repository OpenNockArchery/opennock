import {describe,expect,it} from 'vitest';
import {archerExportSchema} from '../src/domain/archer-export';
import type {Note,Person,Role,User} from '../src/domain/types';
import {commit,hash,list,site} from '../src/server/db';
import {eventId,recurve,visitingArcherFixture} from './visiting-archer-fixture';

type Saved={note:Note&{_version:number}};
/** Nora is the archer, with their own account. Pat also looks after Nora's profile. */
async function team(){
 const f=await visitingArcherFixture();
 await f.enter('Open');await f.deliver(await f.operations(await f.assign()));
 const coach=f.account('coach','Casey Coach','coach'),pat=f.account('pat','Pat Lake','participant'),other=f.account('other','Olly Other','coach');
 const link=async(change:(person:Person)=>Partial<Person>)=>{const nora=(await f.boot()).people.find(row=>row.id===f.nora.id)!;await f.post(f.admin,'admin/people',{item:{...nora,...change(nora)}});};
 await link(nora=>({coachIds:[coach.id],guardianIds:[...nora.guardianIds,pat.id]}));
 const setRoles=(user:User,...roles:Role[])=>{user.roles=roles;f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run(JSON.stringify(roles),user.id);};
 const command=(text:string,extra:object={})=>{const commandId=crypto.randomUUID();return {id:'note-'+commandId,commandId,expectedVersion:0,entryId:recurve.id,eventId,roundId:eventId,end:1,kind:'observation',text,...extra};};
 const write=async(user:User,text:string,extra:object={})=>(await f.post<Saved>(user,'notes',command(text,extra))).note;
 const edit=async(user:User,note:Saved['note'],text:string,extra:object={})=>write(user,text,{id:note.id,expectedVersion:note._version,reason:'Private reason '+(note._version+1),...extra});
 const sees=async(user:User)=>(await f.boot(user)).notes;
 const texts=async(user:User)=>(await sees(user)).map(note=>note.text).sort();
 const file=async(user:User,person?:string)=>{
  f.sql.exec('DELETE FROM rate_limits');
  return archerExportSchema.parse(await f.read(user,'archer-export'+(person?'?archer='+person:''))).notes.map(note=>note.text).sort();
 };
 return {...f,coach,pat,other,link,setRoles,command,write,edit,sees,texts,file};
}

describe('sharing a coach’s note',()=>{
 it('keeps a note private unless its author shares it, in the app and the download',async()=>{
  const f=await team();
  await f.write(f.coach,'Elbow drops.',{shared:false});
  await f.write(f.coach,'Sent by an older device.');
  await f.write(f.coach,'Good rhythm today.',{shared:true});
  await f.write(f.admin,'Range note from the office.',{shared:false});
  const all=['Elbow drops.','Good rhythm today.','Range note from the office.','Sent by an older device.'];
  for(const reader of [f.coach,f.admin])expect(await f.texts(reader)).toEqual(all);
  for(const reader of [f.guest,f.pat]){
   expect(await f.texts(reader)).toEqual(['Good rhythm today.']);
   expect(await f.file(reader,f.nora.id)).toEqual(['Good rhythm today.']);
   expect(JSON.stringify(await f.boot(reader))).not.toMatch(/Elbow|older device|office/);
  }
  expect(await f.texts(f.other)).toEqual([]);
  expect((await f.sees(f.coach)).every(note=>note.side==='coach')).toBe(true);
 });

 it('shows only the versions since the latest sharing, and never a reason written before it',async()=>{
  const f=await team();
  let note=await f.write(f.coach,'Private one',{shared:false});
  note=await f.edit(f.coach,note,'Private two',{shared:false});
  note=await f.edit(f.coach,note,'Shared three',{shared:true,reason:'Took out the injury remark'});
  note=await f.edit(f.coach,note,'Shared four',{shared:true,reason:'Fixed a typo'});
  const seen=async()=>(await f.sees(f.guest)).map(row=>row.history!.map(item=>[item.version,item.text,item.reason,item.requestHash]));
  expect(await seen()).toEqual([[[3,'Shared three','Shared with archer.',''],[4,'Shared four','Fixed a typo','']]]);
  expect(JSON.stringify(await f.boot(f.guest))).not.toMatch(/Private (one|two|reason)|injury/);
  expect((await f.sees(f.coach))[0].history!.map(item=>item.reason)).toEqual(['Initial observation','Private reason 2','Took out the injury remark','Fixed a typo']);

  note=await f.edit(f.coach,note,'Unshared five',{shared:false});
  expect(await f.sees(f.guest)).toEqual([]);expect(await f.file(f.guest)).toEqual([]);
  expect((await f.sees(f.coach))[0]).toMatchObject({text:'Unshared five',revision:5});
  expect((await f.sees(f.coach))[0]).not.toHaveProperty('shared');

  await f.edit(f.coach,note,'Shared six',{shared:true,reason:'Second thoughts'});
  expect(await seen()).toEqual([[[6,'Shared six','Shared with archer.','']]]);
  expect(await f.file(f.guest)).toEqual(['Shared six']);
  expect(JSON.stringify(await f.boot(f.guest))).not.toMatch(/three|four|five|Second thoughts/);
  // The record itself keeps every version with its author.
  expect((await f.sees(f.admin))[0].history!.map(item=>[item.actorId,!!item.shared])).toEqual([false,false,true,true,false,true].map(shared=>['coach',shared]));
 });

 it('makes a shared note private again when an older device edits it',async()=>{
  const f=await team(),note=await f.write(f.coach,'Shared at first',{shared:true});
  await f.edit(f.coach,note,'Edited on an old phone');
  expect(await f.texts(f.guest)).toEqual([]);expect(await f.texts(f.coach)).toEqual(['Edited on an old phone']);
 });

 it('uses the same version and retry rules as an edit, and only the author can share',async()=>{
  const f=await team(),note=await f.write(f.coach,'Elbow drops.',{shared:false});
  const share=f.command('Elbow drops.',{id:note.id,expectedVersion:1,reason:'Ready to share',shared:true});
  for(const user of [f.admin,f.pat,f.guest])expect((await f.send(user,'notes',share)).status,user.id).toBe(403);
  const first=await f.post<Saved>(f.coach,'notes',share);
  expect(await f.post<Saved>(f.coach,'notes',share)).toEqual(first);
  expect(first.note).toMatchObject({shared:true,revision:2});
  // The same command with another choice is a different command.
  for(const changed of [{...share,shared:false},{...share,shared:undefined}])expect((await f.send(f.coach,'notes',changed)).status).toBe(409);
  expect((await f.send(f.coach,'notes',{...share,commandId:'late',shared:false})).status).toBe(409);
  expect((await f.sees(f.guest))[0].history).toHaveLength(1);
 });

 it('still recognises a command saved before sharing existed',async()=>{
  const f=await team(),old=f.command('Written last month.',{reason:''}),before=JSON.stringify(old);
  const {note}=await f.post<Saved>(f.coach,'notes',old);
  // The earlier server hashed exactly these fields, in this order.
  expect(note.history![0].requestHash).toBe(await hash(JSON.stringify({id:old.id,commandId:old.commandId,expectedVersion:0,entryId:recurve.id,eventId,roundId:eventId,end:1,text:old.text,kind:'observation',reason:''})));
  expect((await f.post<Saved>(f.coach,'notes',JSON.parse(before) as object)).note.revision).toBe(1);
 });
});

describe('notes from the archer’s side',()=>{
 it('lets the archer, their guardians and coaches read what the archer or a guardian wrote',async()=>{
  const f=await team();
  await f.write(f.guest,'My anchor felt steady.');await f.write(f.pat,'Slept badly.');
  for(const reader of [f.guest,f.pat,f.coach,f.admin])expect(await f.texts(reader)).toEqual(['My anchor felt steady.','Slept badly.']);
  for(const reader of [f.guest,f.pat])expect(await f.file(reader,f.nora.id)).toEqual(['My anchor felt steady.','Slept badly.']);
  expect((await f.sees(f.pat)).map(note=>[note.side,note.history![0].requestHash==='']).sort()).toEqual([['archer',false],['archer',true]]);
 });

 it('goes by who the author was then, not by today’s roles',async()=>{
  const f=await team();
  const early=await f.write(f.pat,'Written as a guardian.');
  // Pat becomes one of Nora's coaches too.
  f.setRoles(f.pat,'participant','coach');await f.link(nora=>({coachIds:[...nora.coachIds,f.pat.id]}));
  await f.write(f.pat,'Pat’s private coaching note.',{shared:false});await f.write(f.pat,'Pat’s shared coaching note.',{shared:true});
  await f.edit(f.pat,early,'Written as a guardian, tidied.',{side:'archer'});
  const mine=['Pat’s shared coaching note.','Written as a guardian, tidied.'];
  expect(await f.texts(f.pat)).toEqual(['Pat’s private coaching note.',...mine]);
  expect(await f.texts(f.guest)).toEqual(mine);
  // Nora's file is Nora's, even when Pat downloads it.
  expect(await f.file(f.pat,f.nora.id)).toEqual(mine);
  // Pat stops coaching. Their own private note stays theirs and stays out of the file.
  await f.link(nora=>({coachIds:nora.coachIds.filter(id=>id!==f.pat.id)}));
  expect(await f.texts(f.pat)).toEqual(['Pat’s private coaching note.',...mine]);
  expect(await f.texts(f.guest)).toEqual(mine);expect(await f.file(f.pat,f.nora.id)).toEqual(mine);
 });

 it('refuses a private coaching draft sent after coaching access ended',async()=>{
  const f=await team();f.setRoles(f.pat,'participant','coach');
  // Without coaching access this would be saved as a note Nora always sees.
  for(const shared of [false,true])expect((await f.send(f.pat,'notes',f.command('Meant for coaches.',{shared}))).status).toBe(409);
  expect(await f.texts(f.admin)).toEqual([]);
 });

 it('asks an older device to reload when the author has coached this archer before',async()=>{
  const groups=async(f:Awaited<ReturnType<typeof team>>,coachIds:string[],expectedVersion:number)=>
   f.post(f.admin,'coaching/cohorts',{id:'group',commandId:crypto.randomUUID(),expectedVersion,name:'Evening group',archerIds:[f.nora.id],coachIds,reason:'Changed coaches.'});
  const ended:Record<string,(f:Awaited<ReturnType<typeof team>>)=>Promise<unknown>>={
   'own coach':async f=>{f.setRoles(f.pat,'participant','coach');await f.link(nora=>({coachIds:[...nora.coachIds,f.pat.id]}));await f.link(nora=>({coachIds:nora.coachIds.filter(id=>id!==f.pat.id)}));},
   'group coach':async f=>{f.setRoles(f.pat,'participant','coach');await groups(f,[f.pat.id,f.coach.id],0);await groups(f,[f.coach.id],1);},
   'coach role only':async f=>{f.setRoles(f.pat,'participant','coach');await f.link(nora=>({coachIds:[...nora.coachIds,f.pat.id]}));f.setRoles(f.pat,'participant');},
  };
  for(const [how,end] of Object.entries(ended)){
   const f=await team(),early=await f.write(f.pat,'Written as a guardian.');await end(f);
   for(const command of [f.command('Meant to be private.'),f.command('Meant to be private.',{id:early.id,expectedVersion:1,reason:'Edited'})]){
    const refused=await f.send(f.pat,'notes',command);
    expect(refused.status,how).toBe(409);expect(await refused.text()).toContain('Reload Open Nock');
   }
   expect(await f.texts(f.guest)).toEqual(['Written as a guardian.']);
   // The current app says who it was written as.
   expect((await f.write(f.pat,'For Nora to read.',{side:'archer'})).side).toBe('archer');
  }
  // Someone who used to be an administrator could coach everyone.
  const f=await team();await f.link(nora=>({guardianIds:[...nora.guardianIds,f.admin.id]}));
  f.setRoles(f.admin,'participant');
  expect((await f.send(f.admin,'notes',f.command('Meant to be private.'))).status).toBe(409);
 });
 it('still saves notes from an older device when the author never coached this archer',async()=>{
  const f=await team();
  // Coaching someone else, or being in another role, isn't coaching Nora.
  f.setRoles(f.pat,'participant','coach');
  const omar=(await f.boot()).people.find(row=>row.id==='omar')!;await f.post(f.admin,'admin/people',{item:{...omar,coachIds:[f.pat.id]}});
  await f.write(f.pat,'Slept badly.');expect(await f.texts(f.guest)).toEqual(['Slept badly.']);
 });
 it('refuses a note written for one side that would be saved for the other',async()=>{
  const f=await team();
  expect((await f.send(f.pat,'notes',f.command('Written as a coach.',{side:'coach',shared:false}))).status).toBe(409);
  expect((await f.send(f.coach,'notes',f.command('Written for the archer.',{side:'archer'}))).status).toBe(409);
  expect((await f.send(f.pat,'notes',f.command('Both at once.',{side:'archer',shared:true}))).status).toBe(400);
  expect(await f.texts(f.admin)).toEqual([]);
  // A saved note keeps its side, so an edit has to match it.
  const coachs=await f.write(f.coach,'Private.',{side:'coach',shared:false}),nora=await f.write(f.guest,'Mine.',{side:'archer'});
  expect((await f.send(f.coach,'notes',f.command('Edited',{id:coachs.id,expectedVersion:1,reason:'Edit',side:'archer'}))).status).toBe(409);
  expect((await f.send(f.guest,'notes',f.command('Edited',{id:nora.id,expectedVersion:1,reason:'Edit',side:'coach',shared:false}))).status).toBe(409);
  // A retry of a saved note still gets its receipt after coaching ends.
  const once=f.command('Saved before.',{side:'coach',shared:false});await f.post(f.coach,'notes',once);
  await f.link(row=>({coachIds:[],guardianIds:[...row.guardianIds,f.coach.id]}));f.setRoles(f.coach,'participant');
  expect((await f.post<Saved>(f.coach,'notes',once)).note).toMatchObject({side:'coach',text:'Saved before.'});
  expect(await f.texts(f.guest)).toEqual(['Mine.']);
 });

 it('keeps an adult’s own notes in their own file, even when they coach themselves',async()=>{
  const f=await team();f.setRoles(f.guest,'participant','admin');
  await f.write(f.guest,'My own private plan.',{shared:false});
  expect(await f.file(f.guest)).toEqual(['My own private plan.']);
  expect(await f.texts(f.pat)).toEqual([]);expect(await f.file(f.pat,f.nora.id)).toEqual([]);
 });
});

describe('notes from before sharing',()=>{
 async function older(author:(f:Awaited<ReturnType<typeof team>>)=>User){
  const f=await team(),user=author(f),at='2026-12-12T10:00:00.000Z';
  const note:Note={id:'older',entryId:recurve.id,eventId,roundId:eventId,end:1,authorId:user.id,authorName:user.name,text:'Older note',createdAt:at,updatedAt:at};
  await commit(f.env.DB,await site(f.env.DB),user,[{collection:'notes',id:note.id,before:null,body:note}]);
  const stored=async()=>(await list<Note>(f.env.DB,f.generation,'notes')).find(row=>row.id===note.id)!;
  return {...f,note:{...note,_version:1},stored};
 }
 it('are for their author, coaches and administrators only, and are never rewritten',async()=>{
  const f=await older(f=>f.coach),before=await f.stored();
  for(const reader of [f.coach,f.admin])expect(await f.texts(reader)).toEqual(['Older note']);
  for(const reader of [f.guest,f.pat]){expect(await f.texts(reader)).toEqual([]);expect(await f.file(reader,f.nora.id)).toEqual([]);}
  expect(await f.stored()).toEqual(before);
  // Sharing starts a new version. The older text and its missing side stay as they were.
  await f.edit(f.coach,f.note,'Now shared',{shared:true});
  const [seen]=await f.sees(f.guest);
  expect(seen.history!.map(item=>[item.version,item.text,item.reason])).toEqual([[2,'Now shared','Shared with archer.']]);
  expect(JSON.stringify(seen)).not.toContain('Older note');
  expect(await f.stored()).not.toHaveProperty('side');
 });
 it('stay with a guardian who wrote one, and in an adult’s own file',async()=>{
  const parent=await older(f=>f.pat);
  expect(await parent.texts(parent.pat)).toEqual(['Older note']);expect(await parent.texts(parent.guest)).toEqual([]);
  expect(await parent.file(parent.pat,parent.nora.id)).toEqual([]);
  const adult=await older(f=>f.guest);
  expect(await adult.texts(adult.guest)).toEqual(['Older note']);expect(await adult.file(adult.guest)).toEqual(['Older note']);
  expect(await adult.texts(adult.pat)).toEqual([]);
 });
});
