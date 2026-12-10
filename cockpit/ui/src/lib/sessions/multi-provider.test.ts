import { describe, expect, it } from 'vitest';
import { antigravityProfileTemplate } from '../model-catalog';
import { ChatChannel, mergeLive } from './chat.svelte';
import { SessionsStore } from './store.svelte';
import { FakeClock, fakeApi, memoryConfig, settle, summary } from './testkit';
import type { KeyedEntry as ChatKeyedEntry } from './chat-types';
import type { TranscriptEntry as SessionTranscriptEntry } from './types';

function entry(uuid: string, timestampMs: number, text: string, key = uuid): ChatKeyedEntry {
  return {
    uuid,
    key,
    timestampMs,
    role: 'user',
    userKind: 'operator',
    model: null,
    blocks: [{ kind: 'text', text }],
  };
}

describe('multi-provider simultaneous Claude + Antigravity (Neon) sessions', () => {
  it('runs Claude and Antigravity (Neon) chats simultaneously in split panes with independent models', async () => {
    const api = fakeApi();
    let seq = 0;
    api.attachImpl = async (channelId) => ({
      seq: 0,
      sessionId: channelId === 'id-3' ? 'id-1' : 'id-2',
      status: 'idle',
      mode: 'auto',
      pending: [],
      adapter: channelId === 'id-4' ? 'acp' : 'claude',
      model: channelId === 'id-4' ? 'gemini-4-neon-xhigh' : null,
    });
    const { store: config } = memoryConfig({
      ui: { workbench: { showAs: 'chat' } },
    });
    const store = new SessionsStore({
      api,
      clock: new FakeClock(),
      config,
      windows: true,
      newId: () => `id-${++seq}`,
    });
    await store.start();
    store.setStage(1600, 900);

    // Enable Antigravity (Neon) alongside default Claude Code.
    const agId = store.ensureProfile(antigravityProfileTemplate());
    expect(agId).toBe('antigravity');
    expect(store.ensureProfile(antigravityProfileTemplate())).toBe('antigravity');

    // Start a Claude session, then start a Neon session to the side with an explicit model.
    await store.startSession({ cwd: 'C:/work/vantage', profileId: 'claude' });
    await store.startSession({
      cwd: 'C:/work/vantage',
      profileId: agId,
      model: 'gemini-4-neon-xhigh',
      side: true,
    });

    expect(store.layout.groups).toHaveLength(2);
    expect(store.showsChat('s:id-1')).toBe(true);
    expect(store.showsChat('s:id-2')).toBe(true);
    expect(store.badgeOf('id-1')).toBeNull();
    expect(store.badgeOf('id-2')).toEqual({ text: 'AG', shape: 'filled' });
    expect(store.activeModelOf('id-2')).toBe('gemini-4-neon-xhigh');

    // Pre-turn model change on Claude before first message.
    store.setPendingModel('id-1', 'claude-opus-4-6');
    expect(store.activeModelOf('id-1')).toBe('claude-opus-4-6');

    // Send messages to both chats simultaneously.
    await store.sendFromChat('id-1', 'Audit the Rust layer');
    await store.sendFromChat('id-2', 'Review the ACP adapter');
    await settle();

    const opens = api.callsTo('chatOpen').map(([req]) => req);
    expect(opens).toEqual([
      expect.objectContaining({
        sessionId: 'id-1',
        profileId: 'claude',
        model: 'claude-opus-4-6',
        resume: false,
      }),
      expect.objectContaining({
        sessionId: 'id-2',
        profileId: 'antigravity',
        model: 'gemini-4-neon-xhigh',
        resume: false,
      }),
    ]);

    expect(store.chatFor('id-1')?.adapter).toBe('claude');
    expect(store.chatFor('id-2')?.adapter).toBe('acp');
    expect(store.chatFor('id-2')?.activeModel).toBe('gemini-4-neon-xhigh');

    // Live model switch via ModelPicker calls channel.setModel first and then store.setPendingModel:
    // store.setPendingModel must not emit a duplicate chat_set_model IPC call.
    await store.chatFor('id-2')!.setModel('gemini-4-carbon-high');
    store.setPendingModel('id-2', 'gemini-4-carbon-high');
    expect(api.callsTo('chatSetModel')).toEqual([['id-4', 'gemini-4-carbon-high']]);
    expect(store.activeModelOf('id-2')).toBe('gemini-4-carbon-high');
  });

  it('routes non-Claude session transcripts and agents with the session source', async () => {
    const api = fakeApi({
      sessions: [
        summary({
          id: 'ag-sess-1',
          source: 'antigravity',
          storeKey: 'antigravity-cli',
          model: 'gemini-4-neon-high',
        }),
      ],
    });
    const { store: config } = memoryConfig({
      profiles: [
        ...memoryConfig().store.value.profiles,
        antigravityProfileTemplate(),
      ],
      ui: { workbench: { showAs: 'chat' } },
    });
    const store = new SessionsStore({ api, clock: new FakeClock(), config, windows: true });
    await store.start();
    expect(store.showsChat('s:ag-sess-1')).toBe(true);
    expect(store.profileOf('ag-sess-1')?.source).toBe('antigravity');
  });

  it('suppresses duplicate disk entries for live ACP turns while keeping older resumed history', async () => {
    const api = fakeApi();
    const older: SessionTranscriptEntry = entry('ag:s1:0', 1_000, 'Earlier turn');
    const diskLiveDup: SessionTranscriptEntry = entry('ag:s1:1', 10_200, 'Live turn from disk');
    const liveTurn: ChatKeyedEntry = entry('live-uuid-1', 10_100, 'Live turn from stream');

    // Before any live entries arrive, all disk history shows.
    expect(mergeLive([older, diskLiveDup], [], { liveSinceMs: 10_000 })).toEqual([older, diskLiveDup]);

    // Once live entries arrive on an ACP channel, disk entries at or after attach time are suppressed.
    const merged = mergeLive([older, diskLiveDup], [liveTurn], { liveSinceMs: 10_000 });
    expect(merged.map((e) => e.uuid)).toEqual(['ag:s1:0', 'live-uuid-1']);

    // ChatChannel constructed with adapter='acp' carries liveSinceMs automatically.
    const channel = new ChatChannel(api, 'ag-1', 'ch-1', { adapter: 'acp', model: 'gemini-4-neon-high' });
    expect(channel.adapter).toBe('acp');
    expect(channel.activeModel).toBe('gemini-4-neon-high');
    expect(channel.liveSinceMs).not.toBeNull();
  });
});
