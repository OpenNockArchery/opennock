import {describe,expect,it} from 'vitest';
import {hash} from '../src/server/db';
import {sourceSequenceMap,verifySourceSequenceMap} from '../src/server/restore-sequence';

const marker='4f35edce-3e07-4c61-a837-974245303deb';
function outline(count:number){
 const source=Array.from({length:count},(_,index)=>({
  seq:index+2+Math.floor(index/9),mutation_id:'8a6aa6e2-bad6-4200-9a95-'+String(Math.floor(index/2)).padStart(12,'0')
 }));
 const target=source.map(row=>({entity_id:'entry',mutation_id:marker+':'+row.mutation_id}));
 target.push({entity_id:'destination-owner',mutation_id:marker},{entity_id:marker,mutation_id:marker});
 return {source,target,position:target.length-1,sourceRevision:source.at(-1)?.seq??0};
}

describe('restored journal order',()=>{
 it('keeps short maps readable and checks every link, including a second import',async()=>{
  const {source,target,position,sourceRevision}=outline(16);
  const map=await sourceSequenceMap(source,marker);
  if(!Array.isArray(map))throw Error('Expected direct links');
  expect(map).toEqual(source.map(row=>[row.seq,marker+':'+row.mutation_id]));
  const metadata={sourceRevision,sourceSequenceMap:map};
  await verifySourceSequenceMap(target,position,metadata);
  const second=target.map(row=>({...row,mutation_id:'later:'+row.mutation_id}));
  await verifySourceSequenceMap(second,position,metadata);
  await expect(verifySourceSequenceMap(target,position,{...metadata,sourceSequenceMap:map.slice(0,-1)})).rejects.toThrow(/order of changes/);
  map[5][1]=map[6][1];
  await expect(verifySourceSequenceMap(second,position,metadata)).rejects.toThrow(/order of changes/);
 });
 it('reproduces every source sequence and group of mutations for a 200-archer tournament',async()=>{
  const {source,target,position,sourceRevision}=outline(25_808);
  const map=await sourceSequenceMap(source,marker);
  if(Array.isArray(map))throw Error('Expected compact links');
  expect(JSON.stringify(map).length).toBeLessThan(60_000);
  let sequence=0;
  const links=map.deltas.map((delta,i)=>[sequence+=delta,target[i].mutation_id]);
  expect(links).toEqual(source.map(row=>[row.seq,marker+':'+row.mutation_id]));
  expect(await hash(JSON.stringify(links))).toBe(map.checksum);
  const metadata={sourceRevision,sourceSequenceMap:map};
  await verifySourceSequenceMap(target,position,metadata);
  const second=target.map(row=>({...row,mutation_id:'later:'+row.mutation_id}));
  await verifySourceSequenceMap(second,position,metadata);
  second[39].mutation_id=second[40].mutation_id;
  await expect(verifySourceSequenceMap(second,position,metadata)).rejects.toThrow(/order of changes/);
  map.deltas[345]=0;
  await expect(verifySourceSequenceMap(target,position,metadata)).rejects.toThrow(/order of changes/);
 });
 it('rejects an invalid source order and malformed map types',async()=>{
  const {source,target,position,sourceRevision}=outline(8);
  source[6].seq=source[5].seq;
  await expect(sourceSequenceMap(source,marker)).rejects.toThrow(/order of changes/);
  for(const value of [undefined,null,false,{},[],['bad'],{format:'journal-order-v1',deltas:[1],checksum:4}])
   await expect(verifySourceSequenceMap(target,position,{sourceRevision,sourceSequenceMap:value})).rejects.toThrow(/order of changes/);
 });
});
