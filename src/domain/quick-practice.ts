import {accountCode} from './archer-codes';
import {z} from 'zod';

export const practiceLifetime=60*24*60*60*1000;
export const quickValues=['M','1','2','3','4','5','6','7','8','9','10','X'] as const;
export type QuickValue=typeof quickValues[number];
export const quickPoints=(value:QuickValue)=>value==='M'?0:value==='X'?10:Number(value);
export const sumArrows=(values:readonly QuickValue[])=>values.reduce((sum,v)=>sum+quickPoints(v),0);

// These four characters are display labels only. Exclude I, L, O and other
// easily confused letters and numbers. Each practice has its own namespace.
const letters='ACDEFHJKMNPRTWXY',digits='3479';
const guestLabel=accountCode.or(z.string().regex(/^(?=.*[ACDEFHJKMNPRTWXY])(?=.*[3479])[ACDEFHJKMNPRTWXY3479]{4}$/));
export function newLabel(used:ReadonlySet<string>){
 for(let attempt=0;attempt<128;attempt++){
  const bytes=crypto.getRandomValues(new Uint8Array(5));
  const chars=[letters[bytes[0]%letters.length],digits[bytes[1]%4],letters[bytes[2]%letters.length],digits[bytes[3]%4]];
  const code=(bytes[4]%2?[chars[1],chars[0],chars[3],chars[2]]:chars).join('');
  if(!used.has(code))return code;
 }
 throw Error('Could not choose a unique label. Try adding these names again.');
}

const guestName=z.string().min(1).max(200).refine(s=>s===s.trim()&&!/[\u0000-\u001f\u007f]/.test(s));
// Selection stays on the scorer's temporary sheet. Only the signed-in account
// can select itself. A roster reference never grants access or links a card.
const displayGuest=z.object({name:guestName,code:guestLabel}).strict();
const guestSchema=displayGuest.extend({
 self:z.literal(true).optional(),personId:z.string().trim().min(1).max(200).optional(),
}).strict();
const timestamp=z.number().int().positive().safe();
const arrows=z.array(z.enum(quickValues)).max(12);
export const quickChangeSchema=z.object({
 id:z.uuid(),at:timestamp,code:guestLabel,end:z.number().int().min(1).max(100),
 values:arrows,kind:z.enum(['enter','replace','remove','undo']),
}).strict();
const format={
 created:timestamp,ends:z.number().int().min(1).max(100),perEnd:z.number().int().min(1).max(12),
 distance:z.number().positive().max(1000).nullable(),unit:z.enum(['m','yd']),
};
export const practiceSchema=z.object({
 id:z.uuid(),copyOf:z.uuid().optional(),...format,guests:z.array(guestSchema).min(1).max(100),
 changes:z.array(quickChangeSchema).max(8000),finished:z.boolean(),
}).strict().superRefine((p,ctx)=>{
 const codes=new Set(p.guests.map(g=>g.code)),ids=new Set<string>();
 const roster=p.guests.flatMap(g=>g.personId?[g.personId]:[]);
 const invalid=p.guests.filter(g=>g.self).length>1||p.guests.some(g=>g.self&&g.personId)||
  new Set(roster).size!==roster.length||p.ends*p.perEnd*p.guests.length>6000||codes.size!==p.guests.length||p.changes.some(c=>{
  if(!codes.has(c.code)||c.end>p.ends||c.values.length>p.perEnd||ids.has(c.id))return true;
  ids.add(c.id);return false;
 });
 if(invalid)ctx.addIssue({code:'custom',message:'Inconsistent practice.'});
});
export type Practice=z.infer<typeof practiceSchema>;
export type Guest=Practice['guests'][number];
export type QuickChange=Practice['changes'][number];
export const personalCardSchema=z.object({
 ...format,guest:displayGuest,round:z.array(arrows).min(1).max(100)
}).strict().refine(c=>c.round.length===c.ends&&c.round.every(row=>row.length<=c.perEnd));
export type PersonalCard=z.infer<typeof personalCardSchema>;
export type CardReceipt={id:string;claimed:number;person:string|null;card:PersonalCard};
export type PracticeSummary={id:string;copy?:boolean;created:number;expires:number;version:number;count:number;first:string;finished:boolean};
export type PracticeLibrary={practices:PracticeSummary[];cards:CardReceipt[];more:boolean;moreCards?:boolean};
export type SavedPractice={practice:Practice;expires:number;version:number;links:Record<string,'issued'|'linked'>};

export type QuickArcher=string|{name:string;code:string}|{name:string;self:true}|{name:string;personId:string};
export function createPractice(names:QuickArcher[],format:Pick<Practice,'ends'|'perEnd'|'distance'|'unit'>,created=Date.now()):Practice{
 const used=new Set<string>();
 if(!names.length||names.length>100)throw Error('Choose between 1 and 100 archers.');
 if(names.length*format.ends*format.perEnd>6000)throw Error('Use fewer than 6,001 arrows per practice, including all archers.');
 const guests=names.map(archer=>{
  const code=typeof archer==='object'&&'code'in archer?accountCode.parse(archer.code):newLabel(used);
  if(used.has(code))throw Error('This archer is already in the practice.');
  used.add(code);
  const {name,...selection}=typeof archer==='string'?{name:archer}:archer;
  return {name:name.trim(),code,...selection};
 });
 const result=practiceSchema.safeParse({id:crypto.randomUUID(),created,...format,guests,changes:[],finished:false});
 if(!result.success)throw Error('Check the names, distance, ends and arrows per end.');
 return result.data;
}

// Never infer identity from a name, including two identical names on one line-up.
export function cardFor(p:Practice,code:string):PersonalCard{
 const guest=p.guests.find(g=>g.code===code);
 if(!guest)throw Error('Choose an archer from this practice.');
 const round=Array.from({length:p.ends},()=>[] as QuickValue[]);
 for(const change of p.changes)if(change.code===code)round[change.end-1]=change.values;
 // A recipient never gets the scorer's roster identifier or account flags.
 return {guest:{name:guest.name,code:guest.code},round,created:p.created,ends:p.ends,perEnd:p.perEnd,distance:p.distance,unit:p.unit};
}
export function ownScorecard(p:Practice){
 if(!p.finished)return null;
 const me=p.guests.find(g=>g.self);
 if(!me)return null;
 const card=cardFor(p,me.code);
 return card.round.some(row=>row.length)?card:null;
}

export function endHistory(p:Practice,code:string,end:number){
 const versions:QuickValue[][]=[[]];
 for(const change of p.changes)if(change.code===code&&change.end===end){
  if(change.kind==='undo')versions.pop();else versions.push(change.values);
 }
 return versions;
}
export function changeEnd(p:Practice,code:string,end:number,action:{value:QuickValue;index?:number}|{remove:number}|{undo:true}){
 if(p.finished||!p.guests.some(g=>g.code===code)||end<1||end>p.ends||!Number.isInteger(end))throw Error('Choose a valid open end.');
 const states=endHistory(p,code,end),values=states.at(-1)!.slice();
 const change:QuickChange={id:crypto.randomUUID(),at:Date.now(),code,end,kind:'enter',values};
 if('undo' in action){
  if(states.length<2)throw Error('There is no arrow to undo.');
  change.kind='undo';change.values=states.at(-2)!;
 }else if('remove' in action){
  if(values[action.remove]===undefined)throw Error('Select the arrow again.');
  change.kind='remove';values.splice(action.remove,1);
 }else if(action.index!==undefined){
  if(values[action.index]===undefined)throw Error('Select the arrow again.');
  change.kind='replace';values[action.index]=action.value;
 }else{
  if(values.length>=p.perEnd)throw Error('This end is full. Select an arrow to change it.');
  values.push(action.value);
 }
 if(p.changes.length>=8000)throw Error('Finish this practice before starting another scorecard.');
 return change;
}

/** An offline replay may only extend an identical, ordered prefix. */
export function extendsPractice(next:Practice,base:Practice):boolean{
 const {changes:n,finished:nDone,...nHeader}=next,{changes:b,finished:bDone,...bHeader}=base;
 return JSON.stringify(nHeader)===JSON.stringify(bHeader)&&(!bDone||nDone&&b.length===n.length)
  &&n.length>=b.length&&b.every((c,i)=>JSON.stringify(c)===JSON.stringify(n[i]));
}
export function checkEdits(p:Practice):boolean{
 const history=new Map<string,QuickValue[][]>();
 for(const c of p.changes){
  const key=c.code+'/'+c.end,stack=history.get(key)??[[]],before=stack.at(-1)!,after=c.values;
  if(c.kind==='undo'){
   if(stack.length<2||stack.at(-2)!.join(',')!==after.join(','))return false;
   stack.pop();
  }else{
   if(c.kind==='enter'&&(after.length!==before.length+1||!before.every((v,i)=>v===after[i])))return false;
   if(c.kind==='replace'&&(!before.length||after.length!==before.length||before.filter((v,i)=>v!==after[i]).length>1))return false;
   if(c.kind==='remove'&&(after.length+1!==before.length||!before.some((_,i)=>before.filter((_,j)=>i!==j).join(',')===after.join(','))))return false;
   stack.push(after);
  }
  history.set(key,stack);
 }
 return true;
}


// Personal summaries never mix a family member's cards with the account holder's.
// Compare arrows on the 10-point quick keypad, including partial rounds and misses.
export function privateShooting(cards:readonly CardReceipt[],person:string|null,setup=''){
 const choices=new Map<string,string>();
 const history=cards.filter(c=>c.person===person).sort((a,b)=>b.card.created-a.card.created||b.claimed-a.claimed||a.id.localeCompare(b.id));
 const all=history.map(receipt=>{
  const {distance,unit,ends,perEnd,round}=receipt.card;
  const key=JSON.stringify([distance,distance===null?null:unit,ends,perEnd]);
  const label=(distance===null?'Distance unset':distance+' '+unit)+' · '+ends+' × '+perEnd;
  choices.set(key,label);
  const values=round.flat(),count=values.length,points=sumArrows(values);
  return {key,label,receipt,count,points,planned:ends*perEnd,average:count?points/count:null};
 });
 const filter=choices.has(setup)?setup:'';
 const rows=filter?all.filter(row=>row.key===filter):all;
 return {rows,filter,formats:Array.from(choices,([key,label])=>({key,label})),
  arrows:rows.reduce((n,row)=>n+row.count,0),complete:rows.filter(row=>row.count===row.planned).length};
}
