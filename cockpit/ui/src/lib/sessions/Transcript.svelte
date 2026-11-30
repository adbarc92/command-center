<script lang="ts">
  // A past session's conversation, read only, with Resume at the top.
  //
  // Everything shown here is untrusted text. Prose goes through `renderMarkdown`, which
  // escapes raw HTML and strips anything outside a short allowlist; tool input and output are
  // plain text nodes. A click on a link never navigates the app window.
  import { tick, untrack } from 'svelte';
  import Wrench from '@lucide/svelte/icons/wrench';
  import { openExternal } from './api';
  import { absoluteTime, errorText, relativeTime } from './format';
  import { renderMarkdown } from './markdown';
  import type { SessionsStore } from './store.svelte';
  import type { SessionSummary, TranscriptEntry } from './types';

  interface Props {
    store: SessionsStore;
    summary: SessionSummary;
    /** Why the last resume failed, if it did. */
    error?: string | null;
    onresume: () => void | Promise<void>;
  }
  let { store, summary, error = null, onresume }: Props = $props();

  const MAX_ENTRIES = 400;

  let entries = $state.raw<TranscriptEntry[] | null>(null);
  let loadError = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let resuming = $state(false);
  let scroller: HTMLDivElement;
  let request = 0;

  const canResume = $derived(store.resumeProfile(summary) !== null);
  const status = $derived(store.statusOf(summary.id));
  // A string, so the transcript is re-read when the file changes and not on every re-render.
  const loadKey = $derived(`${summary.storeKey}\n${summary.id}\n${summary.fileMtimeMs}`);

  $effect(() => {
    void loadKey;
    untrack(() => {
      const mine = ++request;
      const first = entries === null;
      const atBottom = scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40 : true;
      store.api.sessionTranscript(summary.storeKey, summary.id, MAX_ENTRIES).then(
        async (list) => {
          if (mine !== request) return;
          entries = list;
          loadError = null;
          // Open at the end, where the session left off, and stay there if already there.
          if (first || atBottom) {
            await tick();
            if (scroller) scroller.scrollTop = scroller.scrollHeight;
          }
        },
        (err) => {
          if (mine === request) loadError = errorText(err);
        },
      );
    });
  });

  // Markdown is rendered once per distinct text, not again each time the file is re-read.
  const rendered = new Map<string, string>();
  function md(text: string): string {
    let html = rendered.get(text);
    if (html === undefined) {
      html = renderMarkdown(text);
      rendered.set(text, html);
    }
    return html;
  }

  function who(entry: TranscriptEntry): string {
    return entry.role === 'user' ? 'You' : entry.role === 'assistant' ? 'Agent' : 'System';
  }

  function firstLine(text: string): string {
    return text.trimStart().split('\n', 1)[0] ?? '';
  }

  async function resume() {
    resuming = true;
    try {
      await onresume();
    } finally {
      resuming = false;
    }
  }

  /** Links open outside the app; if that is not possible the address is copied instead. */
  async function onlinkclick(event: MouseEvent) {
    const link = (event.target as Element | null)?.closest?.('a[href]');
    if (!link) return;
    event.preventDefault();
    const url = link.getAttribute('href') ?? '';
    if (await openExternal(url)) return;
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
    <span class="ui-truncate grow">
      {#if status.status === 'working'}
        This session looks active in another window. Resuming it here would run it twice.
      {:else}
        Last active {relativeTime(summary.lastActivityMs, store.now)}. Resume to continue it in a terminal here.
      {/if}
    </span>
    <button
      type="button"
      class="ui-btn primary"
      disabled={!canResume || resuming}
      title={canResume ? `Resume in ${summary.projectDir || 'its folder'}` : 'No launch profile can resume this session'}
      onclick={resume}
    >
      Resume
    </button>
  </div>

  {#if error}
    <div class="problem" role="alert" data-testid="resume-error">
      <strong>Could not resume this session.</strong>
      <span>{error}</span>
      {#if summary.projectDir}
        <span>Folder: <span class="mono">{summary.projectDir}</span></span>
      {/if}
      <span>If the folder was moved or deleted, put it back and try again, or start a new session somewhere else.</span>
    </div>
  {/if}
  {#if notice}
    <p class="notice" role="status">{notice}</p>
  {/if}

  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="entries" bind:this={scroller} onclick={onlinkclick} onauxclick={onlinkclick}>
    {#if loadError}
      <div class="ui-empty" role="alert">
        <h2>The transcript could not be read</h2>
        <p>{loadError}</p>
        <p>The session itself is untouched. You can still resume it.</p>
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
      {#each entries as entry (entry.uuid)}
        {@const toolOnly = entry.blocks.every((b) => b.kind === 'tool_result')}
        <article class="entry" class:tool-only={toolOnly} data-role={entry.role} data-testid="entry">
          {#if !toolOnly}
            <header>
              <span class="who">{who(entry)}</span>
              {#if entry.model}<span class="mono ui-subtle">{entry.model}</span>{/if}
              {#if entry.timestampMs}
                <time class="ui-num ui-subtle" datetime={new Date(entry.timestampMs).toISOString()}>
                  {absoluteTime(entry.timestampMs)}
                </time>
              {/if}
            </header>
          {/if}
          {#each entry.blocks as block, i (i)}
            {#if block.kind === 'text'}
              <!-- Sanitised by renderMarkdown: raw HTML escaped, then allowlisted. -->
              <div class="md">{@html md(block.text)}</div>
            {:else if block.kind === 'thinking'}
              <details class="fold">
                <summary>Thinking</summary>
                <div class="plain">{block.text}</div>
              </details>
            {:else if block.kind === 'tool_use'}
              <div class="tool">
                <div class="tool-name"><Wrench size={12} aria-hidden="true" /> {block.name}</div>
                <pre>{block.inputPreview}</pre>
              </div>
            {:else}
              <details class="fold" class:failed={block.isError}>
                <summary>
                  <span class="label">{block.isError ? 'Tool error' : 'Tool result'}</span>
                  <span class="mono ui-truncate preview">{firstLine(block.preview)}</span>
                </summary>
                <pre>{block.preview}</pre>
              </details>
            {/if}
          {/each}
        </article>
      {/each}
    {/if}
  </div>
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
    padding: var(--sp-1) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .grow {
    flex: 1;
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
  .entries {
    flex: 1;
    min-height: 0;
    overflow: auto;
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
