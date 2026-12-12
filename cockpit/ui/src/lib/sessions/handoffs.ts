// Handoff briefs: what picking one up starts, and how old and how taken one is. Pure.
//
// A brief is `docs/handoffs/<name>.md` in a repo, written by `repo-state` when an agent stops with work
// left. Its successor claims it with `repo-state handoff claim <file> --session-id <id>`.

import { substituteArgs, type ArgVars } from './args';
import type { SectionId } from './attention';
import type { Handoff, HandoffPriority, HandoffSort, LaunchProfile } from './types';

/** Ordered leverage/priority tiers from highest (`P0`) to lowest (`P3`). */
export const HANDOFF_PRIORITIES: readonly HandoffPriority[] = ['P0', 'P1', 'P2', 'P3'];

/** Available sort modes for the Ready to resume section. */
export const HANDOFF_SORTS: readonly HandoffSort[] = ['priority', 'project', 'recent'];

/** True when `value` is a supported Ready to resume sort mode. */
export function isHandoffSort(value: unknown): value is HandoffSort {
  return value === 'priority' || value === 'project' || value === 'recent';
}

/** Normalizes a priority string (`p0`..`p3`) to canonical uppercase `P0`..`P3`, or `null`. */
export function normalizePriority(value: string | null | undefined): HandoffPriority | null {
  if (!value) return null;
  const up = value.trim().toUpperCase();
  if (up === 'P0' || up === 'P1' || up === 'P2' || up === 'P3') return up;
  return null;
}

/** Numeric sort rank for a priority tier (`0` for `P0` .. `3` for `P3`, `4` for unset). */
export function priorityRank(value: string | null | undefined): number {
  const norm = normalizePriority(value);
  return norm === null ? HANDOFF_PRIORITIES.length : HANDOFF_PRIORITIES.indexOf(norm);
}

/** How the session that claimed a brief is doing: as its section says, or gone when it is not running. */
export type ClaimantState = SectionId | 'gone';

/** True when a profile's program is Claude Code: `claude`, with or without a folder or extension. */
export function isClaudeProgram(program: string): boolean {
  const name = program.split(/[\\/]/).pop() ?? '';
  return /^claude(\.(exe|cmd|bat|ps1))?$/i.test(name);
}

/** True when a profile's program is Antigravity (`agy`), with or without a folder or extension. */
export function isAntigravityProgram(program: string): boolean {
  const name = program.split(/[\\/]/).pop() ?? '';
  return /^agy(\.(exe|cmd|bat|ps1))?$/i.test(name);
}

/** True when a profile can be given an initial prompt when picking up a brief or falling back to terminal. */
export function supportsPromptPickup(profile: Pick<LaunchProfile, 'program' | 'source'>): boolean {
  return isClaudeProgram(profile.program) || isAntigravityProgram(profile.program);
}

/** Guards leading `-` so CLI flag parsers treat untrusted prompt text as a value, not an option. */
const safePrompt = (prompt: string): string => (prompt.startsWith('-') ? ` ${prompt}` : prompt);

/** Trailing arguments that deliver an initial interactive prompt to `profile`, or empty when unsupported. */
export function initialPromptArgs(profile: Pick<LaunchProfile, 'program' | 'source'>, prompt: string): string[] {
  if (isClaudeProgram(profile.program)) return [safePrompt(prompt)];
  if (isAntigravityProgram(profile.program)) return ['--prompt-interactive', safePrompt(prompt)];
  return [];
}

/** What the successor is told. `sessionId` is null when the app cannot know the agent's id. */
export function pickUpPrompt(file: string, sessionId: string | null): string {
  const id = sessionId ?? '<your session id>';
  return `Read ${file}, run \`repo-state handoff claim ${file} --session-id ${id}\`, and carry on as its successor.`;
}

/**
 * The arguments that start a successor with `profile`: its own for a new session, then, for Claude
 * Code or Antigravity, the prompt arguments. The prompt names the app's id for the session only
 * when the profile hands that id to the agent.
 */
export function pickUpArgs(profile: LaunchProfile, vars: ArgVars, file: string): string[] {
  const args = substituteArgs(profile.newArgs, vars);
  if (!supportsPromptPickup(profile)) return args;
  const known = profile.newArgs.some((a) => a.includes('{sessionId}'));
  return [...args, ...initialPromptArgs(profile, pickUpPrompt(file, known && vars.sessionId ? vars.sessionId : null))];
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * When the brief was last written: the file's time, unless that is a later day than `updated`, as when
 * a checkout has touched the file; then the start of that day.
 */
export function handoffAgeMs(h: Pick<Handoff, 'mtimeMs' | 'updated'>): number {
  const m = h.updated ? DAY.exec(h.updated) : null;
  if (!m) return h.mtimeMs;
  const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(day)) return h.mtimeMs;
  return h.mtimeMs >= day + 86_400_000 ? day : h.mtimeMs;
}

/** How a claiming session is doing, from the section it is listed in (none when it is not running). */
export function claimantState(section: SectionId | null | undefined): ClaimantState {
  return section ?? 'gone';
}

const CLAIM_WORDS: Record<ClaimantState, string> = {
  running: 'Picked up, working on it',
  idle: 'Picked up, now idle',
  waiting: 'Picked up, waiting on you',
  gone: 'Picked up, but that session has stopped',
};

/** What an active brief's row says about the session that has it. */
export const claimWords = (state: ClaimantState): string => CLAIM_WORDS[state];

/** The goal, or the file's name when the brief has none. */
export function handoffGoal(h: Pick<Handoff, 'goal' | 'file'>): string {
  return h.goal?.trim() || (h.file.split('/').pop() ?? h.file).replace(/\.md$/i, '');
}
