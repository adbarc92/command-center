<script lang="ts">
  // A profile's key: typed once into a password field, sent to the backend, and never shown again.
  // The backend keeps it in the system's credential store and asks the operator, in a native dialog,
  // before it saves or replaces one. Nothing can be read back or copied out of this field.
  import { appConfig } from '../../lib/config.svelte';
  import { providerKeys, type KeyStatus, type ProviderKeysBackend } from '../../lib/providers';

  interface Props {
    profileId: string;
    variable: string;
    /** A local server with authentication off needs none. */
    optional: boolean;
    backend?: ProviderKeysBackend;
  }

  let { profileId, variable, optional, backend = providerKeys }: Props = $props();

  let status = $state<KeyStatus | null>(null);
  let replacing = $state(false);
  let busy = $state(false);
  let error = $state<string | null>(null);
  // The only place a key is held in the window, and only until it is sent.
  let typed = $state('');
  let input = $state<HTMLInputElement | null>(null);

  async function refresh(): Promise<void> {
    try {
      status = await backend.status(profileId, variable);
      error = null;
    } catch (err) {
      status = null;
      error = err instanceof Error ? err.message : String(err);
    }
  }

  $effect(() => {
    void profileId;
    void variable;
    replacing = false;
    typed = '';
    void refresh();
  });

  function clear(): void {
    typed = '';
    if (input) input.value = '';
  }

  async function save(): Promise<void> {
    const value = typed;
    clear();
    if (!value.trim()) return;
    busy = true;
    try {
      // The backend reads the saved profile: what the form changed must be on disk first.
      await appConfig.settled();
      appConfig.adopt(await backend.set(profileId, variable, value));
      replacing = false;
      await refresh();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  async function remove(): Promise<void> {
    busy = true;
    try {
      await appConfig.settled();
      appConfig.adopt(await backend.remove(profileId, variable));
      await refresh();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  /** Nothing leaves the field: no copy, no cut, no drag. Pasting in is allowed. */
  function block(e: Event): void {
    e.preventDefault();
  }
</script>

<div class="field" data-testid="provider-key">
  <span class="ui-label">Key <span class="mono">{variable}</span>{optional ? ' (optional)' : ''}</span>
  {#if status?.saved && !replacing}
    <div class="row">
      <span class="saved" data-testid="provider-key-saved">Saved in {status.store}</span>
      <span class="ui-spacer"></span>
      <button type="button" class="ui-btn" data-testid="provider-key-replace" disabled={busy} onclick={() => (replacing = true)}>Replace</button>
      <button type="button" class="ui-btn danger" data-testid="provider-key-remove" disabled={busy} onclick={remove}>Remove</button>
    </div>
  {:else}
    <form
      class="row"
      onsubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        bind:this={input}
        class="ui-input mono"
        type="password"
        autocomplete="off"
        spellcheck="false"
        aria-label="Key for {variable}"
        data-testid="provider-key-input"
        bind:value={typed}
        oncopy={block}
        oncut={block}
        ondragstart={block}
      />
      <button type="submit" class="ui-btn primary" data-testid="provider-key-save" disabled={busy || !typed.trim()}>Save key</button>
      {#if replacing}
        <button
          type="button"
          class="ui-btn"
          onclick={() => {
            clear();
            replacing = false;
          }}>Cancel</button
        >
      {/if}
    </form>
  {/if}
  <p class="hint">
    Kept in the system's credential store, never in the settings file. Vantage asks before it saves or replaces a key,
    and cannot show it again.
  </p>
  {#if error}<p class="hint error" role="alert" data-testid="provider-key-error">{error}</p>{/if}
</div>

<style>
  .field {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .row .ui-input {
    flex: 1;
  }
  .saved {
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .hint {
    margin: var(--sp-1) 0 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .error {
    color: var(--danger, var(--fg));
  }
</style>
