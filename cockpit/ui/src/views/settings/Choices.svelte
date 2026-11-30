<script lang="ts" generics="T extends string">
  // One choice out of a few, each with a line that says what it does.
  interface Props {
    legend: string;
    testid: string;
    value: T;
    options: readonly { id: T; label: string; note?: string }[];
    onchoose: (id: T) => void;
  }
  let { legend, testid, value, options, onchoose }: Props = $props();

  const uid = $props.id();
</script>

<fieldset data-testid={testid}>
  <legend class="ui-label">{legend}</legend>
  {#each options as o (o.id)}
    <div class="option">
      <input
        type="radio"
        id="{uid}-{o.id}"
        name={uid}
        value={o.id}
        checked={value === o.id}
        aria-describedby={o.note ? `${uid}-${o.id}-note` : undefined}
        onchange={() => onchoose(o.id)}
      />
      <div>
        <label for="{uid}-{o.id}">{o.label}</label>
        {#if o.note}<p id="{uid}-{o.id}-note" class="note">{o.note}</p>{/if}
      </div>
    </div>
  {/each}
</fieldset>

<style>
  fieldset {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    padding: 0;
  }
  .option {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
  }
  /* Centred on the first line. */
  input {
    margin-top: calc((1.4em - 13px) / 2);
  }
  .note {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
</style>
