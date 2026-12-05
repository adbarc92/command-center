// Files dragged from Explorer onto the window. The desktop takes the drop, not the page, so the page
// is told the paths and where they landed (`listenForFileDrops`). Over a terminal they are typed in,
// as Windows Terminal and VS Code do: Claude Code takes a picture's path as the picture. Over a text
// field, such as a reply, they are put where its cursor is. Anywhere else nothing happens.
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { inTauri } from '../config.svelte';
import { pasteText } from './terminal';

/** The event a terminal pane is sent, with the text to type in as its detail. */
export const FILE_DROP_EVENT = 'filedrop';

/** The paths as one line to type: each in double quotes when it has a space in it, as Windows Terminal does. */
export function dropText(paths: readonly string[]): string {
  return paths
    .map((p) => pasteText(p).replace(/\n|\t/g, ''))
    .filter((p) => p !== '')
    .map((p) => (/\s/.test(p) ? `"${p}"` : p))
    .join(' ');
}

/** Hands the paths to what is at `target`. Returns whether anything took them. */
export function deliverDrop(target: Element | null, paths: readonly string[]): boolean {
  const text = dropText(paths);
  if (!target || !text) return false;
  if (target.closest('[role="dialog"]') === null && document.querySelector('[role="dialog"]') !== null) return false;
  const pane = target.closest('[data-testid="terminal-pane"]');
  if (pane) return !pane.dispatchEvent(new CustomEvent(FILE_DROP_EVENT, { detail: text, cancelable: true }));
  const field = target.closest('textarea, input');
  if (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type === 'text')) {
    if (field.disabled || field.readOnly) return false;
    field.focus();
    field.setRangeText(text, field.selectionStart ?? field.value.length, field.selectionEnd ?? field.value.length, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }
  return false;
}

/** Listens for files dropped on the window, in the desktop app. Returns the way to stop. */
export function listenForFileDrops(): () => void {
  let stopped = false;
  let stop: (() => void) | null = null;
  if (!inTauri()) return () => {};
  void (async () => {
    const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type !== 'drop') return;
      // In physical pixels, from the top left of the page.
      const scale = window.devicePixelRatio || 1;
      const { x, y } = event.payload.position;
      deliverDrop(document.elementFromPoint(x / scale, y / scale), event.payload.paths);
    });
    if (stopped) unlisten();
    else stop = unlisten;
  })().catch(() => undefined);
  return () => {
    stopped = true;
    stop?.();
  };
}
