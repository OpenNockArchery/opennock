import {HTTPException} from 'hono/http-exception';

const kept=new WeakMap<Request,Uint8Array<ArrayBuffer>|null>();
/** A command that may be handled again needs its body again. */
export const keepBody=(request:Request)=>{if(!kept.has(request))kept.set(request,null);};
/** Bound bytes before buffering; Content-Length is only a hint. */
export async function readBytes(request:Request,maxBytes:number):Promise<Uint8Array<ArrayBuffer>> {
  const again=kept.get(request);
  if(again){if(again.length>maxBytes)throw new HTTPException(413,{message:'Request is too large.'});return again;}
  const reader=request.body?.getReader(),chunks:Uint8Array[]=[];let length=0;
  const tooLarge=()=>new HTTPException(413,{message:'Request is too large.'});
  try{
    if(Number(request.headers.get('Content-Length'))>maxBytes){await reader?.cancel();throw tooLarge();}
    if(reader)while(true){
      const {done,value}=await reader.read();if(done)break;
      length+=value.length;
      if(length>maxBytes){await reader.cancel();throw tooLarge();}
      chunks.push(value);
    }
  }finally{reader?.releaseLock();}
  const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  if(kept.has(request))kept.set(request,bytes);
  return bytes;
}
/** Bound the body before JSON parsing. */
export async function readJson(request:Request,maxBytes=2_000_000):Promise<Record<string,any>> {
  const bytes=await readBytes(request,maxBytes);
  let value:unknown;
  try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{throw new HTTPException(400,{message:'Invalid JSON request.'});}
  if(!value||typeof value!=='object'||Array.isArray(value))throw new HTTPException(400,{message:'Expected an object.'});
  return value as Record<string,any>;
}
