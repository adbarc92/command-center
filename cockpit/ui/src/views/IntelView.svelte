<script lang="ts">
  // Strategy & Intel: the charter and its drift checks, scorecards, digests and triggers, as the
  // local files have them. Opening it or refreshing it reads files; it asks no model and no server.
  //
  // What the files say is untrusted. Markdown goes through `renderMarkdown`, which sanitises it, and
  // a click on a link in it never navigates the app window.
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import { onMount } from 'svelte';
  import { inTauri } from '../lib/config.svelte';
  import { intelView, type IntelViewStore } from '../lib/intel/store.svelte';
  import type { DriftStatus, DriftSummary, IntelCard } from '../lib/intel/types';
  import { formatElapsed } from '../lib/radar/logic';
  import { createTauriApi } from '../lib/sessions/api';
  import type { FileLink } from '../lib/sessions/file-links';
  import { errorText } from '../lib/sessions/format';
  import { followLink } from '../lib/sessions/link-click';
  import { renderMarkdown } from '../lib/sessions/markdown';
  import { workbench } from '../lib/shell/workbench.svelte';
  import { Badge, Button } from '../lib/ui';

  let { intel = intelView }: { intel?: IntelViewStore } = $props();

  type Tone = 'ok' | 'waiting' | 'error' | undefined;
  type SortKey = 'updated' | 'verdict' | 'grade' | 'title';

  const FILTERS = ['ALL', 'GO', 'WATCH', 'KILL', 'stage-0', 'stage-1'] as const;
  type Filter = (typeof FILTERS)[number];
  const VERDICT_ORDER = ['GO', 'WATCH', 'KILL'];

  const uid = $props.id();
  let filter = $state<Filter>('ALL');
  let sortKey = $state<SortKey>('updated');
  let openCard = $state<string | null>(null);
  let showDrift = $state(false);
  /** Null for the newest, whichever that is after a refresh. */
  let digestPath = $state<string | null>(null);
  /** What following a link came to, when there is something to say. */
  let notice = $state<string | null>(null);

  const snapshot = $derived(intel.snapshot);
  const charter = $derived(snapshot?.charter ?? null);
  const drift = $derived(snapshot?.drift ?? null);
  const cards = $derived(snapshot?.cards ?? []);
  const funnel = $derived(snapshot?.funnelSummary);
  const digests = $derived(snapshot?.digests ?? []);
  const shownCards = $derived(sortCards(cards.filter((card) => matches(card, filter)), sortKey));
  const digestIndex = $derived(Math.max(0, digests.findIndex((digest) => digest.path === digestPath)));
  const selectedDigest = $derived(digests[digestIndex] ?? null);
  const nothingFound = $derived(!charter && !drift && cards.length === 0 && digests.length === 0);

  onMount(() => {
    void intel.load();
  });

  function back() {
    workbench.show('sessions');
  }

  function openPaths() {
    workbench.show('settings', { tab: 'advanced' });
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || workbench.blocked) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select')) return;
    event.preventDefault();
    back();
  }

  // ── scorecards ─────────────────────────────────────────────────────────────
  const verdictOf = (card: IntelCard) => card.verdict.trim().toUpperCase();

  function matches(card: IntelCard, by: Filter): boolean {
    if (by === 'ALL') return true;
    if (by === 'stage-0' || by === 'stage-1') {
      return (card.stage ?? '').toLowerCase().split(/[\s_-]+/).filter(Boolean).join('-') === by;
    }
    return verdictOf(card) === by;
  }

  /** The snapshot has them by date already, and what is equal here stays in that order. */
  function sortCards(list: IntelCard[], key: SortKey): IntelCard[] {
    if (key === 'updated') return list;
    const rank = (card: IntelCard) => {
      const at = VERDICT_ORDER.indexOf(verdictOf(card));
      return at < 0 ? VERDICT_ORDER.length : at;
    };
    return [...list].sort((a, b) => {
      if (key === 'verdict') return rank(a) - rank(b);
      if (key === 'title') return a.title.localeCompare(b.title);
      if (!a.grade || !b.grade) return Number(!a.grade) - Number(!b.grade);
      return a.grade.localeCompare(b.grade, undefined, { numeric: true });
    });
  }

  function verdictTone(card: IntelCard): Tone {
    const verdict = verdictOf(card);
    return verdict === 'GO' ? 'ok' : verdict === 'WATCH' ? 'waiting' : verdict === 'KILL' ? 'error' : undefined;
  }

  const words = (key: string) => key.replace(/_/g, ' ');

  function valueText(value: unknown): string {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'number') return value.toLocaleString('en-US');
    if (typeof value === 'string') return value;
    return JSON.stringify(value);
  }

  // ── charter ────────────────────────────────────────────────────────────────
  function freezeCountdown(days: number): string {
    const count = Math.abs(days);
    const unit = count === 1 ? 'day' : 'days';
    if (days === 0) return 'ends today';
    return days > 0 ? `${count} ${unit} left` : `ended ${count} ${unit} ago`;
  }

  /** Only a clean result says "0 drift": what could not be checked is not known to be clean. */
  function driftLabel(summary: DriftSummary): string {
    if (summary.status === 'CLEAN') return '0 drift';
    return summary.status === 'DRIFT' ? `${summary.driftCount} drift` : 'INDETERMINATE';
  }

  function driftTone(status: DriftStatus): Tone {
    return status === 'CLEAN' ? 'ok' : status === 'DRIFT' ? 'waiting' : undefined;
  }

  // ── Markdown ───────────────────────────────────────────────────────────────
  /** Sanitised HTML, or null when there is none and the text is to be shown as it is. */
  function htmlOf(source: string): string | null {
    return renderMarkdown(source)?.trim() || null;
  }

  async function openFile(file: FileLink, from: string): Promise<string | null> {
    if (!inTauri()) return 'Files open in the desktop app only.';
    const folder = from.replace(/[\\/][^\\/]*$/, '');
    try {
      return (await createTauriApi().openInEditor(file.path, file.line, file.col, folder || undefined)).note;
    } catch (error) {
      return errorText(error);
    }
  }

  async function onLinkClick(event: MouseEvent, from: string) {
    const said = await followLink(event, (file) => openFile(file, from));
    if (said !== undefined) notice = said;
  }
</script>

<svelte:window onkeydown={onKeydown} />

<!-- `from` is the file the text is in: a relative link in it starts there. -->
{#snippet prose(source: string, from: string, label: string, testid?: string)}
  {@const html = htmlOf(source)}
  <!-- Its links take the keys themselves: a click on one comes here. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div
    class="prose"
    class:plain={html === null}
    role="region"
    aria-label={label}
    data-testid={testid}
    onclick={(event) => onLinkClick(event, from)}
    onauxclick={(event) => onLinkClick(event, from)}
  >
    {#if html !== null}{@html html}{:else}{source}{/if}
  </div>
{/snippet}

{#snippet facts(title: string, entries: [string, unknown][])}
  {#if entries.length > 0}
    <div class="facts">
      <h3>{title}</h3>
      <dl>
        {#each entries as [key, value] (key)}
          <div>
            <dt>{words(key)}</dt>
            <dd class="mono ui-num">{valueText(value)}</dd>
          </div>
        {/each}
      </dl>
    </div>
  {/if}
{/snippet}

{#snippet note(title: string, text: string | null)}
  {#if text}
    <div class="note">
      <h3>{title}</h3>
      <p>{text}</p>
    </div>
  {/if}
{/snippet}

<section class="intel" data-testid="intel-view" aria-label="Strategy & Intel">
  <div class="sheet">
    <header class="page-head">
      <div class="title-group">
        <button
          type="button"
          class="ui-icon-btn"
          data-testid="intel-back"
          aria-label="Back to sessions"
          title="Back to sessions (Escape)"
          onclick={back}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        <div class="title-stack">
          <h1>Strategy &amp; Intel</h1>
          <div class="line">
            <Badge tone="ok">Zero-token</Badge>
            <span class="quiet mono ui-num" data-testid="intel-elapsed">
              {#if snapshot}
                {formatElapsed(snapshot.elapsedMs)} · cache {snapshot.cacheStats.hits}/{snapshot.cacheStats.hits +
                  snapshot.cacheStats.misses} hit ({snapshot.cacheStats.misses} miss)
              {:else}
                —
              {/if}
            </span>
          </div>
        </div>
      </div>

      <div class="line">
        <Button
          variant="ghost"
          small
          data-testid="intel-paths"
          title="Settings → Advanced → Strategy & Intel Paths"
          onclick={openPaths}
        >
          Paths
        </Button>
        <Button
          small
          data-testid="intel-refresh"
          title="Read the local files again"
          disabled={intel.loading}
          onclick={() => void intel.load(true)}
        >
          <RefreshCw size={13} class={intel.loading ? 'intel-spin' : ''} aria-hidden="true" />
          <span>{intel.loading ? 'Scanning…' : 'Refresh'}</span>
        </Button>
      </div>
    </header>

    {#if intel.error}
      <p class="ui-notice banner" data-tone="error" role="alert" data-testid="intel-error">{intel.error}</p>
    {/if}
    {#if notice}
      <p class="ui-notice banner" role="status" data-testid="intel-notice">{notice}</p>
    {/if}

    {#if !snapshot}
      {#if !intel.error}
        <p class="quiet banner">Reading local files…</p>
      {/if}
    {:else if !snapshot.configured}
      <div class="band pad" data-testid="intel-unconfigured">
        <h2>Set up Strategy &amp; Intel</h2>
        <p class="quiet">
          Choose your charter, scorecards, digests and drift rules in Settings → Advanced → Strategy &amp; Intel Paths.
          Any one of them is enough to start. The files are read on this computer only.
        </p>
        <div><Button variant="primary" small data-testid="intel-setup" onclick={openPaths}>Open settings</Button></div>
      </div>
    {:else}
      {#if snapshot.warnings.length > 0}
        <ul class="ui-notice warnings" data-tone="waiting" data-testid="intel-warnings">
          {#each snapshot.warnings as warning, i (i)}
            <li>{warning}</li>
          {/each}
        </ul>
      {/if}

      {#if nothingFound}
        <p class="quiet banner" data-testid="intel-empty">
          Nothing was found at the paths you set. Add files there, or change the paths in Settings.
        </p>
      {/if}

      {#if charter || drift}
        <section class="band pad charter" data-testid="intel-charter-strip" aria-label="Charter">
          <div class="charter-line">
            {#if charter}
              <h2 title={charter.path}>{charter.title ?? 'Charter'}</h2>
              {#if charter.updated}<span class="quiet ui-num">Updated {charter.updated}</span>{/if}
              {#if charter.freezeUntil}
                <span class="quiet ui-num" data-testid="intel-freeze">
                  Freeze until {charter.freezeUntil}{#if charter.freezeDaysRemaining !== null}{' · '}<strong
                      >{freezeCountdown(charter.freezeDaysRemaining)}</strong
                    >{/if}
                </span>
              {/if}
            {:else}
              <h2>Drift checks</h2>
            {/if}
            {#if drift}
              <button
                type="button"
                class="drift-toggle"
                data-testid="intel-drift-toggle"
                aria-expanded={showDrift}
                aria-controls={showDrift ? `${uid}-drift` : undefined}
                onclick={() => (showDrift = !showDrift)}
              >
                <Badge tone={driftTone(drift.status)} data-testid="intel-drift-badge">
                  {#if drift.status === 'DRIFT'}<TriangleAlert size={12} aria-hidden="true" />{/if}
                  {driftLabel(drift)}
                </Badge>
                <span class="quiet ui-num">{drift.cleanCount} of {drift.totalRules} rules clean</span>
                <ChevronRight size={14} class={showDrift ? 'intel-chev open' : 'intel-chev'} aria-hidden="true" />
              </button>
            {/if}
          </div>

          {#if drift && showDrift}
            <ul class="rules" id="{uid}-drift" data-testid="intel-drift-details">
              {#each drift.results as rule, i (i)}
                <li>
                  <Badge tone={driftTone(rule.status)}>{rule.status}</Badge>
                  <div class="rule-text">
                    <span>{rule.description ?? rule.id}</span>
                    <span class="quiet">{rule.message}</span>
                    {#if rule.targetPath}<span class="quiet mono">{rule.targetPath}</span>{/if}
                  </div>
                </li>
              {:else}
                <li class="quiet">No rules were checked.</li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}

      {#if cards.length > 0}
        <section class="block" data-testid="intel-scorecards" aria-label="Scorecards">
          <div class="block-head">
            <h2>Scorecards</h2>
            <span class="quiet ui-num">{shownCards.length} of {cards.length}</span>
            <div class="pills" role="group" aria-label="Filter scorecards">
              {#each FILTERS as option (option)}
                <button
                  type="button"
                  class="pill"
                  class:active={filter === option}
                  data-testid="intel-filter-{option}"
                  aria-pressed={filter === option}
                  onclick={() => (filter = option)}
                >
                  {option === 'ALL' ? 'All' : option}
                </button>
              {/each}
            </div>
            <label class="picker">
              <span class="quiet">Sort by</span>
              <select class="ui-select" data-testid="intel-sort" bind:value={sortKey}>
                <option value="updated">Updated</option>
                <option value="verdict">Verdict</option>
                <option value="grade">Grade</option>
                <option value="title">Title</option>
              </select>
            </label>
          </div>

          {#if funnel}
            {@const stages = Object.entries(funnel.stageCounts)}
            <div class="line ui-num" role="group" aria-label="Funnel summary" data-testid="intel-funnel-summary">
              <Badge tone="ok">GO {funnel.goCount}</Badge>
              <Badge tone="waiting">WATCH {funnel.watchCount}</Badge>
              <Badge tone="error">KILL {funnel.killCount}</Badge>
              {#if stages.length}
                <div class="line" role="group" aria-label="Stage counts">
                  {#each stages as [stage, count] (stage)}
                    <Badge><span title={stage}><span class="stage">{stage}</span>: {count}</span></Badge>
                  {/each}
                </div>
              {/if}
              {#if funnel.vaultFedCount > 0}
                <Badge>Vault-fed {funnel.vaultFedCount}</Badge>
              {/if}
              <div class="line budget">
                <span class="quiet">Weekly focus budget</span>
                <Badge
                  tone={funnel.budgetExceeded ? 'error' : funnel.budgetWarning ? 'waiting' : undefined}
                  data-testid="intel-focus-budget"
                  title="Active minutes exclude KILL cards. Warning at {funnel.reserveMinutes} minutes."
                >
                  {#if funnel.budgetExceeded || funnel.budgetWarning}
                    <TriangleAlert size={12} role="img" aria-label={funnel.budgetExceeded ? 'Budget exceeded' : 'Reserve reached'} />
                  {/if}
                  {funnel.activeLoggedMinutes}/{funnel.budgetMinutes} min/wk
                </Badge>
              </div>
            </div>
          {/if}

          {#if shownCards.length === 0}
            <p class="quiet banner">No scorecards match this filter.</p>
          {:else}
            <ul class="band cards">
              {#each shownCards as card, i (card.cardPath)}
                {@const expanded = openCard === card.cardPath}
                <li>
                  <button
                    type="button"
                    class="card-row"
                    data-testid="intel-card-row"
                    aria-expanded={expanded}
                    aria-controls={expanded ? `${uid}-card-${i}` : undefined}
                    onclick={() => (openCard = expanded ? null : card.cardPath)}
                  >
                    <ChevronRight size={14} class={expanded ? 'intel-chev open' : 'intel-chev'} aria-hidden="true" />
                    <span><Badge tone={verdictTone(card)}>{card.verdict}</Badge></span>
                    <span class="card-title">{card.title}</span>
                    <span class="quiet card-domain">{card.domain ?? '—'}</span>
                    <span class="quiet">{card.stage ?? '—'}</span>
                    <span class="mono" title="Grade">{card.grade ?? '—'}</span>
                    <span class="quiet ui-num card-date">
                      {card.updated ?? '—'}
                      {#if card.stale}<Badge data-testid="intel-card-stale">STALE</Badge>{/if}
                    </span>
                  </button>

                  {#if expanded}
                    <div class="drawer" id="{uid}-card-{i}" data-testid="intel-card-drawer">
                      {#if card.summary}<p class="summary">{card.summary}</p>{/if}
                      <div class="columns">
                        {@render facts('Scores', Object.entries(card.scores))}
                        {@render facts('Metrics', Object.entries(card.metrics))}
                      </div>
                      {@render note('Dissent', card.dissent)}
                      {@render note('Next gate', card.nextGate)}
                      <div class="drawer-foot">
                        <span class="quiet mono source">{card.sourcePath ?? card.cardPath}</span>
                        {#if verdictOf(card) === 'GO'}
                          <Button small data-testid="intel-spinoff-btn" onclick={() => intel.openSpinoff(card)}>
                            Spinoff
                          </Button>
                        {/if}
                      </div>
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}

      {#if selectedDigest}
        <section class="block" data-testid="intel-digests" aria-label="Digests">
          <div class="block-head">
            <h2>Digests</h2>
            <Badge tone={selectedDigest.stale ? 'waiting' : 'ok'} data-testid="intel-digest-freshness">
              {selectedDigest.stale ? 'STALE >48h' : `Updated ${selectedDigest.ageHours}h ago`}
            </Badge>
            <label class="picker">
              <span class="quiet">Digest</span>
              <select
                class="ui-select"
                data-testid="intel-digest-select"
                value={String(digestIndex)}
                onchange={(event) => {
                  const index = Number(event.currentTarget.value);
                  digestPath = index === 0 ? null : (digests[index]?.path ?? null);
                }}
              >
                {#each digests as digest, i (digest.path)}
                  <option value={String(i)}>{digest.filename.replace(/\.md$/i, '')}</option>
                {/each}
              </select>
            </label>
          </div>
          <div class="band pad">
            {@render prose(selectedDigest.markdown, selectedDigest.path, 'Digest text', 'intel-digest-body')}
          </div>
        </section>
      {/if}

      {#if charter?.triggersMarkdown}
        <section class="block" data-testid="intel-triggers" aria-label="Triggers">
          <div class="block-head">
            <h2>{charter.triggersHeading ?? 'Triggers'}</h2>
          </div>
          <div class="band pad">
            {@render prose(charter.triggersMarkdown, charter.path, 'Trigger text')}
          </div>
        </section>
      {/if}
    {/if}
  </div>
</section>

<style>
  .intel {
    container-type: inline-size;
    height: 100%;
    overflow: auto;
    background: var(--surface-0);
    color: var(--fg);
  }

  .sheet {
    max-width: 1200px;
    margin: 0 auto;
    padding: var(--sp-4) var(--sp-5) var(--sp-5);
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }

  .page-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    padding-bottom: var(--sp-3);
    border-bottom: 1px solid var(--border);
  }

  .title-group,
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }

  .budget {
    margin-left: auto;
  }

  .stage {
    display: inline-block;
    vertical-align: bottom;
    max-width: 20ch;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .title-stack {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  h1 {
    margin: 0;
    font-size: var(--fs-title);
    font-weight: 600;
    line-height: 1.15;
    letter-spacing: -0.01em;
  }

  h2 {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
  }

  h3 {
    margin: 0 0 var(--sp-1);
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg-subtle);
  }

  .mono {
    font-family: var(--font-mono);
  }

  .quiet {
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }

  .banner {
    margin: 0;
  }

  .warnings {
    display: block;
    margin: 0;
    padding-left: var(--sp-5);
  }

  .band {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
  }

  .pad {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-3) var(--sp-4);
  }

  .pad > p {
    margin: 0;
  }

  .charter {
    border-left: 3px solid var(--accent);
  }

  .charter-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2) var(--sp-4);
  }

  .charter-line strong {
    font-weight: 600;
    color: var(--fg);
  }

  .drift-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    margin-left: auto;
    padding: 2px var(--sp-2);
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--fg);
    cursor: pointer;
  }

  .drift-toggle:hover,
  .card-row:hover {
    background: var(--row-hover);
  }

  .intel :global(.intel-chev) {
    flex: none;
    color: var(--fg-muted);
    transition: transform var(--dur-fast) var(--ease-out);
  }

  .intel :global(.intel-chev.open) {
    transform: rotate(90deg);
  }

  .rules,
  .cards {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .rules {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding-top: var(--sp-3);
    border-top: 1px solid var(--border-subtle);
  }

  .rules li {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-3);
  }

  .rule-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }

  .block {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }

  .block-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }

  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-left: var(--sp-2);
  }

  .pill {
    height: var(--control-sm-h);
    padding: 0 var(--sp-3);
    border: 1px solid var(--border);
    border-radius: 99px;
    background: transparent;
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg-muted);
    cursor: pointer;
  }

  .pill:hover {
    background: var(--row-hover);
    color: var(--fg);
  }

  .pill.active {
    border-color: var(--accent);
    background: var(--accent-wash);
    color: var(--fg);
  }

  .picker {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
    margin-left: auto;
  }

  .picker .ui-select {
    height: var(--control-sm-h);
    font-size: var(--fs-xs);
  }

  .cards {
    overflow: hidden;
  }

  .cards > li + li {
    border-top: 1px solid var(--border-subtle);
  }

  .card-row {
    display: grid;
    grid-template-columns: 14px 72px minmax(0, 2.4fr) minmax(0, 1fr) 72px 44px 156px;
    align-items: center;
    gap: var(--sp-3);
    width: 100%;
    padding: var(--sp-2) var(--sp-3);
    border: 0;
    background: transparent;
    font-size: var(--fs-sm);
    color: var(--fg);
    text-align: left;
    cursor: pointer;
  }

  .card-row:focus-visible {
    outline-offset: -2px;
  }

  .card-title {
    font-size: var(--fs-row);
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .card-domain {
    overflow-wrap: anywhere;
  }

  .card-date {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--sp-2);
  }

  .drawer {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-3) var(--sp-4) var(--sp-3) calc(var(--sp-3) * 2 + 14px);
    border-top: 1px solid var(--border-subtle);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }

  .summary,
  .note p {
    margin: 0;
    max-width: 76ch;
  }

  .columns {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: var(--sp-3) var(--sp-5);
  }

  .facts dl {
    margin: 0;
  }

  .facts dl > div {
    display: flex;
    justify-content: space-between;
    gap: var(--sp-3);
    padding: 2px 0;
    border-bottom: 1px solid var(--border-subtle);
  }

  .facts dt {
    color: var(--fg-muted);
  }

  .facts dd {
    margin: 0;
    text-align: right;
  }

  .drawer-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
  }

  .source {
    min-width: 0;
    font-size: var(--fs-xs);
  }

  .prose {
    max-width: 84ch;
    font-size: var(--fs-read);
    line-height: var(--lh-read);
    overflow-wrap: anywhere;
  }

  .prose.plain {
    white-space: pre-wrap;
  }

  .prose :global(:is(h1, h2, h3, h4, h5, h6)) {
    margin: 1.1em 0 0.4em;
    font-size: var(--fs-md);
    font-weight: 600;
    line-height: 1.3;
  }

  .prose :global(:is(h1, h2)) {
    font-size: var(--fs-lg);
  }

  .prose :global(:is(p, ul, ol, pre, table, blockquote)) {
    margin: 0 0 0.7em;
  }

  .prose > :global(:first-child) {
    margin-top: 0;
  }

  .prose > :global(:last-child) {
    margin-bottom: 0;
  }

  .prose :global(:is(ul, ol)) {
    padding-left: 1.5em;
  }

  .prose :global(a) {
    color: var(--accent);
  }

  .prose :global(:is(code, pre)) {
    background: var(--code-bg);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
  }

  .prose :global(pre) {
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius-sm);
    overflow: auto;
  }

  .prose :global(table) {
    display: block;
    border-collapse: collapse;
    overflow: auto;
  }

  .prose :global(:is(th, td)) {
    padding: 4px var(--sp-2);
    border: 1px solid var(--border);
    text-align: left;
  }

  .prose :global(blockquote) {
    padding-left: var(--sp-3);
    border-left: 3px solid var(--border-strong);
    color: var(--fg-muted);
  }

  :global(.intel-spin) {
    animation: intel-spin 900ms linear infinite;
  }

  @keyframes intel-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @container (max-width: 860px) {
    .sheet {
      padding: var(--sp-3);
    }

    .card-row {
      grid-template-columns: 14px auto minmax(0, 1fr) auto;
    }

    .card-title {
      grid-column: 3 / -1;
    }

    .card-domain {
      grid-column: 2 / 4;
    }
  }
</style>
