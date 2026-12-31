import {expect,it} from 'vitest';
import {archerNames,activityType,calendarDate,entryState,eventState,resultState,roundState,scoreTotal,shortDate,startedEnd} from '../src/client/labels';
import {failureText} from '../src/client/api';

it('puts stored states into words',()=>{
 expect(['draft','active','review','published','closed'].map(eventState)).toEqual(['Draft','In progress','In review','Published','Closed']);
 expect(['draft','open','closed'].map(roundState)).toEqual(['Draft','Open','Closed']);
 expect(['accepted','dns','dnf'].map(entryState)).toEqual(['Accepted','Did not start','Did not finish']);
 expect(['unscored','partial','awaiting','disputed','valid','invalid'].map(resultState))
  .toEqual(['No scores','In progress','Awaiting second record','Disputed','Complete','Needs review']);
 expect(activityType('competition')).toBe('Competition');
});
it('shows an unfamiliar state instead of hiding it',()=>{
 for(const label of [eventState,roundState,entryState,resultState])expect(['paused','constructor'].map(label)).toEqual(['paused','constructor']);
});
it('formats a calendar date without moving it to another day',()=>{
 const expected=(options:Intl.DateTimeFormatOptions)=>new Intl.DateTimeFormat(undefined,{...options,timeZone:'UTC'}).format(Date.UTC(2026,10,7));
 expect(calendarDate('2026-11-07')).toBe(expected({month:'short',day:'numeric',year:'numeric'}));
 expect(shortDate('2026-11-07')).toBe(expected({month:'short',day:'numeric'}));
 expect(calendarDate('not a date')).toBe('not a date');
});
it('keeps decimals only for scores that have them',()=>{
 expect([27,0,27.5].map(value=>scoreTotal(value,2))).toEqual(['27','0','27.50']);
});
it('names a started end only while it is unfinished',()=>{
 const row=(completeEnds:number,lastRecordedEnd:number|null,lastEndStatus:string|null)=>startedEnd({completeEnds,lastRecordedEnd,lastEndStatus});
 expect(row(0,1,'awaiting')).toBe('End 1 started');
 expect(row(2,3,'partial')).toBe('End 3 started');
 for(const text of [row(0,null,null),row(1,1,'valid'),row(1,3,'valid'),row(1,2,'disputed'),row(1,2,'invalid')])expect(text).toBe('');
});
it('explains a bare server error and leaves every other message alone',()=>{
 for(const error of ['Internal error','Internal Server Error','internal error.'])expect(failureText({error},500)).toBe('Something went wrong on the server. Try again shortly.');
 expect(failureText({error:'Internal error'},400)).toBe('Internal error');
 expect(failureText({error:'Round configuration is unavailable.'},503)).toBe('Round configuration is unavailable.');
 expect(failureText(null,502)).toBe('Request failed (502).');
});
it('tells archers with the same name apart and leaves other names alone',()=>{
 const person=(id:string,name:string,...bowTypes:string[])=>({id,name,bowTypes,fields:{},coachIds:[],guardianIds:[]});
 const names=(people:ReturnType<typeof person>[],entries:{archerId:string;archerNumber:string}[]=[])=>[...archerNames(people,entries).values()];
 expect(names([person('a','Nora Lake','Recurve'),person('b','Kit Finch','Recurve')],[{archerId:'a',archerNumber:'4'}])).toEqual(['Nora Lake','Kit Finch']);
 expect(names([person('a','Nora Lake','Recurve'),person('b','Nora Lake','Compound','Barebow')])).toEqual(['Nora Lake · Recurve','Nora Lake · Compound, Barebow']);
 // The same bow too: use the numbers they have entered with, once each.
 expect(names([person('a','Nora Lake','Recurve'),person('b','Nora Lake','Recurve')],[{archerId:'a',archerNumber:'4'},{archerId:'a',archerNumber:'4'},{archerId:'b',archerNumber:'9'}]))
  .toEqual(['Nora Lake · Recurve · #4','Nora Lake · Recurve · #9']);
 expect(names([person('a','Nora Lake'),person('b','Nora Lake'),person('c','Nora Lake')])).toEqual(['Nora Lake','Nora Lake (2)','Nora Lake (3)']);
});
