import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const env={...process.env,WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:fileURLToPath(new URL('../.local/wrangler-logs/',import.meta.url))};
for(const [script,...args] of [['../node_modules/typescript/bin/tsc','--noEmit'],['../node_modules/vite/bin/vite.js','build'],['./build-offline.mjs'],['./notices.mjs']]){
  const result=spawnSync(process.execPath,[fileURLToPath(new URL(script,import.meta.url)),...args],{cwd:root,stdio:'inherit',env});
  if(result.error)throw result.error;
  if(result.status!==0)process.exit(result.status??1);
}
