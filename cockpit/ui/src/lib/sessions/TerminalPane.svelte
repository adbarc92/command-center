<script lang="ts">
  // One terminal for one pty. The view mounts a pane for every pty in the store and keeps it
  // mounted while its tab is hidden or the whole view is in the background, so the terminal
  // and its scrollback survive. A hidden pane has no size, so it is never fitted: fitting
  // happens when the pane becomes visible and when its container changes size.
  import { onMount, untrack } from 'svelte';
  import { openExternal } from './api';
  import { errorText } from './format';
  import type { SessionsStore } from './store.svelte';
  import { readTerminalTheme, type TerminalAdapter, type TerminalFactory } from './terminal';
  import type { PtyInfo } from './types';

  interface Props {
    store: SessionsStore;
    pty: PtyInfo;
    /** Its tab is selected and the view is in front. */
    visible: boolean;
    factory: TerminalFactory;
    /** Set when the session can be resumed after it ends. */
    onresume?: () => void;
    onclose: () => void;
    /** Why the last resume failed, if it did. */
    error?: string | null;
  }
  let { store, pty, visible, factory, onresume, onclose, error = null }: Props = $props();

  const RESIZE_DEBOUNCE_MS = 80;

  let host: HTMLDivElement;
  let term = $state.raw<TerminalAdapter | null>(null);
  let loadError = $state<string | null>(null);
  let opened = false;
  let lastSize = { cols: 0, rows: 0 };
  // A plain boolean of its own, so the effect below re-runs when visibility flips and not
  // whenever the expression the parent computes it from is re-evaluated.
  const shown = $derived(visible);

  function fit() {
    if (!term || !opened || !shown) return;
    const size = term.fit();
    if (!size || (size.cols === lastSize.cols && size.rows === lastSize.rows)) return;
    lastSize = size;
    store.resize(pty.ptyId, size.cols, size.rows);
  }

  onMount(() => {
    const ptyId = pty.ptyId;
    let disposed = false;
    let created: TerminalAdapter | null = null;
    let detach = () => {};
    let offInput = () => {};
    let timer: ReturnType<typeof setTimeout> | null = null;

    factory(readTerminalTheme(host), { openLink: (url) => void openExternal(url) })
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
            if (!disposed) offInput = t.onInput((data) => store.write(ptyId, data));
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

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      observer?.disconnect();
      detach();
      offInput();
      created?.dispose();
    };
  });

  // Becoming visible: put the terminal on screen the first time, size it, give it the keys.
  // What `fit` reads along the way is untracked, or a change elsewhere in the store would
  // re-run this and pull focus back into the terminal.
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
      t.focus();
    });
  });

  const endedText = $derived(
    pty.exitCode === null ? 'The process has ended.' : `The process has ended with exit code ${pty.exitCode}.`,
  );
</script>

<div class="pane" class:hidden={!visible} data-testid="terminal-pane" data-pty-id={pty.ptyId} data-visible={visible}>
  {#if !pty.alive}
    <div class="ended" role="status" data-testid="terminal-ended">
      <span class="ui-dot" data-tone={pty.exitCode ? 'error' : 'idle'}></span>
      <span class="ui-num grow">{endedText} The output below stays until you close it.</span>
      {#if onresume}
        <button type="button" class="ui-btn primary" onclick={onresume}>Resume</button>
      {/if}
      <button type="button" class="ui-btn" onclick={onclose}>Close</button>
    </div>
  {/if}
  {#if error}
    <p class="problem" role="alert">Could not resume: {error}</p>
  {/if}
  {#if loadError}
    <p class="problem" role="alert">
      The terminal could not be loaded: {loadError}. The session is still running; reload the window to try again.
    </p>
  {/if}
  <div class="wrap">
    <div class="host" bind:this={host}></div>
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
  .ended {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-height: var(--tab-h);
    padding: var(--sp-1) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  .problem {
    flex: none;
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .wrap {
    flex: 1;
    min-height: 0;
    padding: var(--sp-2) 0 var(--sp-2) var(--sp-3);
  }
  .host {
    width: 100%;
    height: 100%;
  }
</style>
