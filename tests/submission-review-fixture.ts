import {eventReviewFixture} from './event-review-fixture';
import {get,hash,now,site,type Env} from '../src/server/db';
import {receive} from '../src/server/operations';
import {decideSubmission,readSubmissions} from '../src/server/submission-review';
import type {ReviewedHead,SubmissionInput} from '../src/domain/submission-review';
import {encodeCardRaster} from '../src/domain/card-raster';
import {scoreRecordKey,type Entry,type Evidence,type LaneVisit,type Event,type Grant,type Round,type ScoreEnd,type ScoreOperation,type User} from '../src/domain/types';

/** One single-record round of three arrows. The scorer's access can end while
 * their phone is offline, exactly as the server sees it on reconnect. */
export async function submissionFixture(policy:'single'|'double'='single',portable=false){
 const f=await eventReviewFixture(),{seed,db}=f,files=new Map<string,Uint8Array>(),generation=portable?2:1;
 const env:Env={...f.env,EVIDENCE:{
  get:async(key:string)=>{const bytes=files.get(key);return bytes?{size:bytes.length,arrayBuffer:async()=>bytes.slice().buffer}:null;},
  put:async(key:string,bytes:Uint8Array)=>{files.set(key,bytes.slice());},delete:async(key:string)=>{files.delete(key);},
 } as unknown as R2Bucket};
 // An export has to describe a whole site, without the review fixture's shortcuts.
 if(portable){
  f.sql.exec('UPDATE site SET generation=2,initialized=1');
  await seed([{collection:'events',id:'north',before:null,body:{...f.event,recordPolicy:policy}},{collection:'presets',id:'rules@1',before:null,body:f.preset},{collection:'entries',id:'entry',before:null,body:f.entry},
   ...[f.manager,f.other].map(user=>({collection:'identities',id:user.id,before:null,body:{...user}})),
   ...['person','person-2'].map(id=>({collection:'people',id,before:null,body:{id,name:'Synthetic '+id,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]}}))]);
 }
 const event=(await get<Event>(db,generation,'events','north'))!,entry=(await get<Entry>(db,generation,'entries','entry'))!;
 await seed([{collection:'events',id:'north',before:event,body:{...event.body,status:'active'}},
  {collection:'presets',id:'late@1',before:null,body:{...f.preset,id:'late',ends:4,arrowsPerEnd:3,recordPolicy:policy}},
  {collection:'rounds',id:'late',before:null,body:{...f.round,id:'late',ordinal:2,name:'Late round',presetId:'late',policyDeclarations:[{...f.round.policyDeclarations[0],id:'late-initial',policy}]}},
  {collection:'entries',id:'second',before:null,body:{...f.entry,id:'second',archerId:'person-2',name:'Second Archer',archerNumber:'2'} satisfies Entry},
  {collection:'entries',id:'entry',before:entry,body:{...entry.body,groupId:'group'}},
  {collection:'groups',id:'group',before:null,body:{id:'group',eventId:'north',name:'Target 4',laneId:null,entryIds:['entry','second']}}]);
 const state=await site(db);
 const grant:Grant={id:'late-grant',userId:f.other.id,keeperId:f.other.id,keeperName:f.other.name,mode:'digital',eventId:'north',roundId:'late',policyDeclarationId:'late-initial',entryIds:['entry','second'],slot:'A',actions:['score'],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false};
 await seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
 async function edit<T extends object>(collection:string,id:string,change:(body:T)=>T){const before=await get<T>(db,generation,collection,id);await seed([{collection,id,before,body:change(structuredClone(before!.body))}]);}
 const op=(symbols:string[],after?:ScoreOperation|{id:string;baseRevision:number}|null,patch:Partial<ScoreOperation>={}):ScoreOperation=>({
  id:crypto.randomUUID(),siteId:state.site_id,generation,deviceId:'phone',grantId:grant.id,eventId:'north',roundId:'late',policyDeclarationId:'late-initial',entryId:'entry',keeperId:f.other.id,slot:'A',end:1,
  baseRevision:after?after.baseRevision+1:0,predecessorId:after?.id??null,marks:symbols.map((symbol,index)=>({id:'mark-'+index,symbol})),orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:'2026-12-20T10:00:00.000Z',...patch});
 const revoke=(revoked=true)=>edit<Grant>('grants',grant.id,body=>({...body,revoked}));
 const score=(value:Parameters<typeof scoreRecordKey>[0])=>get<ScoreEnd>(db,generation,'scores',scoreRecordKey(value));
 const send=async(...ops:ScoreOperation[])=>{const receipts=[];for(const value of ops)receipts.push(await receive(env,f.other,value));return receipts;};
 const list=(user:User=f.manager,query:unknown={})=>readSubmissions(env,user,'north',query);
 const command=(input:SubmissionInput)=>({commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:generation,kind:'submission',input});
 const decide=(value:ReturnType<typeof command>,user:User=f.manager)=>decideSubmission(env,user,'north',value);
 const choose=(submissionId:string,outcome:'accepted'|'dismissed',current:ReviewedHead[]=[],reason='Checked with the scorer.')=>command({submissionId,outcome,current,reason});
 const heads=(rows:{scoreId:string;revision:number;version:number}[]):ReviewedHead[]=>rows.map(({scoreId,revision,version})=>({scoreId,revision,version}));
 const round=async()=>(await get<Round>(db,generation,'rounds','late'))!.body;
 /** Two setups for the late round. Ends 1–2 are shot at 18 m and the rest at 50 m. */
 const setups=async()=>{
  const place=(id:string,firstEnd:number,lastEnd:number|null,distance:number,groupId:string|null):LaneVisit=>({...f.visit,id,roundId:'late',groupId,firstEnd,lastEnd,distance});
  await seed([place('near',1,2,18,'group'),place('far',3,null,50,null)].map(body=>({collection:'laneVisits',id:body.id,before:null,body})));
 };
 /** The other record of this archer, kept on a card and entered by `userId`. */
 const paper=async(userId=f.other.id,patch:Partial<Grant>={})=>{
  const bytes=encodeCardRaster(new Uint8ClampedArray([5,60,90,255]),1,1);
  const card:Evidence&{objectKey:string}={id:'card',objectKey:'test/card',kind:'scorecard',name:'Card.png',mimeType:'image/png',hash:await hash(bytes.buffer as ArrayBuffer),bytes:bytes.length,eventId:'north',roundId:'late',entryId:'entry',slot:'B',
   pageCount:1,pages:[{page:1,status:'bound',entryId:'entry'}],createdAt:now(),actorId:f.owner.id,hold:false,keep:true,expiresAt:null,jobStatus:'complete'};
  files.set('test/card',bytes);
  const task:Grant={...grant,id:'paper',userId,keeperId:'paper-keeper',keeperName:'Card keeper',slot:'B',mode:'paper',entryIds:['entry'],...patch};
  await seed([{collection:'evidence',id:card.id,before:null,body:card},{collection:'grants',id:task.id,before:null,body:task}]);
  return {task,source:{grantId:task.id,keeperId:task.keeperId,slot:'B',source:'paper',evidenceId:card.id,evidencePage:1,orderKnown:false} satisfies Partial<ScoreOperation>};
 };
 return {...f,setups,paper,env,files,grant,edit,op,revoke,score,send,list,command,decide,choose,heads,round};
}
