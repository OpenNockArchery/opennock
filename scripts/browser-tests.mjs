// Runs every browser test, several at a time. Each spec and profile gets its own server, port and
// empty database, so they can't affect each other. Build first: the tests use dist/client.
//   node scripts/browser-tests.mjs [--workers=N] [--output=NAME] [--keep] [--all-devices | --each-once] [--shard=1/4] [spec or spec:profile ...]
// Name specs as club-round, mobile/events or e2e/rounds. Failures are kept in
// .local/batch/NAME. Passing tests leave nothing behind unless --keep asks for their screenshots.
// Each spec normally runs on the screens where it can behave differently: a phone in each browser and
// a desktop. --all-devices adds the rest, for the nightly run.
// --each-once runs every spec on one screen, spread across them. --shard runs one part of the list, for CI.
import {spawn} from 'node:child_process';
import {createWriteStream,existsSync,mkdirSync,readFileSync,readdirSync,rmSync,rmdirSync,writeFileSync} from 'node:fs';
import {availableParallelism} from 'node:os';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const root=fileURLToPath(new URL('../',import.meta.url));process.chdir(root);
const {values,positionals}=parseArgs({allowPositionals:true,options:{workers:{type:'string'},output:{type:'string',default:'latest'},keep:{type:'boolean',default:false},'all-devices':{type:'boolean',default:false},'each-once':{type:'boolean',default:false},shard:{type:'string',default:'1/1'}}});
const workers=Number(values.workers??Math.max(1,Math.floor(availableParallelism()*0.7)));
if(!Number.isInteger(workers)||workers<1||workers>40)throw new Error('Use 1 to 40 workers.');
if(!/^[\w-]+$/.test(values.output))throw new Error('Use letters, numbers and dashes for the output name.');
if(!existsSync('dist/client/index.html'))throw new Error('Run npm run build first.');
const phones=['android-chromium','iphone-webkit','small-phone-chromium','tablet-webkit'];
const suites=[
 {name:'acceptance',prefix:'',config:'playwright.acceptance.config.ts',profiles:[...phones,'compact-chromium','landscape-webkit','desktop-chromium']},
 {name:'mobile',prefix:'mobile/',config:'playwright.mobile.config.ts',profiles:phones},
 {name:'e2e',prefix:'e2e/',config:'playwright.config.ts',profiles:['chromium']},
];
const all=suites.flatMap(suite=>readdirSync('tests/'+suite.name).filter(file=>file.endsWith('.spec.ts')).flatMap(file=>suite.profiles.map(profile=>{
 const spec=file.slice(0,-8);return {...suite,spec,profile,id:suite.prefix+spec+':'+profile,key:(suite.prefix&&suite.prefix[0]+'-')+spec+'-'+profile};
})));
const wanted=new Set(positionals),[shard,shards]=values.shard.split('/').map(Number);
if(!/^\d+\/\d+$/.test(values.shard)||shard<1||shard>shards)throw new Error('Use a shard such as 1/4.');
const specs=[...new Set(all.map(job=>job.prefix+job.spec))];
const usual=['iphone-webkit','small-phone-chromium','desktop-chromium','chromium'];
// These also have a layout or a step for another screen.
const extra={
 'club-round':'tablet-webkit','check-in-desk':'tablet-webkit','coaching-phone':'tablet-webkit','event-overview':'tablet-webkit','live-field':'tablet-webkit',
 'navigation':'tablet-webkit','mobile/scoring':'tablet-webkit','six-arrow-end':'landscape-webkit','field-day':'android-chromium','mobile/workspace-start':'android-chromium',
};
const screens=job=>job.profiles.filter(profile=>usual.includes(profile)||extra[job.prefix+job.spec]===profile);
// A spec with a test for one kind of screen has to run there. The main scoring and sign-in tests use an iPhone.
const fixed={'event-hold':'desktop-chromium','club-round':'iphone-webkit','offline-tournament':'iphone-webkit','device-session':'iphone-webkit','mobile/scoring':'iphone-webkit'};
const once=job=>{const name=job.prefix+job.spec,list=screens(job);return job.profile===(fixed[name]??list[specs.indexOf(name)%list.length]);};
if(values['all-devices']&&values['each-once'])throw new Error('Choose --all-devices or --each-once.');
for(const name of [...Object.keys(extra),...Object.keys(fixed)])if(!specs.includes(name))throw new Error('No browser test is named '+name+'.');
const chosen=all.filter(job=>wanted.size&&!wanted.has(job.id)&&!wanted.has(job.prefix+job.spec)?false:wanted.has(job.id)||values['all-devices']||(values['each-once']?once(job):screens(job).includes(job.profile)));
const jobs=chosen.filter((_,index)=>index%shards===shard-1);
for(const name of wanted)if(!chosen.some(job=>job.id===name||job.prefix+job.spec===name))throw new Error('No browser test is named '+name+'.');
if(!jobs.length)throw new Error('This part has no browser tests.');
// Longest first, from the last run here, so one long test isn't left running alone at the end.
const timesFile='.local/browser-times.json',times=existsSync(timesFile)?JSON.parse(readFileSync(timesFile,'utf8')):{};
jobs.sort((a,b)=>(times[b.id]??1e6)-(times[a.id]??1e6));
const output='.local/batch/'+values.output,logs=output+'-logs';mkdirSync(logs,{recursive:true});
const total=jobs.length,failed=[],started=Date.now(),children=new Set();let done=0,stopped=false;
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopped=true;jobs.length=0;for(const child of children)child.kill('SIGINT');process.exitCode=1;});

async function run(job,port){
 const log=`${logs}/${job.key}.log`,out=createWriteStream(log),began=Date.now();let text='';
 const child=spawn(process.execPath,['node_modules/@playwright/test/cli.js','test','--config='+job.config,'--workers=1','--project='+job.profile,'--reporter=line',`--output=${output}/${job.key}`,`/${job.spec}.spec.ts`],
  {env:{...process.env,OPENNOCK_TEST_PORT:String(port),FORCE_COLOR:'0',OPENNOCK_KEEP_RESULTS:values.keep?'1':''},stdio:['ignore','pipe','pipe']});
 children.add(child);for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{text+=data;out.write(data);});
 const code=await new Promise(resolve=>{child.on('error',error=>{text+=error;resolve(1);});child.on('close',resolve);});
 children.delete(child);await new Promise(resolve=>out.end(resolve));
 const counts=text.match(/\d+ (?:passed|failed|flaky|skipped|did not run)\b/g)?.slice(-4).join(', ')??'no result',ok=code===0&&/\d+ passed/.test(counts)&&!(values['each-once']&&/skipped/.test(counts)),seconds=Math.round((Date.now()-began)/1000);
 if(ok)times[job.id]=seconds;else failed.push(job.id);
 if((ok||stopped)&&!values.keep){rmSync(`${output}/${job.key}`,{recursive:true,force:true});rmSync(log,{force:true});}
 console.log(`${ok?'PASS':'FAIL'} ${job.id} ${counts} ${seconds}s (${++done}/${total})${ok?'':' '+log}`);
}
// The import tests start more servers on the next few ports, so keep workers apart.
await Promise.all(Array.from({length:Math.min(workers,total)},async(_,index)=>{for(let job;(job=jobs.shift());)await run(job,5100+index*20);}));
writeFileSync(timesFile,JSON.stringify(times));
// Remove the folders too when nothing was kept in them.
for(const folder of [output,logs,'.local/batch'])try{rmdirSync(folder);}catch{/* it holds results */}
console.log(`${done-failed.length} of ${total} passed in ${((Date.now()-started)/60000).toFixed(1)} minutes.${failed.length?' Failed: '+failed.join(' '):''}`);
if(failed.length||done<total)process.exitCode=1;
