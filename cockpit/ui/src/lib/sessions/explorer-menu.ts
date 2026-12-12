// What can be done with a row of the explorer, and what its tooltip says. A menu's items are made
// when it opens; what they act on is looked up again when one is chosen, for it may have ended.

import { cacheWords } from './attention';
import type { MenuItem } from './ContextMenu.svelte';
import { displayText, errorText, relativeTime, terminalTitle } from './format';
import { byPointer } from './guard';
import { HANDOFF_PRIORITIES, handoffGoal, normalizePriority } from './handoffs';
import { STATUS_WORDS } from './status';
import { sessionTab, terminalTab, type SessionsStore, type TabView } from './store.svelte';
import type { ProjectNode } from './tree';
import type { Handoff } from './types';

export interface RowHandlers {
  /** Ask to end a running terminal; the view confirms first. */
  onend: (tab: TabView) => void;
  onresume: (sessionId: string) => void;
  /** Open the New session dialog with a folder chosen. */
  onnew: (folder?: string) => void;
}

export interface RowMenu {
  /** What it is for, as shown. */
  title: string;
  items: MenuItem[];
}

function endItem(label: string, store: SessionsStore, key: string, { onend }: RowHandlers): MenuItem {
  const onselect = () => {
    const tab = store.viewOf(key);
    if (tab?.pty?.alive) onend(tab);
  };
  return { label, danger: true, onselect };
}

/** Whether a session with no running terminal here can have one. */
export function canResume(store: SessionsStore, id: string): boolean {
  const summary = store.byId.get(id);
  return !!summary && !store.hostBySession.get(id)?.alive && store.resumeProfile(summary) !== null;
}

export function sessionMenu(store: SessionsStore, id: string, handlers: RowHandlers): RowMenu {
  const key = sessionTab(id);
  const s = store.standing(id);
  const items: MenuItem[] = [
    { label: s.elsewhere ? 'Follow (read only)' : 'Open', onselect: (e) => store.openSession(id, { pointer: byPointer(e) }) },
    { label: 'Open to the side', onselect: (e) => store.openToSide(key, { pointer: byPointer(e) }) },
  ];
  if (s.archived) items.push({ label: 'Unarchive', onselect: () => store.setArchived(id, false) });
  else if (s.status !== 'working') items.push({ label: 'Archive', onselect: () => store.setArchived(id, true) });
  if (canResume(store, id)) items.push({ label: 'Resume', onselect: () => handlers.onresume(id) });
  const folder = store.folderOf(id);
  if (folder) items.push({ label: 'New session in this folder', onselect: () => handlers.onnew(folder) });
  // Only a terminal here can be ended from it; a chat, sent to or not, has no terminal.
  if (s.here && store.hostBySession.get(id)?.alive) items.push(endItem('End session…', store, key, handlers));
  return { title: store.titleOf(id), items };
}

export function terminalMenu(store: SessionsStore, ptyId: string, handlers: RowHandlers): RowMenu | null {
  const pty = store.terminals.find((t) => t.ptyId === ptyId);
  if (!pty) return null;
  const key = terminalTab(ptyId);
  const items: MenuItem[] = [
    { label: 'Open', onselect: (e) => store.openTerminal(ptyId, { pointer: byPointer(e) }) },
    { label: 'Open to the side', onselect: (e) => store.openToSide(key, { pointer: byPointer(e) }) },
    { label: 'New session in this folder', onselect: () => handlers.onnew(pty.cwd) },
    pty.alive
      ? endItem('End terminal…', store, key, handlers)
      : { label: 'Remove from the list', onselect: () => void store.forget(ptyId) },
  ];
  return { title: terminalTitle(pty), items };
}

export function folderMenu(store: SessionsStore, node: ProjectNode, { onnew }: RowHandlers): RowMenu {
  const { path } = node;
  const items: MenuItem[] = [];
  if (path) items.push({ label: 'New session here', onselect: () => onnew(path) });
  items.push({ label: 'Show all in History', onselect: () => store.openHistory({ folder: node.key }) });
  if (path) {
    items.push({ label: node.pinned ? 'Unpin folder' : 'Pin folder to the top', onselect: () => store.setPinned(path, !node.pinned) });
    // What is running in it stays listed, and Add folder brings it back.
    if (!node.hidden) items.push({ label: 'Hide folder', onselect: () => store.hideFolder(path) });
  }
  return { title: node.name, items };
}

export function handoffMenu(
  store: SessionsStore,
  id: string,
  handlers: {
    onhandoff: (h: Handoff) => void;
    onpickup: (h: Handoff) => void;
    onerror?: (message: string) => void;
  },
): RowMenu | null {
  const h = store.resumable.find((x) => x.id === id);
  if (!h) return null;
  const current = normalizePriority(h.priority);
  const items: MenuItem[] = [
    { label: 'Open brief', onselect: () => handlers.onhandoff(h) },
    { label: h.status === 'active' ? 'Pick up anyway' : 'Pick up', onselect: () => handlers.onpickup(h) },
    ...HANDOFF_PRIORITIES.map((p): MenuItem => ({
      label: current === p ? `✓ Priority: ${p}` : `Priority: ${p}`,
      onselect: () => {
        if (current === p) return;
        void store.setHandoffPriority(id, p).catch((err) => handlers.onerror?.(`Could not update priority: ${errorText(err)}`));
      },
    })),
    ...(current !== null
      ? [
          {
            label: 'Clear priority',
            onselect: () =>
              void store.setHandoffPriority(id, null).catch((err) => handlers.onerror?.(`Could not update priority: ${errorText(err)}`)),
          },
        ]
      : []),
    {
      label: 'Dismiss',
      danger: true,
      onselect: () => void store.closeHandoff(id).catch((err) => handlers.onerror?.(`Could not dismiss the brief: ${errorText(err)}`)),
    },
  ];
  return { title: handoffGoal(h), items };
}

export function sessionTooltip(store: SessionsStore, id: string): string {
  const summary = store.byId.get(id);
  const s = store.standing(id);
  const status = STATUS_WORDS[s.status];
  const folder = store.folderOf(id);
  const cache = cacheWords(s, store.now);
  const host = store.hostBySession.get(id);
  return [
    store.titleOf(id),
    s.reason ? `${status}: ${s.reason}` : status,
    host?.alive && 'Running in this window',
    folder && `Folder: ${displayText(folder)}`,
    summary?.gitBranch && `Branch: ${displayText(summary.gitBranch)}`,
    summary && `Last activity: ${relativeTime(summary.lastActivityMs, store.now)}`,
    cache && `Cache: ${cache} (estimate)`,
  ]
    .filter(Boolean)
    .join('\n');
}
