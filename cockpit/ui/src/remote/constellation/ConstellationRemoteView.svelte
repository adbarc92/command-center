<script lang="ts">
  import PlainText from '../PlainText.svelte';
  import type { ConstellationSnapshot } from '../tasks/types';

  let { snapshot, loading }: { snapshot: ConstellationSnapshot | null; loading: boolean } = $props();
  let selectedId = $state<string | null>(null);
  const efforts = $derived(snapshot?.efforts ?? []);
  const selected = $derived(efforts.find((effort) => effort.id === selectedId) ?? efforts[0]);
  // Keep touch targets separate. Selecting an effort beyond this orbit brings it into view.
  const positions = [[77, 90], [250, 57], [162, 142], [147, 34], [281, 126], [36, 151], [50, 32], [215, 110]];
  const orbit = $derived(efforts.indexOf(selected) < positions.length
    ? efforts.slice(0, positions.length)
    : [...efforts.slice(0, positions.length - 1), selected]);
  const stars = Array.from({ length: 92 }, (_, i) => ({
    x: (i * 113 + i * i * 7) % 319, y: (i * i * 17 + 37 * i) % 179,
  }));
</script>

<section class="rc-panel" data-testid="constellation-view">
  {#if !snapshot?.online}
    <p class="rc-muted">{loading ? 'Loading efforts…' : 'Constellation is offline. Checklist and Swipe still work.'}</p>
  {:else if !selected}
    <p class="rc-muted">No efforts on the map yet.</p>
  {:else}
    <div class="sky">
      <svg viewBox="0 0 320 180" aria-hidden="true">
        {#each stars as star, i (i)}
          <circle cx={star.x} cy={star.y} r={i % 4 === 0 ? 1 : 0.55} fill="#abc7ff" />
        {/each}
        <g transform="rotate(-13 160 90)" fill="none" stroke="#5673a9" stroke-width="0.7">
          <ellipse cx="160" cy="90" rx="85" ry="46" />
          <ellipse cx="160" cy="90" rx="145" ry="64" stroke-dasharray="3 4" />
        </g>
        {#each orbit as effort, i (effort.id)}
          <path d={'M160 90 L' + positions[i].join(' ')} stroke={selected.id === effort.id ? '#9fc4ff' : '#425983'} />
        {/each}
        <path d="M160 76l3 11 11 3-11 3-3 11-3-11-11-3 11-3z" fill="#f6faff" />
      </svg>
      {#each orbit as effort, i (effort.id)}
        <button
          class="node"
          style:left={positions[i][0] / 3.2 + '%'}
          style:top={positions[i][1] / 1.8 + '%'}
          class:starving={effort.starving}
          class:active={effort.active_ai}
          aria-pressed={selected.id === effort.id}
          aria-label={effort.title}
          onclick={() => selectedId = effort.id}
        >{i + 1}</button>
      {/each}
    </div>
    <div aria-live="polite">
      <strong><PlainText text={selected.title} /></strong>
      <div class="rc-muted">
        <PlainText text={selected.status} />
        {#if selected.starving} · Starving{/if}
        {#if selected.active_ai} · AI active{/if}
      </div>
    </div>
    <h2>Efforts · {efforts.length}</h2>
    {#each efforts as effort (effort.id)}
      {@const index = orbit.indexOf(effort)}
      <button class="effort rc-tap" aria-pressed={selected.id === effort.id} onclick={() => selectedId = effort.id}>
        <span class="number">{index >= 0 ? index + 1 : '·'}</span>
        <PlainText text={effort.title} />
        {#if effort.starving}<small>Starving</small>
        {:else if effort.active_ai}<small>AI active</small>{/if}
      </button>
    {/each}
  {/if}
</section>

<style>
  .sky { position: relative; overflow: hidden; border-radius: 12px; background: radial-gradient(ellipse, #1e3964, #0a1024 72%); }
  svg { display: block; width: 100%; }
  button { cursor: pointer; color: inherit; font: inherit; background: transparent; border: 0; }
  .node { position: absolute; transform: translate(-50%, -50%); width: 44px; height: 44px; font-size: 13px; color: #09152c; font-weight: 700; --star: #a7ceff; }
  .node.active { --star: #75ecc7; }
  .node.starving { --star: #ffca75; }
  .node::before { content: ''; position: absolute; inset: 11px; border-radius: 50%; background: var(--star); box-shadow: 0 0 14px var(--star); z-index: -1; }
  .node[aria-pressed=true]::before { outline: 1.5px solid white; outline-offset: 4px; }
  .effort { display: flex; align-items: center; gap: 10px; padding: 8px; text-align: left; border-radius: 8px; }
  .effort[aria-pressed=true] { background: var(--rc-surface-2); }
  .number { color: var(--rc-accent); }
  small { margin-left: auto; white-space: nowrap; color: var(--rc-muted); }
</style>
