import {z} from 'zod';
export const visibility=z.enum(['private','club','public']);
export type Visibility=z.infer<typeof visibility>;
export const accountCode=z.string().regex(/^(?=.*[ACDEFHJKMNRT])(?=.*[3479])[ACDEFHJKMNRT3479]{6}$/);
export type ArcherMatch={name:string;code:string;clubs:string[]};
export type MyProfile={code:string;visibility:Visibility;clubs:string[]};
export type QrKind='CARD'|'ARCHER'|'CLUB'|'SHOOT';
export const ticketPattern=/^(?:[ACDEFHJKMNRT3479]{4}-){7}[ACDEFHJKMNRT3479]{4}$/;
export const qrPayload=(kind:QrKind,value:string)=>'OPEN NOCK '+kind+' 1 '+value;
export function readTicket(kind:QrKind,data:string){
 const prefix=qrPayload(kind,'');
 if(!data.startsWith(prefix))return null;
 const token=data.slice(prefix.length);
 return ticketPattern.test(token)&&token.length===39?token:null;
}
