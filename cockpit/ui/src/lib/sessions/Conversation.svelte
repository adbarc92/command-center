<script lang="ts">
  import { Badge, Button } from '../ui';
  // A session's conversation: its turns, the last one's summary first of all, and its agents beside.
  //
  // Everything shown here is untrusted text. Prose goes through `markdownRenderer`, which parses off
  // the page's thread, escapes raw HTML and strips anything outside a short allowlist; everything
  // else is text nodes. A click on a link never navigates the app window.
  //
  // It opens at the summary, or at the end while the turn goes on, and stays there as more is
  // written. Once the operator has scrolled away, or is reading a summary, it does not move.
  import { onDestroy, tick, untrack, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import ArrowDownToLine from '@lucide/svelte/icons/arrow-down-to-line';
  import AgentsPanel from './AgentsPanel.svelte';
  import { mergeLiveParts, partialEntries } from './chat.svelte';
  import type { ChatStatus } from './chat-types';
  import { displayText } from './display';
  import { formatTokens, relativeTime } from './format';
  import { fileLinkText } from './file-links';
  import { fileOf, followLink } from './link-click';
  import { describeTarget } from './markdown-links';
  import StateGlyph from './StateGlyph.svelte';
  import { sessionTab, type ByPointer, type SessionsStore } from './store.svelte';
  import { agentState, boundEntries, isWhole, mergeEntries, numberOf, partsShown, reason, shownError, UNIT_PARTS, withTasks, type TalkView, type Unit } from './talk';
  import { newTranscriptPlace, type TranscriptPlace } from './transcript-place';
  import { agentsOf, GAP, groupTurns, groupTurnsWithTail, type ToolCall, type Turn } from './turns';
  import TurnView from './TurnView.svelte';
  import type { PtyInfo, SessionAgent, SessionSummary, TranscriptEntry } from './types';
  import ReplyBox from './ReplyBox.svelte';
  import WaitingCard from './WaitingCard.svelte';

  interface Props {
    store: SessionsStore;
    summary: SessionSummary;
    /** Its tab. */
    key?: string;
    /** The terminal it runs in here. Null for a past session, and one that runs elsewhere. */
    pty: PtyInfo | null;
    /** Why the last resume failed, if it did. */
    error?: string | null;
    /** Where to open, and where the place is recorded. See transcript-place.ts. */
    place?: TranscriptPlace;
    /** Goes to its terminal. */
    onterminal?: (by: ByPointer) => void;
    /** What a chat knows that the transcript does not yet. */
    extra?: {
      live: () => TranscriptEntry[];
      partials: Map<string, string>;
      tasks?: () => SessionAgent[];
      status?: () => ChatStatus;
      liveSinceMs?: () => number | null;
      onSettledRead?: (entries: readonly TranscriptEntry[]) => void;
    };
    /** Told what has been read of the transcript, each time it is, with a chat or without. */
    onread?: (entries: readonly TranscriptEntry[]) => void;
    /** What is written in, in place of the reply box. */
    composer?: Snippet;
  }
  let { store, summary, key = sessionTab(summary.id), pty, error = null, place, onterminal, extra, onread, composer }: Props = $props();

  const MAX_ENTRIES = 2000;
  const MORE_ENTRIES = 400;
  const REREAD_MS = 2000;
  const AGENTS_MS = 10_000;
  /** After so long it is looked whether there is anything before what is shown. */
  const LOOK_BACK_MS = 1000;
  /** What is left over the summary when it does not fit whole. */
  const OVER_LANDING = 16;
  const NEAR = 40;

  // Read once: it belongs to this session, whatever is selected by the time it is destroyed.
  // svelte-ignore state_referenced_locally
  let at = place ?? newTranscriptPlace();

  let root: HTMLDivElement;
  let scroller: HTMLDivElement;
  let talk: HTMLDivElement;

  let entries = $state.raw<readonly TranscriptEntry[] | null>(null);
  let agents = $state.raw<SessionAgent[]>([]);
  let loadError = $state<string | null>(null);
  let notice = $state<string | null>(null);
  const folds = new SvelteSet<string>(at.folds);
  /** How many parts of each open turn and fold are shown, and how many there were then. */
  let shown = $state.raw<Record<string, number>>({});
  let sizes: Record<string, number> = {};
  let lines = $state(UNIT_PARTS);

  // ── what there is ──────────────────────────────────────────────────────────
  const EMPTY_ENTRIES: readonly TranscriptEntry[] = [];
  const chatStatus = $derived(extra?.status?.() ?? null);
  const allAgents = $derived(withTasks(agents, extra?.tasks?.() ?? []));
  // Null without a chat, and then nothing here reads anything anew.
  const heard = $derived(extra ? { live: extra.live(), liveSinceMs: extra.liveSinceMs?.() ?? null } : null);
  const partials = $derived(extra ? partialEntries(extra.partials) : null);
  const merged = $derived.by(() => {
    const disk = entries ?? EMPTY_ENTRIES;
    return heard ? mergeLiveParts(disk, heard.live, { liveSinceMs: heard.liveSinceMs }) : { settled: disk, live: EMPTY_ENTRIES };
  });
  const grouped = $derived.by((): { turns: Turn[]; count: number; error: string | null } => {
    try {
      const { settled, live } = merged;
      const arriving = partials ?? EMPTY_ENTRIES;
      const turns =
        heard || arriving.length > 0
          ? groupTurnsWithTail(settled, live, arriving, allAgents, running)
          : groupTurns(settled, allAgents, running);
      return { turns, count: settled.length + live.length + arriving.length, error: null };
    } catch (err) {
      return { turns: [], count: entries?.length ?? 0, error: reason(err) };
    }
  });
  /** There is something to show, read or heard. */
  const has = $derived(entries !== null || grouped.count > 0);
  const turns = $derived(grouped.turns);
  const last = $derived(turns.at(-1) ?? null);
  const listed = $derived(turns.slice(-(lines + 1)));

  const standing = $derived(store.standing(summary.id));
  const isWorking = $derived(chatStatus === 'running' || standing.status === 'working');
  /** Only when the agent's own process says so. A chat has cards of its own. */
  const asks = $derived(!extra && standing.reported && standing.need === 'approval');
  const yours = $derived(standing.need === 'turn' && last?.ending === 'finished');
  const pending = $derived(last ? pendingOf(last) : []);

  function pendingOf(turn: Turn): ToolCall[] {
    const work = turn.items.filter((item) => item.kind === 'work').at(-1);
    return work?.calls.slice(-UNIT_PARTS).filter(({ result }) => result === null) ?? [];
  }

  /** What is said under the last turn. */
  const stateLine = $derived.by((): string | null => {
    // A chat knows: it works, or waits on its card, or its turn is over. It guesses at nothing.
    if (asks || (chatStatus !== null && chatStatus !== 'running')) return null;
    if (isWorking) return pending.length > 0 && pending.at(-1)!.target ? `Working: ${displayText(pending.at(-1)!.target!)}` : 'Working';
    if (!last || last.ending !== null) return null;
    if (standing.need === 'approval') return 'It may be waiting for your approval.';
    if (standing.reported) return 'The agent stopped without saying that it had finished.';
    if (standing.here && standing.status === 'waiting' && standing.reason.startsWith('No reply')) return 'No reply for a while.';
    return 'The last turn did not finish.';
  });

  // By itself: the rest of it changes every second.
  const running = $derived((chatStatus ?? 'idle') !== 'idle' || standing.here || (standing.elsewhere && standing.section !== null));
  const session = $derived({
    running,
    sinceMs: pty?.alive ? pty.startedAtMs : null,
    nowMs: store.now,
  });
  /** By the turn that started them. */
  const agentsByTurn = $derived.by(() => {
    if (!last || allAgents.length === 0) return { current: [], earlier: allAgents };
    const own = agentsOf(last, allAgents);
    const listedIds = new Set(own);
    // Of one whose call is not known, the time it was started tells.
    const since = last.said?.atMs ?? null;
    for (const agent of allAgents) {
      const unknown = !agent.toolUseId && !agent.parentId;
      if (unknown && since !== null && (numberOf(agent.startedMs) ?? -Infinity) >= since && !listedIds.has(agent)) {
        own.push(agent);
        listedIds.add(agent);
      }
    }
    const before = turns.slice(0, -1).flatMap(({ items }) => items.filter((item) => item.kind === 'work'));
    const earlier = agentsOf({ ...last, items: before }, allAgents).filter((agent) => !listedIds.has(agent));
    const known = new Set([...listedIds, ...earlier]);
    const rest = allAgents.filter((agent) => !known.has(agent));
    rest.sort((a, b) => (numberOf(b.startedMs) ?? 0) - (numberOf(a.startedMs) ?? 0));
    return { current: own, earlier: [...earlier, ...rest] };
  });
  const goingIds = $derived(allAgents.map((agent) => agentState(agent, session)).map(({ going }, i) => (going ? i : -1)).filter((i) => i >= 0).join(' '));
  /** Those of earlier turns that still work are with those of this one. */
  const agentsHere = $derived.by(() => {
    const going = new Set(goingIds === '' ? [] : goingIds.split(' ').map((i) => allAgents[Number(i)]));
    const { current, earlier } = agentsByTurn;
    if (!earlier.some((agent) => going.has(agent))) return { current, earlier };
    return { current: [...current, ...earlier.filter((agent) => going.has(agent))], earlier: earlier.filter((agent) => !going.has(agent)) };
  });
  const agentsGoing = $derived(agentsHere.current.map((agent) => agentState(agent, session)).filter(({ going }) => going));
  /** Some agent may still work, whatever the session's own does. */
  const agentsMayGo = $derived(
    session.running &&
      agents.some((agent) => agent.finished !== true && (session.sinceMs === null || (numberOf(agent.lastMs) ?? Infinity) >= session.sinceMs)),
  );

  // ── reading ────────────────────────────────────────────────────────────────
  // One read of each kind at a time. The transcript at most every two seconds, unless the operator
  // asks; the agents after it, and now and then while the session works. They can take seconds, so
  // the transcript does not wait for them, and while it or any of them works they are read for a
  // tenth of the time at most.
  const want = { entries: false, agents: false, now: false, back: false };
  let busy = false;
  let gone = false;
  let reading = $state(false);
  /** A read is being put on screen, and then scrolled to its place. */
  let showing: Promise<void> | null = null;
  let readingAgents = false;
  let readAt = -Infinity;
  let agentsDue = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** How many entries the next read is to have. Null: the last turn's. */
  let count: number | null = at.asked;
  /** What there is before what is shown: nothing, what can be asked for, or what a limit keeps out. */
  let rest = $state<'none' | 'unknown' | 'limited'>('unknown');
  let lookedBack = false;
  let lookBack: ReturnType<typeof setTimeout> | null = null;
  /** Put what comes in above what is there. */
  let above = false;
  let asking = $state(false);

  // A string, so it is read again when the file changes and not on every re-render.
  const identity = $derived(`${summary.storeKey}\n${summary.id}`);
  const loadKey = $derived(`${identity}\n${summary.fileMtimeMs}`);
  // svelte-ignore state_referenced_locally
  let shownOf = identity;
  $effect(() => {
    const now = identity;
    untrack(() => {
      if (now !== shownOf) startOver(now);
    });
  });
  $effect(() => {
    void loadKey;
    untrack(() => {
      want.entries = true;
      void pump();
    });
  });
  $effect(() => {
    if (!isWorking && !agentsMayGo) {
      // What was put off while it worked.
      void untrack(pump);
      return;
    }
    const handle = setInterval(() => {
      if (!isVisible()) return;
      want.agents = true;
      void pump();
    }, AGENTS_MS);
    return () => clearInterval(handle);
  });
  onDestroy(() => {
    gone = true;
    if (timer) clearTimeout(timer);
    if (lookBack) clearTimeout(lookBack);
    if (streamFrame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamFrame);
      streamFrame = null;
    }
  });

  async function pump() {
    if (busy || gone) return;
    busy = true;
    try {
      while (!gone && (want.entries || want.agents || want.back)) {
        if (timer) clearTimeout(timer);
        const now = performance.now();
        const wait = !want.entries ? Infinity : want.now ? 0 : Math.min(REREAD_MS, readAt + REREAD_MS - now);
        const agentsWait = !want.agents || readingAgents ? Infinity : isWorking || agentsMayGo ? agentsDue - now : 0;
        if (wait > 0 && want.back) {
          want.back = false;
          await readBack();
          continue;
        }
        if (wait > 0 && agentsWait > 0) {
          const next = Math.min(wait, agentsWait);
          if (next < Infinity) timer = setTimeout(() => void pump(), next);
          break;
        }
        if (wait <= 0) {
          want.entries = want.now = false;
          want.agents = true;
          readAt = performance.now();
          await readEntries();
        } else {
          want.agents = false;
          void readAgents();
        }
      }
    } catch (err) {
      console.error('A conversation could not be shown', err);
    } finally {
      busy = false;
    }
  }

  /** Another session is shown in this place now. */
  function startOver(now: string) {
    shownOf = now;
    at = newTranscriptPlace();
    entries = null;
    agents = [];
    loadError = notice = null;
    folds.clear();
    autoOpen.clear();
    shown = {};
    sizes = {};
    lines = UNIT_PARTS;
    count = null;
    // Its first read does not wait on the last one's.
    readAt = -Infinity;
    rest = 'unknown';
    lookedBack = above = asking = false;
    want.back = want.agents = false;
    following = true;
    below = false;
  }

  async function ask(number: number | null): Promise<TranscriptEntry[]> {
    // A session started here that no scan has returned: it has no file yet, so nothing to read.
    if (!summary.storeKey) return [];
    const src = summary.source && summary.source !== 'claude-code' ? summary.source : undefined;
    const list: unknown = await (src
      ? store.api.sessionTranscript(summary.storeKey, summary.id, number ?? undefined, src)
      : number === null
        ? store.api.sessionTranscript(summary.storeKey, summary.id)
        : store.api.sessionTranscript(summary.storeKey, summary.id, number));
    if (!Array.isArray(list)) throw new Error('The answer was not a list of entries.');
    return list;
  }

  async function readEntries() {
    const read = identity;
    const asked = count;
    reading = true;
    let list: TranscriptEntry[] = [];
    let all: readonly TranscriptEntry[] | null = null;
    let number = asked;
    let given: TranscriptEntry[] = [];
    let failure: string | null = null;
    try {
      given = list = await ask(asked);
      all = mergeEntries(entries ?? [], list);
      // Something was written between the two reads: enough is read for them to meet.
      for (const more of [list.length + MORE_ENTRIES, MAX_ENTRIES]) {
        if (all || gone || read !== identity || (number !== null && more <= number) || more > MAX_ENTRIES) continue;
        number = more;
        try {
          list = await ask(more);
        } catch {
          break; // What there is, is shown, with the gap.
        }
        all = mergeEntries(entries ?? [], list);
        // All there is, and nothing of what was shown is in it.
        if (!all && isWhole(list, more, summary.fileSizeBytes)) all = list;
      }
    } catch (err) {
      failure = reason(err);
    }
    reading = asking = false;
    if (gone || read !== identity) return;
    loadError = failure;
    if (failure !== null) return;
    count = null;
    const first = entries === null;
    if (!all) {
      // They do not meet. What is shown stays, and what is between is said to be missing.
      list = given;
      number = asked;
    }
    const before = all ?? [...(entries ?? []), GAP, ...list];
    const kept = boundEntries(before, list.length);
    // What was read tells what is before it only if it is what is shown first.
    if (number !== null && kept[0] === list[0]) {
      const room = list.length >= number && number < MAX_ENTRIES;
      rest = isWhole(list, number, summary.fileSizeBytes) ? 'none' : room ? 'unknown' : 'limited';
    } else if (number !== null && asked === number && rest !== 'none') rest = 'limited';
    if (kept.length < before.length) rest = 'limited';
    showing = show(kept);
    try {
      await showing;
    } finally {
      showing = null;
    }
    if (gone || read !== identity) return;
    if (turns.length > 1) at.asked = Math.max(at.asked ?? 0, Math.min(MAX_ENTRIES, kept.length));
    if (first && asked !== null && asked < MAX_ENTRIES && turns.length === 1 && turns[0].startCut && rest === 'unknown') {
      // A turn that has grown past what was asked for: its start is worth the rest.
      count = MAX_ENTRIES;
      want.entries = true;
    } else if (first && asked === null) {
      if (lookBack) clearTimeout(lookBack);
      lookBack = setTimeout(wantBack, LOOK_BACK_MS);
    }
  }

  /** The first read ends where the last turn begins. Whether the session does too is to be known. */
  function wantBack() {
    if (gone || lookedBack || !canAsk) return;
    if (!isVisible()) {
      // Out of sight, in the tray or minimised, it looks once it can be seen.
      lookBack = setTimeout(wantBack, LOOK_BACK_MS);
      return;
    }
    lookedBack = true;
    want.back = true;
    void pump();
  }

  async function readBack() {
    const read = identity;
    const number = (entries?.length ?? 0) + 20;
    if (number >= MAX_ENTRIES) return;
    try {
      const list = await ask(number);
      if (gone || read !== identity || rest !== 'unknown') return;
      if (isWhole(list, number, summary.fileSizeBytes) && mergeEntries(entries ?? [], list)?.length === list.length) {
        const begin = (entries ?? []).find((entry) => entry !== GAP);
        if (list[0]?.uuid === begin?.uuid) rest = 'none';
      }
    } catch {
      // It stays unknown.
    }
  }

  async function readAgents() {
    readingAgents = true;
    const started = performance.now();
    const read = identity;
    try {
      const src = summary.source && summary.source !== 'claude-code' ? summary.source : undefined;
      const list: unknown = summary.storeKey
        ? src
          ? await store.api.sessionAgents(summary.storeKey, summary.id, src)
          : await store.api.sessionAgents(summary.storeKey, summary.id)
        : [];
      // What is being put on screen is put in its place first.
      await showing;
      if (gone || !Array.isArray(list) || read !== identity) return;
      const from = entries !== null && following ? spotNow() : null;
      const found = list.filter((a): a is SessionAgent => typeof a === 'object' && a !== null && typeof a.id === 'string' && a.id !== '');
      if (found.length === agents.length && found.every((agent, i) => isSame(agent, agents[i]))) return;
      agents = found;
      await tick();
      if (from === 'landing' && !gone) land();
    } catch {
      // The rest works without them, and with those that were read before.
    } finally {
      readingAgents = false;
      const ended = performance.now();
      agentsDue = ended + Math.max(AGENTS_MS, 10 * (ended - started));
      void pump();
    }
  }

  function isSame(a: SessionAgent, b: SessionAgent): boolean {
    const keys = Object.keys(a) as (keyof SessionAgent)[];
    return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
  }

  function retry() {
    if (reading || want.now) return;
    want.entries = want.now = true;
    void pump();
  }

  // ── earlier turns ──────────────────────────────────────────────────────────
  const hiddenLines = $derived(Math.max(0, turns.length - 1 - lines));
  /** The session's first entry is here. */
  const begins = $derived.by(() => {
    const first = numberOf(entries?.[0]?.timestampMs);
    return first !== null && summary.startedAtMs !== null && first <= summary.startedAtMs + 2000 && !turns[0]?.startCut;
  });
  const canAsk = $derived(entries !== null && entries.length > 0 && entries.length < MAX_ENTRIES && !begins && rest === 'unknown');

  function showEarlier() {
    if (hiddenLines > 0) {
      lines += UNIT_PARTS;
      void tick().then(notePlace);
      return;
    }
    if (reading || want.now || !entries) return;
    count = at.asked = Math.min(MAX_ENTRIES, Math.max(MORE_ENTRIES, entries.length + MORE_ENTRIES));
    above = true;
    asking = true;
    want.entries = want.now = true;
    void pump();
  }

  // ── how much is shown ──────────────────────────────────────────────────────
  /** What is open, the newest first. */
  function units(): Unit[] {
    const list: Unit[] = [];
    for (const turn of [...listed].reverse()) {
      const key = `t:${turn.key}`;
      if (turn !== last && !folds.has(key)) continue;
      list.push({ key, size: turn.items.length });
      for (const item of [...turn.items].reverse()) {
        if (item.kind === 'work' && folds.has(`f:${item.key}`)) list.push({ key: `f:${item.key}`, size: item.calls.length });
      }
    }
    return list;
  }

  /** Turns that were left open because they were the last one. */
  const autoOpen = new Set<string>();

  /** The parts of each open turn and fold that are on screen: the first of them and the last one. */
  function partsHeld(): Map<string, { first: string; last: string }> {
    const held = new Map<string, { first: string; last: string }>();
    for (const { key, parts } of unitParts()) {
      const count = view.shown(key, parts.length);
      if (count > 0) held.set(key, { first: parts[parts.length - count], last: parts[parts.length - 1] });
    }
    return held;
  }

  /** What is open, the newest first, and its parts by name. */
  function unitParts(): { key: string; parts: string[] }[] {
    const list: { key: string; parts: string[] }[] = [];
    for (const turn of [...listed].reverse()) {
      const key = `t:${turn.key}`;
      if (turn !== last && !folds.has(key)) continue;
      list.push({ key, parts: turn.items.map((item) => item.key) });
      for (const item of [...turn.items].reverse()) {
        if (item.kind !== 'work' || !folds.has(`f:${item.key}`)) continue;
        list.push({ key: `f:${item.key}`, parts: item.calls.map((call, i) => call.id ?? `#${i}`) });
      }
    }
    return list;
  }

  /** Those stay on screen, though parts before them have dropped out, and with them the names of their folds. */
  function holdParts(held: Map<string, { first: string; last: string }>) {
    const names = new Set(turns.flatMap(({ items }) => items.map(({ key }) => `f:${key}`)));
    for (const [key, { last: call }] of held) {
      if (!key.startsWith('f:') || names.has(key)) continue;
      const item = turns.flatMap(({ items }) => items).find((one) => one.kind === 'work' && one.calls.some(({ id }) => id === call));
      if (!item) continue;
      const now = `f:${item.key}`;
      folds.delete(key);
      at.folds.delete(key);
      open(now);
      held.set(now, held.get(key)!);
      if (key in at.shown) at.shown[now] = at.shown[key];
      delete at.shown[key];
    }
    shown = { ...shown };
    for (const { key, parts } of unitParts()) {
      const before = held.get(key);
      const from = before ? parts.indexOf(before.first) : -1;
      const to = before ? parts.lastIndexOf(before.last) : -1;
      // One that has grown at its end has its last part elsewhere, or is another one now.
      if (to < 0) continue;
      shown[key] = to - Math.max(from, 0) + 1;
      sizes[key] = to + 1;
    }
  }

  async function show(list: readonly TranscriptEntry[]) {
    const first = entries === null;
    const before = last;
    const from = first ? 'landing' : following ? spotNow() : null;
    const places = placesInView();
    const stay = above;
    above = false;

    const held = partsHeld();
    entries = list;
    extra?.onSettledRead?.(list);
    onread?.(list);
    holdParts(held);
    // The last turn stays open when another one begins under it, and those before it while something is read.
    if (before && last?.key !== before.key && turns.some(({ key }) => key === before.key)) {
      if (from !== null) {
        for (const key of autoOpen) folds.delete(key);
        autoOpen.clear();
      }
      const key = `t:${before.key}`;
      if (!folds.has(key)) autoOpen.add(key);
      folds.add(key);
    }
    fitParts();
    await tick();
    if (gone || !scroller) return;
    if (broken.size > 0) {
      const there = new Set(Array.from(scroller.querySelectorAll<HTMLElement>('[data-anchor]'), (el) => el.dataset.anchor));
      const resets = [...broken];
      broken.clear();
      for (const [key, reset] of resets) if (there.has(key)) reset();
      await tick();
      if (gone || !scroller) return;
    }
    if (hovered && !scroller.contains(hovered.link)) hovered = null;
    if (focused && !scroller.contains(focused.link)) focused = null;

    // Nobody who reads a summary is moved on from it because the agent goes on by itself.
    const sameTurn = last?.key === before?.key;
    const sameSummary = last?.summary?.key === before?.summary?.key;
    const wentOn = !!before?.summary && sameTurn && !sameSummary;
    const follow = from === 'landing' || (from === 'end' && !(sameTurn && sameSummary));
    if (first && !at.atEnd) goBack();
    else if (first || (follow && !stay && !(wentOn && isRead()))) land();
    else if (!stay) {
      const now = new Map(Array.from(scroller.querySelectorAll<HTMLElement>('[data-anchor]'), (el) => [el.dataset.anchor, el]));
      const kept = places.find(({ key }) => now.has(key));
      if (kept) scroller.scrollTop += now.get(kept.key)!.getBoundingClientRect().top - kept.top;
    }
    notePlace();
  }

  /** How many parts of each open turn and fold to show, now that they may have grown. */
  function fitParts() {
    const all = units();
    const next = partsShown(all, shown, sizes, at.shown);
    const same =
      Object.keys(next).length === Object.keys(shown).length &&
      Object.keys(next).every((k) => next[k] === shown[k]);
    if (!same) shown = next;
    sizes = Object.fromEntries(all.map(({ key, size }) => [key, size]));
  }

  function open(key: string) {
    folds.add(key);
    at.folds.add(key);
  }

  const view: TalkView = {
    open: (key) => folds.has(key),
    toggle(key) {
      if (folds.has(key)) {
        folds.delete(key);
        autoOpen.delete(key);
        at.folds.delete(key);
      } else open(key);
      void tick().then(notePlace);
    },
    shown: (key, size) => Math.min(size, shown[key] ?? UNIT_PARTS),
    more(key, size) {
      at.shown[key] = view.shown(key, size) + UNIT_PARTS;
      shown = { ...shown, [key]: at.shown[key] };
      sizes[key] ??= size;
      void tick().then(notePlace);
    },
    agent: (id) => (allAgents.some((agent) => agent.id === id) ? () => void showAgent(id) : null),
    get asking() {
      return asks;
    },
    get working() {
      return isWorking;
    },
    get nowMs() {
      return store.now;
    },
    failed(key, err, reset) {
      console.error('A part of a conversation could not be shown', err);
      broken.set(key, reset);
    },
    whenNear,
    keepPlace,
  };

  async function showAgent(id: string) {
    open('agents');
    open(`a:${id}`);
    if (agentsHere.earlier.some((agent) => agent.id === id)) open('agents-earlier');
    await tick();
    const row = Array.from(scroller.querySelectorAll<HTMLElement>('[data-agent-id]')).find((el) => el.dataset.agentId === id);
    row?.scrollIntoView?.({ block: 'nearest' });
    row?.querySelector<HTMLElement>('.top')?.focus({ preventScroll: true });
  }

  // Parts that failed to render and are showing why; each is tried again when the file is re-read.
  const broken = new Map<string, () => void>();

  // ── where it is scrolled to ────────────────────────────────────────────────
  /** What is new is gone to, when the view is where it opens. So until the operator says otherwise. */
  // svelte-ignore state_referenced_locally
  let following = $state(at.atEnd);
  /** Something new is further down than what is in view. */
  let below = $state(false);

  /** The end of the conversation, and the line for its agents where that is under it. */
  function endTop(): number {
    const under = scroller.querySelector('.side .under')?.getBoundingClientRect();
    const bottom = under && under.height > 0 ? under.bottom + OVER_LANDING : talk.getBoundingClientRect().bottom;
    return Math.max(0, bottom - scroller.getBoundingClientRect().top + scroller.scrollTop - scroller.clientHeight);
  }

  /** The card that a turn ends with, or that says what the agent waits for. */
  const card = () => Array.from(talk.querySelectorAll('[data-landing]')).at(-1);

  /** The top of the card in sight, and as much before it as fits. The end, without one. */
  function landing(): number {
    const el = card();
    if (!el) return endTop();
    const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - OVER_LANDING;
    return Math.max(0, Math.min(endTop(), top));
  }

  /** Where it opens, or at the end of a summary that is longer than what is in view, or neither. */
  type Spot = 'landing' | 'end' | null;
  let spot: Spot = 'landing';
  function spotNow(): Spot {
    const top = scroller.scrollTop;
    if (Math.abs(top - landing()) < NEAR) return 'landing';
    return Math.abs(top - endTop()) < NEAR ? 'end' : null;
  }

  function land() {
    scroller.scrollTop = landing();
    notePlace();
  }

  function goBack() {
    const { scrollTop, anchor } = at;
    scroller.scrollTop = scrollTop;
    const el = anchor && anchors().find(({ dataset }) => dataset.anchor === anchor.key);
    if (anchor && el) scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
  }

  function anchors(): HTMLElement[] {
    return Array.from(scroller.querySelectorAll<HTMLElement>('[data-anchor]'));
  }

  /** Where each part that is in view, or below it, is now. */
  function placesInView(): { key: string; top: number }[] {
    if (!scroller) return [];
    const edge = scroller.getBoundingClientRect().top;
    const places: { key: string; top: number }[] = [];
    for (const el of anchors()) {
      const { top, bottom } = el.getBoundingClientRect();
      if (bottom > edge) places.push({ key: el.dataset.anchor!, top });
    }
    return places;
  }

  function notePlace() {
    if (gone || !scroller || !entries) return;
    spot = spotNow();
    at.atEnd = spot !== null;
    at.scrollTop = scroller.scrollTop;
    at.anchor = null;
    below = !at.atEnd && landing() - scroller.scrollTop > NEAR;
    const edge = scroller.getBoundingClientRect().top;
    const cardTop = card()?.getBoundingClientRect().top ?? Infinity;
    // Not over a card that is already being looked at.
    if (cardTop - edge < scroller.clientHeight / 2) below = false;
    for (const el of anchors()) {
      const { top, bottom } = el.getBoundingClientRect();
      if (bottom <= edge) continue;
      at.anchor = { key: el.dataset.anchor!, top: top - edge };
      break;
    }
  }

  function onscroll() {
    scrolled = true;
    notePlace();
    following = at.atEnd;
  }

  function follow() {
    following = !following;
    if (following) land();
  }

  function goBelow() {
    following = true;
    land();
    scroller.focus({ preventScroll: true });
  }

  /** Markdown changes height when it is rendered. What is being read stays where it is. */
  function keepPlace(el: Element, change: () => void) {
    const from = spotNow();
    const before = el.getBoundingClientRect();
    const isAbove = before.top < scroller.getBoundingClientRect().top;
    change();
    if (from === 'landing') scroller.scrollTop = landing();
    else if (from === 'end') scroller.scrollTop = endTop();
    else if (isAbove) scroller.scrollTop += el.getBoundingClientRect().height - before.height;
  }

  // When the room changes, what was in front of the operator still is.
  $effect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!entries || scroller.clientHeight === 0) return;
      if (spot === 'landing') land();
      else if (spot === 'end') scroller.scrollTop = endTop();
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  });

  // What is said under the last turn comes and goes without a read.
  $effect(() => {
    void asks;
    void stateLine;
    untrack(() => {
      if (!entries || showing) return;
      if (spot === 'landing' && following && !(last?.summary && isRead())) land();
      else notePlace();
    });
  });

  // What a chat hears comes without a read, and is followed like one (coalesced per frame).
  let streamFrame: number | null = null;
  let streamQueued = false;
  function scheduleStreamPlace() {
    if (streamFrame !== null || streamQueued) return;
    const run = () => {
      streamFrame = null;
      streamQueued = false;
      if (gone || !scroller || !talk || showing) return;
      if (following && spot !== null) land();
      else notePlace();
    };
    if (typeof requestAnimationFrame === 'function') {
      streamFrame = requestAnimationFrame(run);
    } else {
      streamQueued = true;
      void tick().then(run);
    }
  }
  $effect.pre(() => {
    if (!extra) return;
    void grouped;
    untrack(() => {
      if (!talk || showing) return;
      // What it adds to a turn or a fold is shown with what was there, as a read's is.
      fitParts();
      scheduleStreamPlace();
    });
  });

  // ── who sees it ────────────────────────────────────────────────────────────
  const inFront = $derived(store.tabGroups.some((group) => group.selected?.key === key));

  function isVisible(): boolean {
    if (!store.windowShown) return false;
    return root?.checkVisibility?.({ visibilityProperty: true }) ?? true;
  }
  /** The operator has it before them. */
  function isRead(): boolean {
    return inFront && isVisible();
  }

  // Markdown is rendered only for what is on screen or nearly.
  const waiting = new Map<Element, () => void>();
  let observer: IntersectionObserver | null = null;
  function whenNear(el: Element, callback: () => void): () => void {
    if (typeof IntersectionObserver === 'undefined') {
      callback();
      return () => {};
    }
    observer ??= new IntersectionObserver(
      (seen) => {
        for (const { target, isIntersecting } of seen) {
          const call = isIntersecting ? waiting.get(target) : undefined;
          if (!call) continue;
          forget(target);
          call();
        }
      },
      { root: scroller, rootMargin: '600px 0px' },
    );
    waiting.set(el, callback);
    observer.observe(el);
    return () => forget(el);
  }
  function forget(el: Element) {
    waiting.delete(el);
    observer?.unobserve(el);
  }
  $effect(() => () => observer?.disconnect());

  // ── links ──────────────────────────────────────────────────────────────────
  // Where the link under the pointer goes, or the one that has the focus: the one come to last.
  let hovered = $state.raw<{ link: Element; url: string } | null>(null);
  let focused = $state.raw<{ link: Element; url: string } | null>(null);
  let latest = $state<'pointer' | 'focus'>('pointer');
  const target = $derived.by(() => {
    const at = latest === 'pointer' ? (hovered ?? focused) : (focused ?? hovered);
    const file = at && fileOf(at.link);
    if (file) return { file: fileLinkText(file), host: null, address: '' };
    return at?.url ? { file: null, ...describeTarget(at.url) } : null;
  });
  function linkAt(event: Event): { link: Element; url: string } | null {
    const link = (event.target as Element | null)?.closest?.('a[href]');
    return link ? { link, url: link.getAttribute('href') ?? '' } : null;
  }

  // Scrolling also brings a link under a pointer that rests, which is not to come to it.
  let scrolled = false;
  let pointerAt = '';
  function onpointer(event: MouseEvent) {
    const here = `${event.screenX},${event.screenY}`;
    const over = event.type === 'mouseover';
    const moved = here !== pointerAt || (over && !scrolled);
    pointerAt = here;
    if (over) hovered = linkAt(event);
    if (!moved) return;
    scrolled = false;
    if (hovered) latest = 'pointer';
  }
  function onfocusin(event: FocusEvent) {
    focused = linkAt(event);
    if (focused) latest = 'focus';
  }

  /** Links open outside the app; if that is not possible the address is copied instead. */
  async function onlinkclick(event: MouseEvent) {
    const said = await followLink(event, (file) => store.openFile(file, summary.projectDir || pty?.cwd || ''));
    if (said !== undefined) notice = said;
  }

  // ── a past session ─────────────────────────────────────────────────────────
  const canResume = $derived(store.resumeProfile(summary) !== null);
  /** Some other window is writing it. */
  const elsewhere = $derived(standing.elsewhere || isWorking);
</script>

<div class="conversation" data-testid="conversation" bind:this={root}>
  {#if error}
    <div class="problem" role="alert" data-testid="resume-error">
      <strong>Could not resume this session.</strong>
      <span>{shownError(error)}</span>
      {#if summary.projectDir}
        <span>Folder: <span class="mono">{displayText(summary.projectDir)}</span></span>
      {/if}
      <span>If the folder was moved or deleted, put it back and try again, or start a new session somewhere else.</span>
    </div>
  {/if}
  {#if notice}
    <p class="notice" role="status">{notice}</p>
  {/if}
  {#if loadError !== null && entries !== null}
    <div class="problem" role="alert">
      <strong>The conversation could not be read again.</strong>
      <span>{shownError(loadError)}</span>
      <span>What was read before is shown.</span>
      <Button class="retry" disabled={reading} onclick={retry}>Try again</Button>
    </div>
  {/if}

  <!-- In the tab order itself: not every engine lets the keyboard scroll what is not. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex, a11y_mouse_events_have_key_events -->
  <div
    class="body"
    data-conversation-scroll
    role="region"
    aria-label="Conversation"
    tabindex="0"
    bind:this={scroller}
    onclick={onlinkclick}
    onauxclick={onlinkclick}
    onmouseover={onpointer}
    onmousemove={onpointer}
    onmouseleave={() => (hovered = null)}
    {onfocusin}
    onfocusout={() => (focused = null)}
    {onscroll}
  >
    <div class="talk" bind:this={talk}>
      {#if loadError !== null && !has}
        <div class="ui-empty" role="alert">
          <h2>The conversation could not be read</h2>
          <p>{shownError(loadError)}</p>
          <p>The session itself is untouched.{pty === null ? ' You can still resume it.' : ''}</p>
          <Button disabled={reading} onclick={retry}>Try again</Button>
        </div>
      {:else if !has}
        <p class="ui-subtle">Reading the conversation…</p>
      {:else if grouped.error !== null}
        <div class="ui-empty" role="alert">
          <h2>The conversation could not be shown</h2>
          <p>{shownError(grouped.error)}</p>
        </div>
      {:else if grouped.count === 0 && composer}
        <div class="ui-empty">
          <h2>Nothing said yet</h2>
          <p>Write below to begin.</p>
        </div>
      {:else if grouped.count === 0}
        <div class="ui-empty">
          <h2>Nothing in this transcript yet</h2>
          <p>The session was started but no prompt was recorded.</p>
        </div>
      {:else if turns.length === 0}
        <div class="ui-empty">
          <h2>Nothing here to show</h2>
          <p>What was read has no messages in it.</p>
        </div>
      {/if}

      {#if hiddenLines > 0 || canAsk}
        <button type="button" class="earlier" onclick={showEarlier}>{asking ? 'Reading earlier messages…' : 'Show earlier messages'}</button>
      {:else if entries !== null && entries.length > 0 && !begins && rest !== 'none'}
        <p class="earlier">Earlier messages are not shown.</p>
      {/if}

      {#if turns.length > 1}
        <div class="lines">
          {#each listed.slice(0, -1) as turn (turn.key)}
            <TurnView {turn} {view} last={false} yours={false} />
          {/each}
        </div>
      {/if}
      {#if last}
        {#key last.key}
          <TurnView turn={last} {view} last {yours} working={agentsGoing.length} silent={agentsGoing.filter(({ silent }) => silent).length} />
        {/key}
      {/if}

      {#if has && asks}
        <WaitingCard {pending} elsewhere={!standing.here} />
      {:else if has && stateLine}
        <p class="state" data-testid="state-line">
          {#if isWorking}<StateGlyph glyph="working" />{/if}<span class="ui-truncate">{stateLine}</span>
        </p>
      {/if}
    </div>

    {#if allAgents.length > 0 && has}
      <div class="side">
        <AgentsPanel current={agentsHere.current} earlier={agentsHere.earlier} {session} {view} />
      </div>
    {/if}
  </div>

  {#if below}
    <div class="below">
      <Button onclick={goBelow}>
        <ArrowDown size={15} aria-hidden="true" />
        {last?.summary ? 'Go to the summary' : 'Go to the newest'}
      </Button>
    </div>
  {/if}

  {#if pty === null && !composer}
    <p class="foot" data-testid="past-foot">
      <Badge>Read only</Badge>
      <span>
        {#if elsewhere}
          This session looks active in another window. Resuming it here would run it twice.
        {:else}
          Last active {relativeTime(summary.lastActivityMs, store.now)}.
          {#if !canResume}No launch profile can resume it. Add one with resume arguments in Settings.{:else}Resume to
            continue it in a terminal here{#if standing.phase === 'cold'}; its cache is cold, so your first message re-sends
            {standing.atStake === null ? 'the whole context' : `${formatTokens(standing.atStake)} tokens`} at full price
            (estimate){/if}.{/if}
        {/if}
      </span>
      {#if elsewhere}
        <Button
          small
          aria-pressed={following}
          title={following ? 'New messages are gone to as they are written' : 'Go to the newest message and stay there'}
          onclick={follow}
        >
          <ArrowDownToLine size={13} aria-hidden="true" /> Follow
        </Button>
      {/if}
    </p>
  {/if}

  <!-- A card in the dock may have links too. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="dock" onclick={composer ? onlinkclick : undefined} onauxclick={composer ? onlinkclick : undefined}>
    {#if composer}
      {@render composer()}
    {:else if pty && onterminal}
      <ReplyBox {store} {key} {pty} {onterminal} />
    {/if}
  </div>

  {#if target}
    <p class="target" data-testid="link-target">
      {#if target.file}
        Opens <span class="mono">{target.file}</span>
      {:else}
        Opens {#if target.host}<strong>{target.host}</strong>{' '}{/if}<span class="mono">{target.address}</span>
      {/if}
    </p>
  {/if}
</div>

<style>
  .conversation {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    container: talk / inline-size;
    background: var(--read-bg);
    font-size: var(--fs-read);
    line-height: var(--lh-read);
    color: var(--fg);
  }
  .body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    /* keepPlace does this, in every engine; doing it twice would move the text. */
    overflow-anchor: none;
    container: body / size;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, var(--talk-w)) minmax(0, 1fr);
    align-content: start;
  }
  .body:focus-visible {
    outline: 1px solid var(--border-strong);
    outline-offset: -1px;
  }
  .body:focus:not(:focus-visible) {
    outline: none;
  }
  .talk {
    grid-column: 2;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    align-content: start;
    gap: var(--talk-gap);
    padding: var(--gutter) var(--gutter) calc(var(--gutter) + 8px);
  }
  .side {
    grid-column: 2;
    padding: 0 var(--gutter) var(--gutter);
  }
  /* Beside it, as far as the conversation, which scrolls on without it. */
  @container talk (min-width: 1000px) {
    .body:has(.side) {
      grid-template-columns: minmax(0, 1fr) minmax(0, var(--talk-w)) minmax(calc(var(--agents-w) + var(--gutter)), 1fr);
    }
    .side {
      position: sticky;
      top: 0;
      grid-row: 1;
      grid-column: 3;
      align-self: start;
      width: calc(var(--agents-w) + var(--gutter));
      max-height: 100cqh;
      padding: var(--gutter) var(--gutter) var(--gutter) 0;
      overflow: auto;
    }
  }
  .dock {
    flex: none;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, var(--talk-w)) minmax(0, 1fr);
  }
  .dock > :global(*) {
    grid-column: 2;
  }
  @container talk (min-width: 1000px) {
    .body:has(.side) ~ .dock {
      grid-template-columns: minmax(0, 1fr) minmax(0, var(--talk-w)) minmax(calc(var(--agents-w) + var(--gutter)), 1fr);
    }
  }
  .lines {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
  }
  .earlier {
    justify-self: center;
    margin: 0;
    padding: 3px 12px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  button.earlier {
    cursor: pointer;
  }
  button.earlier:hover:not(:disabled) {
    background: var(--surface-3);
    color: var(--fg);
  }
  .state {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  /* Over the end of the list, and no part of it. */
  .below {
    position: relative;
    z-index: 1;
    flex: none;
    height: 0;
    display: flex;
    justify-content: center;
    align-items: flex-end;
    pointer-events: none;
  }
  .below :global(.ui-btn) {
    margin-bottom: 14px;
    border-radius: 99px;
    border-color: var(--border-strong);
    background: var(--surface-2);
    box-shadow: var(--shadow-pop);
    pointer-events: auto;
  }
  .foot {
    flex: none;
    display: flex;
    align-items: baseline;
    justify-content: center;
    gap: var(--sp-2);
    margin: 0;
    padding: 9px var(--gutter);
    border-top: 1px solid var(--border);
    font-size: var(--fs-sm);
    line-height: 1.4;
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .foot :is(:global(.ui-badge), :global(.ui-btn)) {
    flex: none;
  }
  .foot :global(.ui-btn[aria-pressed='true']) {
    background: var(--surface-4);
  }
  .problem {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--sp-2) var(--gutter);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    line-height: 1.4;
    overflow-wrap: anywhere;
    white-space: pre-line;
  }
  .problem strong {
    font-weight: 600;
    color: var(--st-error);
  }
  :global(.ui-btn.retry) {
    align-self: flex-start;
    margin-top: var(--sp-1);
  }
  .notice {
    flex: none;
    margin: 0;
    padding: var(--sp-2) var(--gutter);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  /* Over the list, not beside it: showing it moves nothing, the link included. */
  .target {
    position: absolute;
    left: 0;
    bottom: 0;
    z-index: 2;
    max-width: 100%;
    max-height: 40%;
    margin: 0;
    padding: var(--sp-1) var(--sp-3);
    overflow: hidden;
    border: 1px solid var(--border-strong);
    border-left: 0;
    border-bottom: 0;
    border-top-right-radius: var(--radius);
    background: var(--surface-2);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
    pointer-events: none;
  }
  .target strong {
    font-weight: 600;
    color: var(--fg);
  }

  /* Rendered Markdown, wherever it is in the conversation. */
  .conversation :global(.md > div > :first-child) {
    margin-top: 0;
  }
  .conversation :global(.md > div > :last-child) {
    margin-bottom: 0;
  }
  .conversation :global(.md :is(p, ul, ol, blockquote, pre, table)) {
    margin: 0.7em 0;
  }
  .conversation :global(.md :is(ul, ol)) {
    padding-left: 1.4em;
  }
  .conversation :global(.md li > :is(ul, ol)),
  .conversation :global(.md li + li) {
    margin-top: 0.2em;
    margin-bottom: 0;
  }
  .conversation :global(.md :is(h1, h2, h3, h4, h5, h6)) {
    margin: 1.1em 0 0.4em;
    font-size: 1.07em;
    font-weight: 600;
    line-height: 1.35;
  }
  .conversation :global(.md strong) {
    font-weight: 600;
  }
  .conversation :global(.md a) {
    color: var(--accent);
    /* Text before it cannot change the order in which the address in it is shown. */
    unicode-bidi: isolate;
  }
  .conversation :global(.md code) {
    font-family: var(--font-mono);
    font-size: 0.9em;
  }
  .conversation :global(.md :not(pre) > code) {
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--surface-3);
  }
  .conversation :global(.md pre) {
    padding: 10px 14px;
    border-radius: var(--radius);
    background: var(--code-bg);
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 340px;
    overflow: auto;
  }
  .conversation :global(.md blockquote) {
    margin-left: 0;
    padding-left: var(--sp-3);
    border-left: 2px solid var(--border-strong);
    color: var(--fg-muted);
  }
  .conversation :global(.md table) {
    border-collapse: collapse;
    font-size: 0.93em;
  }
  .conversation :global(.md :is(th, td)) {
    padding: 5px 14px 5px 0;
    border-bottom: 1px solid var(--border);
    text-align: left;
    vertical-align: top;
  }
  .conversation :global(.md th) {
    font-weight: 500;
    color: var(--fg-muted);
  }
  .conversation :global(.md hr) {
    height: 1px;
    border: 0;
    background: var(--border);
  }
</style>
