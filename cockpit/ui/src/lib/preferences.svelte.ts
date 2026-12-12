// What the operator chose for the app as a whole, kept under `config.ui.workbench`: the theme, the
// colours, how much room things take, which keyboard jumps are held, the keys, how Claude sessions
// show, the mode and the folder they start in, and notifications. A view over the one config store, so every
// instance made over the same store sees the same values; nothing is cached.

import type { PermissionMode } from './sessions/chat-types';
import { GUARD_MODES, type GuardMode } from './sessions/guard';
import { keyMap, platformOf, readKeyPrefs, type Binding, type CommandId, type KeyPref, type KeyPrefs, type Platform } from './sessions/keys';
import { clampFontSize, type ZoomStep } from './sessions/terminal';
import type { AppConfig } from './sessions/types';

export type ThemeChoice = 'system' | 'dark' | 'light';
export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'dark', 'light'];

/** The colours, each in the dark and in the light (see app.css). The first is the default. */
export const PALETTES = ['ink', 'graphite', 'mono', 'midnight', 'plum', 'slate', 'teal'] as const;
export type Palette = (typeof PALETTES)[number];
export const DEFAULT_PALETTE: Palette = PALETTES[0];

export type Density = 'comfortable' | 'compact';
export const DENSITIES: readonly Density[] = ['comfortable', 'compact'];

/**
 * How a Claude session shows: as a chat, or in its terminal. Where a session cannot be a chat, `chat`
 * shows its conversation first, as the setting it replaces (`openIn: 'conversation'`) did.
 */
export type ShowAs = 'chat' | 'terminal';
export const SHOW_AS: readonly ShowAs[] = ['chat', 'terminal'];

/** The permission mode a chat starts in. */
export const START_MODES: readonly PermissionMode[] = ['auto', 'plan', 'default', 'acceptEdits'];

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

const flag = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);

export class Preferences {
  #config: PreferencesPort;
  readonly platform: Platform;

  constructor(config: PreferencesPort, platform: Platform = platformOf()) {
    this.#config = config;
    this.platform = platform;
  }

  readonly #saved = $derived.by(() => saved(this.#config.value));

  readonly theme: ThemeChoice = $derived.by(() => oneOf(this.#saved.theme, THEME_CHOICES, 'system'));
  readonly palette: Palette = $derived.by(() => oneOf(this.#saved.palette, PALETTES, DEFAULT_PALETTE));
  readonly density: Density = $derived.by(() => oneOf(this.#saved.density, DENSITIES, 'comfortable'));
  readonly guard: GuardMode = $derived.by(() => oneOf(this.#saved.guard, GUARD_MODES, 'approval'));
  readonly showAs: ShowAs = $derived.by(() => {
    const { showAs, openIn } = this.#saved;
    return oneOf(showAs, SHOW_AS, openIn === 'terminal' ? 'terminal' : 'chat');
  });
  readonly startMode: PermissionMode = $derived.by(() => oneOf(this.#saved.startMode, START_MODES, 'auto'));
  /** Where a new session starts when nothing more specific says, and where Browse opens. '' for none. */
  readonly defaultFolder: string = $derived.by(() => (typeof this.#saved.defaultFolder === 'string' ? this.#saved.defaultFolder : ''));
  readonly keyPrefs: KeyPrefs = $derived.by(() => readKeyPrefs(this.#saved.keys));
  readonly keys: readonly Binding[] = $derived.by(() => keyMap(this.keyPrefs, this.platform));
  /** Tell the operator, outside the window, when a session starts waiting for them. */
  readonly notifications: boolean = $derived.by(() => flag(this.#saved.notifications, true));
  /**
   * While a chat's agent works: Ctrl+Enter (Cmd+Enter on macOS) and a Queue button hold a message for
   * the end of the turn, and the hint names the keys. Off: Enter only, read after the current step.
   */
  readonly steering: boolean = $derived.by(() => flag(this.#saved.steering, true));
  /** Only while the window does not have the focus; otherwise also for a session out of sight. */
  readonly notifyOnlyInBackground: boolean = $derived.by(() => flag(this.#saved.notifyOnlyInBackground, true));
  /** Show what programs outside Vantage report through the feeds the operator added (O5). */
  readonly externalSources: boolean = $derived.by(() => flag(this.#saved.externalSources, true));
  /**
   * Show how much of the Claude plan's usage windows is used (C7b). Off unless turned on: while on,
   * the `claude` CLI contacts claude.ai on the operator's account every few minutes. The backend
   * reads the same saved value (`plan_usage_enabled` in src-tauri/src/agent_host/usage.rs).
   */
  readonly planUsage: boolean = $derived.by(() => flag(this.#saved.planUsage, false));
  /** The terminals' font size in pixels, as zoomed to; null for the look's own. */
  readonly terminalFontSize: number | null = $derived.by(() => {
    const px = this.#saved.terminalFontSize;
    return typeof px === 'number' && Number.isFinite(px) ? clampFontSize(px) : null;
  });

  /** Bigger (1) or smaller (-1) than now, or back to the look's own `themed` size (0). */
  zoomTerminal(step: ZoomStep, themed: number): void {
    const now = this.terminalFontSize ?? themed;
    this.#set({ terminalFontSize: step === 0 ? undefined : clampFontSize(now + step) });
  }

  setTheme(theme: ThemeChoice): void {
    this.#set({ theme });
  }

  setPalette(palette: Palette): void {
    this.#set({ palette });
  }

  setDensity(density: Density): void {
    this.#set({ density });
  }

  setGuard(guard: GuardMode): void {
    this.#set({ guard });
  }

  setShowAs(showAs: ShowAs): void {
    this.#set({ showAs });
  }

  setStartMode(startMode: PermissionMode): void {
    this.#set({ startMode });
  }

  setDefaultFolder(path: string): void {
    this.#set({ defaultFolder: path.trim() || undefined });
  }

  setNotifications(notifications: boolean): void {
    this.#set({ notifications });
  }

  setSteering(steering: boolean): void {
    this.#set({ steering });
  }

  setNotifyOnlyInBackground(notifyOnlyInBackground: boolean): void {
    this.#set({ notifyOnlyInBackground });
  }

  setExternalSources(externalSources: boolean): void {
    this.#set({ externalSources });
  }

  setPlanUsage(planUsage: boolean): void {
    this.#set({ planUsage });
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

const shared = new WeakMap<PreferencesPort, Preferences>();

/** Returns the shared `Preferences` instance for `config`, creating it in a detached root on first use. */
export function sharedPreferences(config: PreferencesPort): Preferences {
  const platform = platformOf();
  let prefs = shared.get(config);
  if (!prefs || prefs.platform !== platform) {
    $effect.root(() => {
      prefs = new Preferences(config, platform);
    });
    shared.set(config, prefs!);
  }
  return prefs!;
}
