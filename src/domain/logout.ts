// This cookie can only block access. It contains no identity or credential.
export function signOutCookie(protocol:string){
 return (protocol==='https:'?'__Host-':'')+'opennock-lock';
}
export const signOutHeader='X-OpenNock-Lock';
