import type {Bootstrap} from '../domain/types';
import {validateCardRaster} from '../domain/card-raster';
import {isClubKey} from '../domain/clubs';

type Copy=NonNullable<Bootstrap['cardCopies']>[number];
type Part=Pick<Copy,'id'|'page'>;
export type CardReader={siteId:string;userId:string};
export class CardUnavailable extends Error{}
export class CardTooLarge extends Error{}
const MAX_IMAGE_BYTES=10_000_000,MAX_PDF_IMAGES=32_000_000,MAX_TOTAL_PIXELS=64_000_000;
const validPart=(part:Part)=>isClubKey(part?.id)&&part.id!=='.'&&part.id!=='..'&&
 Number.isSafeInteger(part.page)&&part.page>=1&&part.page<=200;

/** A complete set has one server-issued version. Keep the supplied order even
 * when pieces come from the same sheet or their page numbers run backwards. */
export function completeCard(copy:Copy){
 const {parts,version}=copy;
 return Array.isArray(parts)&&parts.length>=2&&parts.length<=200&&parts.every(validPart)&&
  new Set(parts.map(part=>part.id)).size===parts.length&&parts[0].id===copy.id&&parts[0].page===copy.page&&
  typeof version==='string'&&version.length>0&&version.length<=512&&version===version.trim()&&!copy.part;
}

async function boundedBytes(response:Response,limit:number,signal:AbortSignal){
 const length=Number(response.headers.get('Content-Length'));
 if(!response.body)throw new CardUnavailable();
 const reader=response.body.getReader(),chunks:Uint8Array[]=[];
 let size=0;
 try{
  if(length>limit)throw new CardTooLarge();
  while(true){
   signal.throwIfAborted();
   const {done,value}=await reader.read();
   if(done)break;
   size+=value.length;
   if(size>limit)throw new CardTooLarge();
   chunks.push(value);
  }
 }catch(error){await reader.cancel().catch(()=>{});throw error;}
 finally{reader.releaseLock();}
 if(size<57||length&&size!==length)throw new CardUnavailable();
 const bytes=new Uint8Array(size);
 let offset=0;
 for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
 return bytes;
}

/** Never reuse a preview for download. A change to the account, access,
 * capture or its parts must stop the entire download. */
async function readPart(reader:CardReader,part:Part,version:string|undefined,signal:AbortSignal,limit=MAX_IMAGE_BYTES){
 signal.throwIfAborted();
 if(!validPart(part)||!isClubKey(reader.userId)||!isClubKey(reader.siteId))throw new CardUnavailable();
 const request=new AbortController(),cancel=()=>request.abort();
 const timer=setTimeout(cancel,30_000);
 signal.addEventListener('abort',cancel,{once:true});
 try{
  const response=await fetch('/api/card-copies/'+encodeURIComponent(part.id),{
   credentials:'same-origin',mode:'same-origin',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
   signal:request.signal,headers:{'X-OpenNock-User':reader.userId,'X-OpenNock-Site':reader.siteId}
  });
  if(response.status!==200||response.redirected||!/^image\/png(?:\s*;|$)/i.test(response.headers.get('Content-Type')??'')||
   response.headers.get('X-OpenNock-Card-Version')!==(version??null)){
   void response.body?.cancel().catch(()=>{});
   if(response.status>=500||response.status===429)throw Error('Try again.');
   throw new CardUnavailable();
  }
  const bytes=await boundedBytes(response,Math.min(MAX_IMAGE_BYTES,limit),request.signal);
  request.signal.throwIfAborted();
  const header=new DataView(bytes.buffer),width=header.getUint32(16),height=header.getUint32(20);
  await validateCardRaster(bytes,width,height);
  request.signal.throwIfAborted();
  return {bytes,width,height};
 }finally{clearTimeout(timer);signal.removeEventListener('abort',cancel);}
}

export async function cardCopyImage(reader:CardReader,part:Part,version:string|undefined,signal:AbortSignal){
 const {bytes}=await readPart(reader,part,version,signal);
 signal.throwIfAborted();
 return new Blob([bytes],{type:'image/png'});
}

export async function cardCopyPdf(reader:CardReader,copy:Copy,signal:AbortSignal){
 signal.throwIfAborted();
 if(!completeCard(copy))throw new CardUnavailable();
 const {PDFDocument,PDFName,pushGraphicsState,popGraphicsState,concatTransformationMatrix,drawObject}=await import('pdf-lib');
 const pdf=await PDFDocument.create({updateMetadata:false});
 let remaining=MAX_PDF_IMAGES,pixels=0;
 for(const part of copy.parts!){
  const {bytes,width,height}=await readPart(reader,part,copy.version,signal,remaining);
  remaining-=bytes.length;
  pixels+=width*height;
  if(pixels>MAX_TOTAL_PIXELS)throw new CardTooLarge();
  // validateCardRaster allows exactly IHDR, one RGB IDAT and IEND. Reuse
  // only the deflated scanlines, excluding the PNG envelope and checksums.
  const image=pdf.context.stream(bytes.subarray(41,bytes.length-16),{
   Type:'XObject',Subtype:'Image',ColorSpace:'DeviceRGB',Width:width,Height:height,BitsPerComponent:8,
   Filter:'FlateDecode',DecodeParms:{Predictor:15,Colors:3,BitsPerComponent:8,Columns:width}
  });
  const scale=width>height?Math.min(792/width,612/height):Math.min(612/width,792/height);
  const w=width*scale,h=height*scale,page=pdf.addPage([w,h]);
  page.node.setXObject(PDFName.of('Card'),pdf.context.register(image));
  page.pushOperators(pushGraphicsState(),concatTransformationMatrix(w,0,0,h,0,0),drawObject('Card'),popGraphicsState());
 }
 signal.throwIfAborted();
 const bytes=await pdf.save();
 signal.throwIfAborted();
 return new Blob([new Uint8Array(bytes)],{type:'application/pdf'});
}
