import Papa from 'papaparse';
import type {Preset} from '../domain/types';
import {sortedImportError} from '../domain/sorted-import';
import {validateMarks} from '../domain/scoring';

export const sortedFileLimit=128*1024;
export type SortedRow={symbols:string[];total?:number;writtenTotal?:number};

export function sortedHeader(count:number){
 return ['End',...Array.from({length:count},(_,i)=>'Arrow '+(i+1))];
}

/** One end at a time. Multi-row sheets must identify the end explicitly.
 * Do not collapse blank CSV cells or mistake the last arrow for a total. */
export function sortedRow(text:string,preset:Preset,end:number):SortedRow{
 if(text.length>sortedFileLimit)throw Error('Choose a scorecard smaller than 128 KB.');
 const source=text.replace(/^\uFEFF/,'').replace(/[\r\n]+$/,'');
 const delimiter=source.includes('\t')?'\t':',';
 const parsed=Papa.parse<string[]>(source,{delimiter,skipEmptyLines:false});
 if(parsed.errors.length||!parsed.data.length)throw Error('Check the scorecard format.');
 const rows=parsed.data.map(row=>row.map(cell=>cell.trim()));
 const header=sortedHeader(preset.arrowsPerEnd),first=rows[0];
 const named=first[0]?.toLowerCase()==='end';
 let symbols:string[],writtenTotal:number|undefined;
 if(named){
  const hasTotal=first.length===header.length+1&&first.at(-1)?.toLowerCase()==='total';
  if(first.length!==header.length+Number(hasTotal)||header.some((name,i)=>first[i]?.toLowerCase()!==name.toLowerCase()))
   throw Error('Check the column names and arrow count.');
  const seen=new Set<number>();
  let found:string[]|undefined;
  for(const row of rows.slice(1)){
   const number=Number(row[0]);
   if(row.length!==first.length||!/^\d+$/.test(row[0])||!Number.isSafeInteger(number)||number<1||number>preset.ends)
    throw Error('Check the end numbers and columns.');
   if(seen.has(number))throw Error('End '+number+' appears twice.');
   seen.add(number);
   if(number===end)found=row;
  }
  if(!found)throw Error('This file has no scores for end '+end+'.');
  symbols=found.slice(1,header.length);
  const value=hasTotal?found.at(-1):undefined;
  if(value){
   if(!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value)))throw Error('Check the written total.');
   writtenTotal=Number(value);
  }
 }else{
  if(rows.length!==1)throw Error('Include an End column for a file with several ends.');
  symbols=first.length===1&&preset.arrowsPerEnd>1?first[0].split(/ +/):first;
 }
 if(symbols.some(s=>!s))throw Error('Use ? for an unreadable arrow.');
 const marks=symbols.map((symbol,i)=>({id:String(i+1),symbol}));
 const error=sortedImportError(marks,preset);
 if(error)throw Error(error);
 const checked=validateMarks(marks,preset);
 return {symbols,...(checked.complete?{total:checked.total}:{}),...(writtenTotal!==undefined?{writtenTotal}:{})};
}
