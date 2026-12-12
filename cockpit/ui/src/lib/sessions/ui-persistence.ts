// Debounced persistence for transient Sessions workbench UI state (`config.ui.sessions`).
//
// Rapid tab switches, divider drags and section folds coalesce into a single `config.update`
// (avoiding a full `structuredClone(AppConfig)` and `config_set` disk write on every click),
// while `flush()` / `stop()` / `pagehide` ensure the final state is never lost.

import type { Layout } from './groups';
import type { AppConfig, HandoffSort } from './types';

/** Default coalesce window for transient workbench UI updates in production. */
export const UI_PERSIST_DELAY_MS = 500;

/** What a session with a terminal here shows of itself. */
export type SessionView = 'conversation' | 'terminal';

/** What the Sessions view keeps under `config.ui.sessions`. */
export interface SessionsUiState {
  sidebarWidth: number;
  explorerOpen: boolean;
  /** Folders, by project key. */
  collapsed: string[];
  collapsedSections: string[];
  /** Ordering mode for Ready to resume (`'priority'`, `'project'`, or `'recent'`). */
  handoffSort?: HandoffSort;
  /** When each session was archived. */
  archived: Record<string, number>;
  /** What was chosen by hand to be shown of each session. */
  views: Record<string, SessionView>;
  layout: Layout;
  /** What is in `layout`, as versions without groups read it. */
  openTabs: string[];
  selectedTab: string | null;
}

/** The slice of `ConfigPort` needed by `UiPersistence`. */
export interface UiConfigPort {
  update(change: (draft: AppConfig) => void): void;
  settled?(): Promise<void>;
}

export class UiPersistence {
  readonly #config: UiConfigPort;
  readonly #delayMs: number;
  #pending: SessionsUiState | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #microtaskQueued = false;
  #stopped = false;
  #onPageHide: (() => void) | null = null;

  constructor(config: UiConfigPort, delayMs = UI_PERSIST_DELAY_MS) {
    this.#config = config;
    this.#delayMs = delayMs;
    if (typeof window !== 'undefined') {
      this.#onPageHide = () => {
        if (this.#pending === null) return;
        this.flush();
        void this.#config.settled?.();
      };
      window.addEventListener('pagehide', this.#onPageHide);
    }
  }

  /** True while a UI snapshot is waiting to be committed to config. */
  get hasPending(): boolean {
    return this.#pending !== null;
  }

  /** Coalesces rapid UI state updates into one config write. */
  save(ui: SessionsUiState): void {
    if (this.#stopped) return;
    this.#pending = ui;
    if (this.#delayMs > 0) {
      if (this.#timer !== null) clearTimeout(this.#timer);
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.flush();
      }, this.#delayMs);
    } else if (!this.#microtaskQueued) {
      this.#microtaskQueued = true;
      queueMicrotask(() => {
        this.#microtaskQueued = false;
        this.flush();
      });
    }
  }

  /** Commits any pending UI snapshot to the config store immediately. */
  flush(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#microtaskQueued = false;
    const ui = this.#pending;
    if (ui === null) return;
    this.#pending = null;
    this.#config.update((draft) => {
      draft.ui = { ...draft.ui, sessions: ui };
    });
  }

  /** Discards any queued UI snapshot without writing (e.g. when restoring recovered config). */
  cancel(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#microtaskQueued = false;
    this.#pending = null;
  }

  /** Flushes any pending UI state and removes the `pagehide` listener. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.flush();
    if (this.#onPageHide && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.#onPageHide);
      this.#onPageHide = null;
    }
  }
}
