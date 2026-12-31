import type {Download} from '@playwright/test';

// WebKit's test build differs by system. On a Mac, plain Tab skips buttons, as in Safari's default
// settings. On Linux, which GitHub uses, Tab stops at them and download names lose their spaces.
const mac=process.platform==='darwin';
export const backTab=(webkit:boolean)=>webkit&&mac?'Alt+Shift+Tab':'Shift+Tab';
export const downloadName=(file:Download)=>mac?file.suggestedFilename():file.suggestedFilename().replaceAll('_',' ');
