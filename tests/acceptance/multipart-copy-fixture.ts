import {expect,type APIRequestContext,type Locator} from '@playwright/test';
import {PDFArray,PDFDict,PDFDocument,PDFName,PDFNumber,PDFRawStream,rgb,StandardFonts} from 'pdf-lib';
import {inflateSync} from 'node:zlib';
import {validateCardRaster} from '../../src/domain/card-raster';
import type {PaperCardCommand,PaperCardReceipt} from '../../src/domain/paper-card';
import {defaultPreset} from '../../src/domain/seed';
import type {Entry,Event,Evidence,Person,Preset,User} from '../../src/domain/types';
import {snapshot} from './group-restore-fixture';

const id=()=>crypto.randomUUID();
const width=824,height=416;
const neighbour='Avery Chen',title='Private indoor batch',author='Staff desk only';

// The card starts in the top half of page 2 and ends in the bottom half
// of page 1. A different archer occupies the other half of both sheets.
async function sharedPages(){
 const doc=await PDFDocument.create(),ink=rgb(.08,.16,.27),line=rgb(.7,.76,.83);
 doc.setTitle(title);doc.setAuthor(author);doc.setSubject(neighbour);
 const bold=await doc.embedFont(StandardFonts.HelveticaBold),regular=await doc.embedFont(StandardFonts.Helvetica);
 for(const page of [1,2]){
  const sheet=doc.addPage([432,456]),first=page===2;
  for(const bottom of [228,0]){
   const mine=(bottom===228)===first;
   const accent=mine?(first?rgb(.1,.27,.85):rgb(.02,.55,.39)):rgb(.84,.13,.08);
   const text=(value:string,x:number,y:number,size:number,strong=false)=>sheet.drawText(value,{
    x,y:bottom+y,size,color:ink,font:strong?bold:regular
   });
   sheet.drawRectangle({x:24,y:bottom+26,width:384,height:176,borderColor:line,borderWidth:1});
   sheet.drawRectangle({x:24,y:bottom+194,width:384,height:8,color:accent});
   text(mine?'Maya Reed':neighbour,40,163,20,true);
   text(first?'Ends 1 and 2':'Ends 3 and 4',281,164,16,true);
   text((mine?'Recurve    #85':'Compound    #86')+'    /    18 m',40,141,13);
   text('Indoor practice',287,141,13);
   for(const y of [130,100,65])sheet.drawLine({start:{x:24,y:bottom+y},end:{x:408,y:bottom+y},color:line,thickness:1});
   const columns=[40,117,190,265,337];
   ['End','1','2','3','Total'].forEach((v,i)=>text(v,columns[i],109,13,true));
   const marks=mine?(first?[[9,8,10],[9,9,8]]:[[10,10,8],[10,9,10]]):[[7,10,8],[8,8,8]];
   marks.forEach((row,i)=>[(first?1:3)+i,...row,row.reduce((a,b)=>a+b,0)].forEach((v,n)=>
    text(String(v),columns[n],76-i*36,16,n===4)));
  }
 }
 return Buffer.from(await doc.save());
}

export async function prepareParts(origin:string,admin:APIRequestContext,archer:APIRequestContext,
 guardian:APIRequestContext,other:APIRequestContext){
 async function post<T>(client:APIRequestContext,path:string,data:object):Promise<T>{
  const response=await client.post('/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return response.json();
 }
 async function enroll(client:APIRequestContext,name:string){
  const account={email:id()+'@example.test',password:id()+'7sA!',name};
  const {token}=await post<{token:string}>(admin,'admin/invites',{name,email:account.email,roles:['participant']});
  const {user}=await post<{user:User}>(client,'invites/accept',{token,...account});
  return {...account,id:user.id};
 }
 const maya=await enroll(archer,'Maya Reed'),parent=await enroll(guardian,'Pat Reed'),avery=await enroll(other,neighbour);
 const {siteId,generation,user}=await snapshot(admin),club=id();
 await post(admin,'clubs',{id:club,commandId:id(),expectedVersion:0,expectedGeneration:generation,
  definition:{name:'Sage Archery',active:true},reason:'Club practice'});
 for(const [client,account,bow] of [[archer,maya,'Recurve'],[other,avery,'Compound']] as const){
  const {token}=await post<{token:string}>(client,'archer-profile',{siteId,generation,actor:account.id,action:'issue',kind:'CLUB',bow});
  const path='clubs/'+club+'/archer',join={siteId,generation,actor:user.id,token};
  const {code}=await post<{code:string}>(admin,path,{...join,confirm:false});
  await post(admin,path,{...join,confirm:true,code});
 }
 const create=async<T,>(collection:string,item:T)=>(await post<{item:T}>(admin,'admin/'+collection,{item})).item;
 const {people}=await snapshot(admin),linked=people.find(p=>p.guardianIds.includes(maya.id))!;
 const athlete=await create<Person>('people',{...linked,guardianIds:[maya.id,parent.id]});
 const keeper=await create<Person>('people',{id:id(),name:'Alex Park',bowTypes:[],fields:{},coachIds:[],guardianIds:[]});
 const preset=await create<Preset>('presets',{...defaultPreset,id:id(),name:'Indoor practice',ends:4,
  arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'double'});
 const event=await create<Event>('events',{id:id(),name:'Indoor practice',date:'2026-12-12',timezone:'America/Los_Angeles',
  status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'double',participantLive:false,
  spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const entry=(p:Person,n:number)=>create<Entry>('entries',{id:id(),eventId:event.id,archerId:p.id,name:p.name,
  archerNumber:String(n),bow:p.bowTypes[0],division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,
  laneId:null,status:'accepted',shootingOrder:false});
 const mine=await entry(athlete,85);
 await entry(people.find(p=>p.guardianIds.includes(avery.id))!,86);
 const original=await sharedPages();
 const binding={eventId:event.id,roundId:event.id,slot:'B' as const};
 const upload=await admin.post('/api/evidence',{headers:{Origin:origin},multipart:{...binding,kind:'scorecard',
  file:{name:'Indoor practice.pdf',mimeType:'application/pdf',buffer:original}}});
 expect(upload.status()).toBe(200);
 const {evidence:source}=await upload.json() as {evidence:Evidence&{_version:number}};
 expect(source).toMatchObject({pageCount:2,entryId:null});
 const parts=[2,1].map(page=>({originalId:source.id,originalHash:source.hash,originalVersion:source._version,page,
  rotation:0 as const,sourceWidth:864,sourceHeight:912,x:20,y:page===2?20:476,width,height}));
 const {card,capture}=await post<PaperCardReceipt>(admin,'paper-cards',{siteId,generation,...binding,commandId:id(),
  kind:'create',expectedRevision:0,cardId:id(),keeperId:keeper.id,entryId:mine.id,captureId:id(),status:'readable',parts
 } satisfies PaperCardCommand);
 expect(capture?.parts).toEqual(parts);
 return {maya,parent,other:avery,entry:mine,binding,card,source,original,parts};
}

// Inspect the actual organizer canvas or recipient image. Red marks the
// neighbouring archer, blue the first half and green the second half.
// Linux smooths dark text with bluish edges. They are greener than the bar.
export async function checkPreview(image:Locator,number:number){
 await expect(image).toBeVisible();
 const result=await image.evaluate(element=>{
  const img=element as HTMLImageElement|HTMLCanvasElement;
  const canvas=document.createElement('canvas');
  canvas.width=img instanceof HTMLCanvasElement?img.width:img.naturalWidth;
  canvas.height=img instanceof HTMLCanvasElement?img.height:img.naturalHeight;
  const ctx=canvas.getContext('2d')!;ctx.drawImage(img,0,0);
  const data=ctx.getImageData(0,0,canvas.width,canvas.height).data;
  let red=0,blue=0,green=0;
  for(let i=0;i<data.length;i+=4){
   if(data[i]>170&&data[i+1]<60&&data[i+2]<50)red++;
   if(data[i+2]>170&&data[i]<50&&data[i+1]<80)blue++;
   if(data[i+1]>115&&data[i]<40&&data[i+2]<120)green++;
  }
  return {width:canvas.width,height:canvas.height,red,blue,green};
 });
 expect(result).toEqual({width,height,red:0,blue:number===1?expect.any(Number):0,green:number===2?expect.any(Number):0});
 expect(number===1?result.blue:result.green).toBeGreaterThan(1000);
}

// The exported PDF must draw exactly one previously issued raster on each
// page. Compare its actual RGB rows, including the PNG predictor byte.
export async function verifyPdf(bytes:Buffer,crops:Buffer[],privateValues:string[]){
 const document=await PDFDocument.load(bytes,{updateMetadata:false});
 expect(document.getPageCount()).toBe(2);
 for(const forbidden of [title,author,neighbour,...privateValues]){
  expect(bytes.includes(Buffer.from(forbidden))).toBe(false);
  expect([document.getTitle(),document.getAuthor(),document.getSubject(),document.getKeywords()].join(' ')).not.toContain(forbidden);
 }
 for(const key of ['Names','Metadata','OpenAction'])expect(document.catalog.has(PDFName.of(key))).toBe(false);
 const streams=document.context.enumerateIndirectObjects().filter(([,value])=>value instanceof PDFRawStream);
 expect(streams).toHaveLength(4);
 for(const [index,page] of document.getPages().entries()){
  const images=page.node.Resources()!.lookup(PDFName.of('XObject'),PDFDict);
  expect(images.keys()).toHaveLength(1);
  const [key]=images.keys(),image=images.lookup(key);
  expect(image).toBeInstanceOf(PDFRawStream);
  if(!(image instanceof PDFRawStream))throw Error('Missing image.');
  const number=(name:string)=>image.dict.lookup(PDFName.of(name),PDFNumber).asNumber();
  expect([number('Width'),number('Height'),number('BitsPerComponent')]).toEqual([width,height,8]);
  expect(image.dict.get(PDFName.of('ColorSpace'))?.toString()).toBe('/DeviceRGB');
  expect(image.dict.get(PDFName.of('Filter'))?.toString()).toBe('/FlateDecode');
  const predictor=image.dict.lookup(PDFName.of('DecodeParms'),PDFDict);
  expect(predictor.lookup(PDFName.of('Predictor'),PDFNumber).asNumber()).toBe(15);
  const png=crops[index];
  await validateCardRaster(new Uint8Array(png),width,height);
  const rows=inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
  expect(inflateSync(image.getContents()).equals(rows)).toBe(true);
  const contents=page.node.Contents();
  if(contents instanceof PDFArray)expect(contents.size()).toBe(1);
  const content=contents instanceof PDFArray?contents.lookup(0):contents;
  if(!(content instanceof PDFRawStream))throw Error('Missing image instructions.');
  const drawing=content.dict.has(PDFName.of('Filter'))?inflateSync(content.getContents()):Buffer.from(content.getContents());
  const operators=drawing.toString().trim().split(/\s+/);
  expect(operators).toEqual(['q',expect.any(String),'0','0',expect.any(String),'0','0','cm',key.toString(),'Do','Q']);
  expect(Number(operators[1])).toBeCloseTo(page.getWidth());
  expect(Number(operators[4])).toBeCloseTo(page.getHeight());
 }
}
