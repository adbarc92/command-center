// What the operator chose for the app as a whole, kept under `config.ui.workbench`: the theme, how much
// room things take, which keyboard jumps are held, and the keys. A view over the one config store, so every instance made
// over the same store sees the same values; nothing is cached.

import { GUARD_MODES, type GuardMode } from './sessions/guard';
import { keyMap, platformOf, readKeyPrefs, type Binding, type CommandId, type KeyPref, type KeyPrefs, type Platform } from './sessions/keys';
import type { AppConfig } from './sessions/types';

export type ThemeChoice = 'system' | 'dark' | 'light';
export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'dark', 'light'];

export type Density = 'comfortable' | 'compact';
export const DENSITIES: readonly Density[] = ['comfortable', 'compact'];

/** The part of the app's config store that preferences need. */
export interface PreferencesPort {
  readonly value: AppConfig;
  update(change: (draft: AppConfig) => void): void;
}

const KEY = 'workbench';

function saved(config: AppConfig): Record<string, unknown> {
  const own: unknown = config.ui?.[KEY];
  return typeof own === 'object' && own !== null && !Array.isArray(own) ? (own as Record<string, unknown>) : {};
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.find((c) => c === value) ?? fallback;
}

export class Preferences {
  #config: PreferencesPort;
  readonly platform: Platform;

  constructor(config: PreferencesPort, platform: Platform = platformOf()) {
    this.#config = config;
    this.platform = platform;
  }

  readonly #saved = $derived.by(() => saved(this.#config.value));

  readonly theme: ThemeChoice = $derived.by(() => oneOf(this.#saved.theme, THEME_CHOICES, 'system'));
  readonly density: Density = $derived.by(() => oneOf(this.#saved.density, DENSITIES, 'comfortable'));
  readonly guard: GuardMode = $derived.by(() => oneOf(this.#saved.guard, GUARD_MODES, 'approval'));
  readonly keyPrefs: KeyPrefs = $derived.by(() => readKeyPrefs(this.#saved.keys));
  readonly keys: readonly Binding[] = $derived.by(() => keyMap(this.keyPrefs, this.platform));

  setTheme(theme: ThemeChoice): void {
    this.#set({ theme });
  }

  setDensity(density: Density): void {
    this.#set({ density });
  }

  setGuard(guard: GuardMode): void {
    this.#set({ guard });
  }

  setKey(id: CommandId, change: KeyPref): void {
    this.#set({ keys: { ...this.keyPrefs, [id]: { ...this.keyPrefs[id], ...change } } });
  }

  binding(id: CommandId): Binding {
    return this.keys.find((b) => b.command.id === id)!;
  }

  /** The chord for a tooltip or a hint; '' when the command has none. */
  chord(id: CommandId): string {
    return this.binding(id).label;
  }

  #set(change: Record<string, unknown>): void {
    this.#config.update((draft) => {
      draft.ui = { ...draft.ui, [KEY]: { ...saved(draft), ...change } };
    });
  }
}
