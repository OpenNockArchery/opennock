import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it,vi} from 'vitest';
import {Home} from '../src/client/ScoringStart';
import {ClubExport,ClubImport} from '../src/client/views/ClubTransfer';
import type {Bootstrap} from '../src/domain/types';
import {createSampleData} from '../src/domain/seed';

const transfer={busy:false,onBusy:vi.fn(),reload:async()=>{},onNotice:vi.fn()};
const data={...createSampleData('site'),siteId:'site',generation:1,revision:1,user:{id:'owner',name:'Owner',email:'',roles:['admin']},grants:[]} as unknown as Bootstrap;

describe('club export and import screens',()=>{
 it('explains the ZIP and has one button',()=>{
  const html=renderToStaticMarkup(createElement(ClubExport,transfer));
  expect(html).toContain('Get spreadsheets of your archers');expect(html.match(/<button/g)).toHaveLength(1);
 });
 it('asks only for a file before anything is chosen',()=>{
  const html=renderToStaticMarkup(createElement(ClubImport,{...transfer,target:data,refresh:async()=>{}}));
  expect(html).toContain('Club export');expect(html).not.toContain('<button');
  expect(html).not.toMatch(/restore|backup|demo/i);
 });
 it('never mentions importing on Home before the server says this club is empty',()=>{
  for(const view of [data,{...data,events:[],people:[],entries:[]}])
   expect(renderToStaticMarkup(createElement(Home,{data:view,selection:{},onOpen:vi.fn(),onPractice:vi.fn()}))).not.toContain('Import a club');
 });
});
