import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {defaultAnalysisMetrics} from '../src/domain/analysis';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap,Evidence,Mark,Round,ScoreEnd} from '../src/domain/types';
import type {SeasonRound} from '../src/domain/season';
import type {Vault} from '../src/client/persistence';
import {ArrowOrderButtons,arrowText,coachingSource,orderOptions,shotOrderLabel,viewArrows,type ArrowOrder} from '../src/client/views/CoachingOrder';
import {RoundReview,SourceEvidence} from '../src/client/views/RoundReview';
import {dateTime} from '../src/client/views/shared';
import {HistoryCard,SeasonOverview} from '../src/client/views/SeasonOverview';

const at='2026-11-21T10:00:00.000Z';
const arrows=(...symbols:string[])=>symbols.map((symbol,i)=>({id:'arrow-'+i,symbol}));
function setup(marks=arrows('9','M','9')){
 const data:Bootstrap={...createSampleData('order'),siteId:'order',generation:1,revision:2,
  user:{id:'coach',name:'Coach',roles:['coach'],email:'coach@example.test'}};
 const preset=data.presets[0],entry=data.entries[0],event=data.events[0];
 preset.ends=2;preset.arrowsPerEnd=marks.length;event.status='active';data.people[0].coachIds=[data.user.id];
 const round:Round={id:event.id,eventId:event.id,name:'Practice',ordinal:1,status:'open',presetId:preset.id,presetVersion:preset.version,
  policyDeclarations:[{id:'policy',policy:'single',kind:'initial',scope:'whole-round',effectiveAt:at,actorId:'owner'}]};
 data.rounds=[round];
 const scope={eventId:event.id,roundId:round.id,entryId:entry.id};
 data.laneVisits=[{...scope,id:'visit',laneId:entry.laneId,groupId:entry.groupId,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',
  kind:'visit',actorId:'owner',at,setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber}}];
 const page:Evidence&{_version:number}={...scope,id:'original',_version:2,kind:'scorecard',name:'private.pdf',slot:'A',mimeType:'application/pdf',bytes:20,
  hash:'e'.repeat(64),pageCount:1,pages:[{page:1,entryId:entry.id,status:'bound'}],jobStatus:'complete',actorId:'scribe',createdAt:at,expiresAt:null,hold:false,keep:true};
 data.evidence=[page];
 const paper:ScoreEnd={...scope,id:'paper',keeperId:'first',keeperName:'First keeper',actorId:'scribe',slot:'A',source:'paper',revision:1,
  end:1,laneVisitId:'visit',receivedAt:at,clientAt:at,lastOperationId:'op',marks,evidenceId:page.id,evidencePage:1,orderKnown:false,outOfOrder:false};
 const card=(observed:Mark[])=>{paper.paperCardOrder={scoreId:paper.id,scoreRevision:1,evidenceId:page.id,evidencePage:1,
  evidenceVersion:page._version,at,actorId:'scribe',marks:observed};};
 data.scores=[paper];
 function review(order:ArrowOrder,restricted=false,source='canonical'){
  const metrics=defaultAnalysisMetrics(preset);
  const vault={readDraft:()=>({schema:1,source,order,applied:metrics,draft:metrics})} as unknown as Vault;
  return renderToStaticMarkup(createElement(RoundReview,{data,entry,preset,round,selectedEnd:1,restricted,vault,compare:()=>{},openNotes:()=>{},onSelectEnd:()=>{}}));
 }
 const evidence=()=>renderToStaticMarkup(createElement(SourceEvidence,{record:paper,data,preset}));
 return {paper,page,data,preset,card,review,evidence,scope};
}

describe('coaching arrow order',()=>{
 it('keeps the verified page, entered sequence and low-to-high view distinct for repeated arrows, unknowns and blanks',()=>{
  const marks=arrows('9','?','9','','M'),f=setup(marks);
  f.card([marks[2],marks[4],marks[0],marks[1],marks[3]]);
  const source=coachingSource(f.paper,f.data.evidence),unchanged=structuredClone(f.paper);
  expect(orderOptions([source],'card')).toEqual({options:['low','entered','card'],value:'card'});
  const show=(order:ArrowOrder)=>viewArrows(source,f.preset,order).marks;
  expect(show('card').map(m=>m.id)).toEqual(['arrow-2','arrow-4','arrow-0','arrow-1','arrow-3']);
  expect(arrowText(show('card'))).toBe('9 · M · 9 · ? · Blank');
  expect(arrowText(show('low'))).toBe('M · 9 · 9 · ? · Blank');
  expect(arrowText(show('entered'))).toBe('9 · ? · 9 · Blank · M');
  expect(f.paper).toEqual(unchanged);
  const html=f.review('card')+f.evidence();
  expect(html).toContain('Card order <strong>9 · M · 9 · ? · Blank</strong>');
  expect(html).toContain('Entered order <strong>9 · ? · 9 · Blank · M</strong>');
  expect(html).toContain('Open source card · page 1');
  expect(html).toContain('Partial 18<');expect(html).toContain('3/5 arrows');expect(html).toContain('Yes · 1');
  expect(html).not.toContain('End 1 actual shooting sequence');
 });
 it.each(['hidden','changed page','wrong slot','new revision','replaced arrow','duplicate ID'] as const)('withdraws card order for %s',reason=>{
  const f=setup(),marks=f.paper.marks;f.card([marks[1],marks[0],marks[2]]);
  if(reason==='hidden')f.data.evidence=[];
  if(reason==='changed page')f.page.pages[0].entryId='another';
  if(reason==='wrong slot')f.page.slot='B';
  if(reason==='new revision')f.page._version++;
  if(reason==='replaced arrow')f.paper.marks=[{...marks[0],id:'replacement'},...marks.slice(1)];
  if(reason==='duplicate ID')f.card([marks[1],marks[0],marks[0]]);
  const source=coachingSource(f.paper,f.data.evidence);
  expect(orderOptions([source],'card')).toEqual({options:['low','entered'],value:'low'});
  expect(viewArrows(source,f.preset,'card')).toMatchObject({label:'Low to high',unavailable:'Card order unavailable'});
  const html=f.review('card')+f.evidence();
  expect(html).not.toContain('Card order');
  if(['hidden','changed page','wrong slot'].includes(reason))expect(html).not.toContain('/api/evidence/');
 });
 it('withholds a sorted import from shooting and input sequences while retaining its values, flags and scorecard',()=>{
  const f=setup(arrows('X','10','M'));f.paper.sortedImport=true;f.paper.orderKnown=true;
  f.data.scores.push({...f.paper,id:'digital',end:2,source:'digital',marks:arrows('10','9','8'),evidenceId:undefined,evidencePage:undefined,sortedImport:undefined});
  const source=coachingSource(f.paper,f.data.evidence);
  expect(shotOrderLabel(f.paper)).toBe('Shooting order not recorded');
  expect(orderOptions([source],'entered')).toEqual({options:['low'],value:'low'});
  const html=f.review('entered')+f.evidence();
  expect(html).toContain('Entered order unavailable');expect(html).toContain('Shooting order not recorded');
  expect(html).not.toContain('End 1 actual shooting sequence');expect(html).toContain('End 2 actual shooting sequence');
  expect(html).toContain('3 of 6 arrows');expect(html).toContain('1 of 2 ends');
  expect(html).toContain('>20<');expect(html).toContain('>47<');
  expect(html).toContain('data-label="10 including X">2');expect(html).toContain('data-label="X">1');
  expect(html).toContain('data-label="Misses">1');expect(html).toContain('Yes · 1');
  const row={...f.scope,policy:'single',occurredOn:'2026-11-21',format:{maximum:60,ends:2,arrowsPerEnd:3},
   setup:{distance:18,unit:'m',face:'40 cm',bow:'Recurve'},achievement:{value:47}} as SeasonRound;
  const card=renderToStaticMarkup(createElement(HistoryCard,{data:f.data,row,open:()=>{},close:()=>{}}));
  expect(card).toContain('M · 10 · X');expect(card).toContain('Entered order unavailable');expect(card).toContain('page 1');
 });
 it('offers a separately verified paper sequence on a sorted import without inferring an entered sequence',()=>{
  const f=setup(arrows('10','9','8')),marks=f.paper.marks;
  f.paper.sortedImport=true;f.card([marks[1],marks[0],marks[2]]);
  const source=coachingSource(f.paper,f.data.evidence),control=orderOptions([source],'card');
  expect(control).toEqual({options:['low','card'],value:'card'});
  expect(arrowText(viewArrows(source,f.preset,'card').marks)).toBe('9 · 10 · 8');
  expect(arrowText(viewArrows(source,f.preset,'entered').marks)).toBe('8 · 9 · 10');
  const buttons=renderToStaticMarkup(createElement(ArrowOrderButtons,{name:'End detail order',control,choose:()=>{}}));
  expect(f.evidence()).toContain('Entered order unavailable');
  expect(f.evidence()).toContain('Card order <strong>9 · 10 · 8</strong>');
  expect(buttons).toContain('aria-pressed="true">Card order');expect(buttons).not.toContain('Entered order');
  expect(f.review('card')).not.toContain('End 1 actual shooting sequence');
 });
 it('withholds the arrows, source link and available orders when an end is restricted',()=>{
  const f=setup();f.card(f.paper.marks);
  const html=f.review('card',true);
  expect(html).toContain('Waiting for both scores.');
  const heading=html.slice(html.indexOf('id="round-worksheet"'),html.indexOf('worksheet-frame'));
  expect(heading).toContain('<strong>'+f.data.entries[0].name+'</strong> · '+f.data.events[0].name+' · Practice');
  expect(heading).toContain('Last received ');expect(heading).not.toContain(dateTime(at));
  expect(html).not.toMatch(/Card order|Entered order|First keeper|api\/evidence|9 · M · 9/);
 });
});

describe('Season progress while two scorers are still scoring',()=>{
 it('says why it is empty, and only while a score is held back',()=>{
  const {data}=setup(),archerId=data.entries[0].archerId,vault={readDraft:()=>undefined} as unknown as Vault;
  const season=()=>renderToStaticMarkup(createElement(SeasonOverview,{data,history:null,archerId,vault,onSeason:()=>{},openRound:()=>{},goals:()=>{}}));
  expect(season()).toBe('');
  data.coachingRestrictions=[{entryId:data.entries[0].id,eventId:data.events[0].id,roundId:data.rounds![0].id,reason:'Partner hidden'}];
  expect(season()).toContain('Season scores will return when both scores are in.');
 });
});
