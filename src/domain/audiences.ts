import type {HoldNotice} from './event-hold';
import type {Event} from './types';

export type ResultsAudience='participant'|'spectator'|'venue';
export interface AudienceSettings {
 spectatorSharing:boolean;venueSharing:boolean;
 participantPublished:boolean;spectatorPublished:boolean;venuePublished:boolean;
 pageSize:number;dwellSeconds:number;reducedMotion:boolean;
 /** Missing on earlier events and requests, which means off. */
 venueArrows?:boolean;
}
export interface AudienceCommand {id:string;actorId:string;requestHash:string}
/** Legacy links grant spectator access only; publication is a separate opt-in. */
export function audienceSettings(event:Pick<Event,'publicToken'|'venueToken'|'audience'>):AudienceSettings {
 return event.audience??{spectatorSharing:!!event.publicToken,venueSharing:!!event.venueToken,participantPublished:false,spectatorPublished:false,venuePublished:false,pageSize:8,dwellSeconds:10,reducedMotion:false};
}
/** Only the venue screen can carry arrows, and only while the event allows it. */
export function showsArrows(event:Parameters<typeof audienceSettings>[0],audience:ResultsAudience):boolean {
 return audience==='venue'&&audienceSettings(event).venueArrows===true;
}
/** Counted arrows of one end, always low to high. This never states a shooting order. */
export interface AudienceArrows {end:number;symbols:string[]}
export interface AudienceResultRow {
 key:string;archerNumber:string;identity:string;bow:string;divisionKey:string;divisionPath:string[];
 total:number|null;rank:number|null;gap:number|null;tied:boolean;completeEnds:number;expectedEnds:number;
 status:string;participationStatus:string;classificationStatus:string;provisional?:true;
 lastRecordedEnd:number|null;lastEndStatus:string|null;myEntry:boolean;
 /** Absent unless this is the venue screen with the setting on. */
 lastArrows?:AudienceArrows;
}
export interface AudienceResults {
 schemaVersion:1;generation:number;revision:number;accessVersion:number;audience:ResultsAudience;
 identity:'names'|'numbers';mode:'live'|'published'|'information';message:string|null;
 event:{key:string;name:string;date:string;status:string;hold?:HoldNotice};
 rounds:{key:string;name:string;status:string;published:boolean}[];
 round:{key:string;name:string;status:string;publishedAt:string|null}|null;
 format:{name:string;version:number;ends:number;arrowsPerEnd:number}|null;
 rows:AudienceResultRow[];lastReceivedAt:string|null;
 display:{pageSize:number;dwellSeconds:number;reducedMotion:boolean};
}
/** Registration states must never become public merely because they were added to Entry. */
export function audienceEntryStatus(status:string):boolean {
 return ['accepted','withdrawn','dns','dnf','disqualified'].includes(status);
}
