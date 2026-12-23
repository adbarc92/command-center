// The only door to the Remote Control Tauri commands from the desktop webview.
// The switch, paired devices, push subscriptions and certificate paths live in `<data>/remote/`,
// never in `config.json`; every sensitive change asks natively at the desk.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { inTauri } from '../config.svelte';
import type { AdapterKind, PermissionMode } from '../sessions/chat-types';

export interface RemoteDevice {
  id: string;
  name: string;
  /** Seconds since 1970. */
  pairedAt: number;
  lastUsed: number;
  /** The passkey works on every device of the phone maker's account. */
  synced: boolean;
}

export interface RemotePairing {
  url: string;
  /** Drawn by Rust from `url`. */
  qrSvg: string;
  expiresInSeconds: number;
}

export interface RemoteStatus {
  enabled: boolean;
  listening: boolean;
  problem: string | null;
  name: string | null;
  address: string | null;
  port: number | null;
  certPath: string | null;
  keyPath: string | null;
  certExpires: number | null;
  certExpiresSoon: boolean;
  pushProjectNames: boolean;
  devices: RemoteDevice[];
  /** Names of the devices signed in now. */
  signedIn: string[];
  pairing: RemotePairing | null;
  /** The desk's private addresses Remote Control could listen on. */
  addresses: string[];
  /** The newest lines of remote.log: seconds, device, what happened, tab-separated. */
  log: string[];
}

export interface PublishedRemoteSession {
  id: string;
  title: string;
  project: string;
  section: 'waiting' | 'running' | 'idle';
  why?: string;
  hostKind: 'chat' | 'pty' | 'external';
  channelId?: string;
  ptyId?: string;
  source?: string;
  storeKey?: string;
  mode?: PermissionMode;
  model?: string;
  adapter?: AdapterKind;
  pendingCount: number;
  keyed: boolean;
  sinceMs?: number;
}

export interface RemoteActionNotice {
  channelId: string;
  sessionId: string;
  device: string;
  action: string;
  uuid?: string;
  requestId?: string;
}

export interface ShortcutSetup {
  token: string;
  url: string;
  snippet: string;
}

export interface ShortcutApi {
  status(): Promise<boolean>;
  create(label: string): Promise<ShortcutSetup>;
  revoke(): Promise<void>;
}

export interface RemoteApi {
  shortcut?: ShortcutApi;
  constellationStatus?(): Promise<{ online: boolean; detail: string }>;
  status(): Promise<RemoteStatus>;
  /** Rust asks for the certificate and key files, then confirms natively. */
  turnOn(name: string, address: string, port: number): Promise<RemoteStatus>;
  turnOff(): Promise<RemoteStatus>;
  pairStart(): Promise<RemoteStatus>;
  pairCancel(): Promise<RemoteStatus>;
  revoke(id: string): Promise<RemoteStatus>;
  setPushProjectNames(enabled: boolean): Promise<RemoteStatus>;
  publishSessions(items: PublishedRemoteSession[]): Promise<void>;
  /** Called whenever what Settings / StatusBar shows may have changed. Returns how to stop. */
  onChanged(handler: () => void): () => void;
  /** Called whenever a paired phone takes an action on a hosted chat. */
  onAction(handler: (notice: RemoteActionNotice) => void): () => void;
}

export function createTauriRemoteApi(): RemoteApi {
  return {
    status: () => invoke<RemoteStatus>('remote_status'),
    shortcut: {
      status: () => invoke<boolean>('remote_intake_token_status'),
      create: (label) => invoke<ShortcutSetup>('remote_create_intake_token', { label }),
      revoke: () => invoke<void>('remote_revoke_intake_token'),
    },
    constellationStatus: () => invoke('constellation_status'),
    turnOn: (name, address, port) => invoke<RemoteStatus>('remote_turn_on', { name, address, port }),
    turnOff: () => invoke<RemoteStatus>('remote_turn_off'),
    pairStart: () => invoke<RemoteStatus>('remote_pair_start'),
    pairCancel: () => invoke<RemoteStatus>('remote_pair_cancel'),
    revoke: (id) => invoke<RemoteStatus>('remote_device_revoke', { id }),
    setPushProjectNames: (enabled) => invoke<RemoteStatus>('remote_set_push_project_names', { enabled }),
    publishSessions: (items) => invoke<void>('remote_publish_sessions', { items }),
    onChanged(handler) {
      let cancelled = false;
      const registration = listen('remote://changed', () => {
        if (!cancelled) handler();
      });
      return () => {
        cancelled = true;
        void registration.then((unlisten) => unlisten()).catch(() => undefined);
      };
    },
    onAction(handler) {
      let cancelled = false;
      const registration = listen<RemoteActionNotice>('remote://action', (event) => {
        if (!cancelled) handler(event.payload);
      });
      return () => {
        cancelled = true;
        void registration.then((unlisten) => unlisten()).catch(() => undefined);
      };
    },
  };
}

export const OFF_STATUS: RemoteStatus = {
  enabled: false,
  listening: false,
  problem: null,
  name: null,
  address: null,
  port: null,
  certPath: null,
  keyPath: null,
  certExpires: null,
  certExpiresSoon: false,
  pushProjectNames: false,
  devices: [],
  signedIn: [],
  pairing: null,
  addresses: [],
  log: [],
};

/** Outside the desktop app there is no Remote Control. */
export const noRemoteApi: RemoteApi = {
  status: async () => OFF_STATUS,
  turnOn: async () => Promise.reject(new Error('Remote Control needs the desktop app.')),
  turnOff: async () => OFF_STATUS,
  pairStart: async () => Promise.reject(new Error('Remote Control needs the desktop app.')),
  pairCancel: async () => OFF_STATUS,
  revoke: async () => OFF_STATUS,
  setPushProjectNames: async () => OFF_STATUS,
  publishSessions: async () => undefined,
  onChanged: () => () => {},
  onAction: () => () => {},
};

export function defaultRemoteApi(): RemoteApi {
  return inTauri() ? createTauriRemoteApi() : noRemoteApi;
}
