// A click on a link in untrusted Markdown: a conversation, a handoff brief. It never navigates the
// app window. A link to a file (see sanitize.ts) opens in the editor; any other opens outside the
// app, and if that is not possible its address is copied instead.
import { openExternal } from './api';
import { hasControl } from './args';
import { displayText } from './display';
import type { FileLink } from './file-links';

/** The file a link opens in the editor, or null for a web link. */
export function fileOf(link: Element): FileLink | null {
  const path = link.getAttribute('data-file');
  if (!path) return null;
  const number = (name: string) => {
    const n = Number(link.getAttribute(name) ?? NaN);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const line = number('data-line');
  const col = line === undefined ? undefined : number('data-col');
  return line === undefined ? { path } : col === undefined ? { path, line } : { path, line, col };
}

/**
 * Handles a click or auxclick on whatever link it lands on. Returns what to tell the operator, or
 * null; undefined when the event was not a link's and is left alone.
 */
export async function followLink(
  event: MouseEvent,
  openFile: (file: FileLink) => Promise<string | null>,
): Promise<string | null | undefined> {
  // A right click, and any other extra button, arrives as auxclick too. Only the middle one opens.
  if (event.type === 'auxclick' && event.button !== 1) return undefined;
  const link = (event.target as Element | null)?.closest?.('a[href]');
  if (!link) return undefined;
  event.preventDefault();
  const file = fileOf(link);
  if (file) return openFile(file);
  const url = link.getAttribute('href') ?? '';
  if (await openExternal(url)) return null;
  if (hasControl(url)) return `Could not open the link from here. Its address is ${displayText(url)}`;
  try {
    await navigator.clipboard.writeText(url);
    return `Could not open the link from here, so its address was copied: ${url}`;
  } catch {
    return `Could not open the link from here. Its address is ${url}`;
  }
}
