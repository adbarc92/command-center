// Finding sessions and folders by words, fast enough to run on every keystroke with thousands of
// them. Every word must be somewhere in the text. Pure; the lower-cased text of each session is
// kept with the session object, so a poll that changes one of them costs one.

import { displayText, folderName, projectKey, sessionTitle } from './format';
import type { ProjectGroup } from './tree';
import type { SessionSummary } from './types';

interface Entry {
  title: string;
  folderKey: string;
  /** Everything that can match, lower-cased. */
  text: string;
}

const entries = new WeakMap<SessionSummary, Entry>();

function entryOf(s: SessionSummary): Entry {
  let entry = entries.get(s);
  if (!entry) {
    const title = sessionTitle(s).toLowerCase();
    const rest = [s.projectDir, s.gitBranch, s.model].map((t) => displayText(t ?? '').toLowerCase());
    entry = { title, folderKey: projectKey(s.projectDir), text: [title, ...rest].join('\n') };
    entries.set(s, entry);
  }
  return entry;
}

/** The words of a query. Shown text has invisible characters written out, so queries do too. */
export function queryWords(query: string): string[] {
  return displayText(query.replace(/\s+/g, ' ').trim()).toLowerCase().split(' ').filter(Boolean);
}

export function matchesWords(text: string, words: readonly string[]): boolean {
  return words.every((w) => text.includes(w));
}

export function sessionMatches(s: SessionSummary, words: readonly string[]): boolean {
  return matchesWords(entryOf(s).text, words);
}

/** How well a title fits, best 0: its start, the start of a word in it, inside it, or not at all. */
function score(title: string, words: readonly string[]): number {
  let total = 0;
  for (const word of words) {
    const at = title.indexOf(word);
    if (at < 0) total += 3;
    else if (at > 0) total += /[\s/_.:-]/.test(title[at - 1]) ? 1 : 2;
  }
  return total;
}

/** A session, or a folder, with its score. Sorting is stable, so among equals the newest stays first. */
const best = <T>(list: T[], titleOf: (item: T) => string, words: readonly string[]): T[] =>
  list
    .map((item) => ({ item, n: score(titleOf(item), words) }))
    .sort((a, b) => a.n - b.n)
    .map(({ item }) => item);

export interface FolderHit {
  key: string;
  path: string;
  name: string;
}

export interface HistoryFilter {
  query: string;
  /** A project key, or '' for every folder. */
  folder: string;
  /** A session source, or '' for every one. */
  source: string;
}

export const anyHistory: HistoryFilter = { query: '', folder: '', source: '' };

export interface SearchIndex {
  /** Best first, at most `limit`, and how many there are altogether. */
  findSessions(query: string, limit: number): { sessions: SessionSummary[]; total: number };
  findFolders(query: string, limit: number): FolderHit[];
  /** Newest first, all of them: what the History view shows. */
  filterSessions(filter: HistoryFilter): SessionSummary[];
}

export function buildSearch(sessions: readonly SessionSummary[], groups: readonly ProjectGroup[]): SearchIndex {
  const newest = sessions.slice().sort((a, b) => b.lastActivityMs - a.lastActivityMs || (a.id < b.id ? -1 : 1));
  const folders = groups
    .filter((g) => g.path && !g.hidden)
    .map(({ key, path, name }) => ({ key, path, name, title: name.toLowerCase(), text: `${name}\n${displayText(path)}`.toLowerCase() }));

  // The names that operators gave to folders. A folder's own name is in its path already.
  const given = new Map(groups.filter((g) => g.name !== folderName(g.path)).map((g) => [g.key, g.name.toLowerCase()]));
  const matches = (s: SessionSummary, words: readonly string[]): boolean => {
    if (sessionMatches(s, words)) return true;
    const name = given.get(entryOf(s).folderKey);
    return name !== undefined && sessionMatches(s, words.filter((w) => !name.includes(w)));
  };

  return {
    findSessions(query, limit) {
      const words = queryWords(query);
      const found = newest.filter((s) => matches(s, words));
      const ordered = words.length ? best(found, (s) => entryOf(s).title, words) : found;
      return { sessions: ordered.slice(0, limit), total: found.length };
    },
    findFolders(query, limit) {
      const words = queryWords(query);
      const found = folders.filter((f) => matchesWords(f.text, words));
      return best(found, (f) => f.title, words)
        .slice(0, limit)
        .map(({ key, path, name }) => ({ key, path, name }));
    },
    filterSessions({ query, folder, source }) {
      const words = queryWords(query);
      return newest.filter(
        (s) => (!folder || entryOf(s).folderKey === folder) && (!source || s.source === source) && matches(s, words),
      );
    },
  };
}
