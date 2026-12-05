import { afterEach, describe, expect, it } from 'vitest';
import { decodeBase64 } from './format';
import { BIG_FOLDERS, BIG_SESSIONS, createMockApi } from './mock';
import { mockConfig } from './mock-config';
import { mockFlags } from './mock-flags';
import { SessionsStore } from './store.svelte';
import { FakeClock, memoryConfig, settle, T0 } from './testkit';
import { RECENT_WINDOW_MS } from './tree';
import { agentsOf, groupTurns } from './turns';

// The mock is what the view is developed against, so it has to keep showing every state.

const stores: SessionsStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.stop();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startOnMock(big = false) {
  const clock = new FakeClock();
  const api = createMockApi({ now: () => clock.now(), big });
  const store = new SessionsStore({ api, clock, config: memoryConfig(mockConfig()).store });
  stores.push(store);
  await store.start();
  await settle();
  return { api, store, clock };
}

describe('the mock backend', () => {
  it('has a dozen projects and about sixty sessions, some of them old', async () => {
    const { store } = await startOnMock();
    expect(store.sessions.length).toBeGreaterThanOrEqual(55);
    expect(store.sessions.length).toBeLessThanOrEqual(65);
    expect(store.groups).toHaveLength(12);
    const old = store.groups.filter((g) => g.lastActivityMs < T0 - RECENT_WINDOW_MS);
    expect(old.length).toBeGreaterThanOrEqual(3);
    expect(store.folders.olderCount).toBe(old.length);
    expect(store.sessions.some((s) => s.title === null && s.lastPrompt !== null)).toBe(true);
    expect(store.sessions.some((s) => s.title === null && s.lastPrompt === null)).toBe(true);
  });

  it('covers every status, with each reason the view can show', async () => {
    const { store } = await startOnMock();
    const reasons = new Set(store.sessions.map((s) => `${store.statusOf(s.id).status}: ${store.statusOf(s.id).reason}`));
    for (const expected of [
      'working: Reading a tool result',
      'working: Active in another window',
      'waiting: Your turn',
      'waiting: May be waiting for your approval',
      'waiting: Needs your answer, in another window',
      'waiting: Your turn, in another window',
      'idle: Ended',
      'idle: Not running here',
    ]) {
      expect(reasons, expected).toContain(expected);
    }
    expect(store.terminals).toHaveLength(1);
  });

  it('covers every stage of a cache on both lifetimes, with one about to go cold', async () => {
    const { store } = await startOnMock();
    const all = store.sessions.map((s) => store.standing(s.id));
    const shown = all.filter((s) => s.phase !== 'none');
    expect(new Set(shown.map((s) => s.phase))).toEqual(new Set(['hold', 'warm', 'last', 'cold']));
    expect(new Set(shown.filter((s) => s.phase !== 'cold').map((s) => s.ttlSeconds))).toEqual(new Set([300, 3600]));
    expect(shown.filter((s) => s.remainingMs !== null && s.remainingMs <= 60_000)).toHaveLength(1);
    // Most sessions are long cold and say nothing.
    expect(shown.length).toBeLessThan(all.length / 2);
  });

  it('keeps the session in another window looking active from scan to scan', async () => {
    const { store, clock } = await startOnMock();
    const external = () => store.sessions.filter((s) => store.statusOf(s.id).reason === 'Active in another window');
    expect(external()).toHaveLength(1);
    for (let i = 0; i < 20; i++) {
      clock.advance(3000);
      await wait(0);
    }
    expect(external()).toHaveLength(1);
  });

  it('returns transcripts with prose, thinking, tool calls and results', async () => {
    const { api, store } = await startOnMock();
    const s = store.sessions[0];
    const entries = await api.sessionTranscript(s.storeKey, s.id);
    const kinds = new Set(entries.flatMap((e) => e.blocks.map((b) => b.kind)));
    expect([...kinds].sort()).toEqual(['text', 'thinking', 'tool_result', 'tool_use']);
    expect(entries.some((e) => e.blocks.some((b) => b.kind === 'tool_result' && b.isError))).toBe(true);
  });

  it('gives only the last turn, unless more is asked for', async () => {
    const { api, store } = await startOnMock();
    const s = store.sessions[0];
    const last = await api.sessionTranscript(s.storeKey, s.id);
    expect(last.map((e) => e.userKind).filter((kind) => kind === 'operator')).toEqual(['operator']);
    const all = await api.sessionTranscript(s.storeKey, s.id, 2000);
    expect(all.slice(-last.length)).toEqual(last);
    expect(groupTurns(all).length).toBeGreaterThan(2);
    expect(await api.sessionTranscript(s.storeKey, s.id, 3)).toEqual(all.slice(-3));
  });

  it('has turns that end in every way, agents, a question and messages sent while it worked', async () => {
    const { api, store } = await startOnMock();
    const endings = new Set<unknown>();
    const items = new Set<string>();
    let questions = 0;
    let withAgents = 0;
    for (const s of store.sessions) {
      const agents = await api.sessionAgents(s.storeKey, s.id);
      const turn = groupTurns(await api.sessionTranscript(s.storeKey, s.id), agents).at(-1)!;
      endings.add(turn.ending);
      if (agentsOf(turn, agents).length >= 3) withAgents++;
      for (const item of turn.items) {
        items.add(item.kind);
        if (item.kind === 'work') questions += item.calls.filter((c) => c.questions.length > 0).length;
      }
    }
    expect(endings).toEqual(new Set(['finished', 'interrupted', 'cut', 'refused', 'failed', null]));
    expect(items).toEqual(new Set(['prose', 'work', 'said', 'note']));
    expect(questions).toBe(1);
    expect(withAgents).toBeGreaterThan(10);
  });

  it('runs a fake pty: a banner, an echo of what is typed, and an exit on "exit"', async () => {
    const api = createMockApi();
    let output = '';
    const exits: (number | null)[] = [];
    let next = 0;
    let offsetsInOrder = true;
    api.onPtyData((e) => {
      if (e.ptyId !== 'p') return;
      const bytes = decodeBase64(e.dataB64);
      output += new TextDecoder().decode(bytes);
      offsetsInOrder &&= e.offset === next;
      next = e.offset + bytes.length;
    });
    api.onPtyExit((e) => e.ptyId === 'p' && exits.push(e.exitCode));

    const info = await api.ptySpawn({ ptyId: 'p', cwd: 'C:/x', program: '', args: [], cols: 80, rows: 24 });
    expect(info).toMatchObject({ ptyId: 'p', alive: true, sessionId: null });
    await wait(60);
    expect(output).toContain('Mock terminal');

    await api.ptyWrite('p', '\x1b[200~hello\x1b[201~\r');
    expect(output).not.toContain('20');
    expect(output).toContain('hello\r\n');
    const snapshot = await api.ptySnapshot('p');
    expect(decodeBase64(snapshot.dataB64).length).toBeGreaterThan(0);
    // The contract: the snapshot covers exactly the bytes emitted so far, and each chunk says where it starts.
    expect(snapshot.endOffset).toBe(next);
    expect(offsetsInOrder).toBe(true);

    await api.ptyWrite('p', 'exit\r');
    expect(exits).toEqual([0]);
    expect((await api.ptyList()).find((p) => p.ptyId === 'p')).toMatchObject({ alive: false, exitCode: 0 });
    await api.ptyForget('p');
    expect((await api.ptyList()).some((p) => p.ptyId === 'p')).toBe(false);
  });

  it('writes a "transcript" for a fake agent session, so its provisional row turns real', async () => {
    const api = createMockApi();
    await api.ptySpawn({ ptyId: 'p', cwd: 'C:/x', program: 'claude', args: [], cols: 80, rows: 24, sessionId: 'fresh' });
    expect((await api.sessionsScan()).some((s) => s.id === 'fresh')).toBe(false);
    await api.ptyWrite('p', 'do the thing\r');
    const found = (await api.sessionsScan()).find((s) => s.id === 'fresh');
    expect(found).toMatchObject({ title: 'do the thing', lastEntry: 'user', projectDir: 'C:/x' });
    await api.ptyKill('p');
  });

  it('fails to start in the folder that stands for a deleted one, and makes up picked folders', async () => {
    const api = createMockApi();
    await expect(
      api.ptySpawn({ ptyId: 'p', cwd: 'C:/Users/dev/code/spike-vector-search', program: 'claude', args: [], cols: 80, rows: 24 }),
    ).rejects.toContain('C:/Users/dev/code/spike-vector-search');
    expect(await api.pickFolder()).toMatch(/^C:\/Users\/dev\/code\//);
  });
});

describe('the mock backend: which session is running in a terminal', () => {
  it('changes on /clear, and a plain terminal has one while an agent started by hand runs in it', async () => {
    const { api, store, clock } = await startOnMock();
    const hosted = store.ptys.find((p) => p.sessionId && p.alive)!;
    const poll = async () => {
      clock.advance(3000);
      await settle();
    };
    await api.ptyWrite(hosted.ptyId, '/clear\r');
    await poll();
    const after = store.ptys.find((p) => p.ptyId === hosted.ptyId)!;
    expect(after.sessionId).not.toBe(hosted.sessionId);
    expect(store.provisional.map((s) => s.id)).toEqual([after.sessionId]);

    expect(store.terminals).toHaveLength(1);
    const plain = store.terminals[0].ptyId;
    await api.ptyWrite(plain, 'claude\r');
    await poll();
    expect(store.terminals).toEqual([]);
    await api.ptyWrite(plain, 'exit\r');
    await poll();
    await poll();
    expect(store.terminals.map((t) => t.ptyId)).toEqual([plain]);
  });
});

describe('the mock backend: the cast', () => {
  it('has sessions waiting in every way, most urgent first, and others running and idle', async () => {
    const { store } = await startOnMock();
    const { waiting, running, idle, terminals } = store.sections;
    expect(waiting[0]).toMatchObject({ phase: 'last', need: 'approval', reported: true, here: true });
    expect(new Set(waiting.map((s) => `${s.need}/${s.reported}/${s.here}`)).size).toBeGreaterThanOrEqual(4);
    expect(waiting.at(-1)!.phase).toBe('cold');
    expect(running.length).toBeGreaterThanOrEqual(4);
    expect(running.some((s) => s.elsewhere)).toBe(true);
    expect([idle.length, terminals.length]).toEqual([0, 1]);
    expect(store.solid).toMatchObject({ id: waiting[0].id });
    expect(new Set(store.sessions.map((s) => store.badgeOf(s.id)?.text))).toEqual(new Set([undefined, 'CX', 'LM']));
  });

  it('has an approval that a key answers', async () => {
    const { store, api, clock } = await startOnMock();
    const { id } = store.sections.waiting[0];
    await api.ptyWrite(store.hostBySession.get(id)!.ptyId, '1');
    clock.advance(3000);
    await settle();
    expect(store.standing(id).section).toBe('running');
  });

  it('can have 250 folders and 5,000 sessions', async () => {
    expect([mockFlags(''), mockFlags('?mock'), mockFlags('?mock=big')]).toEqual([
      { profiles: false, big: false },
      { profiles: true, big: false },
      { profiles: true, big: true },
    ]);
    const { store } = await startOnMock(true);
    expect([store.sessions.length, store.groups.length]).toEqual([BIG_SESSIONS, BIG_FOLDERS]);
    expect([BIG_SESSIONS, BIG_FOLDERS]).toEqual([5000, 250]);
    expect(store.folders.olderCount).toBeGreaterThan(200);
  });
});

describe('the mock backend: briefs ready to resume', () => {
  it('has one nobody has and one a running session picked up, each with text to read', async () => {
    const { store } = await startOnMock();
    await settle();
    expect(store.resumable.map((h) => h.status)).toEqual(['open', 'active']);
    const active = store.resumable[1];
    expect(store.claimantOf(active.claimedBy!)).not.toBe('gone');
    for (const h of store.resumable) expect(await store.readHandoff(h)).toContain('# Handoff');
  });
});
