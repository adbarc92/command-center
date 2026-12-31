<script lang="ts">
  // The Settings view: focused categories over the persisted app config.
  //
  // Sections read `appConfig.value` and change it only through `appConfig.update`, which saves
  // automatically after each change (no Save button).
  import { onMount, tick } from 'svelte';
  import { version } from '../../package.json';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import { appConfig } from '../lib/config.svelte';
  import { sharedPreferences } from '../lib/preferences.svelte';
  import { workbench, type SettingsTab } from '../lib/shell/workbench.svelte';
  import AppearanceSettings from './settings/AppearanceSettings.svelte';
  import EditorSettings from './settings/EditorSettings.svelte';
  import ExternalSourceSettings from './settings/ExternalSourceSettings.svelte';
  import GuardSettings from './settings/GuardSettings.svelte';
  import HooksHealthSection from './settings/HooksHealthSection.svelte';
  import IntelSettings from './settings/IntelSettings.svelte';
  import KeyboardSettings from './settings/KeyboardSettings.svelte';
  import NotificationSettings from './settings/NotificationSettings.svelte';
  import OpenSettings from './settings/OpenSettings.svelte';
  import PlanUsageSettings from './settings/PlanUsageSettings.svelte';
  import ProfileSettings from './settings/ProfileSettings.svelte';
  import RemoteSettings from './settings/RemoteSettings.svelte';

  const prefs = sharedPreferences(appConfig);

  const TABS: readonly { id: SettingsTab; label: string }[] = [
    { id: 'providers', label: 'Providers' },
    { id: 'sessions', label: 'Sessions' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'keyboard', label: 'Keyboard' },
    { id: 'advanced', label: 'Advanced' },
  ];

  const current = $derived(workbench.settingsTab);
  let title: HTMLHeadingElement;
  let scroller: HTMLDivElement;
  let lastTab = workbench.settingsTab;
  let mounted = false;

  onMount(() => {
    mounted = true;
    // Opened by a key, what had the keyboard is out of sight now: it starts here instead. Not at
    // once: a dialog that closes gives the focus back first.
    const timer = setTimeout(() => {
      const at = document.activeElement;
      if (!at || at === document.body || at.closest('[hidden]')) title.focus();
    });
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  });

  $effect(() => {
    const tab = current;
    if (!mounted || tab === lastTab) return;
    lastTab = tab;
    void tick().then(() => {
      if (!mounted) return;
      if (scroller) scroller.scrollTop = 0;
      scroller?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
    });
  });

  function selectTab(id: SettingsTab): void {
    workbench.settingsTab = id;
  }

  /** Back to Sessions, except from where Escape means something else. */
  function onkeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || workbench.blocked) return;
    const at = event.target as Element;
    if (at.closest?.('[role="dialog"], [role="menu"], input:not([type="radio"], [type="checkbox"]), textarea, select')) return;
    event.preventDefault();
    workbench.show('sessions');
  }
</script>

<svelte:window {onkeydown} />

<section class="settings" data-testid="settings-view" aria-labelledby="set-title">
  <header class="ui-pane-header bar">
    <h1 id="set-title" class="title" tabindex="-1" bind:this={title}>Settings</h1>
    <span class="ui-spacer"></span>
    {#if appConfig.error}
      <!-- The reason, and what to do about it, is above every view. -->
      <span class="saved failed" data-testid="settings-error">
        <TriangleAlert size={14} aria-hidden="true" />
        {appConfig.readFailed ? 'Changes are not being saved.' : 'The last change was not saved.'}
      </span>
    {:else}
      <span class="saved" data-testid="settings-saved">Changes are saved automatically.</span>
    {/if}
  </header>

  <div class="body">
    <nav aria-label="Settings" data-testid="settings-nav">
      {#each TABS as tab (tab.id)}
        <button
          type="button"
          class="ui-row"
          class:selected={current === tab.id}
          aria-current={current === tab.id ? 'true' : undefined}
          disabled={!appConfig.loaded}
          onclick={() => selectTab(tab.id)}
        >
          {tab.label}
        </button>
      {/each}
      <p class="version ui-num" data-testid="settings-version">Version {version}</p>
    </nav>

    <div class="scroll" bind:this={scroller}>
      <div class="page">
        {#if !appConfig.loaded}
          <p class="ui-muted" role="status" data-testid="settings-loading">Reading your settings…</p>
        {:else if current === 'providers'}
          <div class="group"><ProfileSettings /></div>
          <div class="group"><PlanUsageSettings {prefs} /></div>
        {:else if current === 'sessions'}
          <div class="group">
            <OpenSettings {prefs} pickFolder={workbench.store ? (dir) => workbench.store!.api.pickFolder(dir) : undefined} />
          </div>
          <div class="group"><EditorSettings /></div>
          <div class="group"><NotificationSettings {prefs} /></div>
          <div class="group"><GuardSettings {prefs} /></div>
        {:else if current === 'appearance'}
          <div class="group"><AppearanceSettings {prefs} /></div>
        {:else if current === 'keyboard'}
          <div class="group"><KeyboardSettings {prefs} /></div>
        {:else if current === 'advanced'}
          <div class="group"><RemoteSettings /></div>
          <div class="group"><ExternalSourceSettings {prefs} /></div>
          <div class="group"><HooksHealthSection /></div>
          <div class="group"><IntelSettings /></div>
        {/if}
      </div>
    </div>
  </div>
</section>

<style>
  .settings {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-1);
  }
  .bar {
    padding-right: var(--gutter);
    border-bottom: 0;
  }
  .title {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--fg);
  }
  .saved {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    font-weight: 400;
    color: var(--fg-subtle);
  }
  .saved.failed {
    font-weight: 600;
    color: var(--st-error);
  }
  .body {
    flex: 1;
    display: grid;
    grid-template: minmax(0, 1fr) / var(--settings-nav-w) minmax(0, 1fr);
    min-height: 0;
  }
  nav {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--sp-2);
    overflow: auto;
  }
  .version {
    margin: auto 0 0;
    padding: var(--sp-2) var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  /* The sheet. */
  .scroll {
    border: solid var(--border);
    border-width: 1px 0 1px 1px;
    border-radius: var(--radius-sheet) 0 0 var(--radius-sheet);
    background: var(--surface-0);
    overflow: auto;
  }
  .page {
    max-width: var(--settings-page-w);
    padding: 0 var(--sp-5) var(--sp-5);
  }
  .page > p {
    margin: var(--sp-5) 0;
  }

  .group {
    padding: var(--sp-5) 0;
  }
  .group + .group {
    border-top: 1px solid var(--border);
  }
  .group > :global(section) {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .group :global(h2) {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--fg);
  }
  .title:focus-visible,
  .group :global(h2:focus-visible) {
    outline-offset: 2px;
  }
  .group :global(.desc) {
    margin: 0;
    max-width: 76ch;
    color: var(--fg-muted);
  }
</style>
