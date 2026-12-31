import {defineConfig,devices} from '@playwright/test';
import acceptance from './playwright.acceptance.config';

// Run the acceptance tests in desktop Firefox.
export default defineConfig({
  ...acceptance,
  projects:[{name:'desktop-firefox',use:{...devices['Desktop Firefox']}}],
});
