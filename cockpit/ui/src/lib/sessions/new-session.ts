// The folders that New session offers: the known ones that match what is typed, and what is typed
// when that is a full path. Pure.

import { displayText, folderName, normalizePath, projectKey } from './format';
import { matchesWords, queryWords } from './search';

export interface FolderOption {
  key: string;
  path: string;
  name: string;
  /** No session has run in it yet. */
  unused: boolean;
}

/** Text that is a full path, as a path: what Copy as path gives has quotes, or marks, around it. */
export function typedPath(text: string): string | null {
  const bare = text
    .trim()
    .replace(/^[‎‏‪-‮⁦-⁩]+|[‎‏‪-‮⁦-⁩]+$/g, '')
    .replace(/^"(.*)"$/, '$1');
  return /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]|\/)/.test(bare) ? normalizePath(bare) : null;
}

export interface FolderSource {
  /** Most recent first. */
  known: readonly { path: string; name: string }[];
  /** Chosen otherwise: browsed for, or asked for by whatever opened the dialog. */
  extra: readonly string[];
}

/** `typed` null: nothing has been typed, and everything is offered. */
export function folderOptions(typed: string | null, { known, extra }: FolderSource): FolderOption[] {
  const options: FolderOption[] = [];
  const seen = new Set<string>();
  const add = (path: string, name: string, unused: boolean) => {
    const key = projectKey(path);
    if (!path || seen.has(key)) return;
    seen.add(key);
    options.push({ key, path: normalizePath(path), name, unused });
  };
  const knownKeys = new Set(known.map((f) => projectKey(f.path)));
  for (const path of extra) if (!knownKeys.has(projectKey(path))) add(path, folderName(path), true);
  for (const f of known) add(f.path, f.name, false);
  if (typed === null) return options;

  const words = queryWords(typed);
  const path = typedPath(typed);
  const slashed = words.map((w) => (path === null ? w : w.replace(/\\/g, '/')));
  const found = options.filter((o) => matchesWords(`${o.name}\n${displayText(o.path)}`.toLowerCase(), slashed));
  if (path === null) return found;
  // The path itself first, whether it is known or not: that is what was asked for.
  const exact = options.find((o) => o.key === projectKey(path));
  const own = exact ?? { key: projectKey(path), path, name: folderName(path), unused: true };
  return [own, ...found.filter((o) => o.key !== own.key)];
}
