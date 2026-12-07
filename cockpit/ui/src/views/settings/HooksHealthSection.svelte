<script lang="ts" module>
  export interface HookIssue {
    event: string;
    command: string;
    problem: string;
    fixHint: string;
  }

  export interface HooksHealthReport {
    settingsPath: string;
    checkedHooks: number;
    issues: HookIssue[];
  }
</script>

<script lang="ts">
  // Claude session hooks health (O10): reports hooks in ~/.claude/settings.json that will fail
  // to run, without modifying user settings or installing new hooks (Decision 0009).
  import { invoke } from '@tauri-apps/api/core';
  import { onDestroy, onMount } from 'svelte';
  import { inTauri } from '../../lib/config.svelte';
  import { displayText, errorText } from '../../lib/sessions/format';

  interface Props {
    /** Custom check implementation for tests; defaults to the `hooks_health_check` command. */
    check?: () => Promise<HooksHealthReport>;
  }
  let { check }: Props = $props();

  let report = $state<HooksHealthReport | null>(null);
  let checking = $state(false);
  let error = $state<string | null>(null);
  let gone = false;
  let seq = 0;

  async function runCheck(): Promise<HooksHealthReport> {
    if (check) return check();
    if (!inTauri()) {
      return { settingsPath: '~/.claude/settings.json', checkedHooks: 0, issues: [] };
    }
    return invoke<HooksHealthReport>('hooks_health_check');
  }

  async function recheck(): Promise<void> {
    const id = ++seq;
    checking = true;
    error = null;
    try {
      const next = await runCheck();
      if (gone || id !== seq) return;
      report = next;
    } catch (err) {
      if (gone || id !== seq) return;
      error = errorText(err);
    } finally {
      if (!gone && id === seq) checking = false;
    }
  }

  onMount(() => {
    void recheck();
  });
  onDestroy(() => {
    gone = true;
  });
</script>

<section aria-labelledby="set-hooks-health" data-testid="settings-hooks-health">
  <h2 id="set-hooks-health" tabindex="-1">Claude session hooks</h2>
  <p class="desc">
    Checks your Claude Code settings for session hooks that will fail to run. Vantage only reports failing hooks and
    never edits your settings file.
  </p>

  {#if error}
    <p class="error" role="alert" data-testid="hooks-health-error">
      Could not check Claude session hooks: {displayText(error)}
    </p>
  {:else if !report}
    <p class="note" role="status" data-testid="hooks-health-loading">Checking Claude session hooks…</p>
  {:else if report.issues.length === 0}
    <p class="summary" role="status" data-testid="hooks-health-status">
      {#if report.checkedHooks === 0}
        No Claude session hooks configured.
      {:else}
        All <span class="ui-num">{report.checkedHooks}</span> Claude session
        {report.checkedHooks === 1 ? 'hook looks' : 'hooks look'} healthy.
      {/if}
    </p>
  {:else}
    <p class="summary failing" role="status" data-testid="hooks-health-status">
      <span class="ui-num">{report.issues.length}</span>
      {report.issues.length === 1 ? 'Claude session hook issue' : 'Claude session hook issues'} found{#if report.checkedHooks > 0}
        {' '}(<span class="ui-num">{report.checkedHooks}</span> checked){/if}.
    </p>
    <ul class="issues" data-testid="hooks-health-issues">
      {#each report.issues as issue, i (`${issue.event}-${issue.command}-${i}`)}
        <li class="issue" data-testid="hooks-health-issue">
          <div class="head">
            <span class="event mono">{displayText(issue.event)}</span>
            {#if issue.command}
              <code class="cmd mono ui-truncate" title={displayText(issue.command)}>{displayText(issue.command)}</code>
            {/if}
          </div>
          <p class="problem" data-testid="hooks-health-problem">{displayText(issue.problem)}</p>
          <p class="hint" data-testid="hooks-health-hint">{displayText(issue.fixHint)}</p>
        </li>
      {/each}
    </ul>
  {/if}

  {#if report?.settingsPath}
    <p class="note mono ui-truncate" title={displayText(report.settingsPath)} data-testid="hooks-health-path">
      {displayText(report.settingsPath)}
    </p>
  {/if}

  <div>
    <button
      type="button"
      class="ui-btn"
      data-testid="hooks-health-recheck"
      disabled={checking}
      onclick={() => void recheck()}
    >
      {checking ? 'Checking…' : 'Re-check'}
    </button>
  </div>
</section>

<style>
  .summary {
    margin: 0;
    font-size: var(--fs-md);
    color: var(--fg);
  }
  .summary.failing {
    font-weight: 600;
    color: var(--st-error);
  }
  .issues {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .issue {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-1);
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .event {
    flex: none;
    padding: 1px var(--sp-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, var(--radius));
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .cmd {
    flex: 1;
    min-width: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .problem {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .hint {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .note {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .error {
    margin: 0;
    padding: var(--sp-2);
    border-radius: var(--radius);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
</style>
