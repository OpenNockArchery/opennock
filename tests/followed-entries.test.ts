import {expect,it} from 'vitest';
import {followedKey,readFollowed,saveFollowed,stillVisible,type FollowStorage} from '../src/client/followed-entries';

const one='a'.repeat(64),two='b'.repeat(64),key=followedKey('spectator','e'.repeat(64));
function memory(values:Record<string,string>={}):FollowStorage&{values:Record<string,string>}{
 return {values,getItem:name=>values[name]??null,setItem:(name,value)=>{values[name]=value;}};
}
it('keeps followed archers separately for each view of an event',()=>{
 const storage=memory();
 saveFollowed(key,new Set([one,two]),storage);
 expect(readFollowed(key,storage)).toEqual(new Set([one,two]));
 for(const other of [followedKey('venue','e'.repeat(64)),followedKey('spectator','f'.repeat(64)),followedKey('participant','e'.repeat(64),'person')])
  expect(readFollowed(other,storage)).toBeNull();
 // The whole stored record is the event view and opaque entry keys.
 expect(storage.values).toEqual({['open-nock:followed:["spectator","'+'e'.repeat(64)+'",null]']:JSON.stringify([one,two])});
});
it('remembers that nobody is followed any more',()=>{
 const storage=memory();
 saveFollowed(key,new Set([one]),storage);saveFollowed(key,new Set(),storage);
 expect(readFollowed(key,storage)).toEqual(new Set());
});
it.each(['','{','null','7','{"a":1}','"text"'])('ignores a corrupt record %j',value=>{
 expect(readFollowed(key,memory({[key]:value}))).toBeNull();
});
it('ignores anything that is not an opaque entry key',()=>{
 expect(readFollowed(key,memory({[key]:JSON.stringify([one,'Archer 7',7,null,one])}))).toEqual(new Set([one]));
});
it('tolerates blocked or full storage',()=>{
 const blocked:FollowStorage={getItem(){throw Error('blocked');},setItem(){throw Error('full');}};
 expect(readFollowed(key,blocked)).toBeNull();
 expect(()=>saveFollowed(key,new Set([one]),blocked)).not.toThrow();
 expect(readFollowed(key,null)).toBeNull();
});
it('drops an archer who is no longer listed',()=>{
 const followed=new Set([one,two]);
 expect(stillVisible(followed,[{key:one},{key:two}])).toBe(followed);
 expect(stillVisible(followed,[{key:two}])).toEqual(new Set([two]));
});
