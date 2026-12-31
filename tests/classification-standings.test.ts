import {describe,expect,it} from 'vitest';
import type {Entry,LaneVisit,Round,ScoreEnd} from '../src/domain/types';
import {evaluateClassification,type ClassificationAssignment,type ClassificationScheme,type FieldDefinition} from '../src/domain/classification';
import {standings} from '../src/domain/scoring';
import {publicStandings} from '../src/domain/public-results';
import {defaultPreset} from '../src/domain/seed';

const at='2026-11-21T00:00:00.000Z',preset={...defaultPreset,ends:1,openingEnds:1,closingEnds:1};
const field:FieldDefinition={id:'category',version:1,name:'Category',description:'Synthetic classification',type:'choice',options:[{id:'one',label:'One'},{id:'two',label:'Two'}],scope:'site',placement:'both',editors:['admin']};
const scheme:ClassificationScheme={id:'scheme',version:1,eventId:'event',name:'Nested divisions',referenceDate:'2026-11-21',bindings:[{id:'category',label:'Category',fieldId:field.id,fieldVersion:1}],nodes:[{id:'root',parentId:null,label:'Open',order:0,conditions:[]},{id:'one',parentId:'root',label:'Junior',order:0,conditions:[{bindingId:'category',op:'eq',value:'one'}]},{id:'two',parentId:'root',label:'Junior',order:1,conditions:[{bindingId:'category',op:'eq',value:'two'}]}],defaults:{bow:'Recurve',distance:18,unit:'m',face:'40 cm'}};
const round:Round={id:'round',eventId:'event',name:'Morning',ordinal:2,presetId:preset.id,presetVersion:preset.version,status:'open',policyDeclarations:[{id:'policy',policy:'single',kind:'initial',effectiveAt:at,actorId:'admin',scope:'whole-round'}],classificationPolicy:{id:scheme.id,version:scheme.version}};
const entry=(id:string):Entry=>({id,eventId:'event',archerId:'person-'+id,name:'Synthetic '+id,archerNumber:id,bow:'Recurve',division:'Legacy junior',groupId:null,laneId:null,distance:18,unit:'m',face:'40 cm',status:'accepted',shootingOrder:true});
const visit=(item:Entry):LaneVisit=>({id:'visit-'+item.id,eventId:item.eventId,roundId:round.id,entryId:item.id,groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',setup:{bow:'Recurve',division:item.division,archerNumber:item.archerNumber},sequence:1,at,actorId:'admin'});
const score=(item:Entry,symbol='9'):ScoreEnd=>({id:'score-'+item.id,eventId:item.eventId,roundId:round.id,entryId:item.id,keeperId:'keeper',keeperName:'Keeper',slot:'A',end:1,marks:Array.from({length:3},(_,i)=>({id:String(i),symbol})),revision:1,lastOperationId:'operation-'+item.id,orderKnown:true,outOfOrder:false,source:'digital',actorId:'keeper',clientAt:at,receivedAt:at,laneVisitId:'visit-'+item.id});
function assignment(item:Entry,value:string|null='one'):ClassificationAssignment{
  const setup={bow:'Recurve',distance:18,unit:'m' as const,face:'40 cm'},values=[{bindingId:'category',fieldId:field.id,fieldVersion:1,value,source:'entry' as const,capturedAt:at}];
  return {id:'classification-'+item.id,eventId:item.eventId,roundId:round.id,entryId:item.id,scheme:{id:scheme.id,version:1},sequence:1,values,setup,...evaluateClassification(scheme,[field],values,setup),actorId:'admin',at,reason:'Synthetic classification.',requestHash:'synthetic-hash'};
}

describe('round classification overlays preserve shooting evidence',()=>{
  it('ranks same-label nested divisions by stable leaf identity, not their path labels',()=>{
    const entries=['1','2','3'].map(entry),visits=entries.map(visit),scores=entries.map((item,index)=>score(item,index===2?'8':'9')),assignments=entries.map((item,index)=>assignment(item,index===1?'two':'one'));
    const rows=standings(entries,scores,preset,'single',round.id,visits,{round,assignments,schemes:[scheme]});
    expect(rows.map(row=>row.entry.division)).toEqual(['Open / Junior','Open / Junior','Open / Junior']);
    expect(rows.find(row=>row.entryId==='1')).toMatchObject({rank:1,gap:0,classificationStatus:'eligible'});
    expect(rows.find(row=>row.entryId==='2')).toMatchObject({rank:1,gap:0,classificationStatus:'eligible'});
    expect(rows.find(row=>row.entryId==='3')).toMatchObject({rank:2,gap:3,classificationStatus:'eligible'});
    expect(rows.find(row=>row.entryId==='1')!.divisionKey).not.toBe(rows.find(row=>row.entryId==='2')!.divisionKey);
  });
  it('uses configured ancestor and nested display order with stable identity ties, independent of labels and input order',()=>{
    const ordered:ClassificationScheme={...scheme,nodes:[
      {id:'root-z',parentId:null,label:'Zed',order:0,conditions:[]},
      {id:'root-a',parentId:null,label:'Alpha',order:1,conditions:[]},
      {id:'leaf-z',parentId:'root-z',label:'Zed child',order:0,conditions:[]},
      {id:'leaf-a',parentId:'root-z',label:'Alpha child',order:1,conditions:[]},
      {id:'leaf-tie-z',parentId:'root-a',label:'Alpha tie',order:0,conditions:[]},
      {id:'leaf-tie-a',parentId:'root-a',label:'Zed tie',order:0,conditions:[]},
    ]};
    const entries=['1','2','3','4'].map(entry),leaves=['leaf-tie-z','leaf-a','leaf-tie-a','leaf-z'];
    const assignments=entries.map((item,index)=>{const leaf=ordered.nodes.find(node=>node.id===leaves[index])!,parent=ordered.nodes.find(node=>node.id===leaf.parentId)!;return {...assignment(item),divisionId:leaf.id,path:[parent.label,leaf.label],values:[]};});
    const options={round,assignments,schemes:[ordered]},rows=standings(entries,entries.map(item=>score(item)),preset,'single',round.id,entries.map(visit),options);
    expect(rows.map(row=>row.entry.division)).toEqual(['Zed / Zed child','Zed / Alpha child','Alpha / Zed tie','Alpha / Alpha tie']);
    expect(rows.map(row=>row.entryId)).toEqual(['4','2','3','1']);
    expect(rows.every(row=>row.rank===1&&row.gap===0)).toBe(true);
    const reordered=standings([...entries].reverse(),entries.map(item=>score(item)),preset,'single',round.id,entries.map(visit),{...options,assignments:[...assignments].reverse(),schemes:[{...ordered,nodes:[...ordered.nodes].reverse()}]});
    expect(reordered.map(row=>row.entryId)).toEqual(rows.map(row=>row.entryId));
  });
  it('keeps eligible unscored entries selectable by stable division identity without assigning a rank',()=>{
    const item=entry('1'),options={round,assignments:[assignment(item)],schemes:[scheme]};
    const unscored=standings([item],[],preset,'single',round.id,[visit(item)],options)[0];
    const scored=standings([item],[score(item)],preset,'single',round.id,[visit(item)],options)[0];
    expect(unscored).toMatchObject({status:'unscored',classificationStatus:'eligible',rank:null,gap:null,entry:{division:'Open / Junior'}});
    expect(unscored.divisionKey).toBe(scored.divisionKey);expect(unscored.divisionKey).not.toBe('');
    expect([unscored].filter(row=>row.divisionKey===scored.divisionKey)).toHaveLength(1);
  });
  it('shows an unscored entry its planned bow while only the scheme supplies a division',()=>{
    const item=entry('1');
    const read=(assignments:ClassificationAssignment[])=>publicStandings([item],[],preset,'single',round.id,[visit(item)],{round,assignments,schemes:[scheme]})[0];
    expect(read([assignment(item)])).toMatchObject({rank:null,total:null,classificationStatus:'eligible',entry:{bow:'Recurve',division:'Open / Junior'}});
    expect(read([])).toMatchObject({rank:null,divisionKey:'',classificationStatus:'unknown',entry:{bow:'Recurve',division:''}});
  });
  it('never inherits generic entry division defaults for missing, unknown, mismatched or forked classification',()=>{
    const item=entry('1'),record=score(item),captured=visit(item),valid=assignment(item),options={round,schemes:[scheme]};
    const cases:[ClassificationAssignment[],string][]=[
      [[], 'unknown'],[[assignment(item,null)],'unknown'],[[{...valid,scheme:{id:'different',version:1}}],'conflict'],
      [[valid,{...valid,id:'fork'}],'conflict'],[[{...valid,path:['Invented']}],'conflict'],[[{...valid,setup:{...valid.setup,distance:30}}],'conflict'],
    ];
    for(const [assignments,status] of cases){
      const row=standings([{...item,division:'Injected winner'}],[record],preset,'single',round.id,[captured],{...options,assignments})[0];
      expect(row).toMatchObject({total:27,rank:null,gap:null,divisionKey:'',classificationStatus:status});
    }
    const legacy={...round,classificationPolicy:undefined};
    expect(standings([item],[record],preset,'single',round.id,[captured],{round:legacy,assignments:[]})[0]).toMatchObject({rank:1,classificationStatus:'legacy',entry:{division:'Legacy junior'}});
  });
  it('applies reasoned successor classification without changing original scores, visits or generic defaults',()=>{
    const item=entry('1'),captured=visit(item),record=score(item),original=assignment(item),later={...assignment(item,'two'),id:'reviewed',sequence:2,previousId:original.id,at:'1900-01-01T00:00:00.000Z'};
    const originalBytes=JSON.stringify({item,captured,record,original});
    const row=standings([item],[record],preset,'single',round.id,[captured],{round,assignments:[later,original],schemes:[scheme]})[0];
    expect(row).toMatchObject({total:27,rank:1,classificationStatus:'eligible'});
    expect(JSON.parse(row.divisionKey).at(-1)).toBe('two');
    expect(JSON.stringify({item,captured,record,original})).toBe(originalBytes);
    // Bootstrap intentionally redacts captured private field inputs for scorers.
    expect(standings([item],[record],preset,'single',round.id,[captured],{round,assignments:[{...original,values:[]},{...later,values:[]}],schemes:[scheme]})[0].divisionKey).toBe(row.divisionKey);
  });
  it('ignores old division text only, preserving unknown and mixed physical shooting context',()=>{
    const item=entry('1'),first=visit(item),second={...first,id:'second-visit',sequence:2,previousVisitId:first.id,firstEnd:2,setup:{...first.setup!,division:'Later legacy text'}};
    const records=[score(item),{...score(item),id:'end-two',end:2,laneVisitId:second.id}],long={...preset,ends:2},options={round,assignments:[assignment(item)],schemes:[scheme]};
    expect(standings([item],records,long,'single',round.id,[first,second],options)[0]).toMatchObject({rank:1,contextStatus:'known',classificationStatus:'eligible',total:54});
    const key=JSON.stringify(['classification',scheme.id,scheme.version,'one']);
    expect(standings([item],records,long,'single',round.id,[first,{...second,distance:30}],options)[0]).toMatchObject({rank:null,contextStatus:'mixed',divisionKey:key,total:54});
    expect(standings([item],[{...score(item),laneVisitId:undefined}],preset,'single',round.id,[first],options)[0]).toMatchObject({rank:null,contextStatus:'unknown',divisionKey:key,total:27});
    expect(standings([item],[score(item)],preset,'single',round.id,undefined,options)[0]).toMatchObject({rank:null,contextStatus:'unchecked',divisionKey:key});
  });
  it('keeps hidden independent partner marks out of classified anonymous totals, ranks and gaps',()=>{
    const entries=['1','2'].map(entry),records=entries.flatMap((item,index)=>[score(item,index===0?'10':'9'),{...score(item,index===0?'10':'9'),id:'partner-'+item.id,keeperId:'partner',slot:'B' as const,...(index===0?{marks:[{id:'partial',symbol:'10'}]}:{})}]);
    const rows=publicStandings(entries,records,preset,'double',round.id,entries.map(visit),{round,assignments:entries.map(item=>assignment(item)),schemes:[scheme]});
    expect(rows.find(row=>row.entryId==='1')).toMatchObject({total:null,rank:null,gap:null,status:'awaiting',divisionKey:rows.find(row=>row.entryId==='2')!.divisionKey});
    expect(rows.find(row=>row.entryId==='2')).toMatchObject({total:27,rank:1,gap:0,status:'valid'});
  });
});
