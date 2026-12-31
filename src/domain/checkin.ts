import type {Arrival,Entry,Event,Grant,GrantAction,Group,Lane,User} from './types';
import {grantAllows} from './types';
export interface EquipmentInput {bow:string;arrowsBrought:number;ready:boolean;checks:Record<string,boolean>;notes:string}
export const arrivalKey=(eventId:string,archerId:string)=>JSON.stringify([eventId,archerId]);
export function actionGrants(user:User,entry:Entry,grants:Grant[],action:GrantAction,at=Date.now()){
  return grants.filter(g=>g.userId===user.id&&g.eventId===entry.eventId&&g.entryIds.includes(entry.id)&&!g.revoked&&Date.parse(g.expiresAt)>at&&grantAllows(g,action));
}
export function canCheckIn(user:User,entry:Entry,grants:Grant[]){return user.roles.includes('admin')||actionGrants(user,entry,grants,'check-in').length>0;}
const normalized=(value:string)=>value.trim().toLowerCase();
export function equipmentProblems(entry:Entry,event:Event,input:EquipmentInput):string[]{
  const errors:string[]=[];
  if(!input.bow.trim())errors.push('Confirm the bow brought for this entry.');
  if(!Number.isInteger(input.arrowsBrought)||input.arrowsBrought<0||input.arrowsBrought>1000)errors.push('Arrows brought must be a whole number between 0 and 1,000.');
  const checklist=event.checkIn?.checklist??[],allowed=new Set(checklist.map(check=>check.id));
  if(Object.keys(input.checks).some(key=>!allowed.has(key)))errors.push('The equipment checklist changed. Refresh the check before saving.');
  if(input.ready){
    if(normalized(input.bow)!==normalized(entry.bow))errors.push('The bow differs from this entry. An organizer must review its classification before marking it ready.');
    for(const check of checklist)if(check.required&&!input.checks[check.id])errors.push(`Complete the required check: ${check.label}.`);
  }
  return errors;
}
export function checkedEquipment(entry:Entry,event:Event,input:EquipmentInput,actorId:string,at:string):NonNullable<Entry['checkIn']>{
  const errors=equipmentProblems(entry,event,input);if(errors.length)throw new Error(errors.join(' '));
  return {arrived:entry.checkIn?.arrived??false,bow:input.bow.trim(),arrowsBrought:input.arrowsBrought,checks:{...input.checks},ready:input.ready,needsReview:normalized(input.bow)!==normalized(entry.bow),notes:input.notes,actorId,at};
}
export function equipmentChangeReview(before:Entry,after:Entry,reason?:string):Entry{
  const changed=normalized(before.bow)!==normalized(after.bow)||before.division!==after.division;
  if(!changed||!before.checkIn)return {...after,checkIn:before.checkIn};
  if(!reason?.trim())throw new Error('Give a reason for changing equipment or classification after check-in.');
  return {...after,checkIn:{...before.checkIn,ready:false,needsReview:true}};
}
export function checkInStatus(entry:Entry,event:Event,arrival?:Arrival){
  const missingChecks=(event.checkIn?.checklist??[]).filter(check=>check.required&&!entry.checkIn?.checks?.[check.id]).map(check=>check.label);
  const needsReview=!!entry.checkIn?.needsReview||(!!entry.checkIn?.bow&&normalized(entry.checkIn.bow)!==normalized(entry.bow));
  const equipmentReady=!!entry.checkIn?.ready&&!needsReview&&missingChecks.length===0;
  return {arrived:arrival?.arrived??false,equipmentReady,needsReview,missingChecks,required:event.checkIn?.required??false,readyForParticipation:!event.checkIn?.required||!!arrival?.arrived&&equipmentReady};
}
export function startingLane(entry:Entry,groups:Group[],lanes:Lane[]){
  const group=groups.find(g=>g.id===entry.groupId&&g.eventId===entry.eventId);
  const laneId=group?.laneId??(entry.groupId?null:entry.laneId);
  return {group,lane:lanes.find(l=>l.id===laneId),inherited:!!entry.groupId};
}
export type ArcherCheckIn='not-arrived'|'arrived'|'attention'|'ready'|'inactive';
/** One arrival covers every bow. Each accepted entry still needs its own
 * equipment check, so an archer is ready only when all of them are. */
export function archerCheckIn(entries:Entry[],event:Event,arrival?:Arrival):ArcherCheckIn{
  const accepted=entries.filter(entry=>entry.status==='accepted');
  if(!accepted.length)return 'inactive';
  if(!arrival?.arrived)return 'not-arrived';
  const checks=accepted.map(entry=>({checked:!!entry.checkIn,...checkInStatus(entry,event,arrival)}));
  if(checks.every(check=>check.equipmentReady))return 'ready';
  return checks.some(check=>check.needsReview||check.checked&&!check.equipmentReady)?'attention':'arrived';
}
export interface ArcherEntries {archerId:string;entries:Entry[];arrival?:Arrival;status:ArcherCheckIn}
export function checkInArchers(event:Event,entries:Entry[],arrivals:Arrival[]=[]):ArcherEntries[]{
  const byArcher=new Map<string,Entry[]>(),arrived=new Map<string,Arrival>();
  for(const row of arrivals)if(row.eventId===event.id)arrived.set(row.archerId,row);
  for(const entry of entries){
    if(entry.eventId!==event.id)continue;
    const rows=byArcher.get(entry.archerId);
    if(rows)rows.push(entry);else byArcher.set(entry.archerId,[entry]);
  }
  return [...byArcher].map(([archerId,rows])=>{
    const arrival=arrived.get(archerId);
    rows.sort((a,b)=>a.bow.localeCompare(b.bow)||a.id.localeCompare(b.id));
    return {archerId,entries:rows,arrival,status:archerCheckIn(rows,event,arrival)};
  });
}
export function checkInCounts(archers:ArcherEntries[]){
  const active=archers.filter(row=>row.status!=='inactive');
  return {total:active.length,ready:active.filter(row=>row.status==='ready').length};
}
