import {describe,expect,it,vi} from 'vitest';
import {defaultPreset} from '../src/domain/seed';
import {buildPracticeFormatDraft,currentPracticeFormat,runPracticeFormatDraft,type PracticeFormatDraft} from '../src/client/practice-format';

const scope={siteId:'format-test',generation:3};
function draft(){return buildPracticeFormatDraft({ends:10,arrowsPerEnd:3,distance:18,unit:'m',recordPolicy:'single'},scope);}
function bootstrap(rows:unknown[]){return {...scope,presets:rows};}

describe('inline practice format',()=>{
 it('uses the established ten-point marks and a stated absent face',()=>{
  const value=draft();expect(value.item).toMatchObject({ends:10,arrowsPerEnd:3,distance:18,unit:'m',face:'Not specified',recordPolicy:'single'});
  expect(value.item.marks).toEqual(defaultPreset.marks);
  expect(value.item.marks).not.toBe(defaultPreset.marks);
  expect(()=>buildPracticeFormatDraft({ends:10,arrowsPerEnd:3,distance:0,unit:'m',recordPolicy:'single'},scope)).toThrow('positive');
 });
 it('persists the stable identity before sending and reconciles a lost response without a duplicate write',async()=>{
  const value=draft();let stored:PracticeFormatDraft|undefined,rows:unknown[]=[];
  const save=vi.fn(async(next:PracticeFormatDraft)=>{stored=structuredClone(next);}),clear=vi.fn(async()=>{stored=undefined;});
  const read=vi.fn(async()=>bootstrap(rows)),post=vi.fn(async(body:{item:typeof value.item})=>{expect(stored?.attempted).toBe(true);expect(body.item.id).toBe(value.id);rows=[{...body.item,_version:1}];throw Error('Lost response');});
  await expect(runPracticeFormatDraft(value,{read,post,save,clear})).resolves.toEqual(value.item);
  expect(post).toHaveBeenCalledTimes(1);expect(stored).toBeUndefined();expect(clear).toHaveBeenCalledTimes(1);
  await runPracticeFormatDraft(value,{read,post,save,clear});expect(post).toHaveBeenCalledTimes(1);
 });
 it('blocks a mismatched identity before overwriting it',async()=>{
  const value=draft(),read=vi.fn(async()=>bootstrap([{...value.item,distance:30,_version:1}])),post=vi.fn(),save=vi.fn(),clear=vi.fn();
  expect(()=>currentPracticeFormat(bootstrap([{...value.item,distance:30}]),value)).toThrow('different rules');
  await expect(runPracticeFormatDraft(value,{read,post,save,clear})).rejects.toThrow('different rules');expect(post).not.toHaveBeenCalled();expect(clear).not.toHaveBeenCalled();
 });
 it('keeps the exact draft when clearing the verified result fails',async()=>{
  const value=draft(),read=vi.fn(async()=>bootstrap([value.item])),post=vi.fn(),save=vi.fn(),clear=vi.fn().mockRejectedValue(Error('Vault unavailable'));
  await expect(runPracticeFormatDraft(value,{read,post,save,clear})).rejects.toThrow('Vault unavailable');expect(post).not.toHaveBeenCalled();
 });
});
