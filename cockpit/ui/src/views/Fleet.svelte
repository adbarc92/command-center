<script lang="ts">
  // The Fleet view: the optional fleet engine's front end.
  //
  // While the engine is off (the default) it explains what the engine is and offers to
  // start it. Once the fleet store has been started it is three columns: the new-unit form,
  // the units, and the selected unit's detail. Everything it shows is read from the shared
  // `fleet` store, so the store, its sockets and the selection survive a view switch; the
  // shell keeps this component mounted too, so a half-written task survives one as well.
  //
  // Oracle approval and the confirmation of a real launch are host-authority actions: their
  // buttons live in the shell's approval overlay, never in this view.
  import { untrack } from 'svelte';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Play from '@lucide/svelte/icons/play';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { isTerminal, progress } from '../lib/fleet';
  import { fleet } from '../lib/store.svelte';
  import type { CommandName } from '../lib/types';
  import { fleetControl, FLEET_ADDRESS } from '../lib/shell/fleetControl.svelte';
  import { fleetCounts, phaseTone, PHASE_LABEL } from '../lib/shell/fleetStatus';

  interface Props {
    /** False while another view is in front. */
    active?: boolean;
    /** Brings the Settings view to the front. */
    onopensettings?: () => void;
  }

  let { active = true, onopensettings }: Props = $props();

  const list = $derived(fleet.list);
  const selected = $derived(fleet.selected);
  const daemon = $derived(fleet.daemon);
  const counts = $derived(fleetCounts(list));

  // The first time the view is opened, look once for a daemon someone runs by hand and
  // connect if it answers. On a later return, ask a running daemon for its health and any
  // units created elsewhere. Both are a single request in response to the switch.
  let opened = false;
  $effect(() => {
    if (!active) return;
    untrack(() => {
      if (!opened) {
        opened = true;
        if (!fleet.started) void fleetControl.probe();
      } else if (fleet.started) {
        void fleet.reconnect();
      }
    });
  });

  // ── new unit ─────────────────────────────────────────────────────────────
  type Tier = 't1' | 't2' | 't3';
  const TIERS: { id: Tier; label: string; hint: string }[] = [
    { id: 't1', label: 'T1', hint: 'Runs on its own and opens the pull request.' },
    { id: 't2', label: 'T2', hint: 'You approve the tests; it opens the pull request.' },
    { id: 't3', label: 'T3', hint: 'You approve the tests and ship the pull request.' },
  ];

  let task = $state('Add a function sum(a, b) in src/index.js (module.exports.sum) returning a + b.');
  let tier = $state<Tier>('t1');
  let mode = $state<'demo' | 'real'>('demo');
  let rounds = $state(2);

  const tierHint = $derived(TIERS.find((t) => t.id === tier)?.hint ?? '');

  // A real unit is only staged here: the shell's approval overlay asks for confirmation.
  function launch() {
    void fleetControl.launch({ task, tier, mode, min_review_rounds: rounds });
  }

  // ── selected unit ────────────────────────────────────────────────────────
  const canApprove = $derived(selected?.phase === 'awaiting_oracle_approval');
  const canResume = $derived(selected?.phase === 'needs_human' || selected?.phase === 'halted');
  const canShip = $derived(selected?.phase === 'needs_human');
  const canHalt = $derived(
    !!selected &&
      !isTerminal(selected.phase) &&
      !['needs_human', 'halted', 'awaiting_oracle_approval'].includes(selected.phase),
  );

  function cmd(name: CommandName) {
    void fleet.cmd(name);
  }

  // Keep the newest log line in view.
  let logEl: HTMLDivElement | null = $state(null);
  $effect(() => {
    if (selected && logEl) {
      void selected.log.length;
      logEl.scrollTop = logEl.scrollHeight;
    }
  });

  const usd = (n: number, digits: number) => `$${n.toFixed(digits)}`;
</script>

<section class="fleet" data-testid="fleet-view" aria-label="Fleet">
  {#if !fleet.started}
    <header class="ui-pane-header bar">
      <h1 class="title">Fleet</h1>
      <span class="ui-badge" data-testid="fleet-off">Off</span>
    </header>
    <div class="ui-empty" data-testid="fleet-empty">
      <h2>The fleet engine is off</h2>
      <p>
        The fleet engine is an optional job runner. It drives Claude Code in disposable Docker
        containers under spend caps, and opens a pull request when a task is done.
      </p>
      <p>
        It is off by default, and nothing else in the app needs it. To start it with the app,
        turn that on in Settings.
      </p>
      <div class="actions">
        <button
          type="button"
          class="ui-btn primary"
          data-testid="fleet-start"
          disabled={fleetControl.starting}
          onclick={() => void fleetControl.start()}
        >
          <Play size={16} strokeWidth={1.5} aria-hidden="true" />
          {fleetControl.starting ? 'Starting fleet daemon…' : 'Start fleet daemon'}
        </button>
        {#if onopensettings}
          <button type="button" class="ui-btn ghost" onclick={onopensettings}>Open Settings</button>
        {/if}
      </div>
      {#if fleetControl.startError}
        <div class="ui-notice" data-tone="error" role="alert" data-testid="fleet-start-error">
          {fleetControl.startError}
        </div>
      {/if}
    </div>
  {:else}
    <header class="ui-pane-header bar">
      <h1 class="title">Fleet</h1>
      <span class="stats ui-num" data-testid="fleet-stats">
        <span><b>{counts.running}</b> running</span>
        <span class:waiting={counts.needYou > 0}><b>{counts.needYou}</b> {counts.needYou === 1 ? 'needs' : 'need'} you</span>
        <span><b>{counts.total}</b> {counts.total === 1 ? 'unit' : 'units'}</span>
        <span><b>{usd(fleet.totalBurn, 2)}</b> spent</span>
      </span>
      <span class="ui-spacer"></span>
      <span
        class="ui-badge"
        data-tone={daemon ? (daemon.docker ? 'ok' : 'error') : undefined}
        data-testid="health-docker"
        title="Whether the daemon can reach Docker. Real units run in Docker containers."
      >
        {daemon ? (daemon.docker ? 'Docker ready' : 'Docker not running') : 'Docker unknown'}
      </span>
      <span
        class="ui-badge"
        data-tone={daemon ? (daemon.anthropic_key ? 'ok' : 'error') : undefined}
        data-testid="health-key"
        title="Whether ANTHROPIC_API_KEY is set for the daemon. Real units need it."
      >
        {daemon ? (daemon.anthropic_key ? 'API key set' : 'API key missing') : 'API key unknown'}
      </span>
      {#if daemon}
        <span class="ui-badge" data-tone="ok" data-testid="health-daemon" title="fleetd {daemon.version} at {FLEET_ADDRESS}">
          Daemon <span class="mono">{FLEET_ADDRESS}</span>
        </span>
      {:else}
        <span class="ui-badge" data-tone="error" data-testid="health-daemon" title="Nothing is answering at {FLEET_ADDRESS}.">
          Daemon unreachable
        </span>
        <button
          type="button"
          class="ui-icon-btn"
          aria-label="Retry the connection to the fleet daemon"
          title="Retry the connection to the fleet daemon"
          onclick={() => void fleet.reconnect()}
        >
          <RefreshCw size={16} strokeWidth={1.5} />
        </button>
      {/if}
    </header>

    <div class="cols">
      <!-- left: new unit -->
      <aside class="ui-pane form" aria-label="New unit">
        <div class="ui-pane-header">New unit</div>
        <form
          class="ui-pane-body fields"
          onsubmit={(e) => {
            e.preventDefault();
            launch();
          }}
        >
          <div class="field">
            <label class="ui-label" for="fleet-task">Task</label>
            <textarea id="fleet-task" class="ui-textarea" rows="5" bind:value={task}></textarea>
          </div>

          <fieldset class="field">
            <legend class="ui-label">Autonomy tier</legend>
            <div class="seg">
              {#each TIERS as t (t.id)}
                <label>
                  <input type="radio" name="fleet-tier" value={t.id} bind:group={tier} />
                  <span>{t.label}</span>
                </label>
              {/each}
            </div>
            <p class="hint">{tierHint}</p>
          </fieldset>

          <fieldset class="field">
            <legend class="ui-label">Mode</legend>
            <div class="seg">
              <label>
                <input type="radio" name="fleet-mode" value="demo" bind:group={mode} />
                <span>Demo</span>
              </label>
              <label>
                <input type="radio" name="fleet-mode" value="real" bind:group={mode} />
                <span>Real</span>
              </label>
            </div>
            {#if mode === 'real'}
              <p class="hint" data-testid="real-mode-note">
                A real unit needs ANTHROPIC_API_KEY and Docker, and spends real money. You confirm
                it before it starts.
              </p>
            {/if}
          </fieldset>

          <div class="field">
            <label class="ui-label" for="fleet-rounds">Review rounds, at least</label>
            <input id="fleet-rounds" class="ui-input ui-num rounds" type="number" min="1" max="6" bind:value={rounds} />
          </div>

          <button
            type="submit"
            class="ui-btn primary launch"
            data-testid="fleet-launch"
            disabled={fleetControl.launching || !task.trim()}
          >
            {fleetControl.launching ? 'Starting unit…' : mode === 'real' ? 'Start real unit…' : 'Start demo unit'}
          </button>
          {#if fleetControl.launchError}
            <div class="ui-notice" data-tone="error" role="alert" data-testid="fleet-launch-error">
              {fleetControl.launchError}
            </div>
          {/if}
        </form>
      </aside>

      <!-- centre: units -->
      <section class="ui-pane units" aria-label="Units">
        <div class="ui-pane-header">Units</div>
        {#if list.length === 0}
          <div class="ui-empty" data-testid="fleet-no-units">
            <h2>No units yet</h2>
            <p>Describe a task in the form and start a demo unit to see one run from start to finish.</p>
          </div>
        {:else}
          <ul class="ui-pane-body unit-list">
            {#each list as u (u.id)}
              {@const overCap = u.usdCap > 0 && u.cost >= u.usdCap}
              <li>
                <button
                  type="button"
                  class="ui-row unit"
                  class:selected={fleet.selectedId === u.id}
                  aria-current={fleet.selectedId === u.id ? 'true' : undefined}
                  data-testid="unit-row"
                  data-unit-id={u.id}
                  data-phase={u.phase}
                  onclick={() => fleet.select(u.id)}
                >
                  <span class="u-head">
                    <span class="ui-dot" data-tone={phaseTone(u.phase)}></span>
                    <span class="mono u-id">{u.id}</span>
                    <span class="u-phase">{PHASE_LABEL[u.phase] ?? u.phase}</span>
                    {#if u.awaitingSlot}
                      <span class="ui-badge" title="Waiting for a free concurrency slot">Waiting for a slot</span>
                    {/if}
                    {#if u.rateLimited}
                      <span class="ui-badge" title="Backing off through an Anthropic rate limit">Rate limited</span>
                    {/if}
                    <span class="ui-spacer"></span>
                    <span class="u-tier" title="Autonomy tier">{u.tier}</span>
                    <span class="u-cost ui-num" class:over={overCap} title="{usd(u.cost, 3)} spent of a {usd(u.usdCap, 2)} cap">
                      {usd(u.cost, 3)} of {usd(u.usdCap, 0)}
                    </span>
                  </span>
                  <span class="u-task ui-truncate">{u.task}</span>
                  <span class="u-meta ui-num">
                    <span>{((u.tokensIn + u.tokensOut) / 1000).toFixed(1)}k tokens</span>
                    <span>build {u.iters.build}</span>
                    <span>review {u.iters.review}</span>
                    {#if !isTerminal(u.phase)}
                      <span class="u-rail" aria-hidden="true"><i style="width:{progress(u.phase) * 100}%"></i></span>
                    {/if}
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <!-- right: the selected unit -->
      <aside class="ui-pane detail" aria-label="Unit detail">
        {#if !selected}
          <div class="ui-pane-header">Unit</div>
          <div class="ui-empty" data-testid="fleet-no-selection">
            <p>Select a unit to see its activity and controls.</p>
          </div>
        {:else}
          <div class="ui-pane-header">
            <span class="mono d-id ui-truncate">{selected.id}</span>
            <span class="ui-spacer"></span>
            <span class="ui-badge" data-tone={phaseTone(selected.phase)} data-testid="unit-phase">
              {PHASE_LABEL[selected.phase] ?? selected.phase}
            </span>
          </div>

          <div class="d-top">
            {#if canApprove}
              <div class="ui-notice" data-tone="waiting" data-testid="awaiting-approval-indicator">
                Waiting for you to approve the tests. Answer in the dialog.
              </div>
            {/if}

            <div class="cmds">
              <button type="button" class="ui-btn" disabled={!canResume} onclick={() => cmd('resume')} title="Let a halted or parked unit continue">Resume</button>
              <button type="button" class="ui-btn" disabled={!canShip} onclick={() => cmd('ship')} title="Ship the pull request of a unit that is waiting for you">Ship PR</button>
              <button type="button" class="ui-btn" disabled={!canHalt} onclick={() => cmd('halt')} title="Pause this unit; it can be resumed">Halt</button>
              <button type="button" class="ui-btn danger" disabled={isTerminal(selected.phase)} onclick={() => cmd('abandon')} title="Stop this unit for good">Abandon</button>
            </div>

            {#if selected.blocked}
              <div class="ui-notice" data-tone="waiting" data-testid="unit-blocked">Blocked: {selected.blocked}</div>
            {/if}
            {#if selected.error}
              <div class="ui-notice" data-tone="error" data-testid="unit-error">{selected.error}</div>
            {/if}

            {#if selected.oracleFiles.length}
              <div class="block">
                <div class="ui-section-title">Frozen tests</div>
                {#each selected.oracleFiles as f}<div class="line mono">{f}</div>{/each}
              </div>
            {/if}

            {#if selected.findings.length}
              <div class="block">
                <div class="ui-section-title">Review findings</div>
                {#each selected.findings as f}
                  <div class="line"><span class="ui-subtle ui-num">Round {f.round}</span> {f.title}</div>
                {/each}
              </div>
            {/if}

            {#if selected.pr}
              <a class="ui-btn pr" href={selected.pr} target="_blank" rel="noreferrer">
                <ExternalLink size={16} strokeWidth={1.5} aria-hidden="true" />
                Open pull request
              </a>
            {/if}
          </div>

          <div class="ui-section-title">Activity</div>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling region has to be reachable by keyboard) -->
          <div class="log mono" role="log" aria-label="Unit activity" tabindex="0" bind:this={logEl} data-testid="unit-log">
            {#each selected.log as l}
              <div class="ln {l.stream}"><span class="tag">{l.stream}</span><span>{l.line}</span></div>
            {/each}
            {#if selected.result}<div class="ln done"><span class="tag">result</span><span>{selected.result}</span></div>{/if}
          </div>
        {/if}
      </aside>
    </div>
  {/if}
</section>

<style>
  .fleet {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-0);
    container-type: inline-size;
  }
  .actions {
    display: flex;
    gap: var(--sp-2);
  }

  .bar {
    background: var(--surface-1);
    padding-right: var(--sp-3);
  }
  .title {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }
  .stats {
    display: flex;
    gap: var(--sp-3);
    font-weight: 400;
    color: var(--fg-subtle);
    white-space: nowrap;
    overflow: hidden;
  }
  .stats b {
    font-weight: 500;
    color: var(--fg-muted);
  }
  .stats .waiting,
  .stats .waiting b {
    color: var(--st-waiting);
  }

  .cols {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 280px minmax(0, 1fr) 360px;
  }
  .form {
    border-right: 1px solid var(--border);
  }
  .detail {
    border-left: 1px solid var(--border);
  }

  /* ── form ── */
  .fields {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
    padding: var(--sp-3);
  }
  .field {
    display: flex;
    flex-direction: column;
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  .field legend {
    padding: 0;
  }
  .hint {
    margin: var(--sp-1) 0 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .rounds {
    width: 64px;
  }
  .launch {
    align-self: flex-start;
  }
  /* A segmented choice: native radios, drawn as one control. */
  .seg {
    display: flex;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .seg label {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    height: 24px;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    cursor: pointer;
    position: relative;
  }
  .seg label + label {
    border-left: 1px solid var(--border-strong);
  }
  .seg input {
    position: absolute;
    inset: 0;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }
  .seg label:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  .seg label:has(input:checked) {
    background: var(--surface-4);
    color: var(--fg);
    font-weight: 500;
  }
  .seg label:has(input:focus-visible) {
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }

  /* ── units ── */
  .units {
    background: var(--surface-0);
  }
  .unit-list {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .unit {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
    align-items: start;
    padding: 6px var(--sp-3);
    border-bottom: 1px solid var(--border);
  }
  .u-head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
    height: 20px;
  }
  .u-id {
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .u-phase {
    white-space: nowrap;
  }
  .u-tier {
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .u-cost {
    font-size: var(--fs-sm);
    white-space: nowrap;
  }
  .u-cost.over {
    color: var(--st-error);
  }
  .u-task {
    padding-left: var(--sp-4);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .u-meta {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding-left: var(--sp-4);
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  /* How far along the happy path a unit still in flight is. */
  .u-rail {
    flex: none;
    width: 96px;
    height: 2px;
    margin-left: auto;
    border-radius: 1px;
    background: var(--surface-4);
    overflow: hidden;
  }
  .u-rail i {
    display: block;
    height: 100%;
    background: var(--fg-subtle);
    transition: width 0.4s ease;
  }

  /* ── detail ── */
  .d-id {
    font-weight: 500;
    color: var(--fg);
  }
  .d-top {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    max-height: 55%;
    padding: var(--sp-3);
    overflow: auto;
    border-bottom: 1px solid var(--border);
  }
  .cmds {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: var(--sp-1);
  }
  .cmds .ui-btn {
    padding: 0 4px;
  }
  .block .ui-section-title {
    padding: var(--sp-1) 0;
  }
  .line {
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    overflow-wrap: anywhere;
  }
  .pr {
    text-decoration: none;
    align-self: flex-start;
  }
  .log {
    flex: 1;
    min-height: 96px;
    padding: 0 var(--sp-3) var(--sp-3);
    overflow: auto;
    font-size: var(--fs-sm);
    line-height: 1.5;
  }
  .ln {
    display: flex;
    gap: var(--sp-2);
    color: var(--fg-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .ln .tag {
    flex: none;
    width: 6ch;
    color: var(--fg-faint);
  }
  .ln.agent {
    color: var(--fg);
  }
  .ln.system {
    color: var(--fg-subtle);
  }
  .ln.done {
    color: var(--fg);
    font-weight: 500;
  }

  /* A narrow window: slimmer side columns, and the header keeps only the two counts that
     can need action. */
  @container (max-width: 1136px) {
    .cols {
      grid-template-columns: 232px minmax(0, 1fr) 300px;
    }
    .stats span:nth-child(n + 3) {
      display: none;
    }
  }
</style>
