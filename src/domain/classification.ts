export type FieldPrimitive = string | number | boolean;
export interface DefinitionRef {id:string;version:number}
export interface FieldDefinition extends DefinitionRef {name:string;description:string;type:'text'|'number'|'boolean'|'date'|'choice';options:{id:string;label:string}[];scope:'site'|'club';clubId?:string;placement:'profile'|'entry'|'both';editors:('admin'|'coach'|'guardian')[];effectiveFrom?:string;effectiveUntil?:string}
export interface ProfileFieldValue {id:string;personId:string;fieldId:string;fieldVersion:number;value:FieldPrimitive|null;actorId:string;at:string}
export interface ClassificationBinding {id:string;label:string;fieldId:string;fieldVersion:number;source?:{fieldId:string;fieldVersion:number};valueMap?:Record<string,string>}
export interface EligibilityCondition {bindingId:string;op:'eq'|'in'|'gte'|'lte'|'age-gte'|'age-lte';value:FieldPrimitive|FieldPrimitive[]}
export interface DivisionSetup {bow?:string;distance?:number;unit?:'m'|'yd';face?:string}
export interface DivisionNode {id:string;parentId:string|null;label:string;order:number;conditions:EligibilityCondition[];setup?:DivisionSetup}
export interface ClassificationScheme extends DefinitionRef {eventId?:string;name:string;referenceDate:string;bindings:ClassificationBinding[];nodes:DivisionNode[];defaults?:DivisionSetup;sourceTemplate?:DefinitionRef}
export interface CapturedFieldValue {bindingId:string;fieldId:string;fieldVersion:number;value:FieldPrimitive|null;source:'profile'|'entry';sourceValueId?:string;sourceFieldId?:string;sourceFieldVersion?:number;sourceValueVersion?:number;capturedAt:string}
export type ClassificationStatus='eligible'|'ineligible'|'unknown'|'conflict';
export interface ClassificationRanking {entryId:string;division:string;divisionKey:string;rank:number|null;total:number;status:string}
export interface ClassificationAssignment {id:string;eventId:string;roundId:string;entryId:string;scheme:DefinitionRef;sequence:number;previousId?:string;divisionId:string|null;path:string[];status:ClassificationStatus;issues:string[];values:CapturedFieldValue[];setup:{bow:string;distance:number;unit:'m'|'yd';face:string};actorId:string;at:string;reason:string;requestHash:string;impact?:{before:ClassificationRanking[];after:ClassificationRanking[];publishedSnapshotId?:string}}

export interface ClassificationEvaluation {status:ClassificationStatus;divisionId:string|null;path:string[];issues:string[]}
export interface ClassificationScope {eventId:string;roundId:string;entryId:string}
export type LatestClassification = {status:'resolved';assignment:ClassificationAssignment}|{status:'missing'|'ambiguous';reason:string};
const nonempty=(value:unknown,max=200):value is string=>typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=max;
const version=(value:unknown)=>Number.isSafeInteger(value)&&Number(value)>0;
const sameRef=(a:DefinitionRef,b:DefinitionRef)=>a.id===b.id&&a.version===b.version;
const fieldFor=(fields:readonly FieldDefinition[],ref:DefinitionRef)=>fields.find(field=>sameRef(field,ref));
/** Calendar dates are strict, timezone-free dates, including leap-day validation. */
export function isClassificationDate(value:unknown):value is string {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const [year,month,day]=value.split('-').map(Number);
  if(year<1||month<1||month>12||day<1)return false;
  const leap=year%4===0&&(year%100!==0||year%400===0);
  return day<=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31][month-1];
}

export function validateFieldDefinition(field:FieldDefinition):string[] {
  const issues:string[]=[];
  if(!field||typeof field!=='object')return ['A participant field definition is required.'];
  if(!nonempty(field.id)||!version(field.version))issues.push('A field needs a stable identity and positive version.');
  if(!nonempty(field.name)||typeof field.description!=='string'||field.description.length>2000)issues.push('A field needs a name and a description of at most 2,000 characters.');
  if(!['text','number','boolean','date','choice'].includes(field.type))issues.push('The field type is unsupported.');
  if(!['site','club'].includes(field.scope)||(field.scope==='club'?!nonempty(field.clubId):field.clubId!==undefined))issues.push('Club fields need an explicit club identity; site fields cannot claim a club.');
  if(!['profile','entry','both'].includes(field.placement))issues.push('Choose the permitted profile or entry placement.');
  if(!Array.isArray(field.editors)||!field.editors.length||field.editors.length>3||new Set(field.editors).size!==field.editors.length||field.editors.some(editor=>!['admin','coach','guardian'].includes(editor)))issues.push('Declare distinct permitted field-value editors.');
  if(!Array.isArray(field.options)||field.options.length>100)issues.push('A field supports at most 100 allowed choices.');
  else if(field.type==='choice'){
    if(!field.options.length||field.options.some(option=>!option||!nonempty(option.id)||!nonempty(option.label))||new Set(field.options.map(option=>option?.id)).size!==field.options.length)issues.push('Choice values need distinct stable identities and readable labels.');
  }else if(field.options.length)issues.push('Only choice fields declare allowed choices.');
  if(field.effectiveFrom!==undefined&&!isClassificationDate(field.effectiveFrom)||field.effectiveUntil!==undefined&&!isClassificationDate(field.effectiveUntil))issues.push('Field effective dates must be valid calendar dates.');
  if(field.effectiveFrom&&field.effectiveUntil&&field.effectiveFrom>field.effectiveUntil)issues.push('A field cannot end before it becomes effective.');
  return issues;
}

/** Null is explicitly unknown. No coercion of imported strings, dates or booleans. */
export function validateFieldValue(field:FieldDefinition,value:unknown,referenceDate?:string):string[] {
  const issues:string[]=[];
  if(referenceDate!==undefined){
    if(!isClassificationDate(referenceDate))issues.push('The classification reference date is invalid.');
    else if(field.effectiveFrom&&referenceDate<field.effectiveFrom||field.effectiveUntil&&referenceDate>field.effectiveUntil)issues.push('This field version is not effective on the reference date.');
  }
  if(value===null)return issues;
  const valid=field.type==='text'?typeof value==='string'&&value.length<=1000:
    field.type==='number'?typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=1e12:
    field.type==='boolean'?typeof value==='boolean':field.type==='date'?isClassificationDate(value):
    field.type==='choice'?typeof value==='string'&&field.options.some(option=>option.id===value):false;
  if(!valid)issues.push(`The value does not match the ${field.type} field definition.`);
  return issues;
}

function setupIssues(setup:DivisionSetup|undefined):string[] {
  if(setup===undefined)return [];
  if(!setup||typeof setup!=='object'||Array.isArray(setup))return ['Division setup must contain declared shooting settings.'];
  return [
    ...(setup.bow!==undefined&&!nonempty(setup.bow)?['Division bow must be a nonempty label.']:[]),
    ...(setup.distance!==undefined&&(!Number.isFinite(setup.distance)||setup.distance<=0||setup.distance>1000)?['Division distance must be positive and at most 1,000.']:[]),
    ...(setup.unit!==undefined&&!['m','yd'].includes(setup.unit)?['Division distance unit must be m or yd.']:[]),
    ...(setup.face!==undefined&&!nonempty(setup.face)?['Division face must be a nonempty label.']:[]),
  ];
}

function ancestry(scheme:ClassificationScheme,id:string):DivisionNode[]|null {
  if(!Array.isArray(scheme.nodes))return null;
  const result:DivisionNode[]=[],seen=new Set<string>();let current:string|null=id;
  while(current!==null){
    if(seen.has(current)||result.length>=20)return null;
    const matches=scheme.nodes.filter(node=>node.id===current);
    if(matches.length!==1)return null;
    const node=matches[0];seen.add(current);result.unshift(node);current=node.parentId;
  }
  return result;
}

export function divisionPath(scheme:ClassificationScheme,id:string):string[] {return ancestry(scheme,id)?.map(node=>node.label)??[];}
export function effectiveDivisionSetup(scheme:ClassificationScheme,id:string):DivisionSetup|null {
  const parents=ancestry(scheme,id);return parents?Object.assign({},scheme.defaults,...parents.map(node=>node.setup)):null;
}

export function validateClassificationScheme(scheme:ClassificationScheme,fields:readonly FieldDefinition[]):string[] {
  const issues:string[]=[];
  if(!scheme||typeof scheme!=='object')return ['A classification scheme is required.'];
  if(!nonempty(scheme.id)||!version(scheme.version)||!nonempty(scheme.name)||scheme.eventId!==undefined&&!nonempty(scheme.eventId))issues.push('A scheme needs a stable identity, positive version, name and valid event scope.');
  if(!isClassificationDate(scheme.referenceDate))issues.push('Declare a valid classification reference date.');
  if(scheme.sourceTemplate&&(!nonempty(scheme.sourceTemplate.id)||!version(scheme.sourceTemplate.version)))issues.push('The source template needs an exact identity and version.');
  if(!Array.isArray(scheme.bindings)||scheme.bindings.length>100||!Array.isArray(scheme.nodes)||!scheme.nodes.length||scheme.nodes.length>500)return [...issues,'A scheme supports at most 100 fields and 1–500 division nodes.'];
  if(new Set(scheme.bindings.map(binding=>binding?.id)).size!==scheme.bindings.length)issues.push('Event field identities must be distinct.');
  const bindings=new Map(scheme.bindings.map(binding=>[binding.id,binding]));
  for(const binding of scheme.bindings){
    if(!binding||!nonempty(binding.id)||binding.id==='$bow'||!nonempty(binding.label)||!nonempty(binding.fieldId)||!version(binding.fieldVersion)){issues.push('An event field binding has an invalid identity or version.');continue;}
    const matches=fields.filter(field=>field.id===binding.fieldId&&field.version===binding.fieldVersion),field=matches[0];
    if(matches.length!==1){issues.push(`Field ${binding.label} needs one available definition version.`);continue;}
    issues.push(...validateFieldDefinition(field).map(issue=>`${binding.label}: ${issue}`));
    issues.push(...validateFieldValue(field,null,scheme.referenceDate).map(issue=>`${binding.label}: ${issue}`));
    if(field.placement==='profile'&&!binding.source)issues.push(`Field ${binding.label} requires an explicit profile source binding.`);
    if(binding.source){
      const sources=fields.filter(field=>field.id===binding.source!.fieldId&&field.version===binding.source!.fieldVersion),source=sources[0];
      if(sources.length!==1||source.placement==='entry'){issues.push(`Field ${binding.label} needs one explicit profile source definition.`);continue;}
      issues.push(...validateFieldDefinition(source).map(issue=>`${binding.label} source: ${issue}`));
      issues.push(...validateFieldValue(source,null,scheme.referenceDate).map(issue=>`${binding.label} source: ${issue}`));
      if(source.type!==field.type)issues.push(`Field ${binding.label} cannot implicitly convert its source type.`);
      if(source.type==='choice'&&field.type==='choice'&&!sameRef(source,field)&&binding.valueMap===undefined)issues.push(`Field ${binding.label} needs an explicit choice mapping between different definition versions.`);
      if(binding.valueMap!==undefined){
        if(field.type!=='choice'||source.type!=='choice'||!binding.valueMap||typeof binding.valueMap!=='object'||Array.isArray(binding.valueMap)||Object.keys(binding.valueMap).length>100)issues.push(`Field ${binding.label} only maps explicit choice identities.`);
        else for(const [from,to] of Object.entries(binding.valueMap))if(!source.options.some(option=>option.id===from)||!field.options.some(option=>option.id===to))issues.push(`Field ${binding.label} has an unknown source or target choice identity.`);
      }
    }else if(binding.valueMap!==undefined)issues.push(`Field ${binding.label} needs an explicit source before mapping values.`);
  }
  if(new Set(scheme.nodes.map(node=>node?.id)).size!==scheme.nodes.length)issues.push('Division identities must be distinct.');
  issues.push(...setupIssues(scheme.defaults));
  for(const node of scheme.nodes){
    if(!node||!nonempty(node.id)||!nonempty(node.label)||node.parentId!==null&&!nonempty(node.parentId)||!Number.isSafeInteger(node.order)||node.order<0||node.order>10000){issues.push('A division needs a valid identity, label, parent and display order.');continue;}
    if(!ancestry(scheme,node.id))issues.push(`Division ${node.label} has a missing parent, cycle or hierarchy deeper than 20 levels.`);
    issues.push(...setupIssues(node.setup).map(issue=>`${node.label}: ${issue}`));
    if(!Array.isArray(node.conditions)||node.conditions.length>100){issues.push(`Division ${node.label} supports at most 100 eligibility conditions.`);continue;}
    for(const condition of node.conditions){
      if(!condition||!['eq','in','gte','lte','age-gte','age-lte'].includes(condition.op)){issues.push(`Division ${node.label} uses an unsupported eligibility condition.`);continue;}
      const binding=bindings.get(condition.bindingId),field=binding&&fieldFor(fields,{id:binding.fieldId,version:binding.fieldVersion});
      if(condition.bindingId==='$bow'){
        const values=condition.op==='in'&&Array.isArray(condition.value)?condition.value:[condition.value];
        if(!['eq','in'].includes(condition.op)||condition.op==='eq'&&Array.isArray(condition.value)||condition.op==='in'&&!Array.isArray(condition.value)||!values.length||values.length>100||values.some(value=>!nonempty(value)))issues.push(`Division ${node.label} can compare bow only with eq or in and explicit bow labels.`);
        continue;
      }
      if(!field){issues.push(`Division ${node.label} refers to an undeclared event field.`);continue;}
      if(condition.op==='age-gte'||condition.op==='age-lte'){
        if(field.type!=='date'||typeof condition.value!=='number'||!Number.isSafeInteger(condition.value)||condition.value<0||condition.value>150)issues.push(`Division ${node.label} needs a date field and age from 0 to 150 for age conditions.`);
      }else if(condition.op==='in'){
        if(!Array.isArray(condition.value)||!condition.value.length||condition.value.length>100||condition.value.some(value=>validateFieldValue(field,value).length))issues.push(`Division ${node.label} has invalid allowed field values.`);
      }else if(Array.isArray(condition.value)||validateFieldValue(field,condition.value).length||(['gte','lte'].includes(condition.op)&&!['number','date'].includes(field.type)))issues.push(`Division ${node.label} has an incompatible typed comparison.`);
    }
  }
  return [...new Set(issues)];
}

function ageOn(date:string,referenceDate:string):number|null {
  if(!isClassificationDate(date)||date>referenceDate)return null;
  const [year,month,day]=date.split('-').map(Number),[refYear,refMonth,refDay]=referenceDate.split('-').map(Number);
  return refYear-year-(refMonth<month||refMonth===month&&refDay<day?1:0);
}

/** Three-valued evaluation: a false condition excludes a leaf despite other unknowns. */
export function evaluateClassification(scheme:ClassificationScheme,fields:readonly FieldDefinition[],values:readonly CapturedFieldValue[],setup:ClassificationAssignment['setup']):ClassificationEvaluation {
  const unresolved=(status:Exclude<ClassificationStatus,'eligible'>,issues:string[]):ClassificationEvaluation=>({status,divisionId:null,path:[],issues:[...new Set(issues)]});
  const invalid=validateClassificationScheme(scheme,fields);
  if(invalid.length)return unresolved('conflict',invalid);
  const captured=new Map<string,CapturedFieldValue>(),bindings=new Map(scheme.bindings.map(binding=>[binding.id,binding]));
  for(const value of values){
    const binding=bindings.get(value.bindingId);
    if(captured.has(value.bindingId))return unresolved('conflict',['The same event field has competing captured values.']);
    if(!binding||value.fieldId!==binding.fieldId||value.fieldVersion!==binding.fieldVersion)return unresolved('conflict',['A captured field does not match the pinned event definition.']);
    const errors=validateFieldValue(fieldFor(fields,{id:binding.fieldId,version:binding.fieldVersion})!,value.value,scheme.referenceDate);
    if(errors.length)return unresolved('conflict',errors.map(issue=>`${binding.label}: ${issue}`));
    captured.set(value.bindingId,value);
  }
  const eligible:DivisionNode[]=[],unknown:DivisionNode[]=[],missing=new Set<string>();
  const parents=new Set(scheme.nodes.flatMap(node=>node.parentId?[node.parentId]:[]));
  for(const node of scheme.nodes.filter(node=>!parents.has(node.id))){
    const chain=ancestry(scheme,node.id)!,requirements=effectiveDivisionSetup(scheme,node.id)!;
    let excluded=false,uncertain=false;const leafMissing=new Set<string>();
    for(const [key,value] of Object.entries(requirements)){
      const actual=setup?.[key as keyof DivisionSetup];
      if(actual===undefined||actual===null||actual===''||key==='distance'&&actual===0){uncertain=true;leafMissing.add(`Actual ${key} is missing.`);}
      else if(actual!==value)excluded=true;
    }
    for(const condition of chain.flatMap(parent=>parent.conditions)){
      const value=condition.bindingId==='$bow'?setup?.bow:captured.get(condition.bindingId)?.value;
      if(value===null||value===undefined||value===''){uncertain=true;leafMissing.add(`${condition.bindingId==='$bow'?'Actual bow':bindings.get(condition.bindingId)!.label} is missing.`);continue;}
      if(condition.op==='age-gte'||condition.op==='age-lte'){
        const age=ageOn(value as string,scheme.referenceDate);
        if(age===null){uncertain=true;leafMissing.add('Age cannot be established on the declared reference date.');}
        else if(condition.op==='age-gte'?age<(condition.value as number):age>(condition.value as number))excluded=true;
      }else if(condition.op==='eq'&&value!==condition.value||condition.op==='in'&&!(condition.value as FieldPrimitive[]).includes(value)||condition.op==='gte'&&(value as string|number)<(condition.value as string|number)||condition.op==='lte'&&(value as string|number)>(condition.value as string|number))excluded=true;
    }
    if(!excluded){(uncertain?unknown:eligible).push(node);if(uncertain)for(const issue of leafMissing)missing.add(issue);}
  }
  if(eligible.length>1)return unresolved('conflict',['More than one division is eligible. Review the declared division rules.']);
  if(unknown.length)return unresolved('unknown',[...missing,'Missing classification prevents a unique eligible division.']);
  if(!eligible.length)return unresolved('ineligible',['No division matches the captured values and actual shooting setup.']);
  return {status:'eligible',divisionId:eligible[0].id,path:divisionPath(scheme,eligible[0].id),issues:[]};
}

/** A single connected append-only chain determines the current ruling, never clocks. */
export function latestClassification(assignments:readonly ClassificationAssignment[],scope:ClassificationScope):LatestClassification {
  const history=assignments.filter(item=>item.eventId===scope.eventId&&item.roundId===scope.roundId&&item.entryId===scope.entryId);
  if(!history.length)return {status:'missing',reason:'No classification has been captured for this entry and round.'};
  const ambiguous=(reason:string):LatestClassification=>({status:'ambiguous',reason});
  if(new Set(history.map(item=>item.id)).size!==history.length||history.some(item=>!nonempty(item.id)||!version(item.sequence)))return ambiguous('Classification identities or sequences conflict.');
  const byId=new Map(history.map(item=>[item.id,item])),roots=history.filter(item=>item.sequence===1),children=new Map<string,ClassificationAssignment>();
  if(roots.length!==1||roots[0].previousId!==undefined)return ambiguous('Classification history needs exactly one original assignment.');
  for(const item of history.filter(item=>item.sequence!==1)){
    const previous=item.previousId?byId.get(item.previousId):undefined;
    if(!previous||previous.sequence!==item.sequence-1||children.has(previous.id))return ambiguous('Classification history is missing a predecessor or has competing corrections.');
    children.set(previous.id,item);
  }
  let current=roots[0],count=1;while(children.has(current.id)){current=children.get(current.id)!;count++;}
  return count===history.length?{status:'resolved',assignment:current}:ambiguous('Classification history contains an unrelated assignment.');
}
