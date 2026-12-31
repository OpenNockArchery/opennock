declare module 'saxen' {
  export class Parser {
    on(event:'openTag',handler:(name:string,attributes:()=>Record<string,string>,decode:(value:string)=>string,selfClosing:boolean,context:()=>unknown)=>void):this;
    on(event:'error'|'warn'|'attention',handler:(value:unknown)=>void):this;
    parse(xml:string):Error|undefined;
  }
}
