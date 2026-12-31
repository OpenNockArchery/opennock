import {describe,it,expect} from 'vitest';
import {staticResponse} from '../src/server/static-response';

describe('static browser policy',()=>{
  it('preserves conditional responses and existing cache restrictions',async()=>{
    const response=staticResponse(new Response(null,{status:304,headers:{ETag:'"same-build"','Cache-Control':'private, no-store, no-transform'}}));
    expect(response.status).toBe(304);
    expect(await response.text()).toBe('');
    expect(response.headers.get('ETag')).toBe('"same-build"');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store, no-transform');
    expect(response.headers.get('Content-Security-Policy')).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline/);
  });
});
