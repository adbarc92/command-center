// Launch Radar view state. Loading is local-only; PR refresh is a separate, explicit action.

import { appConfig } from '../config.svelte';
import { workbench } from '../shell/workbench.svelte';
import { defaultLaunchRadarApi } from './api';
import { attentionCount, samePath } from './logic';
import type {
  LaunchRadarApi,
  LaunchRadarPrefs,
  LaunchRadarSnapshot,
  OperatingRegime,
  RadarPaths,
  RadarSpinoffPayload,
} from './types';

interface ConfigWithRadar {
  ui?: { launchRadar?: LaunchRadarPrefs };
}

/** The slice of the session store used by Jump. */
interface SessionLookup {
  sessions?: Iterable<{ id: string }>;
  folderOf?: (idOrSession: unknown) => unknown;
  openSession: (id: string) => unknown;
}

function readPrefs(): LaunchRadarPrefs {
  return (appConfig.value as unknown as ConfigWithRadar | null)?.ui?.launchRadar ?? {};
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sessionIdForFolder(lookup: SessionLookup, folder: string): string | null {
  for (const session of lookup.sessions ?? []) {
    // Accept either `folderOf(id)` or `folderOf(session)`.
    for (const key of [session.id, session]) {
      try {
        const candidate = lookup.folderOf?.(key);
        if (typeof candidate === 'string' && candidate && samePath(candidate, folder)) {
          return session.id;
        }
      } catch {
        // Wrong key shape; try the other one.
      }
    }
  }
  return null;
}

export class LaunchRadarStore {
  snapshot = $state.raw<LaunchRadarSnapshot | null>(null);
  activity = $state<'scan' | 'prs' | null>(null);
  error = $state<string | null>(null);

  #hideOverride = $state<boolean | null>(null);
  #regimeOverride = $state<OperatingRegime | null>(null);
  #generation = 0;
  #api: LaunchRadarApi;

  constructor(api: LaunchRadarApi = defaultLaunchRadarApi()) {
    this.#api = api;
  }

  get prefs(): LaunchRadarPrefs {
    return readPrefs();
  }

  get regime(): OperatingRegime {
    return this.#regimeOverride ?? (this.prefs.regime === 'sovereign' ? 'sovereign' : 'runway');
  }

  toggleRegime(): Promise<void> {
    return this.setRegime(this.regime === 'runway' ? 'sovereign' : 'runway');
  }

  async setRegime(next: OperatingRegime): Promise<void> {
    if (next === this.regime || !(await this.#persist({ regime: next }))) return;
    this.#regimeOverride = next;
    // A change in ranking supersedes any in-flight scan, but can reuse cached files.
    await this.#run('scan', () => this.#api.scan(this.#paths(), false));
  }

  /** Quarantined work stays hidden unless the user opts in (ADR 0040). */
  get hideQuarantined(): boolean {
    return this.#hideOverride ?? readPrefs().hideQuarantined ?? true;
  }

  async load(force = false): Promise<void> {
    // An in-flight request already returns a full snapshot.
    if (this.activity) return;
    const paths = this.#paths();
    await this.#run('scan', () => this.#api.scan(paths, force));
  }

  async refreshPrs(): Promise<void> {
    if (this.activity) return;
    const paths = this.#paths();
    await this.#run('prs', () => this.#api.refreshPrs(paths));
  }

  async setHideQuarantined(hide: boolean): Promise<void> {
    this.#hideOverride = hide;
    await this.#persist({ hideQuarantined: hide });
  }

  async savePaths(pillarsPath: string, docsHubDir: string): Promise<void> {
    const pillars = pillarsPath.trim();
    const docs = docsHubDir.trim();
    const saved = await this.#persist({
      pillarsPath: pillars || undefined,
      docsHubDir: docs || undefined,
    });
    if (!saved) return;
    // Bypasses the busy guard: new paths supersede any request still in flight.
    await this.#run('scan', () => this.#api.scan(this.#paths(), true));
  }

  /** Jump to an open session for this folder, or start the new-session flow there. */
  openRepo(path: string, repoKey?: string | null): void {
    if (!path) {
      this.error = `No local folder is known for ${repoKey || 'this item'}.`;
      return;
    }
    const sessions = workbench.store as unknown as SessionLookup | null;
    const existing = sessions ? sessionIdForFolder(sessions, path) : null;
    workbench.show('sessions');
    if (existing && sessions) {
      sessions.openSession(existing);
    } else {
      workbench.newSession = { folder: path };
    }
  }

  /** Opens the spinoff dialog prefilled; nothing runs until the user confirms there. */
  openSpinoff(payload: RadarSpinoffPayload): void {
    workbench.show('sessions');
    workbench.spinoff = payload;
  }

  attentionDot(): boolean {
    return attentionCount(this.snapshot) > 0;
  }

  #paths(): RadarPaths {
    const { pillarsPath, docsHubDir } = readPrefs();
    const paths: RadarPaths = { pillarsPath: pillarsPath || null, docsHubDir: docsHubDir || null };
    if (this.#regimeOverride || this.prefs.regime) paths.regime = this.regime;
    return paths;
  }

  async #run(kind: 'scan' | 'prs', request: () => Promise<LaunchRadarSnapshot>): Promise<void> {
    const generation = ++this.#generation;
    this.activity = kind;
    this.error = null;
    try {
      const snapshot = await request();
      if (generation === this.#generation) this.snapshot = snapshot;
    } catch (error) {
      if (generation === this.#generation) this.error = messageOf(error);
    } finally {
      if (generation === this.#generation) this.activity = null;
    }
  }

  async #persist(patch: LaunchRadarPrefs): Promise<boolean> {
    try {
      await appConfig.update((draft) => {
        const config = draft as unknown as ConfigWithRadar;
        config.ui ??= {};
        config.ui.launchRadar = { ...config.ui.launchRadar, ...patch };
      });
      return true;
    } catch (error) {
      this.error = `Could not save Launch Radar settings: ${messageOf(error)}`;
      return false;
    }
  }
}

export const launchRadar = new LaunchRadarStore();
