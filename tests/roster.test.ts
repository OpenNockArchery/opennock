import {describe,it,expect} from 'vitest';
import {strToU8,strFromU8,zipSync,unzipSync} from 'fflate';
import {csv} from '../src/client/archive';
import {parseRosterFile,mapRosterRows,rosterHeaders,suggestRosterMapping} from '../src/client/roster';
import {validateRosterRows,rosterPerson,ROSTER_LIMITS} from '../src/domain/roster';
import {rosterWorkbook} from './roster-fixture';
describe('roster parsing and review',()=>{
  it('reads back exactly the names in an exported archer list, and leaves other files alone',async()=>{
    const names=["O'Brien",'Smith; Jones','Smith;=1+1','+1 555',"'=x",'Tab\t-1','Anne-Marie'];
    const body=csv(['Archer','Member ID','Archer ID'],names.map((name,i)=>[name,'00'+i,'id-'+i]));
    const read=async(text:string)=>(await parseRosterFile('archers.csv',strToU8(text))).sheets[0].cells.slice(1).map(row=>row[0]);
    expect(body).toContain("Smith;'=1+1");
    expect(await read(body)).toEqual(names);
    const workbook=rosterWorkbook([{name:'Archers',rows:[['Archer','Member ID','Archer ID'],["Smith;'=1+1",'001','id-1']]}]);
    expect((await parseRosterFile('archers.xlsx',workbook)).sheets[0].cells[1][0]).toBe('Smith;=1+1');
    expect(await read("Name,ID\n'=x,1\n")).toEqual(["'=x"]);
  });
  it('preserves CSV text IDs and literal formula-like text without evaluating it',async()=>{
    const book=await parseRosterFile('members.csv',strToU8('Member ID,Name\n00007,=1+1\n00008,Jordan\n'));
    const rows=mapRosterRows(book.sheets[0],suggestRosterMapping(rosterHeaders(book.sheets[0])));
    expect(rows.map(row=>[row.externalId,row.name])).toEqual([['00007','=1+1'],['00008','Jordan']]);
    expect(validateRosterRows(rows).decisions.every(row=>row.action!=='rejected')).toBe(true);
  });
  it('retains worksheet choice, text zeros and raw numeric identifiers without guessing formatting',async()=>{
    const bytes=rosterWorkbook([{name:'Instructions',rows:[['Read me'],['Choose Members']]},{name:'Members',rows:[['Member ID','Name'],['00007','Alex'],[7,'Numeric ID'],[{numeric:'9007199254740993'},'Large numeric ID']]}]);
    const book=await parseRosterFile('members.xlsx',bytes);
    expect(book.sheets.map(sheet=>sheet.name)).toEqual(['Instructions','Members']);
    const sheet=book.sheets[1],rows=mapRosterRows(sheet,suggestRosterMapping(rosterHeaders(sheet)));
    expect(rows.map(row=>row.externalId)).toEqual(['00007','7','9007199254740993']);
    const review=validateRosterRows(rows);
    expect(review.decisions.map(row=>row.action)).toEqual(['created','rejected','rejected']);
    expect(review.decisions[1].reasons.join(' ')).toContain('may be missing zeros');
  });
  it('shows blank, duplicate and invalid rows rather than silently filtering them',async()=>{
    const book=await parseRosterFile('members.csv',strToU8('ID,Name\n0001,One\n,\n0001,Duplicate\n0002,\n0003,Three\n'));
    const rows=mapRosterRows(book.sheets[0],{externalId:'ID',name:'Name',bowTypes:''});
    expect(rows.map(row=>row.row)).toEqual([2,3,4,5,6]);
    expect(validateRosterRows(rows).decisions.map(row=>row.action)).toEqual(['rejected','rejected','rejected','rejected','created']);
  });
  it('rejects duplicate header names, oversized inputs and workbook formulas',async()=>{
    const book=await parseRosterFile('members.csv',strToU8('ID,ID\n1,Alex'));
    expect(()=>rosterHeaders(book.sheets[0])).toThrow(/different text name/);
    await expect(parseRosterFile('large.csv',new Uint8Array(ROSTER_LIMITS.fileBytes+1))).rejects.toThrow(/5 MB/);
    await expect(parseRosterFile('formula.xlsx',rosterWorkbook([{name:'Members',rows:[['ID','Name'],[{formula:'1+1',cached:'2'},'Alex']]}]))).rejects.toThrow(/has formulas/);
  });
  it('caps actual expanded bytes even when the ZIP directory lies about them',async()=>{
    const bytes=zipSync({'xl/worksheets/sheet1.xml':strToU8('a'.repeat(ROSTER_LIMITS.expandedBytes+1))});
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    for(let i=0;i<bytes.length-46;i++)if(view.getUint32(i,true)===0x02014b50){view.setUint32(i+24,1,true);break;}
    await expect(parseRosterFile('lying.xlsx',bytes)).rejects.toThrow(/expanded workbook exceeds 20 MB/);
  });
  it('rejects rows beyond the CSV preview even when its last preview row is blank',async()=>{
    const csv='ID,Name\n'+Array.from({length:1000},(_,i)=>`${i},Archer ${i}\n`).join('')+'\nlate,Late member\n';
    await expect(parseRosterFile('truncated.csv',strToU8(csv))).rejects.toThrow(/1,000 data rows/);
  });
  it('preflights relationship targets and XML attributes before the workbook reader expands rows',async()=>{
    const baseline=rosterWorkbook([{name:'Members',rows:[['ID','Name'],['0007','Archer']]}]);
    const variants=[
      '<row r="1000000000"><c r="A1000000000"/></row>',
      '<p-x:row xmlns:p-x="urn:test" r="1000000000"><p-x:c r="A1000000000"/></p-x:row>',
      '<row data-r="1" r="1000000000"><c r="A1000000000"/></row>',
      '<row custom="a > b" r="1000000000"><c r="A1000000000"/></row>',
      '<row r="1"><c r="AY1"/></row>',
      '<row r="1"><c r="A1"><p-x:f xmlns:p-x="urn:test">1+1</p-x:f></c></row>',
    ];
    for(const content of variants){
      const files=unzipSync(baseline);
      files['xl/_rels/workbook.xml.rels']=strToU8(strFromU8(files['xl/_rels/workbook.xml.rels']).replace('worksheets/sheet1.xml','custom.xml'));
      files['xl/custom.xml']=strToU8(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${content}</sheetData></worksheet>`);
      delete files['xl/worksheets/sheet1.xml'];
      await expect(parseRosterFile('crafted.xlsx',zipSync(files))).rejects.toThrow(/1,000 data rows|50 columns|has formulas/);
    }
    const tooMany=rosterWorkbook(Array.from({length:21},(_,i)=>({name:'Sheet '+i,rows:[['ID','Name']]})));
    await expect(parseRosterFile('sheets.xlsx',tooMany)).rejects.toThrow(/20 worksheets/);
  });
  it('preserves canonical identity, relationships and unrelated profile fields',()=>{
    const before={id:'canonical-person',name:'Before',externalId:'0007',source:'club',bowTypes:['Barebow'],fields:{medical:'private existing field',Grade:'4'},coachIds:['coach'],guardianIds:['guardian']};
    const next=rosterPerson({row:2,externalId:'0007',name:'Updated',fields:{Grade:'5'}},'club',before.id,before);
    expect(next).toEqual({...before,name:'Updated',fields:{medical:'private existing field',Grade:'5'}});
    expect(before.name).toBe('Before');
  });
});
