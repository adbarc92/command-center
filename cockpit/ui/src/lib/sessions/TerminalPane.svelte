<script lang="ts">
  // One terminal for one pty. The view mounts a pane for every pty in the store and keeps it
  // mounted while its tab is hidden or the whole view is in the background, so the terminal
  // and its scrollback survive. A hidden pane has no size, so it is never fitted: fitting
  // happens when the pane becomes visible and when its container changes size. One that is covered
  // by its session's conversation is laid out and fitted as ever, but nothing the operator does
  // reaches it: the view hides it and makes it inert, and what came on its way before that stops here.
  import { onMount, tick, untrack } from 'svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import X from '@lucide/svelte/icons/x';
  import { palette } from '../shell/palette.svelte';
  import { theme } from '../shell/theme.svelte';
  import { openExternal } from './api';
  import { displayLink, errorText } from './format';
  import { byPointer, isModifier, isTerminalReply } from './guard';
  import GuardOverlay from './GuardOverlay.svelte';
  import { fileLinkText, type FileLink } from './file-links';
  import { commandFor, platformOf } from './keys';
  import type { ByPointer, SessionsStore } from './store.svelte';
  import { FILE_DROP_EVENT } from './file-drop';
  import { readTerminalTheme, type FindResult, type TerminalAdapter, type TerminalFactory, type TerminalTheme } from './terminal';
  import type { PtyInfo } from './types';

  interface Props {
    store: SessionsStore;
    pty: PtyInfo;
    /** Its tab is in front in a group, and the view is in front. */
    visible: boolean;
    /** Its session's conversation is over it. */
    covered?: boolean;
    /** Its group has the operator's attention: the keyboard goes to this terminal. */
    focused?: boolean;
    /** A dialog is open over the view. The terminal takes the keyboard once it has closed. */
    blocked?: boolean;
    factory: TerminalFactory;
    /** Set when the session can be resumed after it ends. */
    onresume?: () => void;
    onclose: (by: ByPointer) => void;
    /** Why the last resume failed, if it did. */
    error?: string | null;
  }
  let { store, pty, visible, covered = false, focused = true, blocked = false, factory, onresume, onclose, error = null }: Props = $props();

  const RESIZE_DEBOUNCE_MS = 80;

  let host: HTMLDivElement;
  let term = $state.raw<TerminalAdapter | null>(null);
  let loadError = $state<string | null>(null);
  /** Where the link under the pointer leads. */
  let link = $state.raw<{ host: string; href: string } | null>(null);
  /** The path to a file under the pointer. */
  let fileLink = $state.raw<FileLink | null>(null);
  /** What opening a file had to say: it went to the folder instead, or could not be found. */
  let fileNote = $state<string | null>(null);
  let fileNoteTimer: ReturnType<typeof setTimeout> | undefined;
  const FILE_NOTE_MS = 8000;
  const clickToOpen = platformOf() === 'mac' ? 'Cmd+click' : 'Ctrl+click';
  let pane: HTMLDivElement;
  let opened = false;
  let lastSize = { cols: 0, rows: 0 };
  // A plain boolean of its own, so the effect below re-runs when visibility flips and not
  // whenever the expression the parent computes it from is re-evaluated.
  const shown = $derived(visible);
  const bare = $derived(visible && !covered);
  const wanted = $derived(bare && focused);
  const guard = $derived(store.guardOf(pty.ptyId));
  /** What is said over the terminal is at the end of it that is further from the cursor. */
  let place = $state<'top' | 'bottom'>('top');
  const said = $derived(guard !== null || !pty.alive);

  function findPlace() {
    if (said && term) place = (term.cursorPlace?.() ?? 1) < 0.5 ? 'bottom' : 'top';
  }

  function fit() {
    if (!term || !opened || !shown) return;
    const size = term.fit();
    if (!size || (size.cols === lastSize.cols && size.rows === lastSize.rows)) return;
    lastSize = size;
    store.resize(pty.ptyId, size.cols, size.rows);
    findPlace();
  }

  onMount(() => {
    const ptyId = pty.ptyId;
    let disposed = false;
    let created: TerminalAdapter | null = null;
    let detach = () => {};
    let offInput = () => {};
    let timer: ReturnType<typeof setTimeout> | null = null;

    const hooks = {
      openLink: (url: string) => void openExternal(url),
      hoverLink: (url: string | null) => (link = url === null ? null : displayLink(url)),
      ownsKey: (event: KeyboardEvent) => commandFor(store.prefs.keys, event, true) !== null,
      openFile: (file: FileLink) => void openFile(file),
      hoverFile: (file: FileLink | null) => (fileLink = file),
      zoom: (step: 1 | -1 | 0) => store.prefs.zoomTerminal(step, readTerminalTheme(host).fontSize),
    };
    // Laid out at its process's own size from the start: output that arrives while it is out of
    // sight is full of positions on that screen.
    factory(lookNow(), hooks, store.sizeOf(ptyId))
      .then((t) => {
        if (disposed) {
          t.dispose();
          return;
        }
        created = t;
        // Input starts after any replayed output, or the terminal's answers to queries in it
        // would be typed into the running process.
        detach = store.attachTerminal(
          ptyId,
          (bytes, parsed) => t.write(bytes, parsed),
          () => {
            if (disposed) return;
            // What a covered terminal answers by itself goes on. Anything else is too late.
            offInput = t.onInput((data) => {
              if (!covered || isTerminalReply(data)) store.write(ptyId, data);
            });
          },
        );
        term = t;
      })
      .catch((err) => {
        loadError = errorText(err);
      });

    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(fit, RESIZE_DEBOUNCE_MS);
          });
    observer?.observe(host);

    // Something started earlier must not come to the front over a terminal that is in use.
    const onuse = () => {
      if (!covered) store.noteUse(ptyId);
    };
    for (const type of ['focusin', 'keydown', 'pointerdown', 'paste']) host.addEventListener(type, onuse, true);
    // Held keys never get as far as the widget, nor does text that comes without any. (What gets
    // past that, such as what is pasted, the store drops.)
    host.addEventListener('keydown', onheldkey, true);
    for (const type of COMPOSITION) host.addEventListener(type, oncomposition, true);
    for (const type of ['beforeinput', 'input']) host.addEventListener(type, onheldinput, true);
    // Ctrl+Shift+F in a terminal: see the filter command in Sessions.svelte.
    pane.addEventListener('terminal-find', openFind);
    // Files dropped on it are typed in (see file-drop.ts), unless something covers it.
    const ondrop = (event: Event) => {
      if (!term?.paste || !bare) return;
      event.preventDefault();
      term.paste((event as CustomEvent<string>).detail);
    };
    pane.addEventListener(FILE_DROP_EVENT, ondrop);

    return () => {
      disposed = true;
      clearTimeout(fileNoteTimer);
      pane.removeEventListener('terminal-find', openFind);
      pane.removeEventListener(FILE_DROP_EVENT, ondrop);
      if (timer) clearTimeout(timer);
      observer?.disconnect();
      detach();
      offInput();
      created?.dispose();
    };
  });

  /**
   * Keys that are down, and whether the terminal is to have them. One that went down while keys were
   * held, or somewhere else before the keyboard came here, is not its own however long it repeats.
   */
  const presses = new Map<string, boolean>();

  /** What a key is told by until it is let go of. Without a code, only one that Shift does not change. */
  const keyName = ({ code, key }: KeyboardEvent) => code || (key.length > 1 && !isModifier(key) ? key : '');

  function onheldkey(event: KeyboardEvent) {
    const key = keyName(event);
    const composing = event.isComposing || event.keyCode === 229;
    const held = covered || store.guardOf(pty.ptyId) !== null;
    const own = !held && (presses.get(key) ?? (!event.repeat || isModifier(event.key) || !key));
    // macOS says nothing of a key let go of while Command is down.
    if (key && !event.metaKey && !isModifier(event.key)) presses.set(key, own);
    // One that an input method has, for what it was given while keys were held, is not the terminal's.
    if (own && !(composing && composition === 'held')) return;
    event.preventDefault();
    event.stopPropagation();
    if (held && !covered) store.guardKey(pty.ptyId, { key: event.key, repeat: event.repeat, composing });
  }

  function onkeyup(event: KeyboardEvent) {
    presses.delete(keyName(event));
  }

  const COMPOSITION = ['compositionstart', 'compositionupdate', 'compositionend'] as const;
  /** A composition under way: begun while keys were held, of which nothing is sent on, or not. */
  let composition: 'held' | 'free' | null = null;
  let settling: ReturnType<typeof setTimeout> | undefined;

  function oncomposition(event: CompositionEvent) {
    if (event.type === 'compositionstart') {
      clearTimeout(settling);
      composition = guard || covered ? 'held' : 'free';
    }
    const held = composition === 'held' || (composition === null && (guard !== null || covered));
    if (held) event.stopPropagation();
    if (event.type !== 'compositionend') return;
    if (!held) {
      composition = null;
      return;
    }
    if (event.data && !covered) store.guardDrop(pty.ptyId);
    // Its text may be put into the field only after this.
    settling = setTimeout(() => {
      composition = null;
      term?.clearInput?.();
    });
  }

  function onheldinput(event: Event) {
    const composed = composition === 'held';
    if (composition === 'free' || (!composed && !guard && !covered)) return;
    event.stopPropagation();
    if (composed) return;
    if (event.type === 'input') {
      term?.clearInput?.();
      return;
    }
    event.preventDefault();
    if (!covered) store.guardDrop(pty.ptyId);
  }

  // Covered while something is composed in it, or while it has the keyboard: both end here.
  $effect(() => {
    if (!covered) return;
    const field = document.activeElement;
    if (field instanceof HTMLElement && host.contains(field)) field.blur();
    if (composition === 'free') composition = 'held';
    term?.clearInput?.();
  });

  // Whatever the field was given meanwhile would be sent with the next thing composed.
  let wasHeld = false;
  $effect(() => {
    const held = guard !== null;
    if (wasHeld && !held && composition === null) term?.clearInput?.();
    wasHeld = held;
  });

  /** What is under the overlay of held keys can be read through. */
  function onwheel(event: WheelEvent) {
    if (!guard || event.ctrlKey) return;
    event.preventDefault();
    term?.scroll?.(event);
  }

  // A theme or other colours chosen while it runs, or another font size. The tokens are read once
  // they are in effect.
  const look = $derived(`${theme.resolved} ${palette.choice} ${store.prefs.terminalFontSize}`);
  // svelte-ignore state_referenced_locally
  let themed = look;
  $effect(() => {
    if (!term || look === themed) return;
    themed = look;
    term.setTheme?.(lookNow());
    // Another font size is another number of rows and columns.
    untrack(fit);
  });

  /** The look of the theme in effect, at the font size the operator zoomed to. */
  function lookNow(): TerminalTheme {
    const own = readTerminalTheme(host);
    const size = store.prefs.terminalFontSize;
    return size === null ? own : { ...own, fontSize: size };
  }

  // ── files named in the output ──────────────────────────────────────────────
  async function openFile(file: FileLink) {
    const note = await store.openFile(file, pty.cwd);
    clearTimeout(fileNoteTimer);
    fileNote = note;
    if (note) fileNoteTimer = setTimeout(() => (fileNote = null), FILE_NOTE_MS);
  }

  // ── finding text ───────────────────────────────────────────────────────────
  let finding = $state(false);
  let query = $state('');
  let found = $state.raw<FindResult | null>(null);
  let findInput = $state<HTMLInputElement>();
  $effect(() => {
    const t = term;
    if (!t?.onFound) return;
    return t.onFound((r) => (found = r));
  });

  async function openFind() {
    if (!term?.find) return;
    finding = true;
    await tick();
    findInput?.focus();
    findInput?.select();
  }

  function findAgain(direction: 'next' | 'previous', incremental = false) {
    term?.find?.(query, direction, incremental);
  }

  function closeFind() {
    finding = false;
    found = null;
    term?.endFind?.();
    term?.focus();
  }

  function onfindkey(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      findAgain(event.shiftKey ? 'previous' : 'next');
    }
  }

  const foundText = $derived(
    !query || !found ? '' : found.count === 0 ? 'No matches' : found.index < 0 ? `${found.count} found` : `${found.index + 1} of ${found.count}`,
  );

  // Out of sight, or under the conversation, there is nothing to look through.
  $effect(() => {
    if (!bare && finding) {
      finding = false;
      found = null;
      untrack(() => term?.endFind?.());
    }
  });

  /** Not while the operator is typing into something else, which a terminal must not cut short. */
  function mayTakeFocus(): boolean {
    const el = document.activeElement;
    if (!el || el === document.body || el.closest('[data-testid="terminal-pane"], [data-shown="false"]')) return true;
    return !el.closest('[role="dialog"], [role="menu"], input, textarea, select, [contenteditable]');
  }

  // Becoming visible: put the terminal on screen the first time, size it, give it the keys.
  // What `fit` reads along the way is untracked, or a change elsewhere in the store would
  // re-run this and pull focus back into the terminal.
  $effect(() => {
    if (!bare) link = fileLink = null; // the pointer cannot leave a link that is out of sight
  });

  let focusWanted = false;
  $effect(() => {
    void store.focusTick;
    const t = term;
    if (!t || !shown) return;
    untrack(() => {
      if (!opened) {
        t.open(host);
        opened = true;
      }
      fit();
    });
  });
  // Once it has its size.
  $effect(() => {
    if (bare) findPlace();
  });
  $effect(() => {
    const withheld = store.focusTick === store.focusWithheld;
    if (term && wanted && !withheld) focusWanted = true;
  });
  $effect(() => {
    void store.focusTick;
    if (!term || !wanted || blocked || !focusWanted) return;
    focusWanted = false;
    if (mayTakeFocus()) term.focus();
  });

  const elsewhere = $derived(!pty.alive && !!pty.sessionId && store.runningElsewhere(pty.sessionId));
  const endedText = $derived(
    pty.exitCode === null ? 'The process has ended.' : `The process has ended with exit code ${pty.exitCode}.`,
  );
</script>

<!-- A key let go of while the window is not in front is not heard of. -->
<svelte:window onkeyupcapture={onkeyup} onblur={() => presses.clear()} />

<div class="pane" class:hidden={!visible} data-testid="terminal-pane" data-pty-id={pty.ptyId} data-visible={bare} bind:this={pane}>
  <div class="wrap" class:held={guard !== null} {onwheel}>
    <div class="host" bind:this={host}></div>
    {#if guard}
      <GuardOverlay {store} ptyId={pty.ptyId} {guard} {place} />
    {/if}
    <!-- Over the terminal and never beside it: nothing said here resizes it. -->
    <div class="notes" data-place={place}>
      {#if error}
        <p class="problem" role="alert">Could not resume: {error}</p>
      {/if}
      {#if loadError}
        <p class="problem" role="alert">
          The terminal could not be loaded: {loadError}. The session is still running; reload the window to try again.
        </p>
      {/if}
      {#if !pty.alive}
        <div class="ended ui-pop" role="status" data-testid="terminal-ended">
          <span class="ui-num words" data-failed={pty.exitCode ? '' : undefined}>
            {endedText} Its output stays until you close it.
            {#if elsewhere}
              <strong data-testid="ended-elsewhere">
                The session looks active in another window. Resuming it here would run it twice.
              </strong>
            {/if}
          </span>
          {#if onresume}
            <button type="button" class="ui-btn small" onclick={onresume}>Resume</button>
          {/if}
          <button type="button" class="ui-btn small" onclick={(e) => onclose({ pointer: byPointer(e) })}>Close</button>
        </div>
      {/if}
      {#if fileNote}
        <p class="said ui-pop" role="status" data-testid="file-note">{fileNote}</p>
      {/if}
    </div>
    {#if finding}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div class="find ui-pop" role="search" data-testid="terminal-find">
        <input
          class="ui-input"
          type="text"
          placeholder="Find"
          aria-label="Find in the terminal"
          autocomplete="off"
          spellcheck="false"
          bind:this={findInput}
          bind:value={query}
          oninput={() => findAgain('next', true)}
          onkeydown={onfindkey}
        />
        <span class="count ui-num" aria-live="polite" data-testid="find-count">{foundText}</span>
        <button type="button" class="ui-icon-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled={!query} onclick={() => findAgain('previous')}>
          <ChevronUp size={16} aria-hidden="true" />
        </button>
        <button type="button" class="ui-icon-btn" title="Next match (Enter)" aria-label="Next match" disabled={!query} onclick={() => findAgain('next')}>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
        <button type="button" class="ui-icon-btn" title="Close (Esc)" aria-label="Close find" onclick={closeFind}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    {/if}
    {#if link}
      <p class="link" data-testid="link-target">
        Opens
        {#if link.host}<strong data-testid="link-host">{link.host}</strong>{/if}
        <span class="mono">{link.href}</span>
      </p>
    {:else if fileLink}
      <p class="link" data-testid="link-target">
        {clickToOpen} to open <span class="mono">{fileLinkText(fileLink)}</span>
      </p>
    {/if}
  </div>
</div>

<style>
  .pane {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: var(--surface-0);
  }
  .pane.hidden {
    display: none;
  }
  .notes {
    position: absolute;
    left: var(--sp-3);
    right: var(--sp-4);
    z-index: calc(var(--z-head) + 1);
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    max-height: calc(100% - 2 * var(--sp-2));
    overflow: auto;
    pointer-events: none;
  }
  .notes[data-place='top'] {
    top: var(--sp-2);
  }
  .notes[data-place='bottom'] {
    bottom: var(--sp-2);
  }
  .notes > * {
    pointer-events: auto;
  }
  .ended {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-2) var(--sp-2) var(--sp-3);
    box-shadow: none;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .words {
    flex: 1 1 16ch;
    min-width: 0;
  }
  .words[data-failed] {
    color: var(--st-error);
  }
  .words strong {
    color: var(--fg);
  }
  .problem {
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--st-error);
    border-radius: var(--radius-pop);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    color: var(--st-error);
    overflow-wrap: anywhere;
  }
  .wrap {
    position: relative;
    flex: 1;
    min-height: 0;
    /* What a terminal says lines up with what is over it. */
    padding: var(--sp-2) 0 var(--sp-2) var(--gutter);
  }
  .said {
    margin: 0 0 0 auto;
    max-width: 60ch;
    padding: var(--sp-2) var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .find {
    position: absolute;
    top: var(--sp-2);
    right: var(--sp-4);
    z-index: calc(var(--z-head) + 2);
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    padding: var(--sp-1) var(--sp-1) var(--sp-1) var(--sp-2);
  }
  .find input {
    width: 22ch;
  }
  .find .count {
    min-width: 9ch;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
    white-space: nowrap;
  }
  .link {
    position: absolute;
    left: 0;
    bottom: 0;
    z-index: 3;
    max-width: 90%;
    max-height: 5em;
    margin: 0;
    padding: var(--sp-1) var(--sp-3);
    overflow: hidden;
    overflow-wrap: anywhere;
    border-top: 1px solid var(--border);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    pointer-events: none;
  }
  .host {
    width: 100%;
    height: 100%;
  }
  /* Where the keys go. */
  .wrap:has(.host:focus-within)::after {
    content: '';
    position: absolute;
    /* Round as the sheet is. */
    inset: 0 4px 4px;
    border: 1px solid var(--accent);
    border-radius: var(--radius-sm);
    pointer-events: none;
  }
  .wrap.held:has(.host:focus-within)::after {
    border-color: transparent; /* the keys go nowhere */
  }
</style>
