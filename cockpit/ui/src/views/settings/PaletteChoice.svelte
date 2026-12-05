<script lang="ts">
  // The colours: a radio button each, with a sample in the theme in effect.
  import { DEFAULT_PALETTE, PALETTES, type Palette } from '../../lib/preferences.svelte';

  interface Props {
    value: Palette;
    onchoose: (id: Palette) => void;
  }
  let { value, onchoose }: Props = $props();

  const uid = $props.id();

  const NAMES: Record<Palette, { label: string; note: string }> = {
    ink: { label: 'Ink and iris', note: 'Blue-black with a soft violet.' },
    graphite: { label: 'Graphite and blue', note: 'Neutral grey with one clear blue.' },
    mono: { label: 'Black and white', note: 'No accent colour at all.' },
    midnight: { label: 'Midnight', note: 'Navy with a sky blue.' },
    plum: { label: 'Plum and rose', note: 'Aubergine with a muted rose.' },
    slate: { label: 'Slate and lime', note: 'Blue-grey with a yellow-green.' },
    teal: { label: 'Green and teal', note: 'Green-grey with a teal.' },
  };
</script>

<fieldset data-testid="palette">
  <legend class="ui-label">Colours, also of the terminals</legend>
  <div class="all">
    {#each PALETTES as id (id)}
      {@const { label, note } = NAMES[id]}
      <div class="one">
        <label>
          <span class="sample" data-palette={id} aria-hidden="true">
            <span class="side"><i></i><i></i><i></i></span>
            <span class="sheet"><i class="title"></i><i class="bar"><b></b></i><span class="card"><i></i><i></i></span><i class="btn"></i></span>
          </span>
          <span class="name">
            <input
              type="radio"
              name={uid}
              value={id}
              checked={value === id}
              aria-labelledby="{uid}-{id}"
              aria-describedby="{uid}-{id}-note"
              onchange={() => onchoose(id)}
            />
            <span id="{uid}-{id}">{label}</span>
          </span>
        </label>
        <p id="{uid}-{id}-note" class="note">{note}{id === DEFAULT_PALETTE ? ' The default.' : ''}</p>
      </div>
    {/each}
  </div>
</fieldset>

<style>
  fieldset {
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    padding: 0;
  }
  .all {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
    gap: var(--sp-4);
    margin-top: var(--sp-1);
  }
  label {
    display: grid;
    gap: var(--sp-2);
    cursor: pointer;
  }
  .sample {
    display: grid;
    grid-template-columns: 30% minmax(0, 1fr);
    height: 92px;
    border-radius: var(--radius);
    outline: 1px solid var(--border);
    background: var(--surface-1);
    overflow: hidden;
  }
  .one:has(:checked) .sample {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .one:has(:focus-visible) .name {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: var(--radius-sm);
  }
  input:focus-visible {
    outline: none;
  }
  i {
    display: block;
    border-radius: 3px;
  }
  .side {
    display: grid;
    align-content: start;
    gap: 6px;
    padding: 12px 8px;
  }
  .side i {
    height: 5px;
    background: var(--border);
  }
  .side i:first-child {
    background: var(--wait-mark);
    width: 60%;
  }
  .sheet {
    display: grid;
    align-content: start;
    gap: 7px;
    padding: 12px;
    border-top-left-radius: 8px;
    background: var(--surface-0);
  }
  .title {
    width: 62%;
    height: 6px;
    background: var(--fg);
  }
  .bar {
    height: 3px;
    background: var(--bar-track);
  }
  .bar b {
    display: block;
    width: 60%;
    height: 100%;
    border-radius: inherit;
    background: var(--bar);
  }
  .card {
    display: grid;
    gap: 5px;
    padding: 7px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface-2);
  }
  .card i {
    height: 4px;
    background: var(--fg-muted);
  }
  .card i:last-child {
    width: 70%;
    background: var(--fg-subtle);
  }
  .btn {
    justify-self: end;
    width: 26px;
    height: 10px;
    border-radius: 4px;
    background: var(--accent);
  }
  .name {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .note {
    margin: 2px 0 0 calc(13px + var(--sp-2));
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  /* A sample is made of its own colours, or it is none. */
  @media (forced-colors: active) {
    .sample {
      forced-color-adjust: none;
    }
  }
</style>
