import type {AudienceResultRow,AudienceResults} from '../domain/audiences';
import type {HoldNotice} from '../domain/event-hold';
import type {Rotation,RotationPage} from './audience-rotation';

export const divisionOf=(row:AudienceResultRow)=>row.divisionPath.length?row.divisionKey:null;
export const divisionName=(row:AudienceResultRow)=>row.divisionPath.join(' › ')||'Awaiting division';
export const rotationRows=(rows:AudienceResultRow[])=>rows.map(row=>({key:row.key,divisionKey:divisionOf(row)}));

// The layout needs room for heading, table header, controls and QR. The
// organizer's setting is the upper bound. Narrow phones stack the panels.
// A paused, postponed or cancelled notice takes its own lines from the page.
export function venueCapacity(width:number,height:number,hold?:HoldNotice){
 if(width<=800)return 6;
 const em=Math.max(14,Math.min(width*.0162,height*.0268,35));
 const lines=hold?.note?hold.note.split('\n').reduce((sum,line)=>sum+Math.max(1,Math.ceil(line.length*em*.56/(width*.9))),0):0;
 const notice=hold?3.3+lines*1.3:0;
 return Math.max(1,Math.floor((height/em-18-notice)/3));
}

/** If the viewport shrinks, split remaining pages in place. Never discard an
 * unseen entry, restart a cycle or bring a newly arrived entry forward. */
export function fitRotation(rotation:Rotation,size:number):Rotation {
 const limit=Math.max(1,size);
 if(rotation.pages.every(page=>page.rowKeys.length<=limit))return rotation;
 const pages:RotationPage[]=[];
 let index=0;
 for(const [i,page] of rotation.pages.entries()){
  if(i===rotation.index)index=pages.length;
  if(page.rowKeys.length<=limit){pages.push(page);continue;}
  for(let j=0;j<page.rowKeys.length;j+=limit)pages.push({...page,key:page.key+'-'+j,rowKeys:page.rowKeys.slice(j,j+limit)});
 }
 return {...rotation,pages,index};
}

export function pageDetails(pages:RotationPage[],index:number){
 const current=pages[index];
 if(!current)return null;
 const group=pages.filter(page=>page.divisionKey===current.divisionKey);
 const divisions=[...new Set(pages.map(p=>p.divisionKey))];
 const position=group.indexOf(current),offset=group.slice(0,position).reduce((n,p)=>n+p.rowKeys.length,0);
 const count=group.reduce((n,p)=>n+p.rowKeys.length,0);
 return {division:divisions.indexOf(current.divisionKey)+1,divisions:divisions.length,page:position+1,pages:group.length,
  range:current.rowKeys.length?`${offset+1}–${offset+current.rowKeys.length}`:'',count};
}

export function leaders(rows:AudienceResultRow[]){
 const ranked=rows.filter(row=>row.rank!==null&&row.total!==null);
 const first=ranked.filter(row=>row.rank===1);
 const next=ranked.find(row=>row.rank===2);
 return {first,next:next??null,lead:first.length>1?0:next?.gap??null};
}

export type LeadChange={key:string;behind:number;ahead:number;end:number;total:number};
type Prior=Pick<AudienceResultRow,'rank'|'total'|'gap'|'lastRecordedEnd'|'tied'|'divisionKey'>;
export interface LeadHistory {
 byKey:Map<string,Prior>;
 changes:Map<string,LeadChange>;
}

/** Track witnessed changes only. A correction, a moved entry, an absent rival,
 * or a tie is not evidence that a newly received end won the lead. Never
 * infer an individual arrow or an end value from a change in the total. */
export function leadHistory(rows:AudienceResultRow[],previous?:LeadHistory):LeadHistory {
 const byKey=new Map<string,Prior>(),changes=new Map<string,LeadChange>();
 for(const {key,rank,total,gap,lastRecordedEnd,tied,divisionKey} of rows){
  byKey.set(key,{rank,total,gap,lastRecordedEnd,tied,divisionKey});
 }
 const oldLeaders=new Map<string,string>(),gaps=new Map<string,number|null>();
 for(const row of rows)if(row.rank===2)gaps.set(row.divisionKey,row.gap);
 previous?.byKey.forEach((row,key)=>{if(row.rank===1&&!row.tied)oldLeaders.set(row.divisionKey,key);});
 for(const row of rows){
  if(row.rank!==1||row.tied||!row.divisionKey||row.total===null||row.lastRecordedEnd===null)continue;
  const last=previous?.changes.get(row.divisionKey);
  if(last?.key===row.key&&last.end===row.lastRecordedEnd&&last.total===row.total&&last.ahead===gaps.get(row.divisionKey)){
   changes.set(row.divisionKey,last);continue;
  }
  const old=previous?.byKey.get(row.key),rivalKey=oldLeaders.get(row.divisionKey);
  const rival=rivalKey?byKey.get(rivalKey):undefined;
  if(!old||old.tied||old.divisionKey!==row.divisionKey||old.total===null||row.total<=old.total||
     old.lastRecordedEnd===null||row.lastRecordedEnd<=old.lastRecordedEnd||!old.gap||
     !rivalKey||!rival||rival.divisionKey!==row.divisionKey||rival.rank!==2||!rival.gap||
     rival.total!==previous?.byKey.get(rivalKey)?.total)continue;
  changes.set(row.divisionKey,{key:row.key,behind:old.gap,ahead:rival.gap,end:row.lastRecordedEnd,total:row.total});
 }
 return {byKey,changes};
}

// The venue capability cannot confer the spectator capability. The operator
// must supply an existing same-site spectator link and both policies must agree.
export function spectatorToken(value:string,origin:string){
 try{
  const url=new URL(value);
  if(url.origin!==origin||url.pathname!=='/'||url.username||url.password||url.hash||
     url.searchParams.get('audience')!=='spectator'||url.searchParams.size!==2)return null;
  const token=url.searchParams.get('public');
  return token&&/^[a-zA-Z0-9_-]{16,128}$/.test(token)?token:null;
 }catch{return null;}
}
export function canShowSpectatorQr(venue:AudienceResults,spectator:AudienceResults){
 return venue.audience==='venue'&&spectator.audience==='spectator'&&venue.generation===spectator.generation&&
  !!venue.event.key&&venue.event.key===spectator.event.key&&venue.accessVersion===spectator.accessVersion&&
  (venue.identity==='names'||spectator.identity==='numbers');
}
