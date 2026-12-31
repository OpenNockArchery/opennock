import {describe,expect,it} from 'vitest';
import {buildCorrectionCommand,buildDivisionCommand,checkedDivisionReceipt,checkedMissingDivisions,chosenDivisions,correctedDivision,divisionsPath,type DivisionDraft} from '../src/client/entry-divisions';
import {setupText} from '../src/client/views/ChangePaperArcher';
import type {Bootstrap} from '../src/domain/types';
import type {AddedDivision,MissingDivision} from '../src/domain/entry-divisions';

const scope={siteId:'site',generation:2,revision:9},eventId='event/one';
const row=(id:string,patch:Partial<MissingDivision>={}):MissingDivision=>({id,name:'Archer '+id,archerNumber:'7',bow:'Recurve',version:3,known:null,scored:false,status:'ready',...patch});
const added=(id:string,patch:Partial<AddedDivision>={}):AddedDivision=>({id,name:'Archer '+id,archerNumber:'7',bow:'Recurve',version:4,division:'Opne',scored:true,status:'ready',...patch});
const draft=(values:Record<string,string>,reason='Left blank'):DivisionDraft=>({id:eventId,commandId:crypto.randomUUID(),expectedVersion:0,reason,values});

it('names the current added division when a paper card changes archer, and a recorded one as recorded',()=>{
 const text=(entry:object,division:string)=>setupText({entries:[{id:'entry',division:'Open',...entry}],groups:[],lanes:[]} as unknown as Bootstrap,
  {id:'visit',eventId,entryId:'entry',groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',at:'',actorId:'',setup:{bow:'Recurve',division,archerNumber:'7'}});
 expect(text({divisionAdded:true},'')).toBe('Recurve · Open · 18 m · 40 cm');
 expect(text({divisionAdded:true},'Senior')).toBe('Recurve · Senior · 18 m · 40 cm');
 // Nobody added this one, so a blank stays unknown.
 expect(text({},'')).toBe('Recurve · 18 m · 40 cm');
});
describe('missing division editor',()=>{
 it('sends only filled entries this account may change, with a recorded name kept as it is',()=>{
  const rows=[row('a'),row('b',{known:'Senior',scored:true}),row('c'),row('d',{status:'ask'}),row('e',{status:'withheld'}),row('f',{status:'mixed'})];
  const value=draft({a:' Open ',b:'Typed over',c:'  ',d:'Open',e:'Open',f:'Open',gone:'Open'});
  expect(chosenDivisions(rows,value.values).map(item=>item.id)).toEqual(['a','b']);
  expect(buildDivisionCommand(value,rows,scope as never,eventId)).toEqual({commandId:value.commandId,eventId,expectedGeneration:2,kind:'add-division',input:{
   entries:[{entryId:'a',division:'Open',expectedVersion:3},{entryId:'b',division:'Senior',expectedVersion:3}],afterScoring:true,reason:'Left blank'}});
  expect(buildDivisionCommand(draft({a:'Open'}),rows.slice(0,1),scope as never,eventId).input.afterScoring).toBe(false);
  expect(()=>buildDivisionCommand(draft({}),[row('a')],scope as never,eventId)).toThrow('Enter a division and a reason.');
  expect(()=>buildDivisionCommand(draft({a:'Open'},' '),[row('a')],scope as never,eventId)).toThrow('Enter a division and a reason.');
  expect(divisionsPath(eventId,'a b')).toBe('/event-management/event%2Fone/operations/divisions?entryId=a%20b');
 });
 it('corrects one added division, and only to a different name',()=>{
  const rows=[added('a'),added('b',{status:'captured'}),added('c',{scored:false})],value=draft({a:' Open '},'Typo');
  expect(buildCorrectionCommand(value,rows,scope as never,eventId)).toEqual({commandId:value.commandId,eventId,expectedGeneration:2,kind:'correct-division',input:{
   entries:[{entryId:'a',division:'Open',expectedVersion:4}],afterScoring:true,reason:'Typo'}});
  expect(buildCorrectionCommand(draft({c:'Open'}),rows,scope as never,eventId).input.afterScoring).toBe(false);
  for(const values of [{a:'Opne'},{a:' Opne '},{a:' '},{b:'Open'},{gone:'Open'},{}] as Record<string,string>[]){
   expect(correctedDivision(rows,values)).toBeNull();
   expect(()=>buildCorrectionCommand(draft(values),rows,scope as never,eventId)).toThrow('Enter a different division and a reason.');
  }
  const receipt={siteId:'site',generation:2,revision:12,eventId,commandId:value.commandId,kind:'correct-division',submitted:buildCorrectionCommand(value,rows,scope as never,eventId),result:{entries:[{entryId:'a',division:'Open',version:5}]}};
  expect(checkedDivisionReceipt(receipt,scope as never,receipt.submitted).kind).toBe('correct-division');
  expect(()=>checkedDivisionReceipt({...receipt,kind:'add-division'},scope as never,receipt.submitted)).toThrow('could not be verified');
 });
 it('accepts only a list for this workspace, event and entry',()=>{
  const view={siteId:'site',generation:2,revision:9,eventId,entries:[row('a')],more:false,divisions:['Open'],added:[added('b')],moreAdded:false};
  expect(checkedMissingDivisions(view,scope as never,eventId)).toEqual(view);
  for(const patch of [{siteId:'other'},{generation:3},{eventId:'other'},{entries:[row('a'),row('a')]},{added:[added('b'),added('b')]},{added:[{...added('b'),email:'x'}]},{entries:[{...row('a'),email:'x'}]}])
   expect(()=>checkedMissingDivisions({...view,...patch},scope as never,eventId)).toThrow('could not be verified');
  for(const id of ['a','b'])expect(()=>checkedMissingDivisions(view,scope as never,eventId,id)).toThrow('could not be verified');
  expect(checkedMissingDivisions({...view,entries:[]},scope as never,eventId,'b').added).toHaveLength(1);
 });
 it('accepts only the receipt for the exact change',()=>{
  const command=buildDivisionCommand(draft({a:'Open'}),[row('a')],scope as never,eventId);
  const receipt={siteId:'site',generation:2,revision:12,eventId,commandId:command.commandId,kind:'add-division',submitted:command,result:{entries:[{entryId:'a',division:'Open',version:4}]}};
  expect(checkedDivisionReceipt(receipt,scope as never,command).result.entries).toHaveLength(1);
  for(const patch of [{siteId:'other'},{commandId:crypto.randomUUID()},{submitted:{...command,input:{...command.input,reason:'Other'}}},{result:{entries:[{entryId:'a',division:'Barebow',version:4}]}},{result:{entries:[]}},{result:{entries:[{entryId:'a',division:'Open',version:5}]}}])
   expect(()=>checkedDivisionReceipt({...receipt,...patch},scope as never,command)).toThrow('could not be verified');
 });
});
