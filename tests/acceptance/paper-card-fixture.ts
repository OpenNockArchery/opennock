import {expect,request,type APIRequestContext,type Page,type TestInfo} from '@playwright/test';
import {PDFDocument,rgb,StandardFonts} from 'pdf-lib';
import {workspace} from './progress-fixture';
import {defaultPreset} from '../../src/domain/seed';
import {assignmentAt} from '../../src/domain/assignments';
import {entryResult} from '../../src/domain/scoring';
import type {Entry,Event,Grant,Person,Preset,ScoreOperation,User} from '../../src/domain/types';

export const digitalMarks=[['10','9','8'],['9','8','8'],['10','10','9']];
export const originalMarks=[['9','8','10'],['8','8','9'],['10','9','10']];
export const transcribed=[originalMarks[0],['8','8','8'],originalMarks[2]];
export const writtenTotals=[27,25,29];

// A local PDF with a real grid, an independent running total and no account
// identifiers. All ends belong to the same keeper and the same original page.
async function scorecard(totals:number[]){
 const running=totals.map((_,index)=>totals.slice(0,index+1).reduce((a,b)=>a+b,0));
 const pdf=await PDFDocument.create(),sheet=pdf.addPage([456,300]);
 const regular=await pdf.embedFont(StandardFonts.Helvetica),bold=await pdf.embedFont(StandardFonts.HelveticaBold);
 const ink=rgb(.08,.16,.26),line=rgb(.62,.69,.75),shade=rgb(.92,.95,.97);
 function text(value:string,x:number,y:number,size=14,strong=false,center=false){
  const font=strong?bold:regular;
  sheet.drawText(value,{font,size,y,x:center?x-font.widthOfTextAtSize(value,size)/2:x,color:ink});
 }
 text('Winter indoor practice',18,264,24,true);
 text('12 Dec 2026',345,268);
 text('Maya Reed',18,234,17,true);
 text('No. 85    /    Recurve    /    18 m',201,235,15);
 const columns=[18,76,137,198,259,344,438],labels=['End','1','2','3','Total','Running'];
 sheet.drawRectangle({x:18,y:181,width:420,height:32,color:shade});
 for(const x of columns)sheet.drawLine({start:{x,y:58},end:{x,y:213},color:line,thickness:1});
 for(const y of [58,99,140,181,213])sheet.drawLine({start:{x:18,y},end:{x:438,y},color:line,thickness:1});
 const center=(i:number)=>(columns[i]+columns[i+1])/2;
 labels.forEach((value,i)=>text(value,center(i),191,14,true,true));
 originalMarks.forEach((marks,i)=>{
  [String(i+1),...marks,String(totals[i]),String(running[i])].forEach((value,j)=>text(value,center(j),153-i*41,19,j>3,true));
 });
 text('Recorded by Alex Park',18,25,14);
 text('9 arrows',281,25,14);text(running.at(-1)+' / 90',368,25,19,true);
 return Buffer.from(await pdf.save());
}

export async function paperCardFixture(page:Page,baseURL:string|undefined,info:TestInfo,scenario:'arrow'|'arithmetic'|'wrong-archer'='arrow'){
 const arithmetic=scenario==='arithmetic',totals=arithmetic?[28,25,29]:writtenTotals;
 const tools=await workspace(page,baseURL,info),{boot,uuid,send,create,snapshot}=tools;
 const headers={Origin:baseURL!};
 const digital=await request.newContext({baseURL,extraHTTPHeaders:headers});
 const paper=await request.newContext({baseURL,extraHTTPHeaders:headers});
 try{
  async function enroll(client:APIRequestContext,name:string){
   const email=uuid()+'@scoring.test';
   const {token}=await send<{token:string}>('/admin/invites',{name,email,roles:['scorer']});
   const accepted=await client.post('/api/invites/accept',{data:{email,name,password:uuid()+'65G!',token}});
   expect(accepted.status()).toBe(200);
   return (await accepted.json() as {user:User}).user;
  }
  const scorer=await enroll(digital,'Jamie King'),scribe=await enroll(paper,'Taylor Ward');
  const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor practice',ends:3,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'double'});
  const event=await create<Event>('events',{id:uuid(),name:'Winter indoor practice',date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
   recordPolicy:'double',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  // Keep the printed card unchanged when simulating a filing mistake.
  const misfiled=scenario==='wrong-archer',bow=misfiled?'Compound':'Recurve';
  const archer=await create<Person>('people',{id:uuid(),name:misfiled?'Avery Cole':'Maya Reed',bowTypes:[bow],fields:{},coachIds:[],guardianIds:[]});
  const keeper=await create<Person>('people',{id:uuid(),name:'Alex Park',bowTypes:[],fields:{},coachIds:[],guardianIds:[]});
  const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:archer.id,name:archer.name,archerNumber:misfiled?'84':'85',bow,division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false});
  const context={eventId:event.id,roundId:event.id};
  const assignment={...context,entryIds:[entry.id],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false};
  const grantA=await create<Grant>('grants',{...assignment,id:uuid(),userId:scorer.id,keeperId:scorer.id,keeperName:scorer.name,slot:'A',mode:'digital',actions:['score','correct']});
  const grantB=await create<Grant>('grants',{...assignment,id:uuid(),userId:scribe.id,keeperId:keeper.id,keeperName:keeper.name,slot:'B',mode:'paper',actions:['score','correct']});
  // The archer printed on the card already has an independent digital record.
  let correct:Entry|undefined;
  if(misfiled){
   const person=await create<Person>('people',{id:uuid(),name:'Maya Reed',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
   correct=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:'85',bow:'Recurve',
    division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false});
  }
  const state=await snapshot();
  const scores=async()=>(await snapshot()).scores.filter(row=>row.entryId===entry.id);
  async function submit(client:APIRequestContext,grant:Grant,ends:string[][],evidenceId?:string){
   const deviceId=uuid();
   const operations:ScoreOperation[]=ends.map((arrows,i)=>{
    const scope={...context,entryId:grant.entryIds[0],end:i+1},visit=assignmentAt(state,scope);
    if(visit.status!=='resolved')throw Error('Missing scoring assignment.');
    return {...scope,id:uuid(),deviceId,siteId:boot.siteId,generation:boot.generation,grantId:grant.id,
     policyDeclarationId:grant.policyDeclarationId,keeperId:grant.keeperId,slot:grant.slot,baseRevision:0,predecessorId:null,
     laneVisitId:visit.visit.id,marks:arrows.map(symbol=>({id:uuid(),symbol})),orderKnown:false,outOfOrder:false,
     kind:'marks',source:grant.mode!,clientAt:new Date().toISOString(),
     ...(evidenceId?{writtenTotal:totals[i],evidenceId,evidencePage:1}:arithmetic&&i===0?{writtenTotal:28}:{})};
   });
   const response=await client.post('/api/operations',{data:{operations}});
   expect(response.status()).toBe(200);
   expect((await response.json()).receipts.map((r:{status:string})=>r.status)).toEqual(['received','received','received']);
  }
  // Finish the digital round before a paper image or transcription exists.
  await submit(digital,grantA,digitalMarks);
  if(correct){
   const other=await request.newContext({baseURL,extraHTTPHeaders:headers});
   try{
    const user=await enroll(other,'Robin Hill');
    const grant=await create<Grant>('grants',{...assignment,id:uuid(),entryIds:[correct.id],userId:user.id,keeperId:user.id,
     keeperName:user.name,slot:'A',mode:'digital',actions:['score']});
    await submit(other,grant,digitalMarks);
   }finally{await other.dispose();}
  }
  const first=await scores();
  expect(first).toHaveLength(3);
  expect(first.every(row=>row.slot==='A'&&row.source==='digital'&&!!row.receivedAt)).toBe(true);
  expect(entryResult(entry,first,preset,'double')).toMatchObject({total:81,receivedEnds:3,completeEnds:arithmetic?2:3,status:arithmetic?'invalid':'awaiting'});
  const bytes=await scorecard(totals);
  const upload=await page.request.post('/api/evidence',{headers,multipart:{file:{name:'winter-indoor.pdf',mimeType:'application/pdf',buffer:bytes},...context,entryId:entry.id,slot:'B',kind:'scorecard'}});
  expect(upload.status()).toBe(200);
  const {evidence}=await upload.json() as {evidence:{id:string;_version:number}};
  const {evidence:source}=await send<{evidence:{_version:number}}>('/evidence/'+evidence.id,{
   _version:evidence._version,entryId:entry.id,slot:'B',pages:[{page:1,status:'bound',entryId:entry.id}],hold:false,keep:true
  });
  await submit(paper,grantB,arithmetic||misfiled?originalMarks:transcribed,evidence.id);
  expect((await digital.get('/api/evidence/'+evidence.id+'/file')).status()).toBe(404);
  return {...tools,event,entry,correct,preset,keeper,scorer,scribe,scores,first,bytes,evidenceId:evidence.id,evidenceVersion:source._version};
 }finally{await digital.dispose();await paper.dispose();}
}
