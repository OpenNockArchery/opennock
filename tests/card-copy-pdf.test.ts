import {afterEach,describe,expect,it,vi} from 'vitest';
import {PDFDict,PDFDocument,PDFName,PDFNumber,PDFStream} from 'pdf-lib';
import {unzlibSync} from 'fflate';
import {encodeCardRaster} from '../src/domain/card-raster';
import {cardCopyImage,cardCopyPdf,CardTooLarge,CardUnavailable} from '../src/client/card-copy-pdf';

const reader={siteId:'private-site-id',userId:'private-member-id'},version='opaque-private-version';
const parts=[{id:'copy-first-id',page:2},{id:'copy-next-id',page:1}];
const copy={...parts[0],eventId:'private-event',roundId:'private-round',entryId:'private-archer',slot:'B' as const,parts,version};
const first=encodeCardRaster(new Uint8Array([255,0,0,255,0,255,0,255]),2,1);
const second=encodeCardRaster(new Uint8Array([0,0,255,255,100,50,20,255]),1,2);
const response=(bytes:Uint8Array<ArrayBuffer>,extra:Record<string,string>={})=>new Response(bytes,{
 headers:{'Content-Type':'image/png','Content-Disposition':'inline; filename="Private-Source-File.png"',
  'Cache-Control':'private, no-store','X-OpenNock-Card-Version':version,...extra}
});
afterEach(()=>vi.unstubAllGlobals());

describe('private multi-part scorecard download',()=>{
 it('builds only the approved RGB images in card order and reads the first part again after preview',async()=>{
  const request=vi.fn(async(path:string,options:RequestInit)=>{
   expect(options).toMatchObject({cache:'no-store',mode:'same-origin',credentials:'same-origin',referrerPolicy:'no-referrer',
    redirect:'error',headers:{'X-OpenNock-User':reader.userId,'X-OpenNock-Site':reader.siteId}});
   return response(path.endsWith(parts[0].id)?first:second);
  });
  vi.stubGlobal('fetch',request);
  const signal=new AbortController().signal;
  const preview=await cardCopyImage(reader,parts[0],version,signal);
  expect(new Uint8Array(await preview.arrayBuffer())).toEqual(first);
  const file=await cardCopyPdf(reader,copy,signal);
  expect(request.mock.calls.map(args=>args[0])).toEqual(['/api/card-copies/copy-first-id','/api/card-copies/copy-first-id','/api/card-copies/copy-next-id']);
  expect(file.type).toBe('application/pdf');
  const bytes=await file.arrayBuffer(),pdf=await PDFDocument.load(bytes,{updateMetadata:false});
  expect(pdf.context.trailerInfo.Info).toBeUndefined();
  expect(pdf.catalog.has(PDFName.of('Metadata'))).toBe(false);
  expect(pdf.catalog.has(PDFName.of('Names'))).toBe(false);
  const text=new TextDecoder().decode(bytes);
  for(const secret of [reader.siteId,reader.userId,version,copy.eventId,copy.roundId,copy.entryId,parts[0].id,parts[1].id,'Private-Source-File','/api/'])
   expect(text).not.toContain(secret);
  expect(pdf.getPageCount()).toBe(2);
  const rows=pdf.getPages().map((page,index)=>{
   const images=page.node.Resources()!.lookup(PDFName.of('XObject'),PDFDict);
   expect(images.keys().map(key=>key.toString())).toEqual(['/Card']);
   const image=images.lookup(PDFName.of('Card'),PDFStream);
   const width=index?1:2,height=index?2:1;
   expect(page.getWidth()/page.getHeight()).toBeCloseTo(width/height);
   expect(image.dict.lookup(PDFName.of('ColorSpace'),PDFName).toString()).toBe('/DeviceRGB');
   expect(image.dict.lookup(PDFName.of('Filter'),PDFName).toString()).toBe('/FlateDecode');
   expect(image.dict.lookup(PDFName.of('Width'),PDFNumber).asNumber()).toBe(width);
   expect(image.dict.lookup(PDFName.of('Height'),PDFNumber).asNumber()).toBe(height);
   const params=image.dict.lookup(PDFName.of('DecodeParms'),PDFDict);
   for(const [key,value] of Object.entries({Predictor:15,Colors:3,BitsPerComponent:8,Columns:width}))
    expect(params.lookup(PDFName.of(key),PDFNumber).asNumber()).toBe(value);
   return Array.from(unzlibSync(image.getContents()));
  });
  expect(rows).toEqual([[0,255,0,0,0,255,0],[0,0,0,255,0,100,50,20]]);
 });

 it.each([401,403,404,503])('fails the whole download when the final part returns %i and refetches both on retry',async status=>{
  const request=vi.fn().mockResolvedValueOnce(response(first)).mockResolvedValueOnce(new Response(null,{status}))
   .mockResolvedValueOnce(response(first)).mockResolvedValueOnce(response(second));
  vi.stubGlobal('fetch',request);
  const signal=new AbortController().signal;
  await expect(cardCopyPdf(reader,copy,signal)).rejects.toBeInstanceOf(status===503?Error:CardUnavailable);
  const retry=await cardCopyPdf(reader,copy,signal);
  expect((await PDFDocument.load(await retry.arrayBuffer())).getPageCount()).toBe(2);
  expect(request.mock.calls.map(args=>args[0])).toEqual([...parts,...parts].map(part=>'/api/card-copies/'+part.id));
 });

 it.each(['missing','different','changed'])('rejects a %s authorization version even if all images are valid',async mode=>{
  const request=vi.fn().mockImplementation(async(path:string)=>{
   const result=response(first);
   if(mode==='missing')result.headers.delete('X-OpenNock-Card-Version');
   else if(mode==='different'||path.endsWith(parts[1].id))result.headers.set('X-OpenNock-Card-Version','other-version');
   return result;
  });
  vi.stubGlobal('fetch',request);
  await expect(cardCopyPdf(reader,copy,new AbortController().signal)).rejects.toBeInstanceOf(CardUnavailable);
  expect(request).toHaveBeenCalledTimes(mode==='changed'?2:1);
 });

 it('cancels an in-flight final request on navigation and never returns the earlier image as a PDF',async()=>{
  const controller=new AbortController();
  const request=vi.fn().mockResolvedValueOnce(response(first)).mockImplementationOnce((_url:string,init:RequestInit)=>{
   controller.abort();
   expect(init.signal?.aborted).toBe(true);
   return Promise.resolve(response(second));
  });
  vi.stubGlobal('fetch',request);
  await expect(cardCopyPdf(reader,copy,controller.signal)).rejects.toMatchObject({name:'AbortError'});
  expect(request).toHaveBeenCalledTimes(2);
 });

 it('rejects partial, duplicated, malformed and oversized lists before requesting private bytes',async()=>{
  const request=vi.fn();vi.stubGlobal('fetch',request);
  const signal=new AbortController().signal;
  for(const invalid of [{parts:undefined},{parts:parts.slice(0,1)},{part:{number:1,total:3}},{parts:[...parts].reverse()},
   {parts:[...parts,parts[1]]},{parts:[parts[0],{id:'..',page:1}]},{version:''},
   {parts:[...parts,...Array.from({length:199},(_,i)=>({id:String(i),page:1}))]}])
   await expect(cardCopyPdf(reader,{...copy,...invalid},signal)).rejects.toBeInstanceOf(CardUnavailable);
  expect(request).not.toHaveBeenCalled();
 });

 it('refuses extra content, invalid pixels, non-image responses and over-limit payloads',async()=>{
  const extra=new Uint8Array(first.length+4);extra.set(first);extra.set([1,2,3,4],first.length);
  const damaged=first.slice();damaged[42]^=1;
  const oversized=first.slice();new DataView(oversized.buffer).setUint32(16,100000);
  for(const value of [response(extra),response(damaged),response(oversized),response(first,{'Content-Type':'text/html'})]){
   vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(value));
   await expect(cardCopyPdf(reader,copy,new AbortController().signal)).rejects.toThrow();
  }
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(response(first,{'Content-Length':'10000001'})));
  await expect(cardCopyPdf(reader,copy,new AbortController().signal)).rejects.toBeInstanceOf(CardTooLarge);
 });

 it('still downloads an ordinary single image without a set version',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(new Response(first,{headers:{'Content-Type':'image/png'}})));
  const image=await cardCopyImage(reader,parts[0],undefined,new AbortController().signal);
  expect(image.type).toBe('image/png');
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(first);
 });
});
