// Strategy & Intel view state. A scan reads local files only; nothing here reaches the network.

import { appConfig } from '../config.svelte';
import type { LaunchRadarPrefs } from '../radar/types';
import { workbench } from '../shell/workbench.svelte';
import { defaultIntelViewApi } from './api';
import type { IntelCard, IntelViewApi, IntelViewConfig, IntelViewPrefs, IntelViewSnapshot } from './types';

interface ConfigWithIntel {
  ui?: { intelView?: IntelViewPrefs; launchRadar?: LaunchRadarPrefs };
}

function readUi(): NonNullable<ConfigWithIntel['ui']> {
  return (appConfig.value as unknown as ConfigWithIntel | null)?.ui ?? {};
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The task's brief, from what the card says. No local paths: a brief can end up in a public repo. */
function spinoffBody(card: IntelCard): string {
  const facts = [
    `Scorecard: ${card.id}`,
    `Verdict: ${card.verdict}${card.grade ? ` (${card.grade})` : ''}`,
    card.stage ? `Stage: ${card.stage}` : '',
  ];
  const sections = [
    facts.filter(Boolean).join('\n'),
    card.summary,
    card.dissent ? `Dissent: ${card.dissent}` : '',
    card.nextGate ? `Next gate: ${card.nextGate}` : '',
  ];
  return sections.filter(Boolean).join('\n\n');
}

export class IntelViewStore {
  snapshot = $state.raw<IntelViewSnapshot | null>(null);
  loading = $state(false);
  error = $state<string | null>(null);

  #generation = 0;
  #api: IntelViewApi;

  constructor(api: IntelViewApi = defaultIntelViewApi()) {
    this.#api = api;
  }

  get prefs(): IntelViewPrefs {
    return readUi().intelView ?? {};
  }

  async load(force = false): Promise<void> {
    // The scan in flight already returns a full snapshot.
    if (this.loading) return;
    const generation = ++this.#generation;
    this.loading = true;
    this.error = null;
    try {
      const snapshot = await this.#api.scan(this.#config(force));
      if (generation === this.#generation) this.snapshot = snapshot;
    } catch (error) {
      if (generation === this.#generation) this.error = messageOf(error);
    } finally {
      if (generation === this.#generation) this.loading = false;
    }
  }

  /** Saves the paths. The view scans them when it is next opened. */
  async savePrefs(patch: Partial<IntelViewPrefs>): Promise<void> {
    try {
      await appConfig.update((draft) => {
        const config = draft as unknown as ConfigWithIntel;
        config.ui ??= {};
        config.ui.intelView = { ...config.ui.intelView, ...patch };
      });
      // A scan still in flight is of the old paths: its result is dropped, and the next may start.
      this.#generation++;
      this.loading = false;
      this.snapshot = null;
      this.error = null;
    } catch (error) {
      this.error = `Could not save Strategy & Intel settings: ${messageOf(error)}`;
    }
  }

  /** Opens the spinoff dialog prefilled; nothing runs until the user confirms there. */
  openSpinoff(card: IntelCard): void {
    workbench.show('sessions');
    workbench.spinoff = { repo: card.domain ?? undefined, goal: card.title, body: spinoffBody(card) };
  }

  #config(force: boolean): IntelViewConfig {
    const { launchRadar } = readUi();
    const prefs = this.prefs;
    return {
      charterPath: prefs.charterPath || undefined,
      scorecardsDir: prefs.scorecardsDir || undefined,
      digestsDir: prefs.digestsDir || undefined,
      driftRulesPath: prefs.driftRulesPath || undefined,
      driftWatchPaths: Array.isArray(prefs.driftWatchPaths) ? [...prefs.driftWatchPaths] : [],
      triggerHeadingPattern: prefs.triggerHeadingPattern || undefined,
      weeklyFocusBudgetMinutes: prefs.weeklyFocusBudgetMinutes ?? undefined,
      focusReserveMinutes: prefs.focusReserveMinutes ?? undefined,
      pillarsPath: launchRadar?.pillarsPath || null,
      docsHubDir: launchRadar?.docsHubDir || null,
      force,
    };
  }
}

export const intelView = new IntelViewStore();
