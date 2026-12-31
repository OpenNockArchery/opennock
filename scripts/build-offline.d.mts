export function createOfflineWorker(version:string,shell:string[],fingerprints:Record<string,string>):string;
export function shellVersion(files:readonly (readonly [string,string|Uint8Array])[],policy:string|Uint8Array):string;
