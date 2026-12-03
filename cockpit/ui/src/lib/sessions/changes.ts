// What the Changes view shows of a folder's git changes: a unified diff as rows with line numbers,
// and a file's status in words. Pure.

import type { ChangedFile, ChangeStatus } from './types';

export type DiffRow =
  /** The start of a hunk: `@@ -1,3 +1,4 @@` and what git says it is in. */
  | { kind: 'hunk'; text: string }
  /** A line of the file, with its number before and after; null on the side it is not on. */
  | { kind: 'context' | 'added' | 'removed'; text: string; old: number | null; new: number | null }
  /** `\ No newline at end of file`, said of the line before. */
  | { kind: 'note'; text: string };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * A unified diff as rows. What comes before the first hunk (`diff --git`, `index`, `---`, `+++`) is
 * left out. Inside a hunk the lines are counted, so a removed line that reads `-- x` is not taken for
 * a header.
 */
export function parseDiff(text: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldAt = 0;
  let newAt = 0;
  let oldLeft = 0;
  let newLeft = 0;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0] ?? ' ';
      const body = line.slice(1);
      if (mark === '+' && newLeft > 0) {
        rows.push({ kind: 'added', text: body, old: null, new: newAt++ });
        newLeft--;
        continue;
      }
      if (mark === '-' && oldLeft > 0) {
        rows.push({ kind: 'removed', text: body, old: oldAt++, new: null });
        oldLeft--;
        continue;
      }
      if (mark === ' ' && oldLeft > 0 && newLeft > 0) {
        rows.push({ kind: 'context', text: body, old: oldAt++, new: newAt++ });
        oldLeft--;
        newLeft--;
        continue;
      }
      if (mark === '\\') {
        rows.push({ kind: 'note', text: body.trim() });
        continue;
      }
      // Not what the hunk said it would hold: the rest is read afresh.
      oldLeft = newLeft = 0;
    }
    if (line.startsWith('\\') && rows.length > 0) {
      rows.push({ kind: 'note', text: line.slice(1).trim() });
      continue;
    }
    const hunk = HUNK.exec(line);
    if (!hunk) continue;
    oldAt = Number(hunk[1]);
    newAt = Number(hunk[3]);
    oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
    newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
    rows.push({ kind: 'hunk', text: line });
  }
  return rows;
}

const WORDS: Readonly<Record<ChangeStatus, string>> = {
  modified: 'Changed',
  added: 'New',
  deleted: 'Deleted',
  untracked: 'New, not yet added to git',
  conflicted: 'Has a merge conflict',
  typeChanged: 'Changed type',
};

/** A file's status in words. */
export const statusWords = (status: ChangeStatus): string => WORDS[status];

const LETTERS: Readonly<Record<ChangeStatus, string>> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  untracked: 'U',
  conflicted: '!',
  typeChanged: 'T',
};

/** A file's status in one letter, as editors show it. */
export const statusLetter = (status: ChangeStatus): string => LETTERS[status];

/** A path split for the list: the file's name, and the folder it is in ('' at the top). */
export function splitPath(path: string): { name: string; folder: string } {
  const trimmed = path.replace(/\/$/, '');
  const at = trimmed.lastIndexOf('/');
  return at < 0 ? { name: trimmed, folder: '' } : { name: trimmed.slice(at + 1), folder: trimmed.slice(0, at) };
}

/** Lines added and removed in all the files that were counted. */
export function totals(files: readonly ChangedFile[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const f of files) {
    added += f.added ?? 0;
    removed += f.removed ?? 0;
  }
  return { added, removed };
}

/** Why a file's diff has no lines: new or deleted and empty, only its mode changed, or no change. */
export function nothingToShow(status: ChangeStatus, text: string): string {
  if (status === 'added' || status === 'untracked') return 'This new file is empty.';
  if (status === 'deleted') return 'This file was empty, and has been deleted.';
  if (/^old mode /m.test(text) && /^new mode /m.test(text)) return 'Only whether this file can be run has changed, not its content.';
  return 'Nothing to show for this file: its content is the same as in the last commit.';
}
