import type {FocusEvent} from 'react';

/** Keyboard focus can land on a tab the scrolling row still cuts off. Taps are left alone so the tab stays under the finger. */
export function showFocusedSection(event:FocusEvent<HTMLElement>){
 const row=event.currentTarget,tab=event.target;
 if(tab===row||!tab.matches(':focus-visible'))return;
 const box=tab.getBoundingClientRect(),bounds=row.getBoundingClientRect(),edge=8;
 if(box.left<bounds.left)row.scrollLeft+=box.left-bounds.left-edge;
 else if(box.right>bounds.right)row.scrollLeft+=box.right-bounds.right+edge;
}
