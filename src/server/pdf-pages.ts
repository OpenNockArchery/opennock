import {decodePDFRawStream,PDFContext,PDFDocument,PDFName,PDFPageLeaf,PDFPageTree,PDFRawStream,type PDFObject} from 'pdf-lib';

export const PDF_UNPACKED_LIMIT=32_000_000;
const NODE_LIMIT=10_000;
interface Decoder{buffer:Uint8Array;ensureBuffer(size:number):Uint8Array}
/** pdf-lib unpacks every object stream while loading and offers no limit. All its
 * decoders grow through one method, so that is where the total is held. */
const decoder:Decoder=(()=>{
 const context=PDFContext.create(),packed=PDFRawStream.of(context.obj({Filter:PDFName.of('FlateDecode')}),new Uint8Array([0x78,0x9c,0x03,0,0,0,0,0x01]));
 let prototype=Object.getPrototypeOf(decodePDFRawStream(packed)) as Decoder|null;
 while(prototype&&!Object.hasOwn(prototype,'ensureBuffer'))prototype=Object.getPrototypeOf(prototype) as Decoder|null;
 if(!prototype)throw Error('This PDF reader cannot be limited.');
 return prototype;
})();
const grow=decoder.ensureBuffer,large='This PDF unpacks to too much data.';
let unpacked=0,tooMuch=false,reading:Promise<unknown>=Promise.resolve();
decoder.ensureBuffer=function(size){
 const before=this.buffer.byteLength;
 if(size>before&&unpacked+size>PDF_UNPACKED_LIMIT){tooMuch=true;throw Error(large);}
 const buffer=grow.call(this,size);unpacked+=buffer.byteLength-before;
 return buffer;
};
/** Returns max+1 for anything longer. Nodes may be shared, so a small file can
 * describe an endless tree; every visit counts. */
function pages(document:PDFDocument,max:number){
 const waiting:PDFObject[]=[document.catalog.Pages()];let count=0,visits=0;
 for(let node=waiting.pop();node;node=waiting.pop()){
  if(++visits>NODE_LIMIT)throw Error('This PDF has too many page nodes.');
  if(node instanceof PDFPageLeaf){if(++count>max)return count;}
  else if(node instanceof PDFPageTree){
   const kids=node.Kids(),size=kids.size();
   if(size+waiting.length>NODE_LIMIT)return max+1;
   for(let index=0;index<size;index++){const kid=kids.lookup(index);if(kid)waiting.push(kid);}
  }
 }
 return count;
}
export function countPdfPages(bytes:Uint8Array,max:number):Promise<number>{
 const result=reading.then(async()=>{
  unpacked=0;tooMuch=false;
  const document=await PDFDocument.load(bytes,{updateMetadata:false});
  // The library skips an object it cannot read, including one stopped here.
  if(tooMuch)throw Error(large);
  return pages(document,max);
 });
 reading=result.catch(()=>{});
 return result;
}
