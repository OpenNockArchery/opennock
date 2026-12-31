import {defineConfig,devices} from '@playwright/test';
const port=Number(process.env.OPENNOCK_TEST_PORT??4179);
if(!Number.isInteger(port)||port<1024||port>55000)throw Error('Use an unprivileged local test port.');
process.env.OPENNOCK_TEST_PORT=String(port);
const baseURL=`http://localhost:${port}`;
// Passing tests keep nothing. Set OPENNOCK_KEEP_RESULTS=1 to keep their screenshots.
export default defineConfig({
 preserveOutput:process.env.OPENNOCK_KEEP_RESULTS?'always':'failures-only',
 testDir:'./tests/mobile',workers:1,fullyParallel:false,retries:0,timeout:120000,expect:{timeout:12000},
 outputDir:'.local/mobile-results',
 use:{baseURL,trace:'retain-on-failure',screenshot:'only-on-failure'},
 projects:[
  {name:'android-chromium',use:{...devices['Pixel 7']}},
  {name:'iphone-webkit',use:{...devices['iPhone 13'],browserName:'webkit'}},
  {name:'small-phone-chromium',use:{...devices['Pixel 7'],viewport:{width:320,height:568}}},
  {name:'tablet-webkit',use:{...devices['iPad Mini'],browserName:'webkit'}},
 ],
 webServer:{command:'node scripts/e2e-server.mjs',url:`${baseURL}/api/ready`,reuseExistingServer:false,timeout:120000,gracefulShutdown:{signal:'SIGTERM',timeout:10000}},
});
