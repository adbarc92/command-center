// Going to a place from something that floats over the workbench and takes the keyboard.

import { tick } from 'svelte';
import { workbench } from '../shell/workbench.svelte';
import type { ByPointer, SessionsStore } from './store.svelte';

/** A terminal there takes the keyboard itself; anything else has it on its tab. */
export async function goTo(store: SessionsStore, by: ByPointer, move: () => void): Promise<void> {
  workbench.show('sessions', by);
  (document.activeElement as HTMLElement | null)?.blur?.();
  move();
  await tick();
  if (!store.selected?.pty && !store.history) workbench.run('leave');
}

/** Puts an element outside the view it belongs to, which may be hidden. */
export function overEverything(node: HTMLElement): () => void {
  document.body.append(node);
  return () => node.remove();
}

/** Closes what floats on a press beside it, which must not take the keyboard from where it goes back to. */
export function onBeside(event: MouseEvent, close: () => void): void {
  if (event.target !== event.currentTarget) return;
  event.preventDefault();
  close();
}

/** Keeps a chosen row of a list in sight. */
export function intoView(id: string): void {
  document.getElementById(id)?.scrollIntoView?.({ block: 'nearest' });
}
