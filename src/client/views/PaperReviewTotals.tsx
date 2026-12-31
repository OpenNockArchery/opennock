import type {RecordTotals} from '../paper-card-review';

/** Keep the keeper’s original total visible even after a review. */
export function PaperReviewTotals({totals,inline=false}:{totals:RecordTotals;inline?:boolean}){
 const {label,declared,calculated,ruled}=totals;
 return <div className={'review-totals'+(inline?'':' paper-total')+(ruled?' resolved':'')}>
  <strong>{ruled?'Using calculated total':'Total mismatch'}</strong>
  <span>{label} <strong>{declared}</strong></span>
  <span>Calculated total <strong>{calculated}</strong></span>
 </div>;
}
