// Builds the desk's sorted sidebar snapshot for Remote Control (`remote_publish_sessions`).
// Display only: every phone action is authorized and checked against Rust's own channel state.

import { whyWaiting } from '../sessions/alerts';
import type { Standing } from '../sessions/attention';
import { terminalTitle } from '../sessions/format';
import type { SessionsStore } from '../sessions/store.svelte';
import type { PublishedRemoteSession } from './api';

export function buildPublishedSessions(store: SessionsStore): PublishedRemoteSession[] {
  const out: PublishedRemoteSession[] = [];
  const seenPtys = new Set<string>();

  const pushStanding = (s: Standing, section: 'waiting' | 'running' | 'idle') => {
    const summary = store.byId.get(s.id) ?? null;
    const host = store.hostOf(s.id);
    const chat = store.chatFor(s.id);
    const profile = store.profileOf(s.id);
    const keyed = Boolean(profile?.secretEnv && Object.keys(profile.secretEnv).length > 0);
    const project = store.nameOfFolder(store.folderOf(s.id)) || store.folderOf(s.id);

    let hostKind: 'chat' | 'pty' | 'external' = 'external';
    let channelId: string | undefined;
    let ptyId: string | undefined;
    if (chat) {
      hostKind = 'chat';
      channelId = chat.channelId;
    } else if (host?.kind === 'pty' && host.alive) {
      hostKind = 'pty';
      ptyId = host.id;
      seenPtys.add(host.id);
    }

    out.push({
      id: s.id,
      title: store.titleOf(s.id),
      project,
      section,
      why: section === 'waiting' ? whyWaiting(s) : undefined,
      hostKind,
      channelId,
      ptyId,
      source: summary?.source,
      storeKey: summary?.storeKey,
      mode: chat?.mode,
      model: chat?.activeModel ?? summary?.model ?? undefined,
      adapter: chat?.adapter,
      pendingCount: chat?.pending.length ?? 0,
      keyed,
      sinceMs: s.sinceMs,
    });
  };

  for (const s of store.sections.waiting) pushStanding(s, 'waiting');
  for (const s of store.sections.running) pushStanding(s, 'running');
  for (const s of store.sections.idle) pushStanding(s, 'idle');

  for (const pty of store.terminals) {
    if (!pty.alive || seenPtys.has(pty.ptyId)) continue;
    out.push({
      id: pty.sessionId ?? pty.ptyId,
      title: terminalTitle(pty),
      project: store.nameOfFolder(pty.cwd) || pty.cwd,
      section: 'idle',
      hostKind: 'pty',
      ptyId: pty.ptyId,
      pendingCount: 0,
      keyed: false,
      sinceMs: pty.startedAtMs,
    });
  }

  return out;
}
