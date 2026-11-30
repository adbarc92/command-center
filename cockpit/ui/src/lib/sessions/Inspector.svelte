<script lang="ts">
  // What is known about a session and does not change while one works: the contents of Details. The
  // strip over the terminal says what does.
  import X from '@lucide/svelte/icons/x';
  import { cacheWords, glyphOf } from './attention';
  import { platformShell, resumeCommand, type ShellKind } from './args';
  import { lifetimeLabel } from './cache';
  import CopyButton from './CopyButton.svelte';
  import { displayHost, displayText } from './display';
  import { absoluteTime, formatCost, formatTokens, networkHost, relativeTime } from './format';
  import StateGlyph from './StateGlyph.svelte';
  import { STATUS_WORDS } from './status';
  import type { SessionsStore, TabView } from './store.svelte';

  interface Props {
    store: SessionsStore;
    tab: TabView | null;
    onhide: () => void;
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
  }
  let { store, tab, onhide, onend, onresume }: Props = $props();

  const summary = $derived(tab?.kind === 'session' ? tab.summary : null);
  const status = $derived(tab?.kind === 'session' ? store.statusOf(tab.sessionId) : null);
  const standing = $derived(tab?.kind === 'session' ? store.standing(tab.sessionId) : null);
  /** The profile it runs with. `profile` below is the one that would resume it. */
  const runsWith = $derived(tab?.kind === 'session' ? store.profileOf(tab.sessionId) : null);
  const profile = $derived(summary ? store.resumeProfile(summary) : null);
  const SHELL_LABELS: Record<ShellKind, string> = { posix: 'bash or zsh', powershell: 'PowerShell' };
  const shell = platformShell();
  const command = $derived(
    summary && profile ? resumeCommand(profile, { sessionId: summary.id, cwd: summary.projectDir }, shell) : null,
  );
  // Running the command in a network folder contacts that machine, and the folder comes from a
  // transcript: the command is on screen, and can be copied, only after a click that names it.
  const host = $derived(command && summary ? networkHost(summary.projectDir) : null);
  const commandKey = $derived(tab && command ? `${tab.key}\n${command}` : null);
  let agreed = $state.raw<string | null>(null);
  const commandShown = $derived(commandKey !== null && (host === null || agreed === commandKey));
  $effect(() => {
    void commandKey;
    return () => (agreed = null);
  });
  const folder = $derived(tab?.kind === 'terminal' ? tab.pty.cwd : (summary?.projectDir ?? tab?.pty?.cwd ?? ''));
  const pinned = $derived(folder ? (store.workspaceFor(folder)?.pinned ?? false) : false);
</script>

<div class="inspector" data-testid="inspector">
  {#if !tab}
    <div class="ui-empty">
      <p>Open a session to see its status, how long its cache has left, and how to resume it.</p>
    </div>
  {:else}
    <div class="head">
      <div class="names">
        <h2 title={displayText(tab.title)}>{displayText(tab.title)}</h2>
        {#if status && standing}
          <p class="status" data-testid="inspector-status">
            <StateGlyph glyph={glyphOf(standing)} size={12} />
            <span class="words">{STATUS_WORDS[status.status]}</span>
            {#if status.reason}<span class="ui-muted">{status.reason}</span>{/if}
            {#if !standing.reported && standing.section}<span class="ui-muted">(estimate)</span>{/if}
          </p>
        {:else if tab.pty}
          <p class="status">
            <StateGlyph glyph="terminal" size={12} />
            <span class="words">{tab.pty.alive ? 'Running' : 'Ended'}</span>
            <span class="ui-muted">Plain terminal, no session</span>
          </p>
        {/if}
      </div>
      <button type="button" class="ui-icon-btn" aria-label="Hide details" title="Hide details" onclick={onhide}>
        <X size={15} aria-hidden="true" />
      </button>
    </div>

    {#if tab.kind === 'session'}
      <div class="ui-section-title">
        Cache
        <span class="ui-badge" title="Worked out from the transcript. The provider does not report the cache's state.">estimate</span>
      </div>
      {#if summary?.cache && standing}
        {@const left = standing.remainingMs}
        <dl class="ui-kv">
          <dt>State</dt>
          <dd data-testid="inspector-cache">
            {#if left !== null}
              <span class="ui-num">{cacheWords(standing, store.now)}</span>
              <span class="ui-muted">before it goes cold</span>
            {:else}
              <span>Cold</span>
              <span class="ui-muted">The next message re-sends the whole context at full price.</span>
            {/if}
          </dd>
          <dt>Lifetime</dt>
          <dd>{lifetimeLabel(summary.cache.ttlSeconds)}</dd>
          <dt>Last touched</dt>
          <dd title={absoluteTime(summary.cache.lastTouchMs)}>{relativeTime(summary.cache.lastTouchMs, store.now)}</dd>
          <dt>At stake</dt>
          <dd title="What a cold restart would have to write to the cache again">
            <span class="ui-num">{formatTokens(summary.cache.cachedTokens)}</span> tokens
          </dd>
        </dl>
      {:else}
        <p class="none">
          {summary ? 'The transcript has no cache information for this session.' : 'Nothing is known until the agent writes its first reply.'}
        </p>
      {/if}
    {/if}

    <div class="ui-section-title">{tab.kind === 'session' ? 'Session' : 'Terminal'}</div>
    <dl class="ui-kv">
      {#if summary}
        <dt>Context</dt>
        <dd>
          {#if summary.contextTokens !== null}
            <span class="ui-num">{formatTokens(summary.contextTokens)}</span> tokens
          {:else}<span class="ui-subtle">Not recorded</span>{/if}
        </dd>
        {#if runsWith}
          <dt>Profile</dt>
          <dd>{displayText(runsWith.label)}</dd>
        {/if}
        <dt>Model</dt>
        <dd>{displayText(summary.model ?? '—')}</dd>
        <dt>Cost so far</dt>
        <dd class="ui-num">{summary.totalCostUsd !== null ? formatCost(summary.totalCostUsd) : '—'}</dd>
        <dt>Branch</dt>
        <dd class="mono">{displayText(summary.gitBranch ?? '—')}</dd>
      {/if}
      <dt>Folder</dt>
      <dd class="with-copy">
        {#if folder}
          <!-- Break the path at its slashes rather than in the middle of a name. -->
          <span class="mono">{#each folder.split('/') as segment, i (i)}{#if i > 0}/<wbr />{/if}{displayText(segment)}{/each}</span>
          <CopyButton value={folder} what="folder path" />
        {:else}<span class="ui-subtle">Not recorded</span>{/if}
      </dd>
      {#if summary}
        <dt>Started</dt>
        <dd title={summary.startedAtMs ? absoluteTime(summary.startedAtMs) : undefined}>
          {summary.startedAtMs ? relativeTime(summary.startedAtMs, store.now) : '—'}
        </dd>
        <dt>Last activity</dt>
        <dd title={absoluteTime(summary.lastActivityMs)}>{relativeTime(summary.lastActivityMs, store.now)}</dd>
        <dt>Permissions</dt>
        <dd>{displayText(summary.permissionMode ?? '—')}</dd>
      {:else if tab.pty}
        <dt>Started</dt>
        <dd title={absoluteTime(tab.pty.startedAtMs)}>{relativeTime(tab.pty.startedAtMs, store.now)}</dd>
        {#if tab.pty.exitCode !== null}
          <dt>Exit code</dt>
          <dd class="ui-num">{tab.pty.exitCode}</dd>
        {/if}
      {/if}
      {#if tab.kind === 'session'}
        <dt>Session id</dt>
        <dd class="with-copy">
          <span class="mono">{displayText(tab.sessionId)}</span>
          <CopyButton value={tab.sessionId} what="session id" />
        </dd>
      {/if}
    </dl>

    {#if command}
      <div class="ui-section-title" data-testid="resume-shell">Resume from {SHELL_LABELS[shell]}</div>
      {#if host !== null}
        <div class="network" data-testid="network-command">
          <p>
            This folder is not on this computer. Running the command connects to
            <strong class="mono">{displayHost(host)}</strong>, which can see who is signed in.
          </p>
          {#if !commandShown}
            <button type="button" class="ui-btn" onclick={() => (agreed = commandKey)}>
              Show the command that connects to {displayHost(host)}
            </button>
          {/if}
        </div>
      {/if}
      {#if commandShown}
        <div class="command">
          <code class="mono">{command}</code>
          <CopyButton value={command} what={`resume command for ${SHELL_LABELS[shell]}`} />
        </div>
      {/if}
    {/if}

    <div class="buttons">
      {#if tab.pty?.alive}
        <button type="button" class="ui-btn" onclick={() => onend(tab)}>
          {tab.kind === 'session' ? 'End session' : 'End terminal'}
        </button>
      {:else if tab.kind === 'session' && summary && profile}
        <button type="button" class="ui-btn primary" onclick={() => onresume(tab.sessionId)}>Resume</button>
      {/if}
      {#if folder}
        <button type="button" class="ui-btn" onclick={() => store.setPinned(folder, !pinned)}>
          {pinned ? 'Unpin folder' : 'Pin folder'}
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .inspector {
    flex: 1;
    min-width: 0;
  }
  .head {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-2) 0 var(--sp-3);
  }
  .names {
    flex: 1;
    min-width: 0;
  }
  h2 {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .status {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: var(--sp-2) 0 0;
    font-size: var(--fs-sm);
  }
  .words {
    font-weight: 500;
    color: var(--fg);
  }
  .none {
    margin: 0;
    padding: var(--sp-1) var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .with-copy {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-1);
  }
  .with-copy .mono {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-xs);
    line-height: 18px;
  }
  .with-copy :global(.ui-icon-btn) {
    flex: none;
    margin: -3px 0;
  }
  .network {
    margin: 0 var(--sp-3) var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .network p {
    margin: 0 0 var(--sp-2);
  }
  .network strong {
    color: var(--fg);
  }
  .network .ui-btn {
    max-width: 100%;
    height: auto;
    min-height: 26px;
    white-space: normal;
    overflow-wrap: anywhere;
    text-align: left;
  }
  .command {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-1);
    margin: 0 var(--sp-3);
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-0);
  }
  .command code {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
    user-select: all;
  }
  .command :global(.ui-icon-btn) {
    flex: none;
    margin: -3px;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    padding: var(--sp-4) var(--sp-3);
  }
</style>
