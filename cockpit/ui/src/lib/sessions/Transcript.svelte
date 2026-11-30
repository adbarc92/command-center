<script lang="ts">
  // A past session's conversation, read only, with Resume at the top.
  //
  // Everything shown here is untrusted text. Prose goes through `markdownRenderer`, which
  // parses off the page's thread, escapes raw HTML and strips anything outside a short
  // allowlist; tool input and output are plain text nodes. A click on a link never navigates the app window.
  import { tick, untrack } from 'svelte';
  import ArrowDownToLine from '@lucide/svelte/icons/arrow-down-to-line';
  import Wrench from '@lucide/svelte/icons/wrench';
  import { openExternal } from './api';
  import { hasControl } from './args';
  import { displayText } from './display';
  import { absoluteTime, errorText, formatTokens, relativeTime } from './format';
  import MarkdownBlock from './MarkdownBlock.svelte';
  import { describeTarget } from './markdown-links';
  import type { SessionsStore } from './store.svelte';
  import { newTranscriptPlace, type TranscriptPlace } from './transcript-place';
  import type { SessionSummary, TranscriptEntry } from './types';

  interface Props {
    store: SessionsStore;
    summary: SessionSummary;
    /** Why the last resume failed, if it did. */
    error?: string | null;
    onresume: () => void | Promise<void>;
    /** Where to open, and where the place is recorded. See transcript-place.ts. */
    place?: TranscriptPlace;
  }
  let { store, summary, error = null, onresume, place }: Props = $props();

  const MAX_ENTRIES = 400;
  // A transcript can hold any number of blocks, and showing one takes time. How many are added at
  // a time is bounded: for an entry, at first and per click, and for the whole view.
  const ENTRY_BLOCKS = 100;
  const VIEW_BLOCKS = 2000;
  // What a read may add to a view that is full, so that a session can still be followed.
  const FRESH_BLOCKS = 200;

  // Read once: it belongs to this transcript, whatever is selected by the time it is destroyed.
  // svelte-ignore state_referenced_locally
  const at = place ?? newTranscriptPlace();

  let entries = $state.raw<TranscriptEntry[] | null>(null);
  const keys = $derived(keysOf(entries ?? []));
  let loadError = $state<string | null>(null);
  let reading = $state(false);
  /** How many blocks of each entry are shown. */
  let shown = $state.raw<Record<string, number>>({});
  let notice = $state<string | null>(null);
  let resuming = $state(false);
  let scroller: HTMLDivElement;
  let request = 0;

  const canResume = $derived(store.resumeProfile(summary) !== null);
  const status = $derived(store.statusOf(summary.id));
  const standing = $derived(store.standing(summary.id));
  /** Some other window is writing it. */
  const elsewhere = $derived(standing.elsewhere || status.status === 'working');
  /** New entries are scrolled to. So at the end, until the operator says otherwise. */
  // svelte-ignore state_referenced_locally
  let following = $state(at.atEnd);
  // A string, so the transcript is re-read when the file changes and not on every re-render.
  const loadKey = $derived(`${summary.storeKey}\n${summary.id}\n${summary.fileMtimeMs}`);

  $effect(() => {
    void loadKey;
    untrack(load);
  });

  function load() {
    const mine = ++request;
    reading = true;
    store.api.sessionTranscript(summary.storeKey, summary.id, MAX_ENTRIES).then(
      async (list) => {
        if (mine !== request) return;
        reading = false;
        if (!Array.isArray(list)) {
          loadError = 'The answer was not a list of entries.';
          return;
        }
        const first = entries === null;
        const atBottom = isAtBottom();
        const places = placesInView();
        shown = shownOf(list);
        entries = list;
        loadError = null;
        if (broken.size > 0) {
          await tick();
          const resets = [...broken];
          broken.clear();
          for (const [key, reset] of resets) if (keys.includes(key)) reset();
        }
        await tick();
        if (!scroller) return;
        if (hovered && !scroller.contains(hovered.link)) hovered = null;
        if (focused && !scroller.contains(focused.link)) focused = null;
        // Open where it was left, or at the end, where the session left off, and stay there if
        // already there. Otherwise what is being read stays where it is when entries above it
        // drop out.
        if (first && !at.atEnd) goBack();
        else if (first || (atBottom && following)) scroller.scrollTop = scroller.scrollHeight;
        else {
          const kept = places.find(({ el }) => scroller.contains(el));
          if (kept) scroller.scrollTop += kept.el.getBoundingClientRect().top - kept.top;
        }
      },
      (err) => {
        if (mine !== request) return;
        reading = false;
        loadError = reason(err);
      },
    );
  }

  function retry() {
    if (!reading) load();
  }

  /**
   * How many blocks of each entry to show. None that are on screen are taken away, and the rest
   * of what the view may hold goes to the newest entries first. Every entry shows something, and
   * what was added since the last read is shown up to a bound of its own.
   */
  function shownOf(list: readonly TranscriptEntry[]): Record<string, number> {
    const ids = keysOf(list);
    const size = list.map((entry) => (Array.isArray(entry?.blocks) ? entry.blocks.length : 0));
    const sizeBefore = new Map((entries ?? []).map((entry, i) => [keys[i], entry?.blocks?.length ?? 0]));
    const onScreen = ids.map((id, i) => Math.min(shown[id] ?? 0, size[i]));
    let fresh = FRESH_BLOCKS;
    let left = VIEW_BLOCKS - onScreen.reduce((sum, n) => sum + n, 0);
    const counts: Record<string, number> = {};
    for (let i = list.length - 1; i >= 0; i--) {
      const wanted = Math.min(Math.max(at.shown[ids[i]] ?? 0, ENTRY_BLOCKS), size[i]);
      // New, or shown whole until now.
      const isFresh = (shown[ids[i]] ?? 0) >= (sizeBefore.get(ids[i]) ?? 0);
      const more = Math.max(0, Math.min(wanted - onScreen[i], isFresh ? Math.max(left, fresh) : left));
      left -= more;
      if (isFresh) fresh -= more;
      counts[ids[i]] = Math.max(1, onScreen[i] + more);
    }
    return counts;
  }

  function showMore(key: string) {
    at.shown[key] = shown[key] + ENTRY_BLOCKS;
    shown = { ...shown, [key]: at.shown[key] };
  }

  function onscroll() {
    scrolled = true;
    if (!entries) return;
    at.atEnd = isAtBottom();
    following = at.atEnd;
    at.scrollTop = scroller.scrollTop;
    at.anchor = null;
    const edge = scroller.getBoundingClientRect().top;
    for (const [i, el] of scroller.querySelectorAll('.entry').entries()) {
      const { top, bottom } = el.getBoundingClientRect();
      if (bottom <= edge) continue;
      at.anchor = { key: keys[i], top: top - edge };
      break;
    }
  }

  function goBack() {
    const { scrollTop, anchor } = at;
    scroller.scrollTop = scrollTop;
    const el = anchor ? scroller.querySelectorAll('.entry')[keys.indexOf(anchor.key)] : undefined;
    if (anchor && el) scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
  }

  /** What another window writes is followed at the end of the list, so that is where it goes. */
  function follow() {
    following = !following;
    if (!following) return;
    scroller.scrollTop = scroller.scrollHeight;
    at.atEnd = true;
  }

  /** Only when it is made: from then on whether it is open is the element's own business. */
  function startFold(el: HTMLDetailsElement, fold: string) {
    if (at.folds.has(fold)) el.open = true;
  }
  function onfold(event: Event, fold: string) {
    if ((event.currentTarget as HTMLDetailsElement).open) at.folds.add(fold);
    else at.folds.delete(fold);
  }

  // Parts that failed to render and are showing why; each is tried again when the file is re-read.
  const broken = new Map<string, () => void>();
  function onrendererror(key: string, err: unknown, reset: () => void) {
    console.error('A transcript entry could not be shown', err);
    broken.set(key, reset);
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

  function isAtBottom(): boolean {
    return scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40 : true;
  }

  /** Where each entry that is in view, or below it, is now. */
  function placesInView(): { el: Element; top: number }[] {
    if (!scroller) return [];
    const edge = scroller.getBoundingClientRect().top;
    const places: { el: Element; top: number }[] = [];
    for (const el of scroller.querySelectorAll('.entry')) {
      const { top, bottom } = el.getBoundingClientRect();
      if (bottom > edge) places.push({ el, top });
    }
    return places;
  }

  /** Markdown changes height when it is rendered. What is being read stays where it is. */
  function keepPlace(el: Element, change: () => void) {
    const atBottom = isAtBottom();
    const before = el.getBoundingClientRect();
    const above = before.top < scroller.getBoundingClientRect().top;
    change();
    if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    else if (above) scroller.scrollTop += el.getBoundingClientRect().height - before.height;
  }

  /** Ids come from the transcript and may be empty or repeated, so each is numbered among its equals. */
  function keysOf(list: readonly TranscriptEntry[]): string[] {
    const seen = new Map<string, number>();
    return list.map((entry) => {
      const id = String(entry?.uuid);
      const count = seen.get(id) ?? 0;
      seen.set(id, count + 1);
      return `${count}:${id}`;
    });
  }

  /** Never empty, and never throws, so that a failure always shows. */
  function reason(err: unknown): string {
    try {
      return errorText(err ?? '') || 'No reason was given.';
    } catch {
      return 'No reason was given.';
    }
  }

  /** Null for a time that is missing or not one a date can hold. */
  function isoTime(ms: number | null): string | null {
    const date = new Date(ms ?? NaN);
    return ms && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
  }

  function who(entry: TranscriptEntry): string {
    return entry.role === 'user' ? 'You' : entry.role === 'assistant' ? 'Agent' : 'System';
  }

  function firstLine(text: string): string {
    return text.trimStart().split(/\r\n|\r|\n/, 1)[0] ?? '';
  }

  /** An error's text, which may name files: what could hide in it is written out, its lines are kept. */
  function shownError(text: string): string {
    return text.split(/\r\n|\r|\n/).map(displayText).join('\n');
  }

  async function resume() {
    resuming = true;
    try {
      await onresume();
    } finally {
      resuming = false;
    }
  }

  // Where the link under the pointer goes, or the one that has the focus: the one come to last.
  let hovered = $state.raw<{ link: Element; url: string } | null>(null);
  let focused = $state.raw<{ link: Element; url: string } | null>(null);
  let latest = $state<'pointer' | 'focus'>('pointer');
  const target = $derived.by(() => {
    const url = (latest === 'pointer' ? (hovered ?? focused) : (focused ?? hovered))?.url;
    return url ? describeTarget(url) : null;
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
    // A right click, and any other extra button, arrives as auxclick too. Only the middle one opens.
    if (event.type === 'auxclick' && event.button !== 1) return;
    const link = (event.target as Element | null)?.closest?.('a[href]');
    if (!link) return;
    event.preventDefault();
    const url = link.getAttribute('href') ?? '';
    if (await openExternal(url)) return;
    if (hasControl(url)) {
      notice = `Could not open the link from here. Its address is ${displayText(url)}`;
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      notice = `Could not open the link from here, so its address was copied: ${url}`;
    } catch {
      notice = `Could not open the link from here. Its address is ${url}`;
    }
  }
</script>

<div class="transcript" data-testid="transcript">
  <div class="bar">
    <span class="ui-badge">Read only</span>
    <span class="grow">
      {#if elsewhere}
        This session looks active in another window. Resuming it here would run it twice.
      {:else}
        Last active {relativeTime(summary.lastActivityMs, store.now)}. Resume to continue it in a terminal
        here{#if standing.phase === 'cold'}; its cache is cold, so your first message re-sends
          {standing.atStake === null ? 'the whole context' : `${formatTokens(standing.atStake)} tokens`} at full price
          (estimate){/if}.
      {/if}
    </span>
    {#if elsewhere}
      <button
        type="button"
        class="ui-btn small"
        class:on={following}
        aria-pressed={following}
        title={following ? 'New messages are scrolled to as they are written' : 'Go to the newest message and stay there'}
        onclick={follow}
      >
        <ArrowDownToLine size={13} aria-hidden="true" /> Follow
      </button>
    {/if}
    <button
      type="button"
      class="ui-btn small"
      disabled={!canResume || resuming}
      title={canResume ? `Resume in ${displayText(summary.projectDir) || 'its folder'}` : 'No launch profile can resume this session'}
      onclick={resume}
    >
      Resume
    </button>
  </div>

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

  {#if loadError && entries !== null}
    <div class="problem" role="alert">
      <strong>The transcript could not be read again.</strong>
      <span>{shownError(loadError)}</span>
      <span>What was read before is shown.</span>
      <button type="button" class="ui-btn retry" disabled={reading} onclick={retry}>Try again</button>
    </div>
  {/if}

  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions, a11y_mouse_events_have_key_events -->
  <div
    class="entries"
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
    {#if loadError && entries === null}
      <div class="ui-empty" role="alert">
        <h2>The transcript could not be read</h2>
        <p>{shownError(loadError)}</p>
        <p>The session itself is untouched. You can still resume it.</p>
        <button type="button" class="ui-btn" disabled={reading} onclick={retry}>Try again</button>
      </div>
    {:else if entries === null}
      <p class="ui-subtle loading">Reading the transcript…</p>
    {:else if entries.length === 0}
      <div class="ui-empty">
        <h2>Nothing in this transcript yet</h2>
        <p>The session was started but no prompt was recorded.</p>
      </div>
    {:else}
      {#if entries.length >= MAX_ENTRIES}
        <p class="ui-subtle loading">Showing the last <span class="ui-num">{entries.length}</span> entries.</p>
      {/if}
      <!-- Not by position: the list moves on as entries are added, and open folds stay with their entry. -->
      {#each entries as entry, index (keys[index])}
        <svelte:boundary onerror={(err, reset) => onrendererror(keys[index], err, reset)}>
          {@const iso = isoTime(entry.timestampMs)}
          {@const key = keys[index]}
          {@const hidden = entry.blocks.length - shown[key]}
          {@const toolOnly = entry.blocks.every((b) => b.kind === 'tool_result')}
          <article class="entry" class:tool-only={toolOnly} data-role={entry.role} data-testid="entry">
            {#if !toolOnly}
              <header>
                <span class="who">{who(entry)}</span>
                {#if entry.model}<span class="mono ui-subtle">{displayText(entry.model)}</span>{/if}
                {#if entry.timestampMs && iso}
                  <time class="ui-num ui-subtle" datetime={iso}>
                    {absoluteTime(entry.timestampMs)}
                  </time>
                {/if}
              </header>
            {/if}
            {#each hidden > 0 ? entry.blocks.slice(0, shown[key]) : entry.blocks as block, i (i)}
              {@const fold = `${i}:${key}`}
              {#if block.kind === 'text'}
                <div class="md"><MarkdownBlock text={block.text} {whenNear} {keepPlace} /></div>
              {:else if block.kind === 'thinking'}
                <details class="fold" use:startFold={fold} ontoggle={(e) => onfold(e, fold)}>
                  <summary>Thinking</summary>
                  <div class="plain">{block.text}</div>
                </details>
              {:else if block.kind === 'tool_use'}
                <div class="tool">
                  <div class="tool-name"><Wrench size={12} aria-hidden="true" /> {displayText(block.name)}</div>
                  <pre>{block.inputPreview}</pre>
                </div>
              {:else}
                <details class="fold" class:failed={block.isError} use:startFold={fold} ontoggle={(e) => onfold(e, fold)}>
                  <summary>
                    <span class="label">{block.isError ? 'Tool error' : 'Tool result'}</span>
                    <span class="mono ui-truncate preview">{displayText(firstLine(block.preview).replace(/\t/g, ' '))}</span>
                  </summary>
                  <pre>{block.preview}</pre>
                </details>
              {/if}
            {/each}
            {#if hidden > 0}
              <button type="button" class="ui-btn more" onclick={() => showMore(key)}>
                Show {Math.min(hidden, ENTRY_BLOCKS)} more of the {hidden.toLocaleString('en')} parts of this entry that are not shown
              </button>
            {/if}
          </article>
          {#snippet failed(err)}
            <div class="entry problem" role="alert" data-testid="entry-error">
              <strong>This entry could not be shown.</strong>
              <span>{shownError(reason(err))}</span>
            </div>
          {/snippet}
        </svelte:boundary>
      {/each}
    {/if}
  </div>
  {#if target}
    <p class="target" data-testid="link-target">
      Opens {#if target.host}<strong>{target.host}</strong>{' '}{/if}<span class="mono">{target.address}</span>
    </p>
  {/if}
</div>

<style>
  .transcript {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: var(--surface-0);
  }
  .bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-height: var(--tab-h);
    padding: var(--sp-1) var(--sp-1) var(--sp-1) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .bar .ui-btn,
  .bar .ui-badge {
    flex: none;
  }
  .bar .on {
    background: var(--surface-4);
    border-color: var(--fg-muted);
  }
  .grow {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .problem {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .problem strong {
    font-weight: 600;
    color: var(--st-error);
  }
  .notice {
    flex: none;
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .retry {
    align-self: flex-start;
    margin-top: var(--sp-1);
  }
  /* Over the list, not beside it: showing it moves nothing, the link included. */
  .target {
    position: absolute;
    left: 0;
    bottom: 0;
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
  .more {
    height: auto;
    min-height: 26px;
    margin-top: var(--sp-1);
    white-space: normal;
  }
  .entries {
    flex: 1;
    min-height: 0;
    overflow: auto;
    /* keepPlace does this, in every engine; doing it twice would move the text. */
    overflow-anchor: none;
    padding: var(--sp-2) 0 var(--sp-5);
  }
  .loading {
    margin: 0;
    padding: var(--sp-2) var(--sp-4);
    font-size: var(--fs-sm);
  }
  .entry {
    max-width: 92ch;
    padding: var(--sp-2) var(--sp-4);
  }
  .entry.tool-only {
    padding-top: 0;
    padding-bottom: 0;
  }
  .entry[data-role='user'] header .who {
    color: var(--accent);
  }
  header {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    margin-bottom: 2px;
    font-size: var(--fs-xs);
  }
  .who {
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg);
  }
  .md {
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .md :global(:first-child) {
    margin-top: 0;
  }
  .md :global(:last-child) {
    margin-bottom: 0;
  }
  .md :global(p),
  .md :global(ul),
  .md :global(ol),
  .md :global(blockquote),
  .md :global(pre),
  .md :global(table) {
    margin: var(--sp-2) 0;
  }
  .md :global(ul),
  .md :global(ol) {
    padding-left: var(--sp-5);
  }
  .md :global(h1),
  .md :global(h2),
  .md :global(h3),
  .md :global(h4),
  .md :global(h5),
  .md :global(h6) {
    margin: var(--sp-3) 0 var(--sp-1);
    font-size: var(--fs-md);
    font-weight: 600;
  }
  .md :global(h1),
  .md :global(h2) {
    font-size: var(--fs-lg);
  }
  .md :global(a) {
    color: var(--accent);
    /* Text before it cannot change the order in which the address in it is shown. */
    unicode-bidi: isolate;
  }
  .md :global(code),
  pre {
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
  }
  .md :global(:not(pre) > code) {
    padding: 1px 4px;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }
  .md :global(pre),
  pre {
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-1);
    color: var(--fg-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 340px;
    overflow: auto;
  }
  .md :global(pre) {
    margin: var(--sp-2) 0;
    color: var(--fg);
  }
  .md :global(blockquote) {
    margin-left: 0;
    padding-left: var(--sp-3);
    border-left: 2px solid var(--border-strong);
    color: var(--fg-muted);
  }
  .md :global(table) {
    border-collapse: collapse;
    font-size: var(--fs-sm);
  }
  .md :global(th),
  .md :global(td) {
    padding: var(--sp-1) var(--sp-2);
    border: 1px solid var(--border);
    text-align: left;
  }
  .md :global(hr) {
    height: 1px;
    border: 0;
    background: var(--border);
  }
  .tool,
  .fold {
    margin: var(--sp-1) 0;
  }
  .tool-name {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    margin-bottom: 2px;
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--fg-muted);
  }
  summary {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 2px 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
    cursor: pointer;
  }
  summary::before {
    content: '▸';
    flex: none;
    width: 10px;
  }
  details[open] > summary::before {
    content: '▾';
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary .label {
    flex: none;
    color: var(--fg-muted);
  }
  .failed summary .label {
    color: var(--st-error);
  }
  .preview {
    font-size: var(--fs-xs);
  }
  .plain {
    padding: var(--sp-1) 0 var(--sp-1) var(--sp-4);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
