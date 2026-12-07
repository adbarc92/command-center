// The only door to the Remote Control commands (R1). The switch, the paired devices and the
// certificate's files are kept by Rust in its own folder, never in config.json; every change that
// matters asks natively at the desk, so this view only asks for them.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { inTauri } from '../config.svelte';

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
  devices: RemoteDevice[];
  /** Names of the devices signed in now. */
  signedIn: string[];
  pairing: RemotePairing | null;
  /** The desk's private addresses Remote Control could listen on. */
  addresses: string[];
  /** The newest lines of remote.log: seconds, device, what happened, tab-separated. */
  log: string[];
}

export interface RemoteApi {
  status(): Promise<RemoteStatus>;
  /** Rust asks for the certificate and key files, then confirms natively. */
  turnOn(name: string, address: string, port: number): Promise<RemoteStatus>;
  turnOff(): Promise<RemoteStatus>;
  pairStart(): Promise<RemoteStatus>;
  pairCancel(): Promise<RemoteStatus>;
  revoke(id: string): Promise<RemoteStatus>;
  /** Called whenever what Settings shows may have changed. Returns how to stop. */
  onChanged(handler: () => void): () => void;
}

export function createTauriRemoteApi(): RemoteApi {
  return {
    status: () => invoke<RemoteStatus>('remote_status'),
    turnOn: (name, address, port) => invoke<RemoteStatus>('remote_turn_on', { name, address, port }),
    turnOff: () => invoke<RemoteStatus>('remote_turn_off'),
    pairStart: () => invoke<RemoteStatus>('remote_pair_start'),
    pairCancel: () => invoke<RemoteStatus>('remote_pair_cancel'),
    revoke: (id) => invoke<RemoteStatus>('remote_device_revoke', { id }),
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
  onChanged: () => () => {},
};

export function defaultRemoteApi(): RemoteApi {
  return inTauri() ? createTauriRemoteApi() : noRemoteApi;
}
