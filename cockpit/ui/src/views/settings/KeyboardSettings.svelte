<script lang="ts">
  // Every key the app takes, each with a switch that gives it back to the terminal.
  import type { Preferences } from '../../lib/preferences.svelte';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();
</script>

<section aria-labelledby="set-keys" data-testid="settings-keyboard">
  <h2 id="set-keys">Keyboard</h2>
  <table>
    <thead>
      <tr><th scope="col">Action</th><th scope="col">Key</th><th scope="col">In a terminal</th></tr>
    </thead>
    <tbody>
      {#each prefs.keys as b (b.command.id)}
        <tr data-testid="key-row" data-command={b.command.id}>
          <td>
            {b.command.label}
            {#if b.command.note}<span class="ui-subtle">{b.command.note}</span>{/if}
          </td>
          <td><kbd class="ui-kbd">{b.label}</kbd></td>
          <td>
            {#if b.command.locked}
              <span class="ui-subtle">Always the app's</span>
            {:else}
              <label>
                <input
                  type="checkbox"
                  checked={b.terminal}
                  aria-label={`Send ${b.label} to the terminal instead`}
                  onchange={(e) => prefs.setKey(b.command.id, { terminal: e.currentTarget.checked })}
                />
                Send to terminal instead
              </label>
            {/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</section>

<style>
  table {
    border-collapse: collapse;
    width: 100%;
  }
  th,
  td {
    padding: var(--sp-1) var(--sp-3) var(--sp-1) 0;
    text-align: left;
  }
  td {
    border-top: 1px solid var(--border);
  }
</style>
