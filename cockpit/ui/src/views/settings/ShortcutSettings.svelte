<script lang="ts">
  import { onMount } from 'svelte';
  import { Button, Modal } from '../../lib/ui';
  import type { ShortcutApi, ShortcutSetup } from '../../lib/remote/api';

  let { api, listening }: { api: ShortcutApi; listening: boolean } = $props();
  let active = $state(false);
  let busy = $state(true);
  let setup = $state<ShortcutSetup | null>(null);
  let error = $state('');
  let notice = $state('');

  async function run(action: 'status' | 'create' | 'revoke') {
    busy = true;
    error = '';
    notice = '';
    try {
      if (action === 'status') active = await api.status();
      if (action === 'create') {
        setup = await api.create('iOS Shortcut');
        active = true;
      }
      if (action === 'revoke') {
        await api.revoke();
        active = false;
        setup = null;
      }
    } catch {
      error = 'Could not ' + (action === 'status' ? 'check' : action) + ' the shortcut token.';
    } finally {
      busy = false;
    }
  }

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      notice = label + ' copied.';
    } catch {
      notice = 'Clipboard unavailable. Select and copy the text above.';
    }
  }
  onMount(() => { void run('status'); });
</script>

<p>{active ? 'Token active. Replacing it disconnects the old shortcut.' : 'A token lets a shortcut submit captures only.'}
  {#if !listening} Turn on Remote Control to create a token.{/if}
</p>
<div class="actions">
  <Button disabled={busy || !listening} onclick={() => run('create')}>
    {active ? 'Replace iOS Shortcut Token' : 'Create iOS Shortcut Token'}
  </Button>
  {#if active}
    <Button variant="danger" disabled={busy} onclick={() => run('revoke')}>Revoke token</Button>
  {/if}
</div>
{#if error}<p role="alert">{error}</p>{/if}

{#if setup}
  <Modal title="Set up your iOS Shortcut" onclose={() => setup = null} wide>
    <p>This token appears only once. Anyone with it can submit captures. Keep it private.</p>
    <p>In Shortcuts, add <strong>Get Contents of URL</strong>. Set the method to POST, add both headers below and use the Shortcut Input variable for the JSON text field.</p>
    <pre>{setup.snippet}</pre>
    <div class="actions">
      <Button onclick={() => setup && copy(setup.snippet, 'Setup')}>Copy setup</Button>
      <Button onclick={() => setup && copy(setup.url, 'URL')}>Copy URL</Button>
      <Button onclick={() => setup && copy(setup.token, 'Token')}>Copy token</Button>
      <Button variant="primary" onclick={() => setup = null}>Done</Button>
    </div>
    <p role="status">{notice}</p>
  </Modal>
{/if}

<style>
  p { color: var(--fg-muted); margin: var(--sp-2) 0; }
  .actions { display: flex; gap: var(--sp-2); flex-wrap: wrap; }
  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    padding: var(--sp-3);
    border: 1px solid var(--border);
    background: var(--surface-0);
  }
</style>
