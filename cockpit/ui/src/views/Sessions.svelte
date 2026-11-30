<script lang="ts">
  // The Sessions view: every coding-agent session grouped by project on the left, the
  // selected session's terminal (or its transcript) in the middle, its details on the right.
  //
  // The shell keeps this view mounted while another one is in front (`active` false), so the
  // terminals keep running; while inactive it neither takes focus nor measures anything.
  import { onMount, tick, untrack } from 'svelte';
  import { defaultSessionsApi, type SessionsApi } from '../lib/sessions/api';
  import { displayHost, displayText, errorText, sessionTitle, truncate } from '../lib/sessions/format';
  import Inspector from '../lib/sessions/Inspector.svelte';
  import Modal from '../lib/sessions/Modal.svelte';
  import NewSessionDialog from '../lib/sessions/NewSessionDialog.svelte';
  import Sidebar from '../lib/sessions/Sidebar.svelte';
  import {
    SessionsStore,
    SIDEBAR_DEFAULT,
    SIDEBAR_MAX,
    SIDEBAR_MIN,
    type Clock,
    type ConfigPort,
    type TabView,
  } from '../lib/sessions/store.svelte';
  import TabStrip from '../lib/sessions/TabStrip.svelte';
  import { viewShortcut, xtermFactory, type TerminalFactory } from '../lib/sessions/terminal';
  import TerminalPane from '../lib/sessions/TerminalPane.svelte';
  import Transcript from '../lib/sessions/Transcript.svelte';
  import { newTranscriptPlace, type TranscriptPlace } from '../lib/sessions/transcript-place';
  import type { SessionSummary } from '../lib/sessions/types';
  import { statusBar, type StatusItem } from '../lib/shell/statusbar.svelte';

  interface Props {
    /** False while another view is in front. The view stays mounted so its terminals keep
     *  running; it must not steal focus or run layout work while inactive. */
    active?: boolean;
    /** The backend. Defaults to the Tauri commands, or the mock in a plain browser. */
    api?: SessionsApi;
    /** Makes terminal widgets. Defaults to xterm.js; tests pass a fake. */
    terminalFactory?: TerminalFactory;
    config?: ConfigPort;
    clock?: Clock;
    newId?: () => string;
  }
  let { active = true, api, terminalFactory = xtermFactory, config, clock, newId }: Props = $props();

  /** Below this width the inspector floats over the main area instead of taking a column. */
  const NARROW_BELOW = 1080;

  const makeStore = (resolved: SessionsApi) => new SessionsStore({ api: resolved, clock, config, newId });

  // svelte-ignore state_referenced_locally
  let store = $state.raw<SessionsStore | null>(api ? makeStore(api) : null);
  let startError = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let root: HTMLDivElement;
  let width = $state(0);
  let floatingInspector = $state(false);
  let newSession = $state.raw<{ folder?: string } | null>(null);
  let confirmEnd = $state.raw<TabView | null>(null);

  onMount(() => {
    let cancelled = false;
    void (async () => {
      try {
        const s = store ?? makeStore(await defaultSessionsApi());
        if (cancelled) return;
        s.setActive(untrack(() => active));
        store = s;
        await s.start();
      } catch (err) {
        startError = errorText(err);
      }
    })();

    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => (width = root.clientWidth));
    observer?.observe(root);

    return () => {
      cancelled = true;
      observer?.disconnect();
      store?.stop();
      statusBar.clear('sessions');
    };
  });

  $effect(() => {
    store?.setActive(active);
  });

  const narrow = $derived(width > 0 && width < NARROW_BELOW);
  const inspectorShown = $derived(store ? (narrow ? floatingInspector : store.inspectorOpen) : false);
  const selected = $derived(store?.selected ?? null);
  const shownPtyId = $derived(selected?.pty?.ptyId ?? null);
  /** A dialog is open, and keeps the keyboard. */
  const blocked = $derived(!!newSession || !!confirmEnd || !!store?.networkPrompt || !!store?.resumePrompt);

  // ── transcripts ────────────────────────────────────────────────────────────
  // The ones read last stay mounted out of sight, so coming back to one finds its place and its
  // open folds. They keep their layout (scrolling depends on it), so there are only a few, and
  // each stays with the summary it was last seen with, so it reads nothing while out of sight.
  const TRANSCRIPTS_KEPT = 8;
  // Those that are dropped open again where they were left.
  const transcriptPlaces = new Map<string, TranscriptPlace>();
  function placeOf(sessionId: string): TranscriptPlace {
    let place = transcriptPlaces.get(sessionId);
    if (!place) transcriptPlaces.set(sessionId, (place = newTranscriptPlace()));
    return place;
  }
  let recent: string[] = [];
  const seenSummary = new Map<string, SessionSummary>();
  const transcripts = $derived.by(() => {
    const open = new Map<string, SessionSummary>();
    for (const t of store?.tabViews ?? []) {
      if (t.kind === 'session' && !t.pty && t.summary) open.set(t.key, t.summary);
    }
    const front = selected && open.has(selected.key) ? selected.key : null;
    recent = recent.filter((key) => key !== front && open.has(key));
    if (front) recent = [...recent, front].slice(-TRANSCRIPTS_KEPT);
    for (const key of [...seenSummary.keys()]) if (!recent.includes(key)) seenSummary.delete(key);
    if (front) seenSummary.set(front, open.get(front)!);
    // In an order of their own: moving an element in the page would lose its scroll position.
    return recent
      .map((key) => ({ key, shown: key === front, summary: seenSummary.get(key) ?? open.get(key)! }))
      .sort((a, b) => (a.key < b.key ? -1 : 1));
  });

  // ── keys ───────────────────────────────────────────────────────────────────
  // Taken before the focused element gets them: a terminal keeps every key it is given.
  function onshortcut(event: KeyboardEvent) {
    if (!active || !store || blocked) return;
    const shortcut = viewShortcut(event);
    if (!shortcut) return;
    event.preventDefault();
    event.stopPropagation();
    if (shortcut === 'leave') focusTabs();
    else void step(store, shortcut === 'next' ? 1 : -1);
  }

  function focusTabs() {
    const tab = root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    (tab ?? root.querySelector<HTMLElement>('input[type="search"]'))?.focus();
  }

  async function step(s: SessionsStore, by: 1 | -1) {
    const keys = s.tabViews.map((t) => t.key);
    if (keys.length === 0) return;
    const at = keys.indexOf(s.selectedTab ?? '');
    const next = at < 0 ? 0 : (at + by + keys.length) % keys.length;
    (document.activeElement as HTMLElement | null)?.blur?.();
    s.selectTab(keys[next]);
    await tick();
    // A terminal takes the keyboard itself.
    if (!s.selected?.pty) focusTabs();
  }

  function toggleInspector() {
    if (!store) return;
    if (narrow) floatingInspector = !floatingInspector;
    else store.setInspectorOpen(!store.inspectorOpen);
  }

  async function addFolder() {
    actionError = null;
    try {
      await store?.addFolder();
    } catch (err) {
      actionError = `Could not add a folder: ${errorText(err)}`;
    }
  }

  async function endConfirmed() {
    const tab = confirmEnd;
    confirmEnd = null;
    if (!tab?.pty || !store) return;
    actionError = null;
    try {
      await store.endSession(tab.pty.ptyId);
    } catch (err) {
      actionError = `Could not end “${tab.title}”: ${errorText(err)}. It is still running.`;
    }
  }

  /** Opens the session after the open one in `list`, so repeated clicks walk through them all. */
  function openNext(list: SessionSummary[]) {
    const at = list.findIndex((s) => `s:${s.id}` === store?.selectedTab);
    const next = list[(at + 1) % list.length];
    if (next) store?.openSession(next.id);
  }

  // The status bar keeps these while another view is in front.
  let lastSignature = '';
  $effect(() => {
    if (!store) return;
    const s = store;
    const { working, waiting, soonest } = s.attention;
    const items: StatusItem[] = [];
    if (working.length) {
      items.push({
        id: 'working',
        text: `${working.length} working`,
        title: 'Sessions where the agent is busy. Click to open one.',
        tone: 'working',
        onclick: () => openNext(s.attention.working),
      });
    }
    if (waiting.length) {
      items.push({
        id: 'waiting',
        text: `${waiting.length} waiting on you`,
        title: 'Sessions waiting for a reply or an approval. Click to open one.',
        tone: 'waiting',
        onclick: () => openNext(s.attention.waiting),
      });
    }
    if (soonest) {
      const { summary, label } = soonest;
      items.push({
        id: 'cache',
        text: `Cache: ${truncate(sessionTitle(summary), 28)} ${label}`,
        title: 'The session open here whose prompt cache goes cold soonest (estimate). Click to open it.',
        onclick: () => s.openSession(summary.id),
      });
    }
    // The cache item ticks every second; the others only matter when they actually change.
    const signature = items.map((i) => `${i.id}=${i.text}`).join('|');
    if (signature === lastSignature) return;
    lastSignature = signature;
    untrack(() => statusBar.set('sessions', items));
  });

  // ── sidebar resizing ───────────────────────────────────────────────────────
  let drag: { startX: number; startWidth: number } | null = null;

  function onresizestart(event: PointerEvent) {
    if (!store || event.button !== 0) return;
    drag = { startX: event.clientX, startWidth: store.sidebarWidth };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }
  function onresizemove(event: PointerEvent) {
    if (drag) store?.setSidebarWidth(drag.startWidth + event.clientX - drag.startX, false);
  }
  function onresizeend() {
    if (!drag || !store) return;
    drag = null;
    store.setSidebarWidth(store.sidebarWidth);
  }
  function onresizekey(event: KeyboardEvent) {
    if (!store) return;
    const step = event.shiftKey ? 40 : 10;
    if (event.key === 'ArrowLeft') store.setSidebarWidth(store.sidebarWidth - step);
    else if (event.key === 'ArrowRight') store.setSidebarWidth(store.sidebarWidth + step);
    else if (event.key === 'Home') store.setSidebarWidth(SIDEBAR_MIN);
    else if (event.key === 'End') store.setSidebarWidth(SIDEBAR_MAX);
    else return;
    event.preventDefault();
  }
</script>

<svelte:window onkeydowncapture={onshortcut} />

<div class="sessions" data-testid="sessions-view" data-active={active} bind:this={root}>
  {#if store}
    <div class="sidebar-col" style:width={`${store.sidebarWidth}px`}>
      <Sidebar {store} onnew={(folder) => (newSession = { folder })} onaddfolder={addFolder} />
    </div>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the session list"
      aria-valuenow={store.sidebarWidth}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      tabindex="0"
      title="Drag to resize. Double-click to reset."
      onpointerdown={onresizestart}
      onpointermove={onresizemove}
      onpointerup={onresizeend}
      onpointercancel={onresizeend}
      ondblclick={() => store?.setSidebarWidth(SIDEBAR_DEFAULT)}
      onkeydown={onresizekey}
    ></div>

    <section class="main" aria-label="Open session">
      <TabStrip
        {store}
        {inspectorShown}
        ontoggleinspector={toggleInspector}
        onend={(tab) => (confirmEnd = tab)}
        onresume={(id) => void store?.resume(id)}
      />
      {#if actionError}
        <p class="problem" role="alert">
          <span class="grow">{actionError}</span>
          <button type="button" class="ui-btn ghost" onclick={() => (actionError = null)}>Dismiss</button>
        </p>
      {/if}
      <div class="stage">
        {#each store.ptys as pty (pty.ptyId)}
          {@const summary = pty.sessionId ? store.byId.get(pty.sessionId) : undefined}
          <TerminalPane
            {store}
            {pty}
            factory={terminalFactory}
            visible={active && shownPtyId === pty.ptyId}
            {blocked}
            error={pty.sessionId ? (store.tabErrors[`s:${pty.sessionId}`] ?? null) : null}
            onresume={summary && store.resumeProfile(summary) ? () => void store?.resume(summary.id) : undefined}
            onclose={() => store?.closeTab(pty.sessionId ? `s:${pty.sessionId}` : `t:${pty.ptyId}`)}
          />
        {/each}

        {#each transcripts as t (t.key)}
          {@const sessionId = t.summary.id}
          <div class="layer" class:away={!t.shown} data-shown={t.shown}>
            <Transcript
              {store}
              summary={t.summary}
              error={store.tabErrors[t.key] ?? null}
              onresume={() => store?.resume(sessionId)}
              place={placeOf(sessionId)}
            />
          </div>
        {/each}

        {#if !selected}
          <div class="ui-empty" data-testid="sessions-empty">
            <h2>No session open</h2>
            <p>
              Every coding-agent session on this machine is listed on the left by project folder, with the
              time left before its prompt cache goes cold. Open one to read it or resume it here, or start a
              new one.
            </p>
            <div class="row">
              <button type="button" class="ui-btn primary" onclick={() => (newSession = {})}>New session</button>
              <button type="button" class="ui-btn" onclick={addFolder}>Add folder</button>
            </div>
          </div>
        {:else if selected.kind === 'session' && !selected.pty && !selected.summary}
          <p class="loading ui-subtle">Reading sessions…</p>
        {/if}
      </div>
    </section>

    {#if inspectorShown}
      <div class="inspector-col" class:floating={narrow}>
        <Inspector
          {store}
          tab={selected}
          onhide={toggleInspector}
          onend={(tab) => (confirmEnd = tab)}
          onresume={(id) => void store?.resume(id)}
        />
      </div>
    {/if}

    {#if newSession}
      <NewSessionDialog {store} folder={newSession.folder} onclose={() => (newSession = null)} onlatefailure={(message) => (actionError = message)} />
    {/if}

    {#if confirmEnd}
      <Modal title={confirmEnd.kind === 'session' ? 'End this session?' : 'End this terminal?'} onclose={() => (confirmEnd = null)}>
        <p class="confirm">
          “<bdi>{confirmEnd.title}</bdi>” is running in this window. Ending it stops the process now, and anything it is
          in the middle of is cut off.
          {#if confirmEnd.kind === 'session'}The transcript is kept, so you can resume the session later.{/if}
        </p>
        <div class="row end">
          <button type="button" class="ui-btn ghost" data-autofocus onclick={() => (confirmEnd = null)}>Keep running</button>
          <button type="button" class="ui-btn danger" onclick={endConfirmed}>
            {confirmEnd.kind === 'session' ? 'End session' : 'End terminal'}
          </button>
        </div>
      </Modal>
    {/if}

    {#if store.resumePrompt}
      {@const prompt = store.resumePrompt}
      {#key prompt}
        <Modal title="Already running in another window" onclose={() => prompt.answer(false)}>
          <p class="confirm">
            “<bdi>{prompt.title}</bdi>” looks like it is running outside this app. Resuming it here starts a second
            agent on the same session, and both would write its transcript. Close it there first if you can.
          </p>
          <div class="row end">
            <button type="button" class="ui-btn ghost" data-autofocus onclick={() => prompt.answer(false)}>Cancel</button>
            <button type="button" class="ui-btn danger" onclick={() => prompt.answer(true)}>Resume anyway</button>
          </div>
        </Modal>
      {/key}
    {:else if store.networkPrompt}
      {@const prompt = store.networkPrompt}
      {#key prompt}
        <Modal title="Connect to another computer?" onclose={() => prompt.answer(false)}>
          <p class="confirm">
            This folder is not on this computer. Starting here connects to
            <strong class="untrusted">{displayHost(prompt.host)}</strong>, which can see who is signed in. Continue only if you
            know that computer. You will not be asked about it again until the app restarts.
          </p>
          <p class="confirm untrusted mono">{displayText(prompt.folder)}</p>
          <div class="row end">
            <button type="button" class="ui-btn ghost" data-autofocus onclick={() => prompt.answer(false)}>Cancel</button>
            <button type="button" class="ui-btn primary" onclick={() => prompt.answer(true)}>Connect</button>
          </div>
        </Modal>
      {/key}
    {/if}
  {:else if startError}
    <div class="ui-empty" role="alert">
      <h2>The Sessions view could not start</h2>
      <p>{startError}</p>
      <p>Reload the window to try again.</p>
    </div>
  {/if}
</div>

<style>
  .sessions {
    position: relative;
    flex: 1;
    display: flex;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    background: var(--surface-0);
    overflow: hidden;
  }
  .sidebar-col {
    flex: none;
    min-width: 0;
    max-width: 60%;
    border-right: 1px solid var(--border);
  }
  .resizer {
    flex: none;
    width: 5px;
    margin: 0 -3px 0 -2px;
    z-index: 2;
    cursor: col-resize;
    touch-action: none;
  }
  .resizer:hover,
  .resizer:focus-visible {
    background: var(--accent-wash);
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  .layer {
    position: absolute;
    inset: 0;
  }
  .layer.away {
    visibility: hidden;
  }
  .inspector-col {
    flex: none;
    width: 300px;
    max-width: 80%;
    border-left: 1px solid var(--border);
  }
  .inspector-col.floating {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 5;
    box-shadow: var(--shadow-pop);
  }
  .problem {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin: 0;
    padding: var(--sp-1) var(--sp-2) var(--sp-1) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .grow {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .loading {
    margin: 0;
    padding: var(--sp-4);
    font-size: var(--fs-sm);
  }
  .row {
    display: flex;
    gap: var(--sp-2);
  }
  .row.end {
    justify-content: flex-end;
  }
  .confirm {
    margin: 0 0 var(--sp-4);
    font-size: var(--fs-md);
    color: var(--fg-muted);
  }
  .untrusted {
    overflow-wrap: anywhere;
  }
</style>
