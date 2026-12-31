export interface Email {to:string;subject:string;text:string;html:string}
/** How long the identity service honours a confirmation link. */
export const VERIFICATION_MINUTES=60;

const escaped=(value:string)=>value.replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const line=(value:string)=>`<p style="margin:0 0 16px">${escaped(value)}</p>`;
export const greeting=(name:string)=>'Hi '+name.replace(/\s+/g,' ').trim().slice(0,100)+',';

/** The one layout for every email the app sends. `key` is the code or link the
 * email is about. Its html is trusted markup; every other part is plain text. */
export function plainEmail(to:string,subject:string,parts:{before:string[];key:{text:string;html:string};after:string;ignore:string}):Email{
 const {before,key,after,ignore}=parts;
 return {to,subject,
  text:[...before,key.text,after,ignore,'Open Nock'].join('\n\n')+'\n',
  html:`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escaped(subject)}</title></head><body style="margin:0;background:#f4f6fa;color:#14243b;font:16px/1.5 -apple-system,'Segoe UI',Arial,sans-serif"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border:1px solid #dfe6ef;border-radius:12px"><tr><td style="padding:28px 24px"><p style="margin:0 0 20px;font-size:18px;font-weight:700">Open Nock</p>${before.map(line).join('')}${key.html}${line(after)}<p style="margin:0;color:#52627a;font-size:14px">${escaped(ignore)}</p></td></tr></table></td></tr></table></body></html>`};
}

/** Anyone can type any name and address when signing up, so this email repeats
 * nothing they typed to a stranger. */
export function verificationEmail(to:string,url:string):Email{
 const href=escaped(url);
 return plainEmail(to,'Confirm your email for Open Nock',{
  before:['Hi,',`Confirm this email address to use your Open Nock account at ${new URL(url).host}:`],
  key:{text:url,html:`<p style="margin:0 0 16px;text-align:center"><a href="${href}" style="display:inline-block;padding:14px 24px;background:#2855d0;border-radius:8px;color:#fff;font-weight:700;text-decoration:none">Confirm email</a></p><p style="margin:0 0 16px;font-size:14px;overflow-wrap:anywhere;word-break:break-word">If the button doesn’t work, open this link:<br><a href="${href}" style="color:#2855d0">${href}</a></p>`},
  after:`This link expires in ${VERIFICATION_MINUTES} minutes.`,
  ignore:'If you didn’t create this account, you can ignore this email. The account can’t be used until this address is confirmed.'});
}
