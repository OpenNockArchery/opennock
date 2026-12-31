import {entryState} from './labels';
import type {AudienceResultRow} from '../domain/audiences';

export interface AudienceStatusLabels {
 state:string|null;
 classification:string|null;
}

export function audienceErrorMessage(error:unknown):string {
 const status=typeof error==='object'&&error!==null&&'status'in error?Number((error as {status:unknown}).status):0;
 if(status===401)return 'This results view is unavailable. Check the link and your access.';
 if(status===403)return 'You do not have access to this results view.';
 if(status===404)return 'This results view is unavailable. The link may have expired.';
 return 'Results are temporarily unavailable. Try refreshing shortly.';
}

export function audienceInformationMessage():string {
 return 'Scores are not available for this view yet. Results appear when the organizer shares them.';
}

/** Public wording for participation and ranking exceptions only. */
export function audienceStatusLabels(row:Pick<AudienceResultRow,'participationStatus'|'classificationStatus'>):AudienceStatusLabels {
 const state=['withdrawn','dns','dnf','disqualified'].includes(row.participationStatus)?entryState(row.participationStatus):null;
 const classification=row.classificationStatus==='ineligible'?'Unranked: not eligible':['unknown','conflict'].includes(row.classificationStatus)?'Unranked: division pending':null;
 return {state,classification};
}
