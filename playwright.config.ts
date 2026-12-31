import {defineConfig,devices} from '@playwright/test';
const port=Number(process.env.OPENNOCK_TEST_PORT??4173);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('OPENNOCK_TEST_PORT must be a local unprivileged port.');
const baseURL=`http://localhost:${port}`;
// Passing tests keep nothing. Set OPENNOCK_KEEP_RESULTS=1 to keep their screenshots.
export default defineConfig({
  preserveOutput:process.env.OPENNOCK_KEEP_RESULTS?'always':'failures-only',
  testDir:'./tests/e2e',fullyParallel:false,workers:1,retries:0,
  timeout:60000,expect:{timeout:10000},
  use:{baseURL,trace:'retain-on-failure',screenshot:'only-on-failure'},
  projects:[{name:'chromium',use:{...devices['Desktop Chrome']}}],
  webServer:{command:'node scripts/e2e-server.mjs',url:`${baseURL}/api/ready`,reuseExistingServer:false,timeout:120000,gracefulShutdown:{signal:'SIGTERM',timeout:10000}},
});
