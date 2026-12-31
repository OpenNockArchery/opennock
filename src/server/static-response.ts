import directives from './content-security-policy.json';

// The built app uses only same-origin scripts, styles, workers and API calls.
// React supplies inline style attributes; QR codes and local previews use images.
// The offline build reads the same list, so a policy change makes a new shell.
const contentSecurityPolicy=directives.join('; ');

/** Attach the browser policy after ASSETS.fetch; keep bytes and cache validators intact. */
export function staticResponse(response:Response):Response {
  const headers=new Headers(response.headers);
  headers.set('Content-Security-Policy',contentSecurityPolicy);
  headers.set('Referrer-Policy','no-referrer');
  headers.set('X-Content-Type-Options','nosniff');
  headers.set('X-Frame-Options','DENY');
  // Cloudflare HTML transformations would invalidate the offline shell's hashes.
  const cacheControl=headers.get('Cache-Control');
  if(!cacheControl?.split(',').some(value=>value.trim().toLowerCase()==='no-transform')){
    headers.set('Cache-Control',cacheControl?`${cacheControl}, no-transform`:'no-transform');
  }
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}
