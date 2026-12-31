import type {Page} from '@playwright/test';

/** Reload while the browser is offline. Chromium can tell the closing page it is online again, and the app
 * then sends its waiting work. A phone with no signal can't, so stop that page from sending. */
export async function reloadOffline(page:Page):Promise<void>{
 await page.evaluate(()=>{window.fetch=()=>Promise.reject(new TypeError('Failed to fetch'));});
 await page.reload();
}
