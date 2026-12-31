// What the parts of the app share: which destination is in front, the sessions store once there is
// one, what is open over everything, and the commands.
//
// A command has one id (keys.ts) and one handler, registered by the component that can do it. Keys,
// the switcher and buttons all run commands by id, so they agree on what is possible.

import { flushSync } from 'svelte';
import { commandFor, type CommandId } from '../sessions/keys';
import type { SessionsStore } from '../sessions/store.svelte';

export type Destination = 'sessions' | 'radar' | 'intel' | 'brief' | 'settings';
export type SettingsTab = 'providers' | 'sessions' | 'appearance' | 'keyboard' | 'advanced';

/** The keys that go past a view over the sessions, which they close first: they go somewhere else. */
const PAST_COVER: ReadonlySet<CommandId> = new Set(['next', 'return', 'switcher', 'commands']);

/** A view over the sessions that keeps the keyboard, all but its own key and those in `PAST_COVER`. */
export interface Cover {
  /** The command that opened it, whose key closes it again. */
  command: CommandId;
  close: () => void;
}

export interface CommandContext {
  /** Run by mouse: going somewhere then is not a keyboard jump. */
  pointer?: boolean;
  /** The key press that ran it. */
  event?: KeyboardEvent;
}

export interface CommandHandler {
  run: (context: CommandContext) => void;
  /** Whether there is anything to do now. Without it there always is. */
  can?: () => boolean;
}

class Workbench {
  view = $state<Destination>('sessions');
  /** Active category tab in Settings. */
  settingsTab = $state<SettingsTab>('providers');
  /** Whether a mouse brought the view to the front. A key that did is a keyboard jump. */
  byPointer = false;
  /** Set by the Sessions view while it is mounted and its backend is there. */
  store = $state.raw<SessionsStore | null>(null);
  /** The switcher is open, with this typed into it ('>' for commands). */
  switcher = $state.raw<{ query: string } | null>(null);
  /** The New session dialog is open, with this folder and optional profile source chosen. */
  newSession = $state.raw<{ folder?: string; profileSource?: string } | null>(null);
  /**
   * The Spinoff dialog is open, splitting a task into its own queued context or background tab. With a
   * `repo` and no `folder`, none is known to be of the task's repo, and the operator has to choose one.
   */
  spinoff = $state.raw<{ folder?: string; repo?: string; goal?: string; body?: string; parentSession?: string | null; profileId?: string } | null>(null);
  /** A question is on screen that a key must not go past. */
  asking = $state(false);
  /** A view is open over the sessions. See `Cover`. */
  cover = $state.raw<Cover | null>(null);

  /** What closes the menu that is open. */
  #closeMenu: (() => void) | null = null;

  #handlers = $state.raw<ReadonlyMap<CommandId, CommandHandler>>(new Map());

  /** A dialog is open, and keeps the keyboard. */
  readonly blocked: boolean = $derived.by(
    () => this.asking || this.switcher !== null || this.newSession !== null || this.spinoff !== null || !!this.store?.cycling,
  );

  /** A menu has opened. Returns what to call once it has closed. */
  menuOpened(close: () => void): () => void {
    this.#closeMenu = close;
    return () => {
      if (this.#closeMenu === close) this.#closeMenu = null;
    };
  }

  show(view: Destination, { pointer = false, tab }: { pointer?: boolean; tab?: SettingsTab } = {}): void {
    this.byPointer = pointer;
    if (tab) this.settingsTab = tab;
    this.view = view;
  }

  /** Returns the way to take them back. */
  register(handlers: Partial<Record<CommandId, CommandHandler>>): () => void {
    const own = Object.entries(handlers) as [CommandId, CommandHandler][];
    this.#handlers = new Map([...this.#handlers, ...own]);
    return () => {
      const left = new Map(this.#handlers);
      for (const [id, handler] of own) if (left.get(id) === handler) left.delete(id);
      this.#handlers = left;
    };
  }

  can(id: CommandId): boolean {
    const handler = this.#handlers.get(id);
    return !!handler && (handler.can?.() ?? true);
  }

  run(id: CommandId, context: CommandContext = {}): boolean {
    if (!this.can(id)) return false;
    this.#handlers.get(id)!.run(context);
    return true;
  }

  /**
   * A key press, before the focused element gets it: a terminal keeps every key it is given. True
   * when it was the app's, also when there was nothing to do: then it must not go to a program.
   * `sessionsInFront`: the Sessions view is, and not another one.
   */
  key(event: KeyboardEvent, sessionsInFront: boolean): boolean {
    const { store } = this;
    if (!store || this.blocked) return false;
    const target = event.target instanceof Element ? event.target : null;
    const inTerminal = !!target?.closest('[data-testid="terminal-pane"]');
    const id = commandFor(store.prefs.keys, event, inTerminal);
    if (!id) return false;
    if (!sessionsInFront && store.prefs.binding(id).command.scope !== 'app') return false;
    const cover = this.cover;
    if (cover && id !== cover.command && !PAST_COVER.has(id)) return false;
    event.preventDefault();
    event.stopPropagation();
    // Held down, it is still one press.
    if (event.repeat && !store.prefs.binding(id).command.repeats) return true;
    if (cover) {
      if (id !== cover.command && !this.can(id)) return true;
      flushSync(cover.close);
      if (id === cover.command) return true;
    }
    if (this.#closeMenu) {
      // It goes first, and gives the keyboard back: what is run may take it elsewhere.
      flushSync(this.#closeMenu);
    }
    this.run(id, { event });
    return true;
  }

  /** For tests, and for a window that starts over. */
  reset(): void {
    this.view = 'sessions';
    this.settingsTab = 'providers';
    this.byPointer = false;
    this.store = null;
    this.switcher = null;
    this.newSession = null;
    this.spinoff = null;
    this.asking = false;
    this.cover = null;
    this.#closeMenu = null;
    this.#handlers = new Map();
  }
}

export const workbench = new Workbench();
