import {HTTPException} from 'hono/http-exception';
import {hash} from './db';

type Origin={seq:number;mutation_id:string};
type Change={entity_id:string;mutation_id:string};
type Link=[number,string];
type CompactMap={format:'journal-order-v1';deltas:number[];checksum:string};
type SequenceMap=Link[]|CompactMap;
const bytes=(text:string)=>new TextEncoder().encode(text).byteLength;
function invalid():never{
 throw new HTTPException(400,{message:'The restored history does not match the original order of changes.'});
}

// Every import starts in a new generation. Its first N journal rows are an
// ordered copy. Subsequent local changes (rotated links, owner, etc.) follow.
// For a large copy, store just the source sequence gaps. The copied rows
// already contain the exact prefixed mutation IDs. Bind both in the checksum.
export async function sourceSequenceMap(source:readonly Origin[],marker:string):Promise<SequenceMap>{
 let previous=0;
 const deltas=source.map(row=>{
  if(!Number.isSafeInteger(row.seq)||row.seq<=previous)invalid();
  const gap=row.seq-previous;
  previous=row.seq;
  return gap;
 });
 const links=source.map((row):Link=>[row.seq,marker+':'+row.mutation_id]);
 const encoded=JSON.stringify(links);
 if(bytes(encoded)<=256*1024)return links;
 return {format:'journal-order-v1',deltas,checksum:await hash(encoded)};
}

export async function verifySourceSequenceMap(journal:readonly Change[],position:number,marker:{
 sourceSequenceMap:unknown;sourceRevision:number;
}){
 const row=journal[position],value=marker.sourceSequenceMap;
 if(!row||!row.entity_id||row.entity_id.includes(':')||row.mutation_id.split(':').at(-1)!==row.entity_id||
    !Number.isSafeInteger(marker.sourceRevision)||marker.sourceRevision<0)invalid();
 const compact=Array.isArray(value)?undefined:value as Partial<CompactMap>|undefined;
 if(!Array.isArray(value)&&(!compact||compact.format!=='journal-order-v1'||!Array.isArray(compact.deltas)||
    typeof compact.checksum!=='string'))invalid();
 const entries:unknown[]=Array.isArray(value)?value:compact!.deltas!;
 if(entries.length>position)invalid();
 // A second restore adds a new prefix to every row, including this marker.
 // The inner marker still describes the first restore's mutation names.
 const prefix=row.mutation_id+':',outerLength=row.mutation_id.length-row.entity_id.length;
 let seq=0;
 const links:Link[]=[];
 for(const [index,item] of entries.entries()){
  const id=journal[index].mutation_id;
  if(!id.startsWith(prefix)||id.length===prefix.length)invalid();
  const mappedId=id.slice(outerLength);
  let next:number;
  if(compact){
   if(typeof item!=='number'||!Number.isSafeInteger(item))invalid();
   next=seq+item;
   links.push([next,mappedId]);
  }else{
   if(!Array.isArray(item)||item.length!==2||item[1]!==mappedId)invalid();
   next=item[0];
  }
  if(!Number.isSafeInteger(next)||next<=seq||next>marker.sourceRevision)invalid();
  seq=next;
 }
 if(journal[entries.length].mutation_id.startsWith(prefix))invalid();
 if(compact&&await hash(JSON.stringify(links))!==compact.checksum)invalid();
}
