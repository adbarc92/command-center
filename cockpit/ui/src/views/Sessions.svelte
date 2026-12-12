<script lang="ts">
  // The Sessions view: the explorer on the left, and the groups with their tabs, terminals and
  // transcripts beside it.
  //
  // The shell keeps this view mounted while another one is in front (`active` false), so the
  // terminals keep running; while inactive it neither takes focus nor measures anything.
  //
  // Every terminal and conversation is mounted here, in one place in the page, and put by CSS where
  // its group is. Moving one between groups never takes it out of the page, where it would lose its
  // scrollback. A group's head has a fixed height, so nothing has to be measured for that.
  // A session that runs here has both in the same rectangle. Its terminal is laid out also under the
  // conversation, so that it is never resized by which of them is shown.
  import { onMount, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { appConfig } from '../lib/config.svelte';
  import { antigravityProfileTemplate } from '../lib/model-catalog';
  import GraphPane from '../lib/graph/GraphPane.svelte';
  import { graphMarks } from '../lib/external/logic';
  import { externalSources } from '../lib/external/store.svelte';
  import { GRAPH_DEFAULT, GRAPH_MAX, GRAPH_MIN, GraphPaneLayout, WorkGraphView } from '../lib/graph/pane.svelte';
  import { defaultSessionsApi, type SessionsApi } from '../lib/sessions/api';
  import ChatView from '../lib/sessions/chat/ChatView.svelte';
  import Conversation from '../lib/sessions/Conversation.svelte';
  import ChangesView from '../lib/sessions/ChangesView.svelte';
  import CycleList from '../lib/sessions/CycleList.svelte';
  import Divider from '../lib/sessions/Divider.svelte';
  import { displayHost, displayText, errorText, normalizePath } from '../lib/sessions/format';
  import GroupFrame from '../lib/sessions/GroupFrame.svelte';
  import { listenForFileDrops } from '../lib/sessions/file-drop';
  import { byPointer } from '../lib/sessions/guard';
  import HandoffDialog from '../lib/sessions/HandoffDialog.svelte';
  import SpinoffDialog from '../lib/sessions/SpinoffDialog.svelte';
  import History from '../lib/sessions/History.svelte';
  import Modal from '../lib/sessions/Modal.svelte';
  import NewSessionDialog from '../lib/sessions/NewSessionDialog.svelte';
  import Sidebar from '../lib/sessions/Sidebar.svelte';
  import {
    SessionsStore,
    SIDEBAR_DEFAULT,
    SIDEBAR_MAX,
    SIDEBAR_MIN,
    sessionTab,
    type ByPointer,
    type Clock,
    type ConfigPort,
    type SessionView,
    type TabGroupView,
    type TabView,
  } from '../lib/sessions/store.svelte';
  import { fitSide, squeezed } from '../lib/sessions/sides';
  import { goTo } from '../lib/sessions/switcher-go';
  import Switcher from '../lib/sessions/Switcher.svelte';
  import SwitcherPlace from '../lib/sessions/SwitcherPlace.svelte';
  import { measureColumn, xtermFactory, type TerminalFactory } from '../lib/sessions/terminal';
  import TerminalPane from '../lib/sessions/TerminalPane.svelte';
  import { newTranscriptPlace, type TranscriptPlace } from '../lib/sessions/transcript-place';
  import type { Handoff, HandoffPriority, SessionSummary } from '../lib/sessions/types';
  import { workbench } from '../lib/shell/workbench.svelte';
  import { defaultWorkersApi } from '../lib/workers/api';
  import { WorkerLaneStore } from '../lib/workers/store.svelte';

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

  const makeStore = (resolved: SessionsApi) => new SessionsStore({ api: resolved, clock, config, newId });

  // svelte-ignore state_referenced_locally
  let store = $state.raw<SessionsStore | null>(api ? makeStore(api) : null);
  let startError = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let root: HTMLDivElement;
  let stage = $state<HTMLDivElement | null>(null);
  let confirmEnd = $state.raw<TabView | null>(null);
  let keepButton = $state<HTMLButtonElement | null>(null);
  /** The terminal the switcher was opened from. */
  let switcherFrom = $state<string | null>(null);
  /** When true, the read-only Changes pane sits docked beside the session instead of as a modal. */
  let changesDocked = $state(false);

  // Files dragged onto a terminal or a reply are typed in there.
  onMount(listenForFileDrops);

  onMount(() => {
    let cancelled = false;
    void (async () => {
      try {
        const s = store ?? makeStore(await defaultSessionsApi());
        if (cancelled) return;
        s.setActive(untrack(() => active));
        store = s;
        workbench.store = s;
        await s.start();
      } catch (err) {
        startError = errorText(err);
      }
    })();
    const unregister = workbench.register(handlers);

    return () => {
      cancelled = true;
      unregister();
      store?.stop();
      workbench.store = null;
      workbench.newSession = null;
      workbench.spinoff = null;
      workbench.switcher = null;
      workbench.asking = false;
      workbench.cover = null;
    };
  });

  $effect(() => {
    const s = store;
    const front = active;
    untrack(() => s?.setActive(front, { pointer: workbench.byPointer }));
  });

  // The groups are laid out on the space there is. Hidden, it has no size, and nothing changes.
  $effect(() => {
    const s = store;
    const el = stage;
    const fontSize = s?.prefs.terminalFontSize;
    if (!s || !el || typeof ResizeObserver === 'undefined') return;
    let columnPx = measureColumn(el, fontSize);
    const measure = () => s.setStage(el.clientWidth, el.clientHeight, columnPx);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // The terminal's font may come later than the page.
    void document.fonts?.ready.then(() => {
      columnPx = measureColumn(el, fontSize) ?? columnPx;
      measure();
    });
    return () => observer.disconnect();
  });

  // ── the graph pane: the work graph of the repository the session in front runs in ──────────
  // svelte-ignore state_referenced_locally
  const graphLayout = new GraphPaneLayout(config ?? appConfig);
  const graphView = new WorkGraphView((folder) => store?.readWorkGraph(folder) ?? Promise.resolve(null));
  const graphFolder = $derived(store?.selectedTab ? normalizePath(store.folderOfTab(store.selectedTab)) : '');
  $effect(() => {
    const folder = graphFolder;
    untrack(() => {
      if (folder !== graphView.folder) void graphView.load(folder);
    });
  });
  /** A node's session, opened as a session row opens it; one this store knows nothing of, not at all. */
  function openNodeSession(sessionId: string, pointer: boolean) {
    if (!canOpenNodeSession(sessionId)) return;
    store!.openSession(sessionId, { preview: true, pointer });
  }
  /** The external sources' marks on the graph shown (O5); a linked session only if the scan lists it from that source. */
  const graphExternal = $derived.by(() => {
    const listed = (link: { source: string; id: string }) => store?.byId.get(link.id)?.source === link.source;
    return graphMarks(store?.prefs.externalSources ? externalSources.feeds : [], graphView.graph?.repo, Date.now(), listed);
  });
  /** Fenced worker lanes on the graph's nodes (O15a). The quota is read only when the operator asks. */
  const workerLanes = new WorkerLaneStore(defaultWorkersApi());
  /** Before the first scan the store takes any id for a session; so nothing opens until then. */
  function canOpenNodeSession(sessionId: string): boolean {
    return !!store?.ready && !!store.viewOf(sessionTab(sessionId));
  }

  // ── the side panes: shown narrower than saved while the sheet is at its floor (sides.ts) ─────
  let sidebarCol = $state<HTMLElement>();
  let mainCol = $state<HTMLElement>();
  let graphCol = $state<HTMLElement>();
  /** The widths shown, and how far the sheet is above its floor; 0 before anything is laid out. */
  let measured = $state.raw({ sidebar: 0, graph: 0, slack: 0 });
  /** Measures the panes as they are laid out now; nothing before the observer is set up. */
  let measure = () => {};
  $effect(() => {
    const cols = [sidebarCol, mainCol, graphCol];
    const main = mainCol;
    const graphOpen = graphLayout.open;
    if (!main || typeof ResizeObserver === 'undefined') return;
    const width = (el: HTMLElement | undefined) => el?.getBoundingClientRect().width ?? 0;
    const now = () => {
      const mainWidth = width(main);
      if (!(mainWidth > 0)) return; // hidden: nothing is laid out
      measured = {
        sidebar: width(sidebarCol),
        graph: graphOpen ? width(graphCol) : 0,
        slack: mainWidth - (parseFloat(getComputedStyle(main).minWidth) || 0),
      };
    };
    measure = now;
    const observer = new ResizeObserver(now);
    for (const col of cols) if (col) observer.observe(col);
    return () => {
      observer.disconnect();
      if (measure === now) measure = () => {};
    };
  });
  const sidebarFit = $derived(fitSide(store?.sidebarWidth ?? SIDEBAR_DEFAULT, SIDEBAR_MIN, SIDEBAR_MAX, measured.sidebar, measured.slack));
  const graphFit = $derived(fitSide(graphLayout.width, GRAPH_MIN, GRAPH_MAX, measured.graph, measured.slack));
  /**
   * A divider let go, or reset: its pane takes the width, and the other, if squeezed, keeps the width it
   * is shown at. The panes are measured again once laid out, without waiting for the observer, which
   * does not fire when nothing moved; so a key pressed again moves on from what is shown.
   */
  async function setSide(side: 'sidebar' | 'graph', width: number) {
    const m = measured;
    if (side === 'sidebar') {
      store?.setSidebarWidth(width);
      if (graphLayout.open && squeezed(graphLayout.width, m.graph, m.slack)) graphLayout.setWidth(m.graph);
    } else {
      graphLayout.setWidth(width);
      if (store?.explorerOpen && squeezed(store.sidebarWidth, m.sidebar, m.slack)) store.setSidebarWidth(m.sidebar);
    }
    await tick();
    measure();
  }

  const asking = $derived(!!confirmEnd || !!store?.networkPrompt || !!store?.resumePrompt || !!store?.switchPrompt);
  $effect(() => {
    workbench.asking = asking;
  });
  // Changes are only read. In modal mode they keep the keyboard, except for the keys that go to a
  // session waiting elsewhere (which close them first) and their own key. While docked beside chat,
  // the session stays live and interactive.
  $effect(() => {
    const s = store;
    if (!s?.changes) changesDocked = false;
    workbench.cover = s?.changes && !changesDocked ? { command: 'changes', close: () => s.closeChanges() } : null;
  });
  /** A dialog is open, and keeps the keyboard. */
  const blocked = $derived(asking || (!!store?.changes && !changesDocked) || workbench.blocked);

  // ── what is shown where ────────────────────────────────────────────────────
  const groups = $derived(store?.tabGroups ?? []);
  const covered = $derived(!!store?.history);
  const byPty = $derived(new Map(groups.flatMap((g) => (g.selected?.pty ? [[g.selected.pty.ptyId, g] as const] : []))));
  const byTab = $derived(new Map(groups.flatMap((g) => (g.selected ? [[g.selected.key, g] as const] : []))));

  /** Where a group's terminal or transcript goes: its rectangle, less a head of fixed height. */
  function slotStyle(group: TabGroupView | undefined): string | undefined {
    if (!group || !store) return undefined;
    const { left, top, width, height } = group.rect;
    const seam = group.index > 0 ? 1 : 0;
    const [x, y] = store.direction === 'row' ? [seam, 0] : [0, seam];
    return `left: calc(${left}% + ${x}px); top: calc(${top}% + var(--head-h) + ${y}px); width: calc(${width}% - ${x}px); height: calc(${height}% - var(--head-h) - ${y}px)`;
  }

  /** In a conversation with an agent that runs here, as in its terminal. */
  function noteUse(group: TabGroupView | undefined) {
    if (group?.selected?.pty) store?.noteUse(group.selected.pty.ptyId);
  }

  /** The group that is clicked gets the keyboard. */
  function onslotpointer(event: Event, group: TabGroupView | undefined) {
    if (!group || group.focused) return;
    // A click on held keys releases them itself, without it reaching the program.
    const held = (event.target as Element).closest('[data-testid="guard"]');
    store?.focusGroup(group.index, { pointer: !held });
  }

  /**
   * The group follows the keyboard when that goes into one some other way. Not at once: a menu or
   * dialog that closes gives the focus back first, and what it was for may then take it elsewhere.
   */
  function onslotfocus(event: Event, group: TabGroupView | undefined) {
    const slot = event.currentTarget as Element;
    const id = group?.id;
    if (!group || group.focused) return;
    setTimeout(() => {
      const now = store?.tabGroups.find((g) => g.id === id);
      if (now && !now.focused && slot.contains(document.activeElement)) store?.focusGroup(now.index);
    });
  }

  // Said once for all terminals, in a place that is always there: what appears together with its
  // words is often not read out.
  const held = $derived.by(() => {
    const tab = active && !covered ? groups.find((g) => g.focused)?.selected : null;
    return tab?.pty && store?.guardOf(tab.pty.ptyId) && store.shownView(tab.key) === 'terminal' ? tab : null;
  });
  const dropping = $derived(!!held?.pty && (store?.guardOf(held.pty.ptyId)?.dropped ?? 0) > 0);
  let heldIn: TabView | null = null;
  let released = $state('');
  $effect(() => {
    const now = held;
    untrack(() => {
      // Let go of, and not just left.
      const here = groups.find((g) => g.focused)?.selected;
      const free = !!here?.pty && !store?.guardOf(here.pty.ptyId);
      released = !now && free && heldIn && here.key === heldIn.key ? `Keys go to “${heldIn.title}” again.` : '';
      heldIn = now;
    });
  });

  // What ends in front takes its End button with it. If that had the keyboard, its tab has it next.
  const ended = $derived(active && !covered && groups.find((g) => g.focused)?.selected?.pty?.alive === false);
  $effect(() => {
    if (!ended) return;
    void tick().then(() => {
      if (document.activeElement === document.body && !untrack(() => blocked)) focusTabs();
    });
  });

  // ── the keyboard in a conversation ─────────────────────────────────────────
  // As with a terminal, which takes it itself: when it comes to the front, and whenever it is chosen.
  const talking = $derived.by(() => {
    const tab = active && !covered ? groups.find((g) => g.focused)?.selected : null;
    return tab?.kind === 'session' && tab.pty && tab.summary && store?.shownView(tab.key) === 'conversation' ? tab.key : null;
  });
  let focusWanted: string | null = null;
  $effect(() => {
    const withheld = store?.focusTick === store?.focusWithheld;
    if (talking === null || !withheld) focusWanted = talking;
  });
  $effect(() => {
    void store?.focusTick;
    if (!talking || blocked || focusWanted !== talking) return;
    focusWanted = null;
    void tick().then(() => {
      const el = document.activeElement;
      const slot = conversationInFront();
      if (!slot || slot.contains(el)) return;
      const gone = el?.closest('[data-testid="terminal-pane"], [data-shown="false"]');
      if (!gone && el?.closest('[role="dialog"], [role="menu"], input, textarea, select, [contenteditable]')) return;
      focusFront();
    });
  });

  /** The conversation that is shown in the group in focus. */
  function conversationInFront(): HTMLElement | null {
    const group = store?.history ? null : groups.find((g) => g.focused);
    const key = group?.selected?.key;
    const slots = key ? root.querySelectorAll<HTMLElement>('[data-conversation][data-shown="true"]') : [];
    return [...slots].find((el) => el.dataset.conversation === key) ?? null;
  }

  /** The conversation in front has the keyboard where it scrolls, and never in its reply box. */
  function focusFront() {
    const scroller = conversationInFront()?.querySelector<HTMLElement>('[data-conversation-scroll]');
    if (scroller) scroller.focus({ preventScroll: true });
    else focusTabs();
  }

  // ── conversations ──────────────────────────────────────────────────────────
  // The ones read last stay mounted out of sight, so coming back to one finds its place and its
  // open folds. They keep their layout (scrolling depends on it), so at most a few hidden ones
  // stay mounted (in addition to every visible tab in active split groups), and each stays with
  // the summary it was last seen with, so it reads nothing while out of sight.
  const HIDDEN_TRANSCRIPTS_KEPT = 3;
  // Those that are dropped open again where they were left.
  const transcriptPlaces = new Map<string, TranscriptPlace>();
  function placeOf(sessionId: string): TranscriptPlace {
    let place = transcriptPlaces.get(sessionId);
    if (!place) transcriptPlaces.set(sessionId, (place = newTranscriptPlace()));
    return place;
  }
  let recent: string[] = [];
  const seenSummary = new Map<string, SessionSummary>();
  /** What is written in each chat and not sent, by tab. */
  const drafts = new SvelteMap<string, string>();
  const transcripts = $derived.by(() => {
    const open = new Map<string, SessionSummary>();
    for (const t of store?.tabViews ?? []) {
      if (t.kind !== 'session') continue;
      // A new chat has no transcript yet.
      const summary = t.summary ?? (store!.showsChat(t.key) ? store!.provisional.find((p) => p.id === t.sessionId) : undefined);
      // Under its terminal it is kept as well.
      if (summary && (!t.pty || store!.canConverse(t.key))) open.set(t.key, summary);
    }
    const fronts = [...byTab.keys()].filter((key) => open.has(key) && store!.shownView(key) === 'conversation');
    const hidden = recent.filter((key) => !fronts.includes(key) && open.has(key)).slice(-HIDDEN_TRANSCRIPTS_KEPT);
    recent = [...hidden, ...fronts];
    for (const key of [...seenSummary.keys()]) if (!recent.includes(key)) seenSummary.delete(key);
    for (const key of fronts) seenSummary.set(key, open.get(key)!);
    // In an order of their own: moving an element in the page would lose its scroll position.
    return recent
      .map((key) => ({ key, group: fronts.includes(key) ? byTab.get(key) : undefined, summary: seenSummary.get(key) ?? open.get(key)! }))
      .sort((a, b) => (a.key < b.key ? -1 : 1));
  });

  // ── commands ───────────────────────────────────────────────────────────────

  function focusTabs() {
    const tab = root.querySelector<HTMLElement>('[data-testid="group"][data-focused="true"] [role="tab"][aria-selected="true"]');
    (tab ?? root.querySelector<HTMLElement>('input[type="search"]'))?.focus();
  }

  /** Goes somewhere. A terminal there takes the keyboard itself; anything else has it on its tab. */
  async function go(by: ByPointer, move: (s: SessionsStore) => unknown) {
    const s = store;
    if (s) await goTo(s, by, () => move(s));
  }

  const sessionInFront = () => (store?.inFront && store.selected?.kind === 'session' ? store.selected : null);
  function canResume(): boolean {
    const tab = sessionInFront();
    return !!tab?.summary && !tab.pty?.alive && store!.resumeProfile(tab.summary) !== null;
  }
  function canToggleView(): boolean {
    const tab = sessionInFront();
    return !!tab?.pty && (store!.shownView(tab.key) === 'conversation' || store!.canConverse(tab.key));
  }
  /** Shows one of a session's two, and gives it the keyboard. */
  const showView = (key: string, view: SessionView, by: ByPointer) => void go(by, (s) => s.setView(key, view, by));
  const replyBox = () => conversationInFront()?.querySelector<HTMLElement>('[data-reply]') ?? null;
  function canArchive(): boolean {
    const tab = sessionInFront();
    return !!tab && store!.standing(tab.sessionId).status !== 'working';
  }
  function openSwitcher(query: string, event?: KeyboardEvent) {
    const pane = (event?.target as Element | null | undefined)?.closest<HTMLElement>('[data-testid="terminal-pane"]');
    switcherFrom = pane?.dataset.ptyId ?? null;
    workbench.switcher = { query };
  }
  const ready = () => !!store;

  const handlers: Parameters<typeof workbench.register>[0] = {
    switcher: { can: ready, run: ({ event }) => openSwitcher('', event) },
    commands: { can: ready, run: ({ event }) => openSwitcher('>', event) },
    next: { can: () => !!store?.next, run: ({ pointer }) => void go({ pointer }, (s) => s.goNext({ pointer })) },
    return: { can: () => !!store?.returnPlace, run: ({ pointer }) => void go({ pointer }, (s) => s.goReturn({ pointer })) },
    back: {
      can: () => workbench.view === 'settings' || !!store?.canGoBack,
      run: ({ pointer }) => {
        if (workbench.view === 'settings') workbench.show('sessions', { pointer });
        else void go({ pointer }, (s) => s.goAlong(-1, { pointer }));
      },
    },
    forward: { can: () => !!store?.canGoForward, run: ({ pointer }) => void go({ pointer }, (s) => s.goAlong(1, { pointer })) },
    recent: { can: ready, run: () => store?.cycle(1) },
    recentBack: { can: ready, run: () => store?.cycle(-1) },
    newSession: {
      can: ready,
      run: ({ pointer }) => {
        workbench.show('sessions', { pointer });
        workbench.newSession = {};
      },
    },
    newNeonSession: {
      can: ready,
      run: ({ pointer }) => {
        store!.ensureProfile(antigravityProfileTemplate());
        workbench.show('sessions', { pointer });
        workbench.newSession = { profileSource: 'antigravity' };
      },
    },
    spinoff: {
      can: ready,
      run: ({ pointer }) => {
        const currentTab = store?.inFront ?? null;
        const currentSession = sessionInFront();
        const folder = currentTab ? store?.folderOfTab(currentTab) || undefined : undefined;
        const profileId = currentSession ? store?.profileOf(currentSession.sessionId)?.id : undefined;
        workbench.show('sessions', { pointer });
        workbench.spinoff = {
          folder,
          goal: '',
          parentSession: currentSession?.sessionId ?? null,
          profileId,
        };
      },
    },
    resume: { can: canResume, run: () => void store?.resume(sessionInFront()!.sessionId) },
    setAside: {
      can: canArchive,
      run: () => {
        const { sessionId } = sessionInFront()!;
        store!.setArchived(sessionId, !store!.standing(sessionId).archived);
      },
    },
    details: { can: () => !!store?.inFront, run: () => store?.toggleDetails() },
    changes: {
      can: () => !!store?.inFront && store.folderOfTab(store.inFront) !== '',
      run: () => {
        if (store?.changes && changesDocked) {
          changesDocked = false;
          store.closeChanges();
        } else {
          void store?.openChanges(store.inFront!);
        }
      },
    },
    toggleView: {
      can: canToggleView,
      run: ({ pointer }) => {
        const { key } = sessionInFront()!;
        showView(key, store!.shownView(key) === 'terminal' ? 'conversation' : 'terminal', { pointer });
      },
    },
    toggleHost: {
      can: () => {
        const tab = sessionInFront();
        return !!tab && (store!.canSwitchHost(tab.sessionId) || canToggleView());
      },
      run: (context) => {
        const { sessionId } = sessionInFront()!;
        if (!store!.canSwitchHost(sessionId)) return handlers.toggleView!.run(context);
        actionError = null;
        void store!.toggleHost(sessionId).then((said) => (actionError = said));
      },
    },
    reply: { can: () => replyBox() !== null, run: () => replyBox()?.focus() },
    history: {
      can: ready,
      run: ({ pointer }) => {
        workbench.show('sessions', { pointer });
        // Open already, it keeps what it shows, and its search gets the keyboard.
        store?.openHistory(store.history ?? {});
      },
    },
    split: { can: () => !!store?.inFront && (store.layout.groups.length > 1 || store.splitCandidate !== null), run: () => store?.splitOrJoin() },
    otherGroup: {
      can: () => (store?.layout.groups.length ?? 1) > 1,
      run: ({ pointer }) => void go({ pointer }, (s) => s.stepGroup(1, { pointer })),
    },
    nextTab: { can: ready, run: ({ pointer }) => void go({ pointer }, (s) => s.stepTab(1, { pointer })) },
    previousTab: { can: ready, run: ({ pointer }) => void go({ pointer }, (s) => s.stepTab(-1, { pointer })) },
    closeTab: {
      can: () => !!store?.inFront,
      run: ({ pointer }) => void go({ pointer }, (s) => s.inFront && s.closeTab(s.inFront, { pointer })),
    },
    leave: {
      can: ready,
      run: ({ event, pointer }) => {
        if (event) store?.noteBrowsing();
        // Nobody's command: something has gone to what is in front (see `goTo`).
        if (!event && pointer === undefined) focusFront();
        else focusTabs();
      },
    },
    explorer: {
      can: ready,
      run: async () => {
        store?.noteBrowsing();
        if (!store?.explorerOpen) store?.setExplorerOpen(true);
        await tick();
        const nav = root.querySelector<HTMLElement>('[data-testid="explorer"] [data-nav][aria-current="true"]');
        (nav ?? root.querySelector<HTMLElement>('[data-testid="explorer"] [data-nav]'))?.focus();
      },
    },
    toggleExplorer: {
      can: ready,
      run: async () => {
        const had = root.querySelector('[data-testid="explorer"]')?.contains(document.activeElement);
        store?.setExplorerOpen(!store.explorerOpen);
        await tick();
        if (had) focusTabs();
      },
    },
    toggleGraph: {
      can: ready,
      run: () => graphLayout.setOpen(!graphLayout.open),
    },
    filter: {
      can: ready,
      run: async ({ event }) => {
        // In a terminal the same keys find text in it, as Ctrl+F does in VS Code's: Ctrl+F itself is
        // Claude Code's (it pages down, and finds agents).
        const pane = (event?.target as Element | null | undefined)?.closest?.('[data-testid="terminal-pane"]');
        if (pane) {
          pane.dispatchEvent(new CustomEvent('terminal-find'));
          return;
        }
        store?.noteBrowsing();
        if (!store?.explorerOpen) store?.setExplorerOpen(true);
        await tick();
        root.querySelector<HTMLInputElement>('[data-testid="explorer"] input[type="search"]')?.select();
        root.querySelector<HTMLInputElement>('[data-testid="explorer"] input[type="search"]')?.focus();
      },
    },
  };

  const resume = (id: string) => void store?.resume(id);
  const askToEnd = (tab: TabView) => (confirmEnd = tab);

  /** Chat tab that can receive a quoted diff snippet from ChangesView. */
  const quoteTargetKey = $derived.by(() => {
    const s = store;
    if (!s) return null;
    if (s.changes?.key && s.showsChat(s.changes.key)) return s.changes.key;
    if (s.inFront && s.showsChat(s.inFront)) return s.inFront;
    return null;
  });

  function quoteToComposer(snippet: string) {
    const key = quoteTargetKey;
    if (!key) return;
    const existing = drafts.get(key) ?? '';
    const next = existing.trim() ? `${existing.trimEnd()}\n\n${snippet}\n` : `${snippet}\n`;
    drafts.set(key, next);
    if (!changesDocked) store?.closeChanges();
    void tick().then(() => {
      conversationInFront()?.querySelector<HTMLTextAreaElement>('[data-testid="composer"] textarea')?.focus();
    });
  }

  /** The handoff brief being read, its text once read, and what went wrong with it. */
  type Brief = { handoff: Handoff; text: string | null; error: string | null; busy: boolean };
  let brief = $state.raw<Brief | null>(null);

  /** Changes what is shown of the brief `h`, if it is still the one shown. */
  function editBrief(h: Handoff, change: (b: Brief) => Partial<Brief>) {
    if (brief?.handoff.id === h.id) brief = { ...brief, ...change(brief) };
  }

  function openBrief(h: Handoff, error: string | null = null) {
    brief = { handoff: h, text: null, error, busy: false };
    store?.readHandoff(h).then(
      (text) => editBrief(h, () => ({ text })),
      (err) => editBrief(h, (b) => ({ error: b.error ?? `Could not read the brief: ${errorText(err)}` })),
    );
  }

  /** Starts a session on a brief. A failure is shown with the brief. */
  async function pickUp(h: Handoff, profileId?: string) {
    if (!store) return;
    editBrief(h, () => ({ busy: true, error: null }));
    try {
      await store.pickUp(h.id, profileId ? { profileId } : {});
      if (brief?.handoff.id === h.id) brief = null;
    } catch (err) {
      const message = `Could not pick it up: ${errorText(err)}`;
      if (brief?.handoff.id === h.id) editBrief(h, () => ({ busy: false, error: message }));
      else openBrief(h, message);
    }
  }

  /** Marks a brief closed on disk and closes the dialog. */
  async function dismissBrief(h: Handoff) {
    if (!store) return;
    editBrief(h, () => ({ busy: true, error: null }));
    try {
      await store.closeHandoff(h.id);
      if (brief?.handoff.id === h.id) brief = null;
    } catch (err) {
      editBrief(h, () => ({ busy: false, error: `Could not dismiss the brief: ${errorText(err)}` }));
    }
  }

  /** Updates a brief's priority on disk. */
  async function setBriefPriority(h: Handoff, priority: HandoffPriority | null) {
    if (!store) return;
    editBrief(h, () => ({ busy: true, error: null }));
    try {
      await store.setHandoffPriority(h.id, priority);
      editBrief(h, () => ({ busy: false }));
    } catch (err) {
      editBrief(h, () => ({ busy: false, error: `Could not update priority: ${errorText(err)}` }));
    }
  }

  async function addFolder() {
    actionError = null;
    try {
      await store?.addFolder();
    } catch (err) {
      actionError = `Could not add a folder: ${errorText(err)}`;
    }
  }

  /** Whether what was asked about still runs where it did. */
  const stillRuns = $derived.by(() => {
    const asked = confirmEnd?.pty;
    const now = store?.ptys.find((p) => p.ptyId === asked?.ptyId);
    return !!now?.alive && now.sessionId === asked?.sessionId;
  });
  // The question stays until it is answered, so that no key meant for it goes to a terminal.
  $effect(() => {
    if (confirmEnd && !stillRuns) void tick().then(() => keepButton?.focus());
  });

  async function endConfirmed() {
    const tab = stillRuns ? confirmEnd : null;
    confirmEnd = null;
    if (!tab?.pty || !store) return;
    actionError = null;
    try {
      await store.endSession(tab.pty.ptyId);
    } catch (err) {
      actionError = `Could not end “${tab.title}”: ${errorText(err)}. It is still running.`;
    }
  }

  // What to open when no tab is.
  const EMPTY_WAITING = 6;
  const EMPTY_RECENT = 4;
  const nothingOpen = $derived(store?.selectedTab === null);
  const lately = $derived.by(() => {
    if (!store || !nothingOpen) return [];
    const { listedIds } = store;
    const found: SessionSummary[] = [];
    for (const s of store.sessions) {
      if (listedIds.has(s.id)) continue;
      const at = found.findIndex((f) => f.lastActivityMs < s.lastActivityMs);
      if (at >= 0) found.splice(at, 0, s);
      else if (found.length < EMPTY_RECENT) found.push(s);
      found.length = Math.min(found.length, EMPTY_RECENT);
    }
    return found;
  });
</script>

<svelte:window onkeydowncapture={(event) => void workbench.key(event, active)} />

<div class="sessions" data-testid="sessions-view" data-active={active} bind:this={root}>
  {#if store}
    {#if store.explorerOpen}
      <div class="sidebar-col" style:width={`${store.sidebarWidth}px`} bind:this={sidebarCol}>
        <Sidebar
          {store}
          onnew={(folder) => (workbench.newSession = { folder })}
          onaddfolder={addFolder}
          onend={askToEnd}
          onresume={resume}
          onhandoff={(h) => openBrief(h)}
          onpickup={(h) => void pickUp(h)}
          onactionerror={(message) => (actionError = message)}
        />
      </div>
      <div class="resizer">
        <Divider
          label="Resize the session list"
          upright
          value={sidebarFit.width}
          min={sidebarFit.min}
          max={sidebarFit.max}
          step={10}
          valueAt={(px) => px - root.getBoundingClientRect().left}
          placeOf={(width) => root.getBoundingClientRect().left + width}
          onset={(width) => void setSide('sidebar', width)}
          onreset={() => void setSide('sidebar', SIDEBAR_DEFAULT)}
        />
      </div>
    {/if}

    <section class="main" aria-label="Open sessions" bind:this={mainCol}>
      <div class="ui-sr" aria-live="polite" data-testid="guard-said">
        {#if held}
          Keys are held in “{held.title}”, so that this jump cannot answer anything. Pause, then press Enter to type there.
          {#if dropping}What you typed was dropped.{/if}
        {:else}{released}{/if}
      </div>
      <div class="stage" bind:this={stage}>
        {#if actionError}
          <!-- Over the terminals, whose size it does not change. -->
          <p class="problem" role="alert">
            <span class="grow">{actionError}</span>
            <button type="button" class="ui-btn ghost small" onclick={() => (actionError = null)}>Dismiss</button>
          </p>
        {/if}
        {#each groups as group (group.id)}
          <GroupFrame {store} {group} onend={askToEnd} onresume={resume} />
        {/each}

        {#each store.ptys as pty (pty.ptyId)}
          {@const summary = pty.sessionId ? store.byId.get(pty.sessionId) : undefined}
          {@const group = byPty.get(pty.ptyId)}
          {@const under = !!group?.selected && store.shownView(group.selected.key) === 'conversation'}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="slot"
            class:away={!group}
            class:covered={under}
            inert={covered || under}
            style={slotStyle(group)}
            role={group && !under ? 'tabpanel' : undefined}
            aria-label={group?.selected?.title}
            onpointerdowncapture={(e) => onslotpointer(e, group)}
            onfocusin={(e) => onslotfocus(e, group)}
          >
            <TerminalPane
              {store}
              {pty}
              factory={terminalFactory}
              visible={active && !covered && !!group}
              covered={under}
              focused={group?.focused ?? false}
              {blocked}
              error={pty.sessionId ? (store.tabErrors[`s:${pty.sessionId}`] ?? null) : null}
              onresume={summary && store.resumeProfile(summary) ? () => void store?.resume(summary.id) : undefined}
              onclose={(by) => store?.closeTab(pty.sessionId ? `s:${pty.sessionId}` : `t:${pty.ptyId}`, by)}
            />
          </div>
        {/each}

        {#each transcripts as t (t.key)}
          {@const pty = store.viewOf(t.key)?.pty ?? null}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="slot"
            class:away={!t.group}
            inert={covered}
            style={slotStyle(t.group)}
            role={t.group ? 'tabpanel' : undefined}
            aria-label={t.group?.selected?.title}
            data-conversation={t.key}
            data-shown={!!t.group}
            onpointerdowncapture={(e) => {
              noteUse(t.group);
              onslotpointer(e, t.group);
            }}
            onkeydowncapture={() => noteUse(t.group)}
            onfocusin={(e) => {
              noteUse(t.group);
              onslotfocus(e, t.group);
            }}
          >
            {#if store.showsChat(t.key)}
              {@const sessionId = t.key.slice(2)}
              <ChatView
                {store}
                summary={t.summary}
                key={t.key}
                channel={store.chatFor(sessionId)}
                error={store.tabErrors[t.key] ?? null}
                place={placeOf(t.summary.id)}
                startMode={store.prefs.startMode}
                onsend={(text) => store!.sendFromChat(sessionId, text)}
                bind:text={() => drafts.get(t.key) ?? '', (text) => drafts.set(t.key, text)}
              />
            {:else}
              <Conversation
                {store}
                summary={t.summary}
                key={t.key}
                {pty}
                error={store.tabErrors[t.key] ?? null}
                place={placeOf(t.summary.id)}
                onterminal={pty ? (by) => showView(t.key, 'terminal', by) : undefined}
              />
            {/if}
          </div>
        {/each}

        {#each groups as group (group.id)}
          {@const tab = group.selected}
          {#if !tab}
            {@const all = store.sections.waiting.length}
            {@const waiting = store.sections.waiting.slice(0, EMPTY_WAITING)}
            <div class="slot empty" inert={covered} data-testid="sessions-empty">
              <div class="ui-empty">
                <h2>No session open</h2>
                <p>
                  Every coding-agent session on this machine is listed on the left, those waiting on you first. Open one
                  to read it or resume it here, or start a new one. Closing a tab never ends a session.
                </p>
                <div class="row">
                  <button type="button" class="ui-btn primary" onclick={() => (workbench.newSession = {})}>New session</button>
                  <button type="button" class="ui-btn" title={store.prefs.chord('switcher')} onclick={() => openSwitcher('')}>
                    Go to a session
                  </button>
                  <button type="button" class="ui-btn" onclick={addFolder}>Add folder</button>
                </div>
                {#if waiting.length > 0}
                  <h3>Waiting on you <span class="ui-num">{all.toLocaleString()}</span></h3>
                  <ul>
                    {#each waiting as s (s.id)}
                      <li>
                        <button type="button" class="ui-row" onclick={(e) => store?.openSession(s.id, { preview: true, pointer: byPointer(e) })}>
                          <SwitcherPlace {store} tab={sessionTab(s.id)} />
                        </button>
                      </li>
                    {/each}
                  </ul>
                  {#if all > waiting.length}
                    <button type="button" class="ui-btn ghost small more" onclick={() => openSwitcher('')}>
                      Show all {all.toLocaleString()}
                    </button>
                  {/if}
                {/if}
                {#if lately.length > 0}
                  <h3>Recent</h3>
                  <ul>
                    {#each lately as s (s.id)}
                      <li>
                        <button type="button" class="ui-row" onclick={(e) => store?.openSession(s.id, { preview: true, pointer: byPointer(e) })}>
                          <SwitcherPlace {store} tab={sessionTab(s.id)} />
                        </button>
                      </li>
                    {/each}
                  </ul>
                {/if}
              </div>
            </div>
          {:else if tab.kind === 'session' && !tab.summary && store.shownView(tab.key) === 'conversation' && !store.showsChat(tab.key)}
            <p class="slot loading ui-subtle" style={slotStyle(group)}>Reading sessions…</p>
          {/if}
        {/each}

        <History {store} />
      </div>
    </section>

    {#if store.changes}
      {#key store.changes}
        <ChangesView
          {store}
          target={store.changes}
          docked={changesDocked}
          ondock={(d) => (changesDocked = d)}
          onquote={quoteTargetKey ? quoteToComposer : undefined}
          onclose={() => {
            changesDocked = false;
            store?.closeChanges();
          }}
        />
      {/key}
    {/if}

    {#if graphLayout.open}
      <div class="resizer">
        <Divider
          label="Resize the work graph"
          upright
          reversed
          value={graphFit.width}
          min={graphFit.min}
          max={graphFit.max}
          step={10}
          valueAt={(px) => root.getBoundingClientRect().right - px}
          placeOf={(width) => root.getBoundingClientRect().right - width}
          onset={(width) => void setSide('graph', width)}
          onreset={() => void setSide('graph', GRAPH_DEFAULT)}
        />
      </div>
    {/if}
    <div class="graph-col" class:open={graphLayout.open} bind:this={graphCol} style:width={graphLayout.open ? `${graphLayout.width}px` : undefined}>
      <GraphPane view={graphView} open={graphLayout.open} ontoggle={(open) => graphLayout.setOpen(open)} onopen={openNodeSession} canOpen={canOpenNodeSession} external={(id) => graphExternal.get(id)} workers={workerLanes} />
    </div>

    {#if store.cycling}
      <CycleList {store} />
    {/if}

    {#if workbench.switcher}
      <Switcher {store} query={workbench.switcher.query} terminal={switcherFrom} onclose={() => (workbench.switcher = null)} />
    {/if}

    {#if workbench.newSession}
      <NewSessionDialog
        {store}
        folder={workbench.newSession.folder}
        profileSource={workbench.newSession.profileSource}
        onclose={() => (workbench.newSession = null)}
        onlatefailure={(message) => (actionError = message)}
      />
    {/if}

    {#if workbench.spinoff}
      <SpinoffDialog
        {store}
        folder={workbench.spinoff.folder}
        goal={workbench.spinoff.goal}
        parentSession={workbench.spinoff.parentSession}
        profileId={workbench.spinoff.profileId}
        onclose={() => (workbench.spinoff = null)}
      />
    {/if}

    {#if brief}
      {@const open = brief}
      <HandoffDialog
        {store}
        handoff={store.resumable.find((h) => h.id === open.handoff.id) ?? open.handoff}
        text={open.text}
        error={open.error}
        busy={open.busy}
        onpickup={(profileId) => void pickUp(open.handoff, profileId)}
        onpriority={(p) => void setBriefPriority(open.handoff, p)}
        ondismiss={() => void dismissBrief(open.handoff)}
        onclose={() => (brief = null)}
      />
    {/if}

    {#if confirmEnd}
      {@const what = confirmEnd.kind === 'session' ? 'session' : 'terminal'}
      <Modal title={stillRuns ? `End this ${what}?` : 'Nothing to end'} onclose={() => (confirmEnd = null)}>
        <p class="confirm" aria-live="polite">
          {#if stillRuns}
            “<bdi>{confirmEnd.title}</bdi>” is running in this window. Ending it stops the process now, and anything it is
            in the middle of is cut off.
            {#if confirmEnd.kind === 'session'}The transcript is kept, so you can resume the session later.{/if}
          {:else}
            “<bdi>{confirmEnd.title}</bdi>” has ended, or its terminal has gone on with another session.
          {/if}
        </p>
        <div class="row end">
          <button type="button" class="ui-btn ghost" data-autofocus bind:this={keepButton} onclick={() => (confirmEnd = null)}>
            {stillRuns ? 'Keep running' : 'Close'}
          </button>
          {#if stillRuns}
            <button type="button" class="ui-btn danger" onclick={endConfirmed}>End {what}</button>
          {/if}
        </div>
      </Modal>
    {/if}

    {#if store.switchPrompt}
      {@const prompt = store.switchPrompt}
      {#key prompt}
        <Modal title="Stop the turn to switch?" onclose={() => prompt.answer(false)}>
          <p class="confirm">“<bdi>{prompt.title}</bdi>” is working. Switching stops the current turn.</p>
          <div class="row end">
            <button type="button" class="ui-btn ghost" data-autofocus onclick={() => prompt.answer(false)}>Cancel</button>
            <button type="button" class="ui-btn danger" onclick={() => prompt.answer(true)}>Switch</button>
          </div>
        </Modal>
      {/key}
    {:else if store.resumePrompt}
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
      <p>What runs in this window keeps running.</p>
      <button type="button" class="ui-btn" onclick={() => location.reload()}>Reload the window</button>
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
    background: var(--surface-1);
    overflow: clip; /* nothing scrolls it, focus included */
  }
  /* The side panes yield, in proportion to their widths, before the sheet is narrower than its floor. */
  .sidebar-col {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 60%;
  }
  .resizer {
    flex: none;
    width: calc(var(--sp-1) + 1px);
    margin: 0 -3px 0 -2px;
    z-index: calc(var(--z-head) + 1);
  }
  /* The sheet, on the ground that the explorer and the bars are on. */
  .main {
    flex: 1;
    min-width: var(--main-min-w);
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sheet);
    background: var(--surface-0);
    box-shadow: var(--sheet-shadow);
    overflow: clip; /* nothing scrolls it, focus included */
  }
  /* The graph pane, on the ground beside the sheet: open at its width, else a strip. Its divider
     (sides.ts) bounds it, and the sheet's floor: no other limit here, or it would stop short of the divider's. */
  .graph-col {
    flex: none;
    width: var(--graph-strip-w);
    min-width: 0;
  }
  .graph-col.open {
    flex: 0 1 auto;
  }
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  /* What is over a terminal stays under what opens from a group's head. */
  .slot {
    position: absolute;
    z-index: 0;
  }
  .slot.away {
    inset: 0;
    visibility: hidden;
  }
  .slot.covered {
    visibility: hidden;
  }
  .problem {
    position: absolute;
    left: var(--sp-3);
    right: var(--sp-3);
    bottom: var(--sp-3);
    z-index: var(--z-pop);
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin: 0;
    padding: var(--sp-1) var(--sp-2) var(--sp-1) var(--sp-3);
    border: 1px solid var(--st-error);
    border-radius: var(--radius-pop);
    background: var(--st-error-wash);
    box-shadow: var(--shadow-pop);
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .grow {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .empty {
    inset: var(--tab-h) 0 0 0;
    overflow: auto;
  }
  .empty .ui-empty {
    max-width: 720px;
    margin: 0 auto;
    padding-top: clamp(var(--sp-5), 8vh, 96px);
  }
  .empty p {
    max-width: 60ch;
  }
  .empty h3 {
    margin: var(--sp-2) 0 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg-muted);
  }
  .empty ul {
    align-self: stretch;
    margin: calc(-1 * var(--sp-2)) calc(-1 * var(--sp-3)) 0;
    padding: 0;
    list-style: none;
  }
  .empty .ui-row {
    font-size: var(--fs-sm);
    padding-right: var(--sp-3);
  }
  .empty h3 .ui-num {
    font-weight: 400;
  }
  .empty .more {
    align-self: flex-start;
    margin-top: calc(-1 * var(--sp-2));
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
