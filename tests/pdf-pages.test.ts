import {deflateSync} from 'node:zlib';
import {PDFDocument} from 'pdf-lib';
import {describe,expect,it} from 'vitest';
import {PDF_UNPACKED_LIMIT,countPdfPages} from '../src/server/pdf-pages';

const ascii=(text:string)=>new TextEncoder().encode(text);
const join=(...parts:Uint8Array[])=>new Uint8Array(Buffer.concat(parts));
const file=(objects:string[])=>ascii(`%PDF-1.7\n${objects.map((body,index)=>`${index+1} 0 obj\n${body}\nendobj\n`).join('')}trailer\n<</Root 1 0 R/Size ${objects.length+1}>>\n%%EOF`);
async function document(pages:number,options?:{useObjectStreams:boolean}){
 const pdf=await PDFDocument.create();for(let index=0;index<pages;index++)pdf.addPage([200,200]);
 return new Uint8Array(await pdf.save(options));
}
describe('counting pages of an uploaded PDF',()=>{
 it('counts ordinary files, packed or not, and stops just past the limit',async()=>{
  expect(await countPdfPages(await document(1),200)).toBe(1);
  expect(await countPdfPages(await document(200),200)).toBe(200);
  expect(await countPdfPages(await document(200,{useObjectStreams:false}),200)).toBe(200);
  expect(await countPdfPages(await document(260),200)).toBe(201);
 });
 it('gives up on a small file whose shared page nodes describe an endless tree',async()=>{
  const depth=40,kids=(id:number)=>`<</Type/Pages/Count 1/Kids[${id} 0 R ${id} 0 R]>>`;
  const branches=Array.from({length:depth},(_,index)=>kids(index+3));
  expect(await countPdfPages(file(['<</Type/Catalog/Pages 2 0 R>>',...branches,'<</Type/Page/Parent 2 0 R>>']),200)).toBe(201);
  await expect(countPdfPages(file(['<</Type/Catalog/Pages 2 0 R>>',...branches,'<</Type/Pages/Count 0/Kids[]>>']),200)).rejects.toThrow('too many page nodes');
 });
 it('refuses streams that unpack past the limit together, then reads the next file normally',async()=>{
  const packed=deflateSync(new Uint8Array(PDF_UNPACKED_LIMIT/4+1).fill(32));
  const bomb=join(ascii('%PDF-1.7\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Count 0/Kids[]>>\nendobj\n'),
   ...Array.from({length:8},(_,index)=>join(ascii(`${index+3} 0 obj\n<</Type/ObjStm/N 1/First 10/Filter/FlateDecode/Length ${packed.length}>>\nstream\n`),packed,ascii('\nendstream\nendobj\n'))),
   ascii('trailer\n<</Root 1 0 R/Size 11>>\n%%EOF'));
  expect(bomb.length).toBeLessThan(200_000);
  const [refused,ordinary]=await Promise.allSettled([countPdfPages(bomb,200),countPdfPages(await document(3),200)]);
  expect(refused).toMatchObject({status:'rejected',reason:{message:'This PDF unpacks to too much data.'}});
  expect(ordinary).toEqual({status:'fulfilled',value:3});
 });
});
