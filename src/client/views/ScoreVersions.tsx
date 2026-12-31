import {Fragment} from 'react';
import type {ConflictPage} from '../../domain/score-history';
import type {ScoreEnd,ScoreOperation} from '../../domain/types';
import {dateTime} from './shared';
import './ScoreVersions.css';

type Version=Omit<ConflictPage['alternatives'][number],'at'>&{at?:string};
export function versionOf(score:Pick<ScoreOperation|ScoreEnd,'marks'|'orderKnown'|'outOfOrder'|'writtenTotal'>):Version{
 return {symbols:score.marks.map(m=>m.symbol),orderKnown:score.orderKnown,outOfOrder:score.outOfOrder,writtenTotal:score.writtenTotal};
}

export function ScoreVersions({rows}:{rows:{label:string;value:Version;detail?:string;total?:number;paper?:boolean}[]}){
 const changed=new Set<number>();
 for(const {value} of rows)value.symbols.forEach((s,i)=>{
  if(rows.some(row=>row.value.symbols[i]!==s))changed.add(i);
 });
 return <div className="score-versions">
  {rows.map(({label,value,detail,total,paper},index)=><div key={index}>
   <p>{label}</p>
   <strong>{value.symbols.length?value.symbols.map((symbol,i)=><Fragment key={i}>
    {i>0&&' · '}{changed.has(i)?<mark>{symbol||'Blank'}</mark>:symbol||'Blank'}
   </Fragment>):'No arrows'}</strong>
   {total!==undefined&&<small>Total {total}</small>}
   {value.writtenTotal!==undefined&&<small>{paper?'Written total':'Entered total'} {value.writtenTotal}</small>}
   {detail&&<small>{detail}</small>}
   {(value.orderKnown||value.outOfOrder)&&<small>{value.outOfOrder?'Out of order':'Shooting order'}</small>}
   {value.at&&rows.length>2&&<small>{dateTime(value.at)}</small>}
  </div>)}
 </div>;
}
