<script lang="ts">
  // The Settings view: a plain form over the persisted app config.
  //
  // Its sections read `appConfig.value` and change it only through `appConfig.update`, which saves
  // shortly after each change, so there is no Save button.
  import { onMount } from 'svelte';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import { appConfig } from '../lib/config.svelte';
  import { Preferences } from '../lib/preferences.svelte';
  import AppearanceSettings from './settings/AppearanceSettings.svelte';
  import GuardSettings from './settings/GuardSettings.svelte';
  import KeyboardSettings from './settings/KeyboardSettings.svelte';
  import ProfileSettings from './settings/ProfileSettings.svelte';

  const prefs = new Preferences(appConfig);

  const SECTIONS = [
    { id: 'set-profiles', label: 'Launch profiles' },
    { id: 'set-appearance', label: 'Appearance' },
    { id: 'set-guard', label: 'Holding keys' },
    { id: 'set-keys', label: 'Keyboard' },
  ];
  let current = $state(SECTIONS[0].id);
  let title: HTMLHeadingElement;
  let scroller: HTMLDivElement;
  /** Where the section that was picked left the scrolling. It stays current until that moves. */
  let pickedAt = -1;

  const heading = (id: string) => scroller.querySelector<HTMLElement>(`#${id}`);

  onMount(() => {
    // Opened by a key, what had the keyboard is out of sight now: it starts here instead. Not at
    // once: a dialog that closes gives the focus back first.
    const timer = setTimeout(() => {
      const at = document.activeElement;
      if (!at || at === document.body || at.closest('[hidden]')) title.focus();
    });
    return () => clearTimeout(timer);
  });

  function goTo(id: string): void {
    const to = heading(id);
    to?.closest('.group')?.scrollIntoView?.({ block: 'start' });
    to?.focus({ preventScroll: true });
    current = id;
    pickedAt = scroller.scrollTop;
  }

  /** The section being read: the last one whose heading has come near the top. */
  function onscroll(): void {
    if (scroller.scrollTop === pickedAt) return;
    pickedAt = -1;
    const { top, height } = scroller.getBoundingClientRect();
    const read = SECTIONS.filter((s) => (heading(s.id)?.getBoundingClientRect().top ?? Infinity) <= top + height / 6);
    current = (read.at(-1) ?? SECTIONS[0]).id;
  }
</script>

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
      {#each SECTIONS as s (s.id)}
        <button
          type="button"
          class="ui-row"
          class:selected={current === s.id}
          aria-current={current === s.id ? 'true' : undefined}
          disabled={!appConfig.loaded}
          onclick={() => goTo(s.id)}
        >
          {s.label}
        </button>
      {/each}
    </nav>

    <div class="scroll" bind:this={scroller} {onscroll}>
      <div class="page">
        {#if !appConfig.loaded}
          <p class="ui-muted" role="status" data-testid="settings-loading">Reading your settings…</p>
        {:else}
          <div class="group"><ProfileSettings /></div>
          <div class="group"><AppearanceSettings {prefs} /></div>
          <div class="group"><GuardSettings {prefs} /></div>
          <div class="group"><KeyboardSettings {prefs} /></div>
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
    background: var(--surface-0);
  }
  .bar {
    padding-right: var(--gutter);
    background: var(--surface-1);
  }
  .title {
    margin: 0;
    font-size: var(--fs-md);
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
    padding: var(--sp-2);
    border-right: 1px solid var(--border);
    background: var(--surface-1);
    overflow: auto;
  }
  .scroll {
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
