/** Archers a viewer follows, kept on this device for one event view. Only the
 * server's opaque entry keys are kept: never a link, a name or a score. */
export type FollowStorage=Pick<Storage,'getItem'|'setItem'>;
const entryKey=/^[a-f0-9]{64}$/,limit=2000;

export const followedKey=(audience:string,eventKey:string,accountId?:string)=>
 'open-nock:followed:'+JSON.stringify([audience,eventKey,accountId??null]);

function deviceStorage():FollowStorage|null{
 // Reading the property itself can throw when a browser blocks storage.
 try{return globalThis.localStorage??null;}catch{return null;}
}
export function readFollowed(key:string,storage=deviceStorage()):Set<string>|null{
 try{
  const value:unknown=JSON.parse(storage?.getItem(key)??'null');
  if(!Array.isArray(value))return null;
  return new Set(value.filter((item):item is string=>typeof item==='string'&&entryKey.test(item)).slice(0,limit));
 }catch{return null;}
}
export function saveFollowed(key:string,followed:ReadonlySet<string>,storage=deviceStorage()){
 try{
  // An empty list is kept, so another tab does not bring its old one back.
  storage?.setItem(key,JSON.stringify([...followed].slice(0,limit)));
 }catch{/* Following still works until this page closes. */}
}
/** Returns the same set when every followed archer is still listed. */
export function stillVisible(followed:Set<string>,visible:readonly {key:string}[]){
 const keys=new Set(visible.map(row=>row.key)),kept=[...followed].filter(key=>keys.has(key));
 return kept.length===followed.size?followed:new Set(kept);
}
