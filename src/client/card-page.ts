import type {Evidence} from '../domain/types';
import {CARD_PAGE_MAX_PIXELS} from '../domain/card-extract';
import {cardImageDimensions,CARD_IMAGE_MAX_PIXELS} from './card-image-bounds';
import {evidenceDigest} from '../domain/evidence-upload';

export async function loadCardOriginal(item:Evidence,signal:AbortSignal):Promise<Uint8Array>{
 const response=await fetch(`/api/evidence/${encodeURIComponent(item.id)}/file`,{credentials:'same-origin',cache:'no-store',redirect:'error',signal});
 if(!response.ok)throw Error(response.status===404?'This original is no longer available to your account.':'The original could not be opened. Try again.');
 const bytes=new Uint8Array(await response.arrayBuffer());
 if(bytes.length!==item.bytes||await evidenceDigest(bytes)!==item.hash)throw Error('The original changed. Refresh before making a card copy.');
 return bytes;
}
function fit(width:number,height:number){const scale=Math.min(2,4096/width,4096/height,Math.sqrt(CARD_PAGE_MAX_PIXELS/(width*height)));return {width:Math.max(1,Math.floor(width*scale)),height:Math.max(1,Math.floor(height*scale)),scale};}
/** Render only in the already-authorized reviewer's browser. Never pass a PDF
 * or hidden source page to someone who can only read the resulting card. */
export async function renderCardPage(item:Evidence,bytes:Uint8Array,pageNumber:number,rotation:0|90|180|270,signal:AbortSignal):Promise<HTMLCanvasElement>{
 const canvas=document.createElement('canvas');
 if(item.mimeType==='application/pdf'){
  const pdfjs=await import('pdfjs-dist'),worker=await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc=worker.default;
  const task=pdfjs.getDocument({data:new Uint8Array(bytes),useSystemFonts:true,disableFontFace:true,maxImageSize:CARD_IMAGE_MAX_PIXELS,useWorkerFetch:false,useWasm:false,stopAtErrors:true,isImageDecoderSupported:false});
  const abort=()=>{void task.destroy();};signal.addEventListener('abort',abort,{once:true});
  try{
   if(signal.aborted)throw Error('Opening the original was cancelled.');
   const document=await task.promise,page=await document.getPage(pageNumber),base=page.getViewport({scale:1,rotation:(page.rotate+rotation)%360}),size=fit(base.width,base.height);
   canvas.width=size.width;canvas.height=size.height;
   await page.render({canvas,viewport:page.getViewport({scale:size.scale,rotation:(page.rotate+rotation)%360}),background:'rgb(255,255,255)'}).promise;
  }finally{signal.removeEventListener('abort',abort);await task.destroy();}
 }else{
  cardImageDimensions(bytes,item.mimeType);
  const bitmap=await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:item.mimeType}));
  try{const turned=rotation===90||rotation===270,size=fit(turned?bitmap.height:bitmap.width,turned?bitmap.width:bitmap.height);canvas.width=size.width;canvas.height=size.height;const context=canvas.getContext('2d');if(!context)throw Error('This browser could not display the original.');context.fillStyle='#fff';context.fillRect(0,0,canvas.width,canvas.height);context.translate(canvas.width/2,canvas.height/2);context.rotate(rotation*Math.PI/180);context.drawImage(bitmap,-bitmap.width*size.scale/2,-bitmap.height*size.scale/2,bitmap.width*size.scale,bitmap.height*size.scale);}finally{bitmap.close();}
 }
 if(signal.aborted)throw Error('Opening the original was cancelled.');
 return canvas;
}
