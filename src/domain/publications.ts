import {roundIdOf,type Entry,type LaneVisit,type Preset,type Round,type ScoreEnd} from './types';
import type {ClassificationAssignment} from './classification';
import {latestScores,rankStandingRows,validateMarks,type Standing,type StandingsClassification} from './scoring';
import {publicEntryHasKnownMarks} from './public-results';
import {roundPolicy} from './rounds';

export const PUBLICATION_PART_MAX_BYTES=512*1024;
export const PUBLICATION_MANIFEST_MAX_BYTES=768*1024;
export interface PublicationPart {
 schemaVersion:1;id:string;publicationId:string;eventId:string;roundId:string;entryId:string;sourceRevision:number;
 entry:Entry;scores:ScoreEnd[];laneVisits:LaneVisit[];classificationAssignments:ClassificationAssignment[];result:Standing;
}
export type PublicationSummary=Omit<Standing,'ends'> & {visibility:{withheld:boolean;knownMarks:boolean;lastRecordedEnd:number|null;lastEndStatus:string|null;lastReceivedAt:string|null}};
export interface PublicationV2 {
 schemaVersion:2;evaluatorVersion:1;id:string;eventId:string;roundId:string;at:string;actorId:string;sourceRevision:number;
 round:Round;policyDeclarations:Round['policyDeclarations'];preset:Preset;results:PublicationSummary[];parts:{id:string;entryId:string;hash:string}[];
}

/** Evaluator 1 is part of the immutable manifest and must replay exactly on restore.
 * The audience reader applies today's stricter rules before ranking or display. */
function withheldAtPublicationV1(entry:Entry,captured:ScoreEnd[],preset:Preset,round:Round):boolean {
 const records=latestScores(captured.filter(s=>s.eventId===entry.eventId&&s.entryId===entry.id&&roundIdOf(s)===round.id));
 if(records.some(s=>s.contextReview||records.some(p=>p.end===s.end&&p.slot!==s.slot&&p.laneVisitId!==s.laneVisitId)))return true;
 if(roundPolicy(round)!=='double'&&!records.some(s=>s.slot==='B'))return false;
 const complete=(s:ScoreEnd)=>!!s.receivedAt&&validateMarks(s.marks,preset).complete;
 return records.some(s=>!complete(s)||!records.some(p=>p.end===s.end&&p.keeperId!==s.keeperId&&p.slot!==s.slot&&complete(p)));
}
export function summarizePublicationStanding(result:Standing,preset:Preset,round:Round):PublicationSummary {
 const {ends,...summary}=result,captured=ends.flatMap(end=>[end.score,end.partner].filter((score):score is ScoreEnd=>!!score));
 const withheld=result.status!=='unscored'&&!captured.length||withheldAtPublicationV1(result.entry,captured,preset,round);
 const knownMarks=publicEntryHasKnownMarks(result.entry,captured,preset,round.id),visible=!withheld&&knownMarks&&result.status!=='unscored';
 const received=visible?ends.filter(end=>end.received):[],last=received.at(-1);
 return {...summary,visibility:{withheld,knownMarks,lastRecordedEnd:last?.end??null,lastEndStatus:last?(last.comparison.status==='agreed'?'valid':last.comparison.status):null,lastReceivedAt:received.flatMap(end=>[end.score?.receivedAt,end.partner?.receivedAt].filter((at):at is string=>!!at)).sort().at(-1)??null}};
}
export function rankPublicationSummaries(rows:readonly PublicationSummary[],classification?:StandingsClassification):PublicationSummary[]{return rankStandingRows(rows,classification);}

/** Canonical object-key order, retaining array order and JSON's omission rules. */
export function canonicalPublicationJSON(value:unknown):string {
 const normalized=JSON.parse(JSON.stringify(value));
 const order=(item:any):any=>Array.isArray(item)?item.map(order):item&&typeof item==='object'?Object.fromEntries(Object.keys(item).sort().map(key=>[key,order(item[key])])):item;
 return JSON.stringify(order(normalized));
}
export async function publicationPartDigest(part:PublicationPart):Promise<string>{
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonicalPublicationJSON(part)));
 return [...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
