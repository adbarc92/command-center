<script lang="ts">
  import { Button } from '../../ui';
  // Compact model selector chip in the chat composer. Works both before the first turn (choosing
  // the initial model to launch with) and mid-session (switching models live via the channel).
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Check from '@lucide/svelte/icons/check';
  import Cpu from '@lucide/svelte/icons/cpu';
  import { tick, untrack } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { inTauri } from '../../config.svelte';
  import {
    fetchProviderModels,
    mergeModelOptions,
    prettyModelName,
    providerMeta,
    type ModelOption,
  } from '../../model-catalog';
  import type { ChatChannel } from '../chat.svelte';

  interface Props {
    channel: ChatChannel | null;
    providerSource?: string | null;
    localBaseUrl?: string | null;
    model?: string | null;
    onselect: (model: string) => void;
    onerror?: (message: string) => void;
  }
  let { channel, providerSource = null, localBaseUrl = null, model = null, onselect, onerror }: Props = $props();

  const uid = $props.id();
  let root = $state<HTMLDivElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let trigger = $state<HTMLButtonElement | null>(null);
  let open = $state(false);
  let loading = $state(false);
  let saving = $state(false);
  let query = $state('');
  let activeIndex = $state(0);
  let liveModels = $state.raw<ModelOption[] | null>(null);
  let localError = $state<string | null>(null);

  const isLocal = $derived(Boolean(localBaseUrl?.trim()));
  const currentModel = $derived(channel?.activeModel ?? model ?? null);
  const fallbackModels = $derived(isLocal ? [] : (providerMeta(providerSource)?.fallbackModels ?? []));
  const allModels = $derived(mergeModelOptions(liveModels ?? [], fallbackModels, currentModel));
  const filtered = $derived.by(() => {
    const trimmed = query.trim();
    const q = trimmed.toLowerCase();
    const matches = q
      ? allModels.filter(
          (m) =>
            m.displayName.toLowerCase().includes(q) ||
            m.value.toLowerCase().includes(q) ||
            (m.description ?? '').toLowerCase().includes(q),
        )
      : allModels;
    if (isLocal && trimmed && !matches.some((m) => m.value === trimmed)) {
      return [...matches, { value: trimmed, displayName: trimmed, description: 'Use custom model ID' }];
    }
    return matches;
  });
  const buttonLabel = $derived(prettyModelName(currentModel, allModels) || 'Model');
  const providerLabel = $derived(isLocal ? 'Local' : (providerMeta(providerSource)?.shortLabel ?? null));

  $effect(() => {
    void channel;
    void providerSource;
    void localBaseUrl;
    untrack(() => {
      liveModels = null;
      localError = null;
    });
  });

  function isSelected(option: ModelOption): boolean {
    return !!currentModel && (option.value === currentModel || option.resolvedModel === currentModel);
  }

  async function loadModels() {
    loading = true;
    localError = null;
    try {
      const baseUrl = localBaseUrl?.trim();
      if (baseUrl) {
        if (inTauri()) {
          const local = await invoke<ModelOption[]>('local_endpoint_models', { baseUrl });
          if (Array.isArray(local)) {
            liveModels = local;
            return;
          }
        }
        return;
      }
      if (channel) {
        const answer = await channel.query('supportedModels');
        if (Array.isArray(answer) && answer.length > 0) {
          liveModels = answer as ModelOption[];
          return;
        }
      }
      const fromCli = await fetchProviderModels(providerSource);
      if (fromCli.length > 0) liveModels = fromCli;
    } catch (err) {
      if (localBaseUrl?.trim()) {
        localError = err instanceof Error ? err.message : String(err);
      } else {
        const fromCli = await fetchProviderModels(providerSource).catch(() => []);
        if (fromCli.length > 0) liveModels = fromCli;
      }
    } finally {
      loading = false;
    }
  }

  async function toggle() {
    if (open) {
      close();
      return;
    }
    open = true;
    query = '';
    const currentIdx = allModels.findIndex(isSelected);
    activeIndex = currentIdx >= 0 ? currentIdx : 0;
    void loadModels();
    await tick();
    searchInput?.focus();
  }

  function close(refocus = false) {
    open = false;
    query = '';
    if (refocus) trigger?.focus();
  }

  async function pick(option: ModelOption) {
    if (saving) return;
    saving = true;
    try {
      if (channel) {
        await channel.setModel(option.value);
      }
      onselect(option.value);
      close(true);
    } catch (err) {
      onerror?.(err instanceof Error ? err.message : String(err));
    } finally {
      saving = false;
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (!open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'ArrowDown' && filtered.length > 0) {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % filtered.length;
    } else if (event.key === 'ArrowUp' && filtered.length > 0) {
      event.preventDefault();
      activeIndex = (activeIndex + filtered.length - 1) % filtered.length;
    } else if (event.key === 'Enter' && filtered[activeIndex]) {
      event.preventDefault();
      void pick(filtered[activeIndex]);
    }
  }

  function onwindowpointerdown(event: PointerEvent) {
    if (open && root && !root.contains(event.target as Node)) close(false);
  }
</script>

<svelte:window onpointerdown={onwindowpointerdown} />

<div class="picker" bind:this={root}>
  <Button
    bind:element={trigger}

    variant="ghost" small class="trigger"
    data-testid="model-picker"
    aria-haspopup="listbox"
    aria-expanded={open}
    aria-controls={open ? `${uid}-list` : undefined}
    title={currentModel ? `Model: ${buttonLabel} (${currentModel})` : 'Choose model'}
    disabled={saving}
    onclick={() => void toggle()}
  >
    <Cpu size={13} aria-hidden="true" />
    <span class="label ui-truncate">{buttonLabel}</span>
    <ChevronDown size={12} aria-hidden="true" />
  </Button>

  {#if open}
    <div class="popover ui-pop" role="dialog" tabindex="-1" aria-label="Choose model" data-testid="model-picker-menu" {onkeydown}>
      <div class="head">
        <span class="title">{providerLabel ? `${providerLabel} models` : 'Models'}</span>
        {#if loading}<span class="loading">Refreshing…</span>{/if}
      </div>
      {#if isLocal || allModels.length > 5}
        <input
          bind:this={searchInput}
          type="text"
          class="ui-input search"
          placeholder={isLocal ? 'Filter or type model ID…' : 'Filter models…'}
          aria-label="Filter models"
          value={query}
          oninput={(e) => {
            query = e.currentTarget.value;
            activeIndex = 0;
          }}
        />
      {/if}
      {#if localError}
        <p class="empty" role="alert">{localError}</p>
      {/if}
      <div id="{uid}-list" class="list" role="listbox" aria-label="Available models">
        {#each filtered as option, i (option.value)}
          {@const selected = isSelected(option)}
          <button
            type="button"
            class="item"
            class:active={i === activeIndex}
            role="option"
            aria-selected={selected}
            disabled={saving}
            onmouseenter={() => (activeIndex = i)}
            onclick={() => void pick(option)}
          >
            <span class="mark" aria-hidden="true">{#if selected}<Check size={13} />{/if}</span>
            <span class="info">
              <span class="name">{option.displayName}</span>
              {#if option.description}<span class="desc">{option.description}</span>{/if}
            </span>
          </button>
        {:else}
          <p class="empty">{loading ? 'Loading models…' : 'No matching models.'}</p>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .picker {
    position: relative;
    flex: none;
  }
  :global(.ui-btn.trigger) {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 22ch;
    height: var(--control-sm-h);
    padding: 0 var(--sp-2);
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  :global(.ui-btn.trigger):hover:not(:disabled) {
    background: var(--surface-3);
    color: var(--fg);
  }
  :global(.ui-btn.trigger) > :global(svg) {
    flex: none;
  }
  .label {
    min-width: 0;
  }
  .popover {
    position: absolute;
    right: 0;
    bottom: calc(100% + var(--sp-1));
    z-index: var(--z-menu, 40);
    width: min(320px, 80vw);
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-pop);
    background: var(--surface-2);
    box-shadow: inset 0 1px 0 var(--surface-sheen), var(--shadow-pop);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    margin-bottom: var(--sp-1);
    padding: 0 var(--sp-1);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .title {
    font-weight: 500;
  }
  .search {
    width: 100%;
    height: var(--control-sm-h);
    margin-bottom: var(--sp-1);
    font-size: var(--fs-sm);
  }
  .list {
    max-height: min(38vh, 260px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .item {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    width: 100%;
    padding: var(--sp-1) var(--sp-2);
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    font: inherit;
    font-size: var(--fs-sm);
    text-align: left;
    color: var(--fg);
    cursor: pointer;
  }
  .item.active,
  .item:hover:not(:disabled) {
    background: var(--surface-3);
  }
  .item[aria-selected='true'] {
    border-color: var(--accent);
  }
  .mark {
    flex: none;
    width: 14px;
    padding-top: 2px;
    color: var(--accent);
  }
  .info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .desc {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .empty {
    margin: 0;
    padding: var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
</style>
