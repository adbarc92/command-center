// A git just big enough for the Changes view. Every answer is worked out from trees of files, so a
// comparison of the wrong two, or a revert that did nothing, shows in the app.

import { createHash } from 'node:crypto';

/** Files by path, as a commit, a checkpoint or the disk has them. One with a NUL in it is binary, as for git. */
export type Tree = Record<string, string>;

export interface GitRepo {
  branch: string;
  /** Where the branch left main. */
  base: Tree;
  /** The last commit. */
  head: Tree;
  worktree: Tree;
  /** The paths whose change is staged. */
  staged: string[];
}

/** The files as a session's turn left them; turn 0 is the session's start. */
export interface Checkpoint {
  turn: number;
  files: Tree;
}

const linesOf = (text: string | undefined) => (text ? text.replace(/\n$/, '').split('\n') : []);

/** What changed in one file, once the lines that are the same at its start and end are set aside. */
function compareFile(from: string | undefined, to: string | undefined) {
  const [before, after] = [linesOf(from), linesOf(to)];
  let start = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  let end = 0;
  while (end < Math.min(before.length, after.length) - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  return {
    binary: Boolean(from?.includes('\0') || to?.includes('\0')),
    start,
    removed: before.slice(start, before.length - end),
    added: after.slice(start, after.length - end),
    /** One line of context on each side. */
    lead: before.slice(Math.max(0, start - 1), start),
    tail: before.slice(before.length - end).slice(0, 1),
  };
}

/** The files that differ between two trees, as `git_scoped_changes` lists them: nothing is staged or untracked. */
export function changedFiles(from: Tree, to: Tree) {
  const paths = [...new Set([...Object.keys(to), ...Object.keys(from)])].filter((path) => from[path] !== to[path]);
  return paths.map((path) => {
    const { binary, added, removed } = compareFile(from[path], to[path]);
    return {
      path,
      status: !(path in from) ? 'added' : path in to ? 'modified' : 'deleted',
      staged: false,
      unstaged: false,
      added: binary ? null : added.length,
      removed: binary ? null : removed.length,
      binary,
    };
  });
}

/** The worktree's changes since the last commit, as `git_changes` lists them. */
export function worktreeChanges(repo: GitRepo) {
  return changedFiles(repo.head, repo.worktree).map((file) => {
    const staged = repo.staged.includes(file.path);
    return { ...file, status: file.status === 'added' && !staged ? 'untracked' : file.status, staged, unstaged: !staged };
  });
}

/** One file's unified diff between two trees. */
export function fileDiff(from: Tree, to: Tree, path: string) {
  const { binary, start, removed, added, lead, tail } = compareFile(from[path], to[path]);
  if (binary || from[path] === to[path]) return { path, text: '', binary, truncated: false };
  const range = (changed: string[]) => {
    const count = lead.length + changed.length + tail.length;
    return `${start - lead.length + (count > 0 ? 1 : 0)},${count}`;
  };
  const text = [
    `diff --git a/${path} b/${path}`,
    path in from ? `--- a/${path}` : '--- /dev/null',
    path in to ? `+++ b/${path}` : '+++ /dev/null',
    `@@ -${range(removed)} +${range(added)} @@`,
    ...lead.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...tail.map((line) => ` ${line}`),
  ];
  return { path, text: `${text.join('\n')}\n`, binary, truncated: false };
}

/** The worktree with the files that differ between two checkpoints put back, and no other. Throws, as git refuses, when that would lose a newer edit. */
export function restored(worktree: Tree, from: Tree, to: Tree): Tree {
  const next = { ...worktree };
  for (const { path } of changedFiles(from, to)) {
    if (next[path] !== from[path] && next[path] !== to[path]) {
      throw new Error(`Git said: error: Entry '${path}' not uptodate. Cannot merge.`);
    }
    if (path in to) next[path] = to[path];
    else delete next[path];
  }
  return next;
}

/** What git would name a tree: the same files, the same id. */
export const treeId = (tree: Tree) => createHash('sha1').update(JSON.stringify(tree)).digest('hex');
