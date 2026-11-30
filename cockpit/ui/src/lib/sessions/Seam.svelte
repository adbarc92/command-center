<script lang="ts">
  // The line under the context strip: the only prominent fuse. It burns while a session has stopped
  // with its cache warm, is dashed once the cache is cold, and else is plain. The strip says the same
  // in words.
  import { seamTicks, type Standing } from './attention';

  interface Props {
    /** Null for a plain terminal, and before anything is known. */
    standing: Standing | null;
  }
  let { standing }: Props = $props();

  const kind = $derived(
    standing?.burning ? 'burn' : standing?.phase === 'cold' && standing.section !== null ? 'cold' : 'none',
  );
  const ticks = $derived(standing?.ttlSeconds ? seamTicks(standing.ttlSeconds) : 0);
</script>

<div
  class="seam"
  data-testid="seam"
  data-kind={kind}
  data-phase={standing?.phase ?? 'none'}
  style:--fuse={standing?.fraction.toFixed(4) ?? '0'}
  aria-hidden="true"
>
  <div class="line">
    {#if kind === 'burn'}
      <!-- A fuse of its own for each session, or it would run from one's length to the next one's. -->
      {#key standing?.id}<i></i>{/key}
      {#each { length: Math.max(0, ticks - 1) }, n}<u style:left={`${((n + 1) / ticks) * 100}%`}></u>{/each}
    {/if}
  </div>
</div>

<style>
  .seam {
    flex: none;
    position: relative;
    height: calc(var(--seam-h) + var(--seam-room));
    padding: 0 var(--gutter);
    background: var(--surface-0);
  }
  .line {
    position: relative;
    height: var(--seam-h);
    border-radius: var(--seam-h);
    overflow: hidden;
  }
  .seam[data-kind='burn'] .line {
    background: var(--fuse-track);
  }
  .seam[data-kind='none'] .line::after {
    content: '';
    position: absolute;
    inset: 1px 0 auto;
    border-top: 1px solid var(--border);
  }
  .seam[data-kind='cold'] .line {
    border-radius: 0;
    border-top: 2px dashed var(--cold);
  }
  /* It is drawn with fills, which the system's own colours would leave out. */
  @media (forced-colors: active) {
    .seam {
      forced-color-adjust: none;
    }
  }
  i {
    position: absolute;
    inset: 0;
    background: var(--wait-mark);
    transform: scaleX(var(--fuse));
    transform-origin: left;
    transition: transform 1s linear;
  }
  .seam[data-phase='last'] i {
    background: var(--urgent);
  }
  u {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    margin-left: -1px;
    background: var(--surface-0);
  }
</style>
