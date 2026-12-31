import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {clearWorkspaceHistory,initialWorkspaceEntry,restoreWorkspaceEntry} from '../src/client/workspace-history';

const current={trail:'this-tab',index:2,page:'score'} as const;
beforeEach(()=>{
 let marker:string|null=current.trail;
 vi.stubGlobal('location',new URL('https://example.test/'));
 vi.stubGlobal('sessionStorage',{getItem:()=>marker,removeItem:()=>{marker=null;}});
 vi.stubGlobal('history',{state:{openNock:current},go:vi.fn(),pushState:vi.fn(),replaceState:vi.fn()});
});
afterEach(()=>{vi.unstubAllGlobals();});

it.each([0,1,3])('returns to the unsaved score when navigation to entry %i is blocked',index=>{
 const guard=vi.fn(()=>false);
 const kept=restoreWorkspaceEntry(current,{openNock:{...current,index,page:'events'}},guard);
 expect(kept).toBe(current);
 expect(history.go).toHaveBeenCalledWith(current.index-index);
 expect(history.pushState).not.toHaveBeenCalled();
 expect(history.replaceState).not.toHaveBeenCalled();
 // The browser's return popstate must not run the guard again.
 expect(restoreWorkspaceEntry(kept,{openNock:current},guard)).toBe(current);
 expect(guard).toHaveBeenCalledTimes(1);
});

it('restores a section on reload but clears the previous sign-in on logout',()=>{
 expect(initialWorkspaceEntry()).toEqual(current);
 clearWorkspaceHistory();
 const fresh=initialWorkspaceEntry();
 expect(fresh.page).toBe('home');
 expect(fresh.trail).not.toBe(current.trail);
 const visit=vi.fn(()=>true);
 expect(restoreWorkspaceEntry(fresh,history.state,visit)).toEqual(fresh);
 expect(visit).toHaveBeenCalledWith(fresh);
});

it.each(['/public','/unknown','/?invite=example','/#claim'])('leaves %s alone',path=>{
 vi.stubGlobal('location',new URL(path,'https://example.test/'));
 expect(initialWorkspaceEntry().page).toBe('home');
 const visit=vi.fn(()=>true);
 expect(restoreWorkspaceEntry(current,null,visit)).toBe(current);
 expect(visit).not.toHaveBeenCalled();
 expect(history.replaceState).not.toHaveBeenCalled();
});

it('discards unknown pages and unrelated data from history',()=>{
 const entry={...current,index:1,page:'events',section:'people',extra:'ignored'};
 expect(restoreWorkspaceEntry(current,{openNock:entry},()=>true)).toEqual({trail:current.trail,index:1,page:'events'});
 expect(restoreWorkspaceEntry(current,{openNock:{...entry,page:'unknown'}},()=>true).page).toBe('home');
});
