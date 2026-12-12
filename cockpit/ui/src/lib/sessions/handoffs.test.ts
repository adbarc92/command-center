import { describe, expect, it } from 'vitest';
import { HANDOFFS_KEY, handoffKey, resumeKeys, resumeSection } from './explorer';
import {
  claimantState,
  handoffAgeMs,
  initialPromptArgs,
  isAntigravityProgram,
  isClaudeProgram,
  normalizePriority,
  pickUpArgs,
  pickUpPrompt,
  priorityRank,
  supportsPromptPickup,
  type ClaimantState,
} from './handoffs';
import { handoff, T0 } from './testkit';
import type { LaunchProfile } from './types';

const HOUR = 3_600_000;


const claude: LaunchProfile = {
  id: 'claude',
  label: 'Claude Code',
  program: 'claude',
  newArgs: ['--session-id', '{sessionId}'],
  resumeArgs: ['--resume', '{sessionId}'],
  source: 'claude-code',
};

describe('isClaudeProgram', () => {
  it('knows claude by its name, with or without a folder or extension', () => {
    for (const p of ['claude', 'Claude', 'claude.exe', 'claude.cmd', 'C:\\tools\\claude.EXE', '/usr/local/bin/claude']) {
      expect(isClaudeProgram(p), p).toBe(true);
    }
    for (const p of ['', 'pwsh', 'claude-code-router', 'agy', '/opt/claude/bin/other']) {
      expect(isClaudeProgram(p), p).toBe(false);
    }
  });
});

describe('isAntigravityProgram & supportsPromptPickup', () => {
  it('recognises agy with or without folder or extension', () => {
    for (const p of ['agy', 'AGY', 'agy.exe', 'C:\\WinGet\\Links\\agy.exe', '/usr/local/bin/agy']) {
      expect(isAntigravityProgram(p), p).toBe(true);
    }
    for (const p of ['', 'claude', 'pwsh', 'agy-helper']) {
      expect(isAntigravityProgram(p), p).toBe(false);
    }
  });

  it('delivers initial prompts to Antigravity via --prompt-interactive', () => {
    const agy: LaunchProfile = {
      id: 'antigravity',
      label: 'Antigravity (Neon)',
      program: 'agy',
      newArgs: ['--model', 'gemini-4-neon-high'],
      resumeArgs: ['--conversation', '{sessionId}'],
      source: 'antigravity',
    };
    expect(supportsPromptPickup(agy)).toBe(true);
    expect(initialPromptArgs(agy, 'hello')).toEqual(['--prompt-interactive', 'hello']);
    expect(pickUpArgs(agy, { sessionId: 'new-1', cwd: 'C:/work/alpha' }, 'docs/handoffs/a.md')).toEqual([
      '--model',
      'gemini-4-neon-high',
      '--prompt-interactive',
      pickUpPrompt('docs/handoffs/a.md', null),
    ]);
  });

  it('guards leading dashes against CLI option injection and skips non-agy programs', () => {
    const agy: LaunchProfile = {
      id: 'antigravity',
      label: 'Antigravity',
      program: 'agy',
      newArgs: [],
      resumeArgs: null,
      source: 'antigravity',
    };
    expect(initialPromptArgs(agy, '--yolo')).toEqual(['--prompt-interactive', ' --yolo']);
    expect(initialPromptArgs(claude, '-p')).toEqual([' -p']);
    expect(supportsPromptPickup({ program: '', source: 'antigravity' })).toBe(false);
    expect(initialPromptArgs({ program: 'pwsh', source: 'antigravity' }, 'hello')).toEqual([]);
  });
});

describe('pickUpPrompt', () => {
  it('names the brief and the claim command with the session id', () => {
    expect(pickUpPrompt('docs/handoffs/a.md', 'new-1')).toBe(
      'Read docs/handoffs/a.md, run `repo-state handoff claim docs/handoffs/a.md --session-id new-1`, and carry on as its successor.',
    );
  });

  it('asks for the agent’s own id when the app does not know it', () => {
    expect(pickUpPrompt('docs/handoffs/a.md', null)).toBe(
      'Read docs/handoffs/a.md, run `repo-state handoff claim docs/handoffs/a.md --session-id <your session id>`, and carry on as its successor.',
    );
  });
});

describe('pickUpArgs', () => {
  const vars = { sessionId: 'new-1', cwd: 'C:/work/alpha' };

  it('adds the prompt as one argument after the profile’s own', () => {
    const args = pickUpArgs(claude, vars, 'docs/handoffs/a b "c".md');
    expect(args.slice(0, 2)).toEqual(['--session-id', 'new-1']);
    expect(args).toHaveLength(3);
    expect(args[2]).toContain('docs/handoffs/a b "c".md --session-id new-1');
  });

  it('leaves the id out of the prompt when the profile does not hand it to the agent', () => {
    const args = pickUpArgs({ ...claude, newArgs: ['--verbose'] }, vars, 'docs/handoffs/a.md');
    expect(args).toEqual(['--verbose', pickUpPrompt('docs/handoffs/a.md', null)]);
  });

  it('starts any other profile as it is', () => {
    const shell: LaunchProfile = { id: 'sh', label: 'Shell', program: 'pwsh', newArgs: ['-NoLogo'], resumeArgs: null, source: null };
    expect(pickUpArgs(shell, vars, 'docs/handoffs/a.md')).toEqual(['-NoLogo']);
  });

  it('does not fill in braces that come from the file name', () => {
    const args = pickUpArgs(claude, vars, 'docs/handoffs/{cwd}.md');
    expect(args[2]).toContain('docs/handoffs/{cwd}.md');
  });
});

describe('handoffAgeMs', () => {
  it('is the file’s time', () => {
    expect(handoffAgeMs(handoff({ mtimeMs: T0 - HOUR, updated: '2026-11-29' }))).toBe(T0 - HOUR);
    expect(handoffAgeMs(handoff({ mtimeMs: T0 - HOUR, updated: null }))).toBe(T0 - HOUR);
  });

  it('is the day it was updated when the file is from a later day (a checkout touched it)', () => {
    expect(handoffAgeMs(handoff({ mtimeMs: T0, updated: '2026-11-27' }))).toBe(Date.UTC(2026, 10, 27));
  });

  it('ignores an updated date it cannot read', () => {
    expect(handoffAgeMs(handoff({ mtimeMs: T0, updated: 'yesterday' }))).toBe(T0);
  });
});

describe('claimantState', () => {
  it('is the section the claiming session is in, else gone', () => {
    expect(claimantState('running')).toBe('running');
    expect(claimantState('idle')).toBe('idle');
    expect(claimantState('waiting')).toBe('waiting');
    expect(claimantState(null)).toBe('gone');
    expect(claimantState(undefined)).toBe('gone');
  });
});

describe('resumeSection', () => {
  const options = (over: Partial<Parameters<typeof resumeSection>[1]> = {}) => ({
    matches: () => true,
    collapsed: new Set<string>(),
    project: (folder: string) => folder.split('/').pop() ?? folder,
    claimant: (): ClaimantState => 'gone',
    nowMs: T0,
    ...over,
  });

  it('is not there when nothing is ready', () => {
    expect(resumeSection([], options())).toBeNull();
    expect(resumeKeys(null)).toEqual([]);
  });

  it('has a row per brief with its project, goal and age', () => {
    const section = resumeSection([handoff()], options())!;
    expect(section.label).toBe('Ready to resume');
    expect(section.count).toBe(1);
    expect(section.open).toBe(true);
    const [row] = section.rows;
    expect(row.key).toBe(handoffKey('owner/alpha|a.md'));
    expect(row.project).toBe('alpha');
    expect(row.goal).toBe('Finish the login page');
    expect(row.age).toBe('2 h ago');
    expect(row.active).toBe(false);
    expect(row.claim).toBe('');
    expect(row.pickLabel).toBe('Pick up');
  });

  it('falls back to the file name for a brief without a goal', () => {
    const [row] = resumeSection([handoff({ goal: null, file: 'docs/handoffs/o2-smoke.md' })], options())!.rows;
    expect(row.goal).toBe('o2-smoke');
  });

  it('says when the session that picked up a brief has stopped', () => {
    const [row] = resumeSection([handoff({ status: 'active', claimedBy: 'succ-1' })], options({ claimant: () => 'gone' }))!.rows;
    expect(row.active).toBe(true);
    expect(row.claimant).toBe('gone');
    expect(row.claim).toBe('Picked up, but that session has stopped');
    expect(row.pickLabel).toBe('Pick up anyway');
    expect(resumeSection([handoff({ status: 'active', claimedBy: null })], options())!.rows[0].claim).toBe(
      'Picked up, but that session has stopped',
    );
  });

  it.each(['running', 'idle', 'waiting'] as const)('leaves out a brief whose session is %s: it is listed with the others', (state) => {
    const asked: string[] = [];
    const list = [handoff({ status: 'active', claimedBy: 'succ-1' }), handoff({ id: 'b' })];
    const section = resumeSection(list, options({ claimant: (id) => (asked.push(id), state) }))!;
    expect(section.rows.map((r) => r.handoff.id)).toEqual(['b']);
    expect(asked).toContain('succ-1');
    expect(resumeSection([list[0]], options({ claimant: () => state }))).toBeNull();
  });

  it('keeps what the filter matches', () => {
    const list = [handoff(), handoff({ id: 'b', goal: 'Port the importer' })];
    const section = resumeSection(list, options({ matches: (h) => h.id === 'b' }))!;
    expect(section.rows.map((r) => r.handoff.id)).toEqual(['b']);
    expect(resumeSection(list, options({ matches: () => false }))).toBeNull();
  });

  it('folds, and then only its heading takes the arrow keys', () => {
    const section = resumeSection([handoff()], options({ collapsed: new Set(['handoffs']) }))!;
    expect(section.open).toBe(false);
    expect(resumeKeys(section)).toEqual([HANDOFFS_KEY]);
    const open = resumeSection([handoff()], options())!;
    expect(resumeKeys(open)).toEqual([HANDOFFS_KEY, handoffKey('owner/alpha|a.md')]);
  });

  it('normalizes priority tiers and ranks P0 through P3 ahead of untagged', () => {
    expect(normalizePriority('p0')).toBe('P0');
    expect(normalizePriority(' P2 ')).toBe('P2');
    expect(normalizePriority('urgent')).toBeNull();
    expect(normalizePriority(null)).toBeNull();
    expect(priorityRank('P0')).toBeLessThan(priorityRank('P1'));
    expect(priorityRank('P1')).toBeLessThan(priorityRank('P2'));
    expect(priorityRank('P2')).toBeLessThan(priorityRank('P3'));
    expect(priorityRank('P3')).toBeLessThan(priorityRank(null));
  });

  it('sorts by priority (default), project (case-insensitive, then priority), and recent', () => {
    const list = [
      handoff({ id: 'alpha-none', folder: 'C:/work/Alpha', updated: '2026-12-12', mtimeMs: T0, priority: null }),
      handoff({ id: 'beta-p2', folder: 'C:/work/beta', updated: '2026-12-11', mtimeMs: T0 - HOUR, priority: 'P2' }),
      handoff({ id: 'zeta-p0', folder: 'C:/work/Zeta', updated: '2026-12-09', mtimeMs: T0 - 3 * HOUR, priority: 'P0' }),
      handoff({ id: 'beta-p1', folder: 'C:/work/Beta', updated: '2026-12-10', mtimeMs: T0 - 2 * HOUR, priority: 'P1' }),
    ];

    // Priority order disagrees with both project order and recency order.
    const byPriority = resumeSection(list, options({ sort: 'priority' }))!;
    expect(byPriority.sort).toBe('priority');
    expect(byPriority.rows.map((r) => r.handoff.id)).toEqual(['zeta-p0', 'beta-p1', 'beta-p2', 'alpha-none']);
    expect(byPriority.rows.map((r) => r.priority)).toEqual(['P0', 'P1', 'P2', null]);

    // Project order sorts case-insensitively (Alpha < Beta/beta < Zeta) and ranks priority inside Beta/beta.
    const byProject = resumeSection(list, options({ sort: 'project' }))!;
    expect(byProject.sort).toBe('project');
    expect(byProject.rows.map((r) => r.handoff.id)).toEqual(['alpha-none', 'beta-p1', 'beta-p2', 'zeta-p0']);

    const byRecent = resumeSection(list, options({ sort: 'recent' }))!;
    expect(byRecent.sort).toBe('recent');
    expect(byRecent.rows.map((r) => r.handoff.id)).toEqual(['alpha-none', 'beta-p2', 'beta-p1', 'zeta-p0']);
  });
});
