import type {ScoreEnd,WrittenTotalRuling} from '../../domain/types';
import {canUseCalculated} from '../paper-card-review';
import {Field} from './shared';

export type PaperTotalAction='accept-calculated'|'clear-ruling';
type Props={
 source:ScoreEnd['source'];
 writtenTotal?:number;
 calculatedTotal:number|null;
 evidenceId?:string;
 evidencePage?:number;
 ruling?:WrittenTotalRuling;
 rulingActive?:boolean;
 action?:PaperTotalAction;
 disabled?:boolean;
 inlinePage?:boolean;
 ready?:boolean;
 onChange:(action:PaperTotalAction|undefined)=>void;
};
export function PaperTotalReview(props:Props){
 const {source,writtenTotal,calculatedTotal,evidenceId,evidencePage,ruling,rulingActive,action,disabled,onChange}=props;
 const paper=source==='paper';
 const declared=paper?'Written total':'Entered total';
 const canAccept=canUseCalculated(source,writtenTotal,calculatedTotal,evidenceId,evidencePage,props.ready);
 if(writtenTotal===undefined&&!ruling&&!action)return null;
 return <fieldset className="stack">
  <legend>{paper?'Paper total review':'Digital total review'}</legend>
  {paper&&!props.inlinePage?<p>Written on card: <strong>{writtenTotal??'Not recorded'}</strong> · Calculated from corrected marks: <strong>{calculatedTotal??'Incomplete'}</strong></p>:
   <p>{declared} <strong>{writtenTotal??'—'}</strong> · Calculated total <strong>{calculatedTotal??'Incomplete'}</strong></p>}
  {paper&&(evidenceId&&evidencePage?props.inlinePage?null:<a href={`/api/evidence/${encodeURIComponent(evidenceId)}/file`} target="_blank" rel="noreferrer">Open original scorecard · page {evidencePage}</a>:<p className="notice">Original scorecard unavailable.</p>)}
  {ruling&&<p className="notice">{rulingActive?
    paper&&!props.inlinePage?'The recorded review accepts the calculated total.':'Using calculated total.':
    'The previous decision no longer applies.'} {ruling.reason}</p>}
  <Field label={declared+' decision'}><select disabled={disabled} value={action??''} onChange={event=>onChange(event.target.value?event.target.value as PaperTotalAction:undefined)}>
   <option value="">No change</option>
   <option value="accept-calculated" disabled={!canAccept}>Use calculated total</option>
   {ruling&&<option value="clear-ruling">Withdraw earlier decision</option>}
  </select></Field>
  {action==='accept-calculated'&&!canAccept&&<p className="notice error">
   {calculatedTotal===null?'Enter all arrows first.':calculatedTotal===writtenTotal?'The totals match. Select “No change”.':
    paper?'Open the original to confirm the total.':'Review the entered total.'}
  </p>}
 </fieldset>;
}
