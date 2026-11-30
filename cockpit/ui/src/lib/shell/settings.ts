// Pure helpers behind the Settings view: turning what the operator types into the shapes
// `AppConfig` stores. No Svelte, no Tauri, so every rule here is unit-tested directly.

import type { AppConfig, LaunchProfile } from '../sessions/types';

/**
 * Splits one line of arguments the way a shell would, into the array a launch profile
 * stores.
 *
 *   - Whitespace separates arguments.
 *   - Single or double quotes group text that contains whitespace; the quotes are dropped.
 *     An empty pair (`""`) is an empty argument.
 *   - Inside double quotes, `\"` is a quote and `\\` is a backslash.
 *   - Everywhere else a backslash is an ordinary character, so a Windows path such as
 *     `C:\tools\claude.exe` needs no escaping.
 *   - A quote that is never closed takes the rest of the line.
 */
export function splitArgs(line: string): string[] {
  const args: string[] = [];
  let current = '';
  let started = false; // true once the current argument exists, even if it is empty
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === '\\' && (line[i + 1] === '"' || line[i + 1] === '\\')) {
        current += line[++i];
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) args.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

/** The inverse of `splitArgs`: one line that splits back into exactly `args`. */
export function joinArgs(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg !== '' && !/[\s"']/.test(arg)) return arg;
      // A backslash only needs escaping where `splitArgs` would read it as an escape:
      // before a quote, before another backslash, or at the end (before the closing quote).
      const body = arg.replace(/\\(?=["\\]|$)/g, '\\\\').replace(/"/g, '\\"');
      return `"${body}"`;
    })
    .join(' ');
}

/**
 * A folder path as the config stores it: forward slashes, no trailing slash. A drive root
 * (`D:/`) and the filesystem root (`/`) keep theirs. Returns '' for a blank entry.
 */
export function normalizeFolder(input: string): string {
  let path = input.trim().replace(/\\/g, '/');
  if (path.length > 1 && !/^[A-Za-z]:\/$/.test(path)) path = path.replace(/\/+$/, '');
  return path || (input.trim() ? '/' : '');
}

/** Whether two stored folder paths name the same folder. Drive paths ignore case. */
export function sameFolder(a: string, b: string): boolean {
  const windows = /^[A-Za-z]:/.test(a) || /^[A-Za-z]:/.test(b);
  return windows ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * An id for a new launch profile: the label in lowercase with dashes, made unique among
 * `taken` by a numeric suffix. Ids are never shown, but sessions remember them, so one is
 * fixed when the profile is created and survives a rename.
 */
export function profileId(label: string, taken: readonly string[]): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'profile';
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/** What the operator edits for one launch profile; arguments are one line each. */
export interface ProfileDraft {
  label: string;
  program: string;
  newArgs: string;
  resumeArgs: string;
  /** '' means no session source. */
  source: string;
}

export function emptyDraft(): ProfileDraft {
  return { label: '', program: '', newArgs: '', resumeArgs: '', source: '' };
}

export function draftOf(profile: LaunchProfile): ProfileDraft {
  return {
    label: profile.label,
    program: profile.program,
    newArgs: joinArgs(profile.newArgs),
    resumeArgs: profile.resumeArgs ? joinArgs(profile.resumeArgs) : '',
    source: profile.source ?? '',
  };
}

/** Writes a draft's fields onto a profile. A blank resume line means it cannot resume. */
export function applyDraft(profile: LaunchProfile, draft: ProfileDraft): void {
  profile.label = draft.label.trim() || profile.label;
  profile.program = draft.program.trim();
  profile.newArgs = splitArgs(draft.newArgs);
  profile.resumeArgs = draft.resumeArgs.trim() ? splitArgs(draft.resumeArgs) : null;
  profile.source = draft.source || null;
}

/** Adds a scan root. Returns false, changing nothing, for a blank or repeated folder. */
export function addScanRoot(config: AppConfig, input: string): boolean {
  const path = normalizeFolder(input);
  if (!path || config.scanRoots.some((r) => sameFolder(r, path))) return false;
  config.scanRoots.push(path);
  return true;
}

/** Adds a profile built from `draft` and returns its id, which no other profile has. */
export function addProfile(config: AppConfig, draft: ProfileDraft): string {
  const label = draft.label.trim() || 'New profile';
  const profile: LaunchProfile = {
    id: profileId(label, config.profiles.map((p) => p.id)),
    label,
    program: '',
    newArgs: [],
    resumeArgs: null,
    source: null,
  };
  applyDraft(profile, { ...draft, label });
  config.profiles.push(profile);
  return profile.id;
}

/**
 * Removes a profile. Returns false, changing nothing, for the default profile: sessions
 * start with it, so another default has to be chosen first.
 */
export function removeProfile(config: AppConfig, id: string): boolean {
  if (id === config.defaultProfileId) return false;
  const before = config.profiles.length;
  config.profiles = config.profiles.filter((p) => p.id !== id);
  return config.profiles.length < before;
}
