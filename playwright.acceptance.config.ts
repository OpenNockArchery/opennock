import {defineConfig,devices} from '@playwright/test';
import mobile from './playwright.mobile.config';

// The same loopback-only, fresh local Worker, migrations and browser profiles as
// the failure suite. Never point the acceptance runner at an existing workspace.
export default defineConfig({
  ...mobile,
  testDir:'./tests/acceptance',
  outputDir:'.local/acceptance',
  timeout:240_000,
  use:{...mobile.use,trace:process.env.GITHUB_ACTIONS?'retain-on-failure':'off',screenshot:'only-on-failure'},
  projects:[
    ...mobile.projects!,
    {name:'compact-chromium',use:{...devices['Pixel 7'],viewport:{width:360,height:800}}},
    {name:'landscape-webkit',use:{...devices['iPad Mini'],browserName:'webkit',viewport:{width:1024,height:768}}},
    {name:'desktop-chromium',use:{...devices['Desktop Chrome'],viewport:{width:1440,height:900}}},
  ],
});
