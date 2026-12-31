/** Skip missed refreshes so a batch of slow responses preserves the viewers' spacing. */
export function nextViewerDelay(elapsedMs:number,intervalMs=1000):number {
 if(intervalMs<=0)return 0;
 const elapsed=Math.max(0,elapsedMs);
 const ticks=Math.max(1,Math.ceil(elapsed/intervalMs));
 return ticks*intervalMs-elapsed;
}
