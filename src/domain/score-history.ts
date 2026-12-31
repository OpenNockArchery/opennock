import type {RecordSlot} from './types';

export type ScoreHistoryRow={
 sortedImport?:true;
 revision:number;
 source:'paper'|'digital';
 slot:RecordSlot;
 keeper:string;
 actor:string|null;
 reassignment?:{actor:string|null;at:string;reason:string};
 checker?:string;
 checkedAt?:string;
 at:string;
 kind:string;
 symbols:string[];
 reason:string|null;
 writtenTotal?:number;
 acceptedTotal?:number;
 evidencePage?:number;
 previousPage?:number;
};
export type ScoreHistoryPage={rows:ScoreHistoryRow[];next:number|null};

export type ConflictPage={
 scoreId:string;revision:number;version:number;next:number|null;
 alternatives:{symbols:string[];at:string;orderKnown:boolean;outOfOrder:boolean;writtenTotal?:number}[];
};
