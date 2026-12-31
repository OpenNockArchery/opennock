import {publicationReviewViewSchema,type PublicationReviewView} from '../domain/publication-review';
import type {EventScope} from './event-commands';
export const publicationReviewPath=(eventId:string,reviewId?:string)=>'/event-management/'+encodeURIComponent(eventId)+'/operations/publication-reviews'+(reviewId?'/'+encodeURIComponent(reviewId):'');
export function checkedPublicationReview(input:unknown,scope:EventScope,eventId:string,roundId:string,reviewId:string,minimumRevision=0):PublicationReviewView{
 const parsed=publicationReviewViewSchema.safeParse(input);if(!parsed.success)throw Error('The publication review response could not be verified. Resume the saved review.');
 const value=parsed.data;
 if(value.siteId!==scope.siteId||value.generation!==scope.generation||value.eventId!==eventId||value.roundId!==roundId||value.reviewId!==reviewId||value.revision<minimumRevision||!!value.preview!==['ready','published'].includes(value.status)||value.preview&&(value.preview.sourceRevision>value.revision||value.preview.ready!==(value.preview.reason===null)||value.preview.unresolved>value.preview.accepted||value.preview.ready&&(value.preview.accepted===0||value.preview.unresolved!==0)))throw Error('The publication review belongs to a different or stale scope. The saved draft is retained.');
 return value;
}
