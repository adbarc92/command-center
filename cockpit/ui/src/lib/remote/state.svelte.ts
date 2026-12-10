// Reactive desktop state for Remote Control: signed-in phone names (for StatusBarView) and recent
// remote action notices per session/channel (for "from <device>" attribution in ChatView).

import { SvelteMap } from 'svelte/reactivity';
import { defaultRemoteApi, OFF_STATUS, type RemoteActionNotice, type RemoteApi, type RemoteStatus } from './api';

export class RemoteDeskState {
  status = $state<RemoteStatus>(OFF_STATUS);
  /** Most recent remote action notice per channelId, so the conversation marks it "from <device>". */
  readonly lastActionByChannel = new SvelteMap<string, RemoteActionNotice>();

  #api: RemoteApi;
  #stopChanged: (() => void) | null = null;
  #stopAction: (() => void) | null = null;

  constructor(api: RemoteApi = defaultRemoteApi()) {
    this.#api = api;
  }

  get signedIn(): readonly string[] {
    return this.status.signedIn;
  }

  get listening(): boolean {
    return this.status.listening;
  }

  start(): () => void {
    this.stop();
    void this.refresh();
    this.#stopChanged = this.#api.onChanged(() => void this.refresh());
    this.#stopAction = this.#api.onAction((notice) => {
      this.lastActionByChannel.set(notice.channelId, notice);
    });
    return () => this.stop();
  }

  stop(): void {
    this.#stopChanged?.();
    this.#stopChanged = null;
    this.#stopAction?.();
    this.#stopAction = null;
  }

  async refresh(): Promise<void> {
    try {
      this.status = await this.#api.status();
    } catch {
      // ignore outside Tauri
    }
  }
}

export const remoteDesk = new RemoteDeskState();
