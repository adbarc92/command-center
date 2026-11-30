// What the switcher lists: sessions, terminals, folders to start in, and commands, in groups. Pure
// but for reading the store. The list is worked out when the query changes and then stays: what is
// shown may tick, but nothing moves under the operator's Enter.

import { COMMANDS, type CommandId } from './keys';
import { displayText, folderName } from './format';
import { matchesWords, queryWords, sessionMatches } from './search';
import { sessionTab, terminalTab, type SessionsStore } from './store.svelte';

export type SwitcherItem =
  | { kind: 'place'; id: string; key: string }
  | { kind: 'folder'; id: string; path: string; name: string }
  | { kind: 'folders'; id: string; count: number }
  | { kind: 'history'; id: string; query: string; count: number }
  | { kind: 'command'; id: string; command: CommandId; label: string; chord: string };

export interface SwitcherGroup {
  label: string;
  items: SwitcherItem[];
}

export interface SwitcherContext {
  /** The tab in front, which is never offered. */
  current: string | null;
  /** The Sessions view is in front, and not another one. */
  inSessions: boolean;
  can: (id: CommandId) => boolean;
}

export const RECENT_SHOWN = 6;
export const PAST_SHOWN = 8;
const PAST_UNASKED = 4;
const FOLDERS_UNASKED = 3;
const FOLDERS_SHOWN = 6;
const COMMANDS_SHOWN = 4;

/** Those that make no sense from a list that they open, or are reached through another one. */
const UNLISTED: ReadonlySet<CommandId> = new Set(['switcher', 'commands', 'recentBack']);

function commands(store: SessionsStore, words: readonly string[], { can, inSessions }: SwitcherContext): SwitcherItem[] {
  return COMMANDS.filter(
    (c) => !UNLISTED.has(c.id) && (inSessions || c.scope === 'app') && matchesWords(c.label.toLowerCase(), words) && can(c.id),
  ).map((c) => ({ kind: 'command', id: `c:${c.id}`, command: c.id, label: c.label, chord: store.prefs.chord(c.id) }));
}

export function buildSwitcher(query: string, store: SessionsStore, context: SwitcherContext): SwitcherGroup[] {
  const typed = query.trim();
  if (typed.startsWith('>')) return kept([{ label: 'Commands', items: commands(store, queryWords(typed.slice(1)), context) }]);

  const words = queryWords(typed);
  const used = new Set(context.current === null ? [] : [context.current]);
  /** Each place is offered once, under the first heading that has it. */
  const places = (keys: readonly string[], limit = Infinity): SwitcherItem[] => {
    const items: SwitcherItem[] = [];
    for (const key of keys) {
      if (items.length >= limit) break;
      if (used.has(key)) continue;
      used.add(key);
      items.push({ kind: 'place', id: key, key });
    }
    return items;
  };
  const matches = (id: string): boolean => {
    const summary = store.byId.get(id);
    return summary
      ? sessionMatches(summary, words)
      : matchesWords(`${store.titleOf(id)}\n${displayText(store.folderOf(id))}`.toLowerCase(), words);
  };
  const { waiting, running, idle } = store.sections;
  const sessions = (list: readonly { id: string }[]) => list.filter((s) => matches(s.id)).map((s) => sessionTab(s.id));
  const terminals = store.sections.terminals
    .filter((t) => matchesWords(`${store.viewOf(terminalTab(t.ptyId))?.title ?? ''}\n${displayText(t.cwd)}`.toLowerCase(), words))
    .map((t) => terminalTab(t.ptyId));
  const folder = (f: { path: string; name: string }): SwitcherItem => ({ kind: 'folder', id: `f:${f.path}`, path: f.path, name: f.name });

  if (words.length === 0) {
    const folders = store.search.findFolders('', Infinity);
    const start = folders.slice(0, FOLDERS_UNASKED).map(folder);
    if (folders.length > FOLDERS_UNASKED) start.push({ kind: 'folders', id: 'folders', count: folders.length });
    return kept([
      { label: 'Waiting on you', items: places(sessions(waiting)) },
      { label: 'Recent', items: places(store.recent.map((t) => t.key), RECENT_SHOWN) },
      { label: 'Also running', items: places([...sessions(running), ...sessions(idle), ...terminals]) },
      { label: 'Past', items: places(store.search.findSessions('', PAST_UNASKED + used.size + 1).sessions.map((s) => sessionTab(s.id)), PAST_UNASKED) },
      { label: 'Start a session', items: start },
    ]);
  }

  const live = [
    { label: 'Waiting on you', items: places(sessions(waiting)) },
    { label: 'Running', items: places(sessions(running)) },
    { label: 'Idle', items: places([...sessions(idle), ...terminals]) },
  ];
  const found = store.search.findSessions(typed, PAST_SHOWN + used.size + 1);
  const past = places(found.sessions.map((s) => sessionTab(s.id)), PAST_SHOWN);
  const named = past.some((item) => item.kind === 'place' && matchesWords(store.titleOf(item.key.slice(2)).toLowerCase(), words));
  if (found.sessions.some((s) => !used.has(sessionTab(s.id))) || found.total > found.sessions.length) {
    past.push({ kind: 'history', id: 'history', query: typed, count: found.total });
  }
  const pastGroup = { label: 'Past', items: past };
  const startGroup = { label: 'Start a session', items: store.search.findFolders(typed, FOLDERS_SHOWN).map(folder) };
  return kept([
    ...live,
    // A folder whose name was typed comes before a pile of its old sessions.
    ...(named ? [pastGroup, startGroup] : [startGroup, pastGroup]),
    { label: 'Commands', items: commands(store, words, context).slice(0, COMMANDS_SHOWN) },
  ]);
}

const kept = (groups: SwitcherGroup[]): SwitcherGroup[] => groups.filter((g) => g.items.length > 0);

/** The folder a place runs in, for the screen. */
export function placeFolder(store: SessionsStore, key: string): string {
  const view = store.viewOf(key);
  if (!view) return '';
  const path = view.kind === 'session' ? store.folderOf(view.sessionId) : view.pty.cwd;
  return path ? folderName(path) : '';
}
