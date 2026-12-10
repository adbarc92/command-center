// A work-graph node as a fenced worker request (O15a): the node's `writes` become the allowlist, its
// `verify` the independent checks when it names a command, and its id, title, done-when, writes and
// verify the worker's prompt. Pure; the operator reviews and edits all of it before dispatching.

import { DEFAULT_WORKER_MODEL } from '../workers/store.svelte';
import type { WorkerDispatchRequest } from '../workers/types';
import type { GraphNode } from './parse';

/** First words of the commands a `verify` line may name; anything else is taken for prose. */
const RUNNERS = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'deno', 'node', 'tsc', 'vitest', 'svelte-check',
  'cargo', 'go', 'make', 'just', 'pytest', 'python', 'python3', 'uv', 'dotnet', 'mvn', 'gradle',
]);
/** Words that make a line a sentence about a command rather than the command. */
const PROSE = /\b(passes|pass|passing|succeeds|green|should|must|then|and|or|with no|without)\b/i;

/** Whether `text` is a command line by itself: a known runner, and nothing that reads as a sentence. */
function runnable(text: string): boolean {
  const first = text.split(/\s+/, 1)[0];
  return RUNNERS.has(first) && !PROSE.test(text) && !/[.!?,]$/.test(text);
}

/** The commands `verify` names: its `backticked` spans if it has any, else its lines; none when unsure. */
export function checksFromVerify(verify: string): string[] {
  const ticked = [...verify.matchAll(/`([^`\r\n]+)`/g)].map((m) => m[1]);
  const pieces = ticked.length ? ticked : verify.split(/\r?\n|&&|;/);
  const out: string[] = [];
  for (const p of pieces.map((s) => s.trim())) if (p && runnable(p) && !out.includes(p)) out.push(p);
  return out;
}

/** A node's `writes`, as allowlist entries: without trailing slashes, and none blank. */
const allowOf = (writes: string[]) => writes.map((w) => w.trim().replace(/[\\/]+$/, '')).filter(Boolean);

const listed = (items: string[], none: string) => (items.length ? items.map((i) => `- ${i}`).join('\n') : none);

function promptFor(node: GraphNode, allow: string[]): string {
  return [
    `You are a fenced implementation worker for work-graph node ${node.id}: ${node.title}`,
    ...(node.source ? [`Source: ${node.source}`] : []),
    '',
    `Done when: ${node.doneWhen || '(not stated: do the smallest change the title asks for)'}`,
    '',
    'You may change only these paths (the node\'s writes):',
    listed(allow, '- (none listed: change nothing and say what is missing)'),
    '',
    `Verify: ${node.verify || '(none given)'}`,
    '',
    'Rules:',
    '- Change files only under the paths above. Any other change fails the run.',
    '- Never touch frozen paths (tests, fixtures, settings). Any change to them fails the run.',
    '- Do not commit, push, rebase, or move HEAD.',
    '- Your verification is re-run independently after you stop; your own account of it is not trusted.',
    '- When done, stop and list briefly what you changed.',
  ].join('\n');
}

export function buildNodeDispatch(node: GraphNode, cwd: string, overrides: Partial<WorkerDispatchRequest> = {}): WorkerDispatchRequest {
  const allow = allowOf(node.writes);
  return {
    cwd,
    nodeId: node.id,
    prompt: promptFor(node, allow),
    mode: 'restricted',
    model: DEFAULT_WORKER_MODEL,
    effort: 'high',
    timeoutSec: 600,
    freeze: [],
    allow,
    checks: checksFromVerify(node.verify),
    ...overrides,
  };
}
