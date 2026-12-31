import type {AnalysisMetrics} from './analysis';
import {canonicalOrderJSON} from './shooting-order';

export interface ReviewScope {eventId:string;roundId:string;entryId:string}
export interface ReviewSettingsRevision {
 id:string;version:number;at:string;actorId:string;actorName:string;requestHash:string;
 /** The round's format when these settings were applied. */
 presetId:string;presetVersion:number;metrics:AnalysisMetrics;
}
/** One person's applied analysis settings for one round. Only the author reads
 * them in the app. Account reads carry the current settings without history. */
export interface ReviewSettings extends ReviewScope {
 id:string;authorId:string;authorName:string;createdAt:string;updatedAt:string;
 revision:number;commandId:string;metrics:AnalysisMetrics;history:ReviewSettingsRevision[];
}
export interface ReviewSettingsCommand extends ReviewScope {
 commandId:string;siteId:string;generation:number;expectedVersion:number;
 presetId:string;presetVersion:number;metrics:AnalysisMetrics;
}
export const sameMetrics=(a:AnalysisMetrics,b:AnalysisMetrics)=>canonicalOrderJSON(a)===canonicalOrderJSON(b);
