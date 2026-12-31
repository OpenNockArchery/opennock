export interface LocalMessage {to:string;subject:string;text:string;html:string;at:string}
export function startMailbox(port?:number):Promise<{url:string;messages():LocalMessage[];close():Promise<void>}>;
