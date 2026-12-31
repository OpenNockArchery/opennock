import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {defaultAnalysisMetrics} from '../src/domain/analysis';
import {evaluateComparisonView,type ComparisonViewDefinition} from '../src/domain/cohorts';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap} from '../src/domain/types';
import {ComparisonWorksheet,gapLabel} from '../src/client/views/ComparisonWorksheet';

function render(individual:boolean,halfComparison:'total'|'mean-end'='total',ends=10){
 const data:Bootstrap={...createSampleData('worksheet'),siteId:'worksheet',generation:1,revision:1,
  user:{id:'coach',name:'Coach',roles:['coach'],email:'coach@example.test'}};
 const preset=data.presets[0],person=data.people[0];
 preset.ends=ends;
 const definition:ComparisonViewDefinition={population:{kind:'archers',archerIds:[person.id]},from:'2026-11-01',to:'2026-11-30',
  setup:{presetId:preset.id,presetVersion:preset.version,bow:'Recurve',distance:18,unit:'m',face:'40 cm'},
  metrics:{...defaultAnalysisMetrics(preset),halfComparison},includeProvisional:false,doubleOnly:false,selection:{kind:'matching'},
  display:{sort:'date-desc',tab:'rounds',columns:['total']}};
 const result=evaluateComparisonView(definition,data,{archerIds:[person.id],cohortIds:[]});
 return renderToStaticMarkup(createElement(ComparisonWorksheet,{data,definition,result,population:person.name,individual}));
}

it('takes the possible score in a personal comparison from the selected format',()=>{
 expect(render(true)).toContain('Mean round total out of 300<small>0 / 0 rounds</small>');
 expect(render(true,'total',6)).toContain('Mean round total out of 180<small>');
});
it('labels the direction of the gap and halves in the benchmark table',()=>{
 expect(render(false)).toContain('2nd − 1st half<small>points</small>');
 expect(render(false,'mean-end')).toContain('2nd − 1st half<small>per end</small>');
 expect(render(false)).toContain('Gap<small>'+gapLabel+'</small>');
});
