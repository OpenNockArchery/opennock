/** A path uses only "/" and can't leave the folder it is unpacked into. */
export function safePath(path:string){
 return path.length>0&&path.length<=400&&!/[\\\u0000-\u001f\u007f:*?"<>|]/.test(path)&&
  path.split('/').every(part=>part!==''&&part!=='.'&&part!=='..'&&!/[. ]$/.test(part));
}

/** Turn a person’s, event’s or file’s name into one folder or file name. */
export function fileName(text:string,fallback='untitled'){
 const name=[...text.normalize('NFC').replace(/[\\/\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069:*?"<>|]/g,' ')]
  .slice(0,80).join('').replace(/\s+/g,' ').trim().replace(/^\.+|[. ]+$/g,'');
 // Windows refuses these names, with or without an extension.
 return !name||/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)?fallback:name;
}
