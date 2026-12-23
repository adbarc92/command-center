<script lang="ts">
  import { Button } from '../../lib/ui';
  // Every key the app takes, each with a switch that gives it back to the terminal.
  import type { Preferences } from '../../lib/preferences.svelte';
  import { platformShell } from '../../lib/sessions/args';
  import { chordLabel, clashes, type Binding, type Command } from '../../lib/sessions/keys';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const SCOPES: { id: Command['scope']; title: string }[] = [
    { id: 'app', title: 'Anywhere' },
    { id: 'sessions', title: 'While Sessions is in front' },
  ];
  const paste = $derived(
    prefs.platform === 'mac' ? 'Cmd+V pastes' : platformShell() === 'powershell' ? 'Ctrl+V and Ctrl+Shift+V paste' : 'Ctrl+Shift+V pastes',
  );

  const found = $derived(clashes(prefs.keys, prefs.platform));
  const clashing = $derived(new Set(found.flatMap((c) => c.ids)));
  const labelOf = (id: Command['id']) => prefs.binding(id).command.label;
  const defaultOf = (b: Binding) => b.command.chord[prefs.platform];
</script>

<section aria-labelledby="set-keys" data-testid="settings-keyboard">
  <h2 id="set-keys" tabindex="-1">Keyboard</h2>
  <p class="desc">
    These are the keys the app takes; the others go to the terminal that has the keyboard. A key you send to the terminal
    instead still works while the keyboard is somewhere else. In a terminal, {paste}, and Shift+Enter sends a backslash and a
    line end, which starts a new line in Claude Code. Brackets and the backslash are named
    as on a US keyboard; where a layout has them elsewhere, the keys in those places work too.
  </p>

  {#each found as clash (clash.chord)}
    <p class="ui-notice" data-tone="error" data-testid="key-clash">
      {#if clash.reserved}
        {chordLabel(clash.chord, prefs.platform)} belongs to the terminal or the system, so it should not be the key for
        “{clash.ids.map(labelOf).join('” or “')}”.
      {:else}
        {chordLabel(clash.chord, prefs.platform)} is the key for “{clash.ids.map(labelOf).join('” and “')}”. Only the
        first of them runs.
      {/if}
    </p>
  {/each}

  <table>
    <thead>
      <tr><th scope="col">Action</th><th scope="col">Key</th><th scope="col">In a terminal</th></tr>
    </thead>
    {#each SCOPES as scope (scope.id)}
      <tbody>
        <tr><th scope="rowgroup" colspan="3" class="scope">{scope.title}</th></tr>
        {#each prefs.keys.filter((b) => b.command.scope === scope.id) as b (b.command.id)}
          <tr data-testid="key-row" data-command={b.command.id} data-clash={clashing.has(b.command.id) ? '' : undefined}>
            <th scope="row">
              {b.command.label}
              {#if b.note}<span class="note">{b.note}</span>{/if}
            </th>
            <td>
              {#if b.label}<kbd class="ui-kbd">{b.label}</kbd>{:else}<span class="ui-subtle">None</span>{/if}
              {#if b.chord !== defaultOf(b)}
                {@const usual = chordLabel(defaultOf(b), prefs.platform) || 'no key'}
                <Button
                  variant="ghost" small
                  data-testid="key-default"
                  aria-label="Use {usual} again: {b.command.label}"
                  onclick={() => prefs.setKey(b.command.id, { chord: undefined })}
                >
                  Use {usual} again
                </Button>
              {/if}
            </td>
            <td>
              {#if b.command.locked}
                <span class="ui-subtle">Always the app’s, so you can leave it</span>
              {:else if b.label}
                <label>
                  <input
                    type="checkbox"
                    checked={b.terminal}
                    aria-label="Send to terminal instead: {b.label}, {b.command.label}"
                    onchange={(e) => prefs.setKey(b.command.id, { terminal: e.currentTarget.checked })}
                  />
                  Send to terminal instead
                </label>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    {/each}
  </table>
</section>

<style>
  .ui-notice {
    margin: 0;
  }
  table {
    width: 100%;
    border-collapse: collapse;
  }
  th,
  td {
    padding: var(--sp-1) var(--sp-3) var(--sp-1) 0;
    border-top: 1px solid var(--border);
    font-weight: 400;
    text-align: left;
    vertical-align: baseline;
  }
  thead th {
    border-top: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .scope {
    padding-top: var(--sp-3);
    border-top: 0;
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg-muted);
  }
  tr :is(th, td):last-child {
    padding-right: 0;
  }
  .note {
    display: block;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  td {
    white-space: nowrap;
    font-size: var(--fs-sm);
  }
  .ui-kbd {
    color: var(--fg);
  }
  [data-clash] .ui-kbd {
    color: var(--st-error);
    text-decoration: underline wavy;
  }
  label {
    color: var(--fg-muted);
  }
  label input {
    margin-right: var(--sp-1);
    vertical-align: middle;
  }
</style>
