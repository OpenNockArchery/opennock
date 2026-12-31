import {describe,it,expect} from 'vitest';
import {divisionPath,effectiveDivisionSetup,evaluateClassification,isClassificationDate,latestClassification,validateClassificationScheme,validateFieldDefinition,validateFieldValue,type CapturedFieldValue,type ClassificationAssignment,type ClassificationScheme,type FieldDefinition} from '../src/domain/classification';
import {classificationAssignmentSchema,classificationSchemeSchema,fieldDefinitionSchema,profileFieldValueSchema} from '../src/server/classification-schema';

const field=(change:Partial<FieldDefinition>={}):FieldDefinition=>({id:'experience',version:1,name:'Experience',description:'Local coaching level',type:'choice',options:[{id:'new',label:'New'},{id:'established',label:'Established'}],scope:'site',placement:'both',editors:['admin'],...change});
const age=field({id:'age-band',name:'Age band',options:[{id:'junior',label:'Junior'},{id:'senior',label:'Senior'}]});
const fields=[age,field()];
const setup:ClassificationAssignment['setup']={bow:'Recurve',distance:18,unit:'m',face:'40 cm'};
const scheme=(change:Partial<ClassificationScheme>={}):ClassificationScheme=>({id:'scheme',version:1,eventId:'event',name:'Club divisions',referenceDate:'2026-11-21',bindings:[{id:'age',label:'Age band',fieldId:'age-band',fieldVersion:1},{id:'level',label:'Experience',fieldId:'experience',fieldVersion:1}],defaults:{distance:18,unit:'m',face:'40 cm'},nodes:[
  {id:'junior',parentId:null,label:'Junior',order:0,conditions:[{bindingId:'age',op:'eq',value:'junior'}]},
  {id:'senior',parentId:null,label:'Senior',order:1,conditions:[{bindingId:'age',op:'eq',value:'senior'}]},
  {id:'junior-recurve',parentId:'junior',label:'Recurve',order:0,conditions:[{bindingId:'level',op:'eq',value:'new'}],setup:{bow:'Recurve'}},
  {id:'senior-recurve',parentId:'senior',label:'Recurve',order:0,conditions:[],setup:{bow:'Recurve'}},
],...change});
const value=(bindingId:string,fieldId:string,content:CapturedFieldValue['value']):CapturedFieldValue=>({bindingId,fieldId,fieldVersion:1,value:content,source:'entry',capturedAt:'2026-11-21T10:00:00.000Z'});
const values=[value('age','age-band','junior'),value('level','experience','new')];
const assignment=(change:Partial<ClassificationAssignment>={}):ClassificationAssignment=>({id:'first',eventId:'event',roundId:'round',entryId:'entry',scheme:{id:'scheme',version:1},sequence:1,divisionId:'junior-recurve',path:['Junior','Recurve'],status:'eligible',issues:[],values,setup,actorId:'organizer',at:'2026-11-21T10:00:00.000Z',reason:'Entry classification confirmed.',requestHash:'hash',...change});

describe('typed field definitions and explicit mappings',()=>{
  it('validates all primitive types without implicit conversion or unknown choice labels',()=>{
    expect(validateFieldDefinition(field())).toEqual([]);
    expect(validateFieldValue(field(),'new')).toEqual([]);
    expect(validateFieldValue(field(),'New')).not.toEqual([]);
    expect(validateFieldValue(field(),null)).toEqual([]);
    const number=field({type:'number',options:[]}),boolean=field({type:'boolean',options:[]}),date=field({type:'date',options:[]});
    expect(validateFieldValue(number,0)).toEqual([]);
    for(const invalid of ['0',true,NaN,Infinity,1e13,undefined])expect(validateFieldValue(number,invalid)).not.toEqual([]);
    expect(validateFieldValue(boolean,false)).toEqual([]);
    for(const invalid of ['false',0,1])expect(validateFieldValue(boolean,invalid)).not.toEqual([]);
    expect(validateFieldValue(date,'2024-02-29')).toEqual([]);
    for(const invalid of ['2023-02-29','2026-11-31','2026-1-01','0000-01-01',new Date('2026-01-01')])expect(validateFieldValue(date,invalid)).not.toEqual([]);
    expect(isClassificationDate('1900-02-29')).toBe(false);
    expect(isClassificationDate('2000-02-29')).toBe(true);
  });
  it('enforces ownership, allowed values, editors and inclusive effective dates',()=>{
    expect(validateFieldDefinition(field({scope:'club'}))).not.toEqual([]);
    expect(validateFieldDefinition(field({scope:'club',clubId:'club-one'}))).toEqual([]);
    expect(validateFieldDefinition(field({clubId:'club-one'}))).not.toEqual([]);
    expect(validateFieldDefinition(field({editors:['admin','admin']}))).not.toEqual([]);
    expect(validateFieldDefinition(field({options:[{id:'same',label:'One'},{id:'same',label:'Two'}]}))).not.toEqual([]);
    const timed=field({effectiveFrom:'2026-01-01',effectiveUntil:'2026-12-31'});
    expect(validateFieldValue(timed,'new','2026-01-01')).toEqual([]);
    expect(validateFieldValue(timed,'new','2026-12-31')).toEqual([]);
    expect(validateFieldValue(timed,'new','2027-01-01')).not.toEqual([]);
    expect(validateFieldDefinition(field({effectiveFrom:'2026-12-31',effectiveUntil:'2026-01-01'}))).not.toEqual([]);
  });
  it('accepts explicit source identities and choice translations, rejecting label-based or type-converting mappings',()=>{
    const source=field({id:'other-level',scope:'club',clubId:'other-club',placement:'profile',options:[{id:'beginner',label:'New'}]});
    const mapped=scheme({bindings:[scheme().bindings[0],{...scheme().bindings[1],source:{fieldId:source.id,fieldVersion:1},valueMap:{beginner:'new'}}]});
    expect(validateClassificationScheme(mapped,[...fields,source])).toEqual([]);
    expect(validateClassificationScheme({...mapped,bindings:[mapped.bindings[0],{...mapped.bindings[1],valueMap:{New:'new'}}]},[...fields,source])).not.toEqual([]);
    expect(validateClassificationScheme({...mapped,bindings:[mapped.bindings[0],{...mapped.bindings[1],source:undefined}]},[...fields,source])).not.toEqual([]);
    expect(validateClassificationScheme(mapped,[...fields,{...source,type:'text',options:[]}])).not.toEqual([]);
    expect(validateClassificationScheme(mapped,[...fields,{...source,placement:'entry'}])).not.toEqual([]);
    expect(validateClassificationScheme(mapped,fields)).not.toEqual([]);
    expect(validateClassificationScheme({...mapped,bindings:[mapped.bindings[0],{...mapped.bindings[1],valueMap:undefined}]},[...fields,source])).not.toEqual([]);
    expect(validateClassificationScheme(mapped,[...fields,{...source,effectiveUntil:'2026-01-01'}])).not.toEqual([]);
    expect(validateClassificationScheme(scheme(),[age,{...field(),placement:'profile'}])).not.toEqual([]);
    expect(validateClassificationScheme({...mapped,bindings:[mapped.bindings[0],{...mapped.bindings[1],source:{fieldId:'experience',fieldVersion:1},valueMap:undefined}]},fields)).toEqual([]);
  });
});

describe('nested event eligibility',()=>{
  it('combines independent age and experience fields and keeps identical leaf labels distinct',()=>{
    expect(validateClassificationScheme(scheme(),fields)).toEqual([]);
    expect(evaluateClassification(scheme(),fields,values,setup)).toEqual({status:'eligible',divisionId:'junior-recurve',path:['Junior','Recurve'],issues:[]});
    expect(evaluateClassification(scheme(),fields,[value('age','age-band','senior')],setup)).toEqual({status:'eligible',divisionId:'senior-recurve',path:['Senior','Recurve'],issues:[]});
    expect(divisionPath(scheme(),'junior-recurve')).toEqual(['Junior','Recurve']);
    expect(divisionPath(scheme(),'senior-recurve')).toEqual(['Senior','Recurve']);
    expect(effectiveDivisionSetup(scheme(),'junior-recurve')).toEqual(setup);
  });
  it('distinguishes unknown, ineligible and conflicting values and never selects a first matching leaf',()=>{
    expect(evaluateClassification(scheme(),fields,[],setup).status).toBe('unknown');
    expect(evaluateClassification(scheme(),fields,[value('age','age-band','junior'),value('level','experience',null)],setup).status).toBe('unknown');
    expect(evaluateClassification(scheme(),fields,[value('age','age-band','junior'),value('level','experience','established')],setup).status).toBe('ineligible');
    expect(evaluateClassification(scheme(),fields,[...values,values[0]],setup).status).toBe('conflict');
    expect(evaluateClassification(scheme(),fields,[{...values[0],fieldVersion:2},values[1]],setup).status).toBe('conflict');
    const overlap=scheme({nodes:[...scheme().nodes,{id:'other',parentId:'junior',label:'Other award',order:2,conditions:[],setup:{bow:'Recurve'}}]});
    expect(evaluateClassification(overlap,fields,values,setup).status).toBe('conflict');
    expect(evaluateClassification(overlap,fields,[value('age','age-band','junior')],setup).status).toBe('unknown');
  });
  it('inherits ancestor conditions and setup, permits declared child overrides, and excludes incompatible shooting setup',()=>{
    const changed=scheme({nodes:scheme().nodes.map(node=>node.id==='junior'?{...node,setup:{distance:12}}:node.id==='junior-recurve'?{...node,setup:{bow:'Recurve',face:'60 cm'}}:node)});
    expect(effectiveDivisionSetup(changed,'junior-recurve')).toEqual({bow:'Recurve',distance:12,unit:'m',face:'60 cm'});
    expect(evaluateClassification(changed,fields,values,{bow:'Recurve',distance:12,unit:'m',face:'60 cm'}).status).toBe('eligible');
    expect(evaluateClassification(changed,fields,values,setup).status).toBe('ineligible');
    expect(evaluateClassification(scheme(),fields,values,{...setup,unit:'yd'}).status).toBe('ineligible');
    expect(evaluateClassification(scheme(),fields,values,{...setup,bow:'Compound'}).status).toBe('ineligible');
    expect(evaluateClassification(scheme(),fields,values,{...setup,distance:0}).status).toBe('unknown');
  });
  it('pins event-specific rules, value versions and reference dates without reading mutable profiles',()=>{
    const eventTwo=scheme({id:'scheme-two',eventId:'event-two',nodes:scheme().nodes.map(node=>node.id==='junior-recurve'?{...node,id:'junior-other',label:'Club B development'}:node)});
    const first=evaluateClassification(scheme(),fields,values,setup),second=evaluateClassification(eventTwo,fields,values,setup);
    expect(first.path).toEqual(['Junior','Recurve']);
    expect(second.path).toEqual(['Junior','Club B development']);
    const renamed=field({version:2,name:'Updated experience',options:[{id:'new',label:'Developing'}]});
    expect(evaluateClassification(scheme(),[...fields,renamed],values,setup)).toEqual(first);
    expect(evaluateClassification(scheme(),[age,renamed],values,setup).status).toBe('conflict');
  });
  it('checks age only on explicit date fields and the declared reference date, including birthday boundaries',()=>{
    const birth=field({id:'birth',type:'date',options:[]});
    const ageScheme=scheme({bindings:[{id:'age-date',label:'Optional birth date',fieldId:'birth',fieldVersion:1}],nodes:[{id:'under18',parentId:null,label:'Under 18',order:0,conditions:[{bindingId:'age-date',op:'age-lte',value:17}]},{id:'adult',parentId:null,label:'Adult',order:1,conditions:[{bindingId:'age-date',op:'age-gte',value:18}]}]});
    expect(evaluateClassification(ageScheme,[birth],[value('age-date','birth','2008-11-22')],setup).divisionId).toBe('under18');
    expect(evaluateClassification(ageScheme,[birth],[value('age-date','birth','2008-11-21')],setup).divisionId).toBe('adult');
    expect(evaluateClassification({...ageScheme,referenceDate:'2026-11-22'},[birth],[value('age-date','birth','2008-11-22')],setup).divisionId).toBe('adult');
    expect(evaluateClassification(ageScheme,[birth],[value('age-date','birth','2027-01-01')],setup).status).toBe('unknown');
    expect(validateClassificationScheme(ageScheme,[{...birth,type:'number'}])).not.toEqual([]);
    expect(evaluateClassification(scheme(),fields,values,setup).status).toBe('eligible'); // An age band needs no birth date.
  });
  it('uses strict numeric boundaries and reserved bow equality/membership conditions',()=>{
    const years=field({id:'years',type:'number',options:[]});
    const bounded=scheme({bindings:[{id:'years',label:'Years of participation',fieldId:'years',fieldVersion:1}],nodes:[{id:'beginner',parentId:null,label:'Beginner',order:0,conditions:[{bindingId:'years',op:'gte',value:0},{bindingId:'years',op:'lte',value:2},{bindingId:'$bow',op:'in',value:['Recurve','Barebow']}]}]});
    for(const number of [0,1,2])expect(evaluateClassification(bounded,[years],[value('years','years',number)],setup).status).toBe('eligible');
    for(const number of [-1,2.1])expect(evaluateClassification(bounded,[years],[value('years','years',number)],setup).status).toBe('ineligible');
    expect(evaluateClassification(bounded,[years],[value('years','years','2')],setup).status).toBe('conflict');
    expect(validateClassificationScheme({...bounded,nodes:[{...bounded.nodes[0],conditions:[{bindingId:'$bow',op:'gte',value:'Recurve'}]}]},[years])).not.toEqual([]);
  });
  it('rejects malformed definitions, condition types, hierarchy cycles, missing parents and duplicate identities',()=>{
    const valid=scheme();
    const candidates=[{...valid,nodes:[...valid.nodes,valid.nodes[0]]},{...valid,nodes:valid.nodes.map(node=>node.id==='junior'?{...node,parentId:'junior-recurve'}:node)},{...valid,nodes:valid.nodes.map(node=>node.id==='junior'?{...node,parentId:'absent'}:node)},{...valid,bindings:[...valid.bindings,valid.bindings[0]]},{...valid,nodes:valid.nodes.map(node=>node.id==='junior'?{...node,conditions:[{bindingId:'age',op:'gte' as const,value:'junior'}]}:node)}];
    for(const candidate of candidates){expect(validateClassificationScheme(candidate,fields).length).toBeGreaterThan(0);expect(evaluateClassification(candidate,fields,values,setup).status).toBe('conflict');}
    expect(divisionPath(candidates[1],'junior-recurve')).toEqual([]);
    expect(effectiveDivisionSetup(candidates[2],'junior-recurve')).toBeNull();
    const nodes=Array.from({length:21},(_,i)=>({id:String(i),parentId:i?String(i-1):null,label:String(i),order:i,conditions:[]}));
    expect(validateClassificationScheme({...valid,nodes},fields)).not.toEqual([]);
  });
});

describe('append-only classification history and transport schemas',()=>{
  it('resolves connected corrections in sequence order independent of clocks and array order',()=>{
    const first=assignment(),second=assignment({id:'second',sequence:2,previousId:'first',at:'2026-01-01T00:00:00.000Z'}),third=assignment({id:'third',sequence:3,previousId:'second',at:'2020-01-01T00:00:00.000Z'});
    const scope={eventId:'event',roundId:'round',entryId:'entry'};
    for(const history of [[first,second,third],[third,first,second],[second,third,first]])expect(latestClassification(history,scope)).toEqual({status:'resolved',assignment:third});
    expect(latestClassification([first,assignment({id:'unrelated',roundId:'elsewhere'})],scope)).toEqual({status:'resolved',assignment:first});
    expect(latestClassification([],{...scope,roundId:'unknown'}).status).toBe('missing');
  });
  it('retains ambiguous forks, missing predecessors, competing originals and rewritten identities',()=>{
    const first=assignment(),second=assignment({id:'second',sequence:2,previousId:'first'}),scope={eventId:'event',roundId:'round',entryId:'entry'};
    for(const history of [[first,first],[first,assignment({id:'other'})],[second],[first,second,assignment({id:'fork',sequence:2,previousId:'first'})],[first,assignment({id:'gap',sequence:3,previousId:'first'})],[assignment({previousId:'self'})]])expect(latestClassification(history,scope).status).toBe('ambiguous');
  });
  it('validates strict serialized records and does not coerce or silently discard unknown fields',()=>{
    expect(fieldDefinitionSchema.safeParse(field()).success).toBe(true);
    expect(classificationSchemeSchema.safeParse(scheme()).success).toBe(true);
    expect(classificationAssignmentSchema.safeParse(assignment()).success).toBe(true);
    expect(profileFieldValueSchema.safeParse({id:'value',personId:'person',fieldId:'experience',fieldVersion:1,value:'new',actorId:'organizer',at:'2026-11-21T10:00:00.000Z'}).success).toBe(true);
    expect(fieldDefinitionSchema.safeParse({...field(),version:'1'}).success).toBe(false);
    expect(fieldDefinitionSchema.safeParse({...field(),secret:'must not be ignored'}).success).toBe(false);
    expect(classificationSchemeSchema.safeParse({...scheme(),bindings:[{...scheme().bindings[0],id:'$bow'}]}).success).toBe(false);
    expect(classificationAssignmentSchema.safeParse(assignment({sequence:2})).success).toBe(false);
    expect(classificationAssignmentSchema.safeParse(assignment({status:'unknown'})).success).toBe(false);
    expect(classificationAssignmentSchema.safeParse(assignment({status:'unknown',divisionId:null,path:[],issues:['Not known yet.']})).success).toBe(true);
    expect(classificationAssignmentSchema.safeParse(assignment({values:[values[0],values[0]]})).success).toBe(false);
    expect(classificationAssignmentSchema.safeParse(assignment({setup:{...setup,distance:0}})).success).toBe(true);
    expect(classificationAssignmentSchema.safeParse(assignment({impact:{before:[{entryId:'entry',division:'Junior',divisionKey:'junior',rank:1,total:-1,status:'valid'}],after:[]}})).success).toBe(true);
  });
});
