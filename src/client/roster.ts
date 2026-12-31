import Papa from 'papaparse';
import readXlsxFile from 'read-excel-file/universal';
import {Unzip,UnzipInflate,zipSync,strFromU8} from 'fflate';
import {Parser} from 'saxen';
import {unquoted} from './archive';
import {ROSTER_LIMITS,type RosterInputRow} from '../domain/roster';
export type RosterCell=string|{kind:'numeric';raw:string}|boolean|Date|null;
export interface RosterSheet {name:string;cells:RosterCell[][]}
export interface RosterWorkbook {sheets:RosterSheet[]}
export interface RosterMapping {externalId:string;name:string;bowTypes:string}
export function cellText(cell:RosterCell|undefined):string {
  if(cell==null)return '';
  if(typeof cell==='string')return cell;
  if(cell instanceof Date)return cell.toISOString();
  if(typeof cell==='object')return cell.raw;
  return String(cell);
}
function columnNumber(value:string){let n=0;for(const c of value)n=n*26+c.charCodeAt(0)-64;return n;}
function boundedUnzip(bytes:Uint8Array):Record<string,Uint8Array> {
  const files:Record<string,Uint8Array>=Object.create(null),names=new Set<string>();let total=0,started=0,completed=0;
  const unzip=new Unzip(file=>{
    if(names.has(file.name)||names.size>=2000||file.name.length>300||file.name.includes('\\')||file.name.startsWith('/')||file.name.split('/').includes('..'))throw Error('The workbook contains invalid or duplicate ZIP entries.');
    names.add(file.name);
    if(!/\.(xml|rels)$/.test(file.name))return;
    started++;let length=0;const chunks:Uint8Array[]=[];
    file.ondata=(error,chunk,final)=>{
      if(error)throw error;
      total+=chunk.length;length+=chunk.length;
      if(total>ROSTER_LIMITS.expandedBytes)throw Error('The expanded workbook exceeds 20 MB.');
      chunks.push(chunk);
      if(final){const value=new Uint8Array(length);let offset=0;for(const part of chunks){value.set(part,offset);offset+=part.length;}files[file.name]=value;completed++;}
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  // Small compressed-input chunks bound each synchronous inflater output callback.
  for(let offset=0;offset<bytes.length;offset+=256)unzip.push(bytes.subarray(offset,offset+256),offset+256>=bytes.length);
  if(started!==completed)throw Error('The workbook contains an incomplete ZIP entry.');
  return files;
}
function inspectXlsx(bytes:Uint8Array){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let end=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(view.getUint32(i,true)===0x06054b50){end=i;break;}
  if(end<0)throw Error('The XLSX ZIP directory is missing or invalid.');
  const count=view.getUint16(end+10,true),offset=view.getUint32(end+16,true);
  if(view.getUint16(end+4,true)||view.getUint16(end+6,true)||count>2000||count===65535||offset===0xffffffff||view.getUint16(end+8,true)!==count||(end>=20&&view.getUint32(end-20,true)===0x07064b50))throw Error('Split, ZIP64 or oversized workbooks are not supported.');
  let position=offset,total=0;
  for(let i=0;i<count;i++){
    if(position+46>bytes.length||view.getUint32(position,true)!==0x02014b50)throw Error('The XLSX ZIP directory is invalid.');
    if(view.getUint16(position+8,true)&1)throw Error('Password-protected workbooks are not supported.');
    total+=view.getUint32(position+24,true);
    if(total>ROSTER_LIMITS.expandedBytes)throw Error('The expanded workbook exceeds 20 MB.');
    position+=46+view.getUint16(position+28,true)+view.getUint16(position+30,true)+view.getUint16(position+32,true);
  }
  const files=boundedUnzip(bytes);
  let expanded=0,worksheetCount=0,sheetDeclarations=0;
  for(const value of Object.values(files)){
    expanded+=value.length;if(expanded>ROSTER_LIMITS.expandedBytes)throw Error('The expanded workbook exceeds 20 MB.');
    const xml=strFromU8(value);
    if(/<!DOCTYPE|<!ENTITY/i.test(xml))throw Error('XML document types and entities are not supported.');
    // Relationships may point to any XML path. Preflight every extracted document
    // with the same local-name semantics as the workbook reader, before expansion.
    let rowTags=0;const parser=new Parser();
    const invalid=()=>{throw Error('The workbook contains invalid XML.');};
    parser.on('error',invalid);parser.on('warn',invalid);
    parser.on('attention',()=>{throw Error('XML document types and entities are not supported.');});
    parser.on('openTag',(name,getAttrs,decode)=>{
      const tag=name.split(':').at(-1)!;
      if(tag==='worksheet'&&++worksheetCount>ROSTER_LIMITS.sheets||tag==='sheet'&&++sheetDeclarations>ROSTER_LIMITS.sheets)throw Error('Use a workbook with at most 20 worksheets.');
      if(tag==='f')throw Error('Formula cells are not imported. Copy and paste values into a clean workbook first.');
      if(tag!=='row'&&tag!=='c')return;
      if(tag==='row'&&++rowTags>ROSTER_LIMITS.rows+1)throw Error('A worksheet exceeds 1,000 data rows.');
      const refs=Object.entries(getAttrs()).filter(([key])=>key.split(':').at(-1)==='r');
      if(refs.length!==1)throw Error('A worksheet has a missing or ambiguous row or cell reference.');
      const reference=decode(refs[0][1]);
      const parts=tag==='row'?/^(\d+)$/.exec(reference):/^([A-Z]+)(\d+)$/.exec(reference);
      if(!parts)throw Error('A worksheet has an unsupported row or cell reference.');
      const row=Number(parts.at(-1));
      if(!Number.isSafeInteger(row)||row<1||row>ROSTER_LIMITS.rows+1)throw Error('A worksheet exceeds 1,000 data rows.');
      if(tag==='c'&&columnNumber(parts[1])>ROSTER_LIMITS.columns)throw Error('A worksheet exceeds 50 columns.');
    });
    parser.parse(xml);
  }
  return zipSync(files,{level:0});
}
/** An archer list exported from here has quotes added to names that look like formulas. */
function ownNames(cells:RosterCell[][]):RosterCell[][]{
  if(!['Archer','Member ID','Archer ID'].every(column=>cells[0]?.includes(column)))return cells;
  return cells.map(row=>row.map(cell=>typeof cell==='string'?unquoted(cell):cell));
}
function boundedSheets(sheets:RosterSheet[]):RosterWorkbook {
  if(!sheets.length||sheets.length>ROSTER_LIMITS.sheets)throw Error('Use between 1 and 20 worksheets.');
  for(const sheet of sheets){
    if(sheet.cells.length>ROSTER_LIMITS.rows+1)throw Error('Import at most 1,000 data rows per worksheet.');
    if(sheet.cells.some(row=>row.length>ROSTER_LIMITS.columns))throw Error('Import at most 50 columns.');
    if(sheet.cells.some(row=>row.some(cell=>cellText(cell).length>ROSTER_LIMITS.cellChars)))throw Error('A cell exceeds 1,000 characters.');
  }
  return {sheets};
}
export async function parseRosterFile(name:string,bytes:Uint8Array):Promise<RosterWorkbook> {
  if(!bytes.length||bytes.length>ROSTER_LIMITS.fileBytes)throw Error('Choose a nonempty CSV or XLSX file smaller than 5 MB.');
  if(/\.xlsx$/i.test(name)){
    const safeWorkbook=inspectXlsx(bytes);
    const sheets=await readXlsxFile<{kind:'numeric';raw:string}>(safeWorkbook,{trim:false,parseNumber:raw=>({kind:'numeric',raw})});
    return boundedSheets(sheets.map(sheet=>({name:sheet.sheet,cells:ownNames(sheet.data as unknown as RosterCell[][])})));
  }
  if(!/\.csv$/i.test(name))throw Error('Choose a CSV or XLSX file.');
  let content:string;try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw Error('Save the CSV with UTF-8 encoding before importing.');}
  const parsed=Papa.parse<string[]>(content,{delimiter:',',dynamicTyping:false,skipEmptyLines:false,preview:ROSTER_LIMITS.rows+2});
  if(parsed.errors.length)throw Error(`CSV could not be read: ${parsed.errors[0].message}`);
  if(parsed.meta.truncated)throw Error('Import at most 1,000 data rows per worksheet.');
  if(/\r?\n$/.test(content)&&parsed.data.at(-1)?.every(value=>value===''))parsed.data.pop();
  return boundedSheets([{name:'CSV',cells:ownNames(parsed.data)}]);
}
export function rosterHeaders(sheet:RosterSheet):string[]{
  const cells=sheet.cells[0]??[],headers=cells.map(cell=>cellText(cell).trim());
  if(!headers.length||cells.some(cell=>typeof cell!=='string')||headers.some(h=>!h||h.length>100)||new Set(headers).size!==headers.length)throw Error('The first row must contain unique, nonempty text column names (at most 100 characters).');
  return headers;
}
export function suggestRosterMapping(headers:string[]):RosterMapping {
  const find=(pattern:RegExp)=>headers.find(h=>pattern.test(h))??'';
  return {externalId:find(/^(external.?id|student.?id|member.?id|id)$/i),name:find(/^(full.?name|name|student)$/i),bowTypes:find(/bow/i)};
}
export function mapRosterRows(sheet:RosterSheet,mapping:RosterMapping):RosterInputRow[]{
  const headers=rosterHeaders(sheet),idColumn=headers.indexOf(mapping.externalId),nameColumn=headers.indexOf(mapping.name),bowColumn=headers.indexOf(mapping.bowTypes);
  if(idColumn<0||nameColumn<0)throw Error('Map a stable ID column and a name column.');
  if(idColumn===nameColumn)throw Error('ID and name must use different columns.');
  return sheet.cells.slice(1).map((cells,index)=>{
    const identifier=cells[idColumn],issues:string[]=[];
    if(identifier!=null&&typeof identifier!=='string')issues.push('ID is a numeric, date or boolean cell. Its original leading zeros are unknown; change it to explicit text in the source file and reload.');
    const row:RosterInputRow={row:index+2,externalId:cellText(identifier),name:cellText(cells[nameColumn]),fields:Object.fromEntries(headers.map((header,i)=>[header,cellText(cells[i])])),issues};
    if(bowColumn>=0)row.bowTypes=cellText(cells[bowColumn]).split(/[,;]+/).map(v=>v.trim()).filter(Boolean);
    if(cells.length>headers.length&&cells.slice(headers.length).some(v=>cellText(v)))issues.push('This row contains values beyond the header columns.');
    return row;
  });
}
