<script lang="ts">
  import { Button, Badge } from '../../lib/ui';
  // Providers & launch profiles: connect foundation subscriptions (Claude Code, Google Antigravity),
  // API keys, local model servers (Ollama, LM Studio), or custom CLIs. Low-level CLI flags and badges
  // live under a collapsible Advanced section so everyday setup stays concise.
  import { onDestroy, onMount, tick } from 'svelte';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import { appConfig } from '../../lib/config.svelte';
  import {
    ANTIGRAVITY_MODELS,
    antigravityProfileTemplate,
    codexProfileTemplate,
    discoverProviders,
    fetchProviderModels,
    geminiCliProfileTemplate,
    lmStudioProfileTemplate,
    mergeModelOptions,
    modelFromProfile,
    ollamaProfileTemplate,
    prettyModelName,
    type DiscoveredProvider,
    type ModelOption,
  } from '../../lib/model-catalog';
  import { BADGE_SHAPES, badgeFor, badgeText, initials, type Badge as BadgeData } from '../../lib/sessions/badges';
  import ProfileBadge from '../../lib/sessions/ProfileBadge.svelte';
  import type { LaunchProfile } from '../../lib/sessions/types';
  import {
    addProfile,
    applyDraft,
    badgeTwin,
    draftOf,
    draftProblem,
    emptyDraft,
    joinArgs,
    profileId,
    removeProfile,
    splitArgs,
    type ProfileDraft,
  } from '../../lib/shell/settings';
  import {
    fieldsOf,
    isAntigravityProfile,
    isCodexProgram,
    isGeminiProgram,
    isKeyed,
    keyedFieldsChanged,
    mayHoldKeys,
    offersLocalNative,
    plainHttpWarning,
    presetOf,
    presetsFor,
    providerKeys,
  } from '../../lib/providers';
  import KeyField from './KeyField.svelte';

  const config = $derived(appConfig.value);

  // One form is open at a time: the profile being edited, or the one being added.
  let editingId = $state<string | null>(null);
  let adding = $state(false);
  let confirmingDelete = $state<string | null>(null);
  let draft = $state<ProfileDraft>(emptyDraft());
  /** Why the open form's last change was not saved, or null. */
  let problem = $state<string | null>(null);
  let root: HTMLElement;

  let discovered = $state.raw<DiscoveredProvider[]>([]);
  let agyModels = $state.raw<ModelOption[]>([]);
  let gone = false;

  onMount(() => {
    void discoverProviders().then((list) => {
      if (!gone) discovered = list;
    });
    void fetchProviderModels('antigravity').then((list) => {
      if (!gone && list.length > 0) agyModels = list;
    });
  });

  // Until then, the profiles were the built-in ones: a form filled from one of those, or a question
  // about it, is not about the operator's profile of the same id. A profile being added is their own.
  onDestroy(() => {
    gone = true;
    stopRecovery();
  });
  const stopRecovery = appConfig.onRecovered(() => {
    editingId = null;
    confirmingDelete = null;
  });

  /** Puts the keyboard on a control, once it is there: what had it may be gone. */
  async function focus(testid: string, targetId?: string): Promise<void> {
    await tick();
    if (gone || !root) return;
    const rows = [...root.querySelectorAll<HTMLElement>('[data-testid="profile"]')];
    const within = targetId === undefined ? root : rows.find((r) => r.dataset.profileId === targetId);
    within?.querySelector<HTMLElement>(`[data-testid="${testid}"]`)?.focus();
  }

  function edit(id: string): void {
    const profile = config.profiles.find((p) => p.id === id);
    if (!profile) return;
    adding = false;
    confirmingDelete = null;
    if (editingId === id) {
      editingId = null;
      return;
    }
    draft = draftOf(profile);
    problem = null;
    editingId = id;
  }

  function finishEdit(id: string): void {
    editingId = null;
    void focus('profile-edit', id);
  }

  /** Syncs draft.model when the operator edits Antigravity's raw CLI args directly in Advanced. */
  function onNewArgsChange(oncommit: (() => void) | undefined): void {
    if (isAntigravityProfile({ program: draft.program, source: draft.source || null })) {
      draft.model = fieldsOf({
        program: draft.program,
        source: draft.source || null,
        provider: draft.provider,
        newArgs: splitArgs(draft.newArgs),
        env: undefined,
      }).model;
    }
    oncommit?.();
  }

  /** Keeps draft.provider and draft.model valid when the operator changes Program or Session source. */
  function onTargetChange(oncommit: (() => void) | undefined): void {
    const target = { program: draft.program.trim(), source: draft.source || null };
    const allowed = presetsFor(target);
    const hasSavedKey = !!savedForm && isKeyed(savedForm);
    if (!hasSavedKey && !allowed.some((p) => p.id === draft.provider)) {
      draft.provider = 'login';
    }
    if (isAntigravityProfile(target)) {
      draft.model = fieldsOf({
        program: target.program,
        source: target.source,
        provider: draft.provider,
        newArgs: splitArgs(draft.newArgs),
        env: undefined,
      }).model;
    }
    oncommit?.();
  }

  /** Saves the open form's fields onto the profile being edited. */
  async function commitEdit(): Promise<void> {
    const id = editingId;
    if (!id) return;
    const next = $state.snapshot(draft);
    problem = draftProblem(next);
    if (problem) return;
    // A profile that holds a key runs only what is saved in it: its program, arguments,
    // variables and source change through the backend, after a native confirmation.
    const current = appConfig.value.profiles.find((p) => p.id === id);
    if (current && isKeyed(current)) {
      // A key the chosen provider does not use would still be given to the agent: it is removed
      // first, on purpose, with its own button.
      const keep = presetOf(next.provider).keyVar;
      const stale = Object.keys(current.secretEnv ?? {}).filter((v) => v !== keep);
      if (stale.length > 0) {
        problem = `Remove the saved key (${stale.join(', ')}) before choosing ${presetOf(next.provider).label}.`;
        draft.provider = presetOf(current.provider).id;
        return;
      }
    }
    if (current && isKeyed(current)) {
      const changed = structuredClone(current);
      applyDraft(changed, next);
      if (keyedFieldsChanged(current, changed)) {
        try {
          await appConfig.settled();
          appConfig.adopt(await providerKeys.setKeyedProfile(changed));
        } catch (err) {
          problem = err instanceof Error ? err.message : String(err);
          const saved = appConfig.value.profiles.find((p) => p.id === id);
          if (saved && editingId === id) draft = draftOf(saved);
        }
        return;
      }
    }
    appConfig.update((d) => {
      const profile = d.profiles.find((p) => p.id === id);
      if (profile) applyDraft(profile, next);
    });
    // A blank name is not saved; put the stored one back in the field. Of a badge, what is kept.
    const saved = appConfig.value.profiles.find((p) => p.id === id);
    if (saved && !draft.label.trim()) draft.label = saved.label;
    if (saved && (next.provider === 'codex-local' || isAntigravityProfile(saved))) {
      draft.newArgs = joinArgs(saved.newArgs);
    }
    draft.badgeText = badgeText(draft.badgeText);
  }

  function startAdd(): void {
    editingId = null;
    confirmingDelete = null;
    draft = emptyDraft();
    problem = null;
    adding = true;
    void focus('profile-name');
  }

  function matchesTemplate(p: LaunchProfile, template: LaunchProfile): boolean {
    if (template.source === 'antigravity') return p.source === 'antigravity';
    if (template.provider === 'ollama' || template.provider === 'lmstudio') return p.provider === template.provider;
    if (isCodexProgram(template.program)) return isCodexProgram(p.program);
    if (isGeminiProgram(template.program)) return isGeminiProgram(p.program);
    return p.id === template.id;
  }

  function addTemplate(template: LaunchProfile, openEdit = false): void {
    editingId = null;
    confirmingDelete = null;
    adding = false;
    const existing = appConfig.value.profiles.find((p) => matchesTemplate(p, template));
    let id = existing?.id ?? '';
    if (!existing) {
      appConfig.update((d) => {
        const again = d.profiles.find((p) => matchesTemplate(p, template));
        if (again) {
          id = again.id;
          return;
        }
        const created = structuredClone(template);
        created.id = profileId(template.id, d.profiles.map((p) => p.id));
        id = created.id;
        d.profiles.push(created);
      });
    }
    if (openEdit) {
      const saved = appConfig.value.profiles.find((p) => p.id === id);
      if (saved) {
        draft = draftOf(saved);
        problem = null;
        editingId = id;
        void focus('profile-model', id);
        return;
      }
    }
    void focus('profile-edit', id);
  }

  function cancelAdd(): void {
    adding = false;
    void focus('profile-add');
  }

  function finishAdd(): void {
    if (!draft.label.trim()) return;
    const next = $state.snapshot(draft);
    problem = draftProblem(next);
    if (problem) return;
    let id = '';
    appConfig.update((d) => void (id = addProfile(d, next)));
    adding = false;
    void focus('profile-edit', id);
  }

  function setDefault(id: string): void {
    appConfig.update((d) => {
      if (d.profiles.some((p) => p.id === id)) d.defaultProfileId = id;
    });
  }

  function askToDelete(id: string): void {
    confirmingDelete = id;
    void focus('profile-delete-no', id);
  }

  function keepProfile(id: string): void {
    confirmingDelete = null;
    void focus('profile-delete', id);
  }

  function deleteProfile(id: string): void {
    const at = config.profiles.findIndex((p) => p.id === id);
    appConfig.update((d) => void removeProfile(d, id));
    confirmingDelete = null;
    if (editingId === id) editingId = null;
    const { profiles } = appConfig.value;
    void focus('profile-edit', profiles[Math.min(at, profiles.length - 1)]?.id);
  }

  /** Human-readable summary shown on each provider row instead of raw CLI arguments. */
  function summaryOf(profile: LaunchProfile): string {
    if (!profile.program) return 'Default shell';
    if (isAntigravityProfile(profile)) {
      const m = modelFromProfile(profile);
      return m ? `Google sign-in · ${prettyModelName(m, agyModels)}` : 'Google sign-in · agy';
    }
    const p = presetOf(profile.provider);
    if (p.id !== 'login') {
      const m = fieldsOf(profile).model;
      return m ? `${p.label} · ${m}` : p.label;
    }
    if (profile.source === 'claude-code') return 'Own login · claude';
    return `${profile.program}${profile.newArgs.length ? ` ${joinArgs(profile.newArgs)}` : ''}`;
  }

  const isInstalled = (id: string) => discovered.some((p) => p.id === id && p.available);
  const hasAntigravity = $derived(config.profiles.some((p) => p.source === 'antigravity'));
  const hasOllama = $derived(config.profiles.some((p) => p.provider === 'ollama'));
  const hasLmStudio = $derived(config.profiles.some((p) => p.provider === 'lmstudio'));
  const hasCodex = $derived(config.profiles.some((p) => isCodexProgram(p.program)));
  const hasGeminiCli = $derived(config.profiles.some((p) => isGeminiProgram(p.program)));

  // ── the badge of the open form ───────────────────────────────────────────
  const formId = $derived(adding ? null : editingId);
  const drafted: BadgeData | null = $derived.by(() => {
    const text = badgeText(draft.badgeText);
    if (text) return { text, shape: draft.badgeShape };
    if (formId === config.defaultProfileId || !draft.label.trim()) return null;
    return { text: initials(draft.label), shape: 'outline' };
  });
  const twin = $derived(badgeTwin(config, formId, drafted));

  // ── the provider of the open form ────────────────────────────────────────
  const draftTarget = $derived({ program: draft.program, source: draft.source || null });
  const draftIsAntigravity = $derived(isAntigravityProfile(draftTarget));
  const availablePresets = $derived(presetsFor(draftTarget));
  const preset = $derived(presetOf(draft.provider));
  const providerOptions = $derived(
    draft.provider === 'login' || availablePresets.some((p) => p.id === draft.provider)
      ? availablePresets
      : [...availablePresets, preset],
  );
  const httpWarning = $derived(preset.asks.includes('baseUrl') ? plainHttpWarning(draft.baseUrl) : null);
  /** The profile as saved, which is what a key is saved for. */
  const savedForm = $derived(formId ? (config.profiles.find((p) => p.id === formId) ?? null) : null);
  const agyModelOptions = $derived(mergeModelOptions(agyModels, ANTIGRAVITY_MODELS, draft.model || null));
</script>

{#snippet profileFields(prefix: string, oncommit: (() => void) | undefined)}
  <div class="field">
    <label class="ui-label" for="{prefix}-name">Name</label>
    <input id="{prefix}-name" class="ui-input" data-testid="profile-name" bind:value={draft.label} onchange={oncommit} />
  </div>

  {#if adding}
    <div class="field">
      <label class="ui-label" for="{prefix}-program">Program</label>
      <input
        id="{prefix}-program"
        class="ui-input mono"
        data-testid="profile-program"
        placeholder="Default shell"
        spellcheck="false"
        bind:value={draft.program}
        onchange={() => onTargetChange(oncommit)}
      />
      <p class="hint">CLI command to run, or leave blank for your default shell.</p>
    </div>
  {/if}

  {#if draftIsAntigravity}
    <div class="field">
      <span class="ui-label">Connection</span>
      <p class="connection-note" data-testid="antigravity-connection-note">
        Google account via <span class="mono">agy</span> (official ACP runtime). Run
        <span class="mono">agy acp --login</span> in a terminal if you need to sign in; Vantage never extracts OAuth
        tokens.
      </p>
    </div>
    <div class="field">
      <label class="ui-label" for="{prefix}-model">Default model</label>
      <select
        id="{prefix}-model"
        class="ui-select"
        data-testid="profile-model"
        bind:value={draft.model}
        onchange={oncommit}
      >
        <option value="">Antigravity default</option>
        {#each agyModelOptions as m (m.value)}
          <option value={m.value}>{m.displayName}</option>
        {/each}
      </select>
    </div>
  {/if}
  {#if (!draftIsAntigravity && providerOptions.length > 1) || draft.provider !== 'login'}
    <div class="field">
      <label class="ui-label" for="{prefix}-provider">Provider</label>
      <select id="{prefix}-provider" class="ui-select" data-testid="profile-provider" bind:value={draft.provider} onchange={oncommit}>
        {#each providerOptions as p (p.id)}<option value={p.id}>{p.label}</option>{/each}
      </select>
      <p class="hint">
        <em>Own login</em> uses the agent's own subscription sign-in. Choose another option to point it at an API key,
        gateway, or local model server.
      </p>
    </div>
  {/if}

  {#if !draftIsAntigravity && preset.asks.includes('baseUrl')}
    <div class="field">
      <label class="ui-label" for="{prefix}-base-url">Address</label>
      <input
        id="{prefix}-base-url"
        class="ui-input mono"
        data-testid="profile-base-url"
        placeholder={preset.id === 'network' ? 'http://192.168.1.20:11434' : 'https://gateway.example'}
        spellcheck="false"
        bind:value={draft.baseUrl}
        onchange={oncommit}
      />
      {#if httpWarning}<p class="hint warn" data-testid="profile-http-warning">{httpWarning}</p>{/if}
    </div>
  {/if}
  {#if !draftIsAntigravity && preset.asks.includes('localProvider')}
    <div class="field">
      <label class="ui-label" for="{prefix}-local">Local server</label>
      <select id="{prefix}-local" class="ui-select" data-testid="profile-local-provider" bind:value={draft.localProvider} onchange={oncommit}>
        <option value="ollama">Ollama</option>
        <option value="lmstudio">LM Studio</option>
      </select>
    </div>
  {/if}
  {#if !draftIsAntigravity && preset.asks.includes('model')}
    <div class="field">
      <label class="ui-label" for="{prefix}-model">Model</label>
      <input
        id="{prefix}-model"
        class="ui-input mono"
        data-testid="profile-model"
        placeholder={preset.id === 'ollama' ? 'e.g. qwen3-coder' : "The agent's default"}
        spellcheck="false"
        bind:value={draft.model}
        onchange={oncommit}
      />
    </div>
  {/if}
  {#if !draftIsAntigravity && offersLocalNative(draft.provider)}
    <div class="field">
      <label class="check">
        <input
          type="checkbox"
          data-testid="profile-local-native"
          aria-describedby="{prefix}-native-hint"
          bind:checked={draft.localNative}
          onchange={oncommit}
        />
        Native local loop (skip Claude CLI, ~1k-token prompt)
      </label>
      <p class="hint" id="{prefix}-native-hint">
        New chats talk to the server directly. They start faster, but are not kept once closed. Terminals still run
        Claude Code.
      </p>
    </div>
  {/if}
  {#if preset.keyVar && (!draftIsAntigravity || (savedForm && isKeyed(savedForm)))}
    {#if savedForm && mayHoldKeys(savedForm) && savedForm.provider === preset.id}
      <KeyField profileId={savedForm.id} variable={preset.keyVar} optional={preset.keyOptional} />
    {:else}
      <p class="hint" data-testid="provider-key-later">
        {savedForm ? 'Its key can be saved once the provider and a Claude Code program are saved.' : 'Add the profile first, then save its key.'}
      </p>
    {/if}
  {/if}

  <details class="advanced" data-testid="profile-advanced">
    <summary>Advanced CLI &amp; badge options</summary>
    <div class="advanced-body">
      {#if !adding}
        <div class="field">
          <label class="ui-label" for="{prefix}-program">Program</label>
          <input
            id="{prefix}-program"
            class="ui-input mono"
            data-testid="profile-program"
            placeholder="Default shell"
            spellcheck="false"
            bind:value={draft.program}
            onchange={() => onTargetChange(oncommit)}
          />
          <p class="hint">Leave blank to open your default shell.</p>
        </div>
      {/if}
      <div class="field">
        <label class="ui-label" for="{prefix}-new">Arguments for a new session</label>
        <input
          id="{prefix}-new"
          class="ui-input mono"
          data-testid="profile-new-args"
          spellcheck="false"
          bind:value={draft.newArgs}
          onchange={() => onNewArgsChange(oncommit)}
        />
        <p class="hint">
          <span class="mono">{'{sessionId}'}</span> is replaced with the session id and <span class="mono">{'{cwd}'}</span> with the folder.
        </p>
      </div>
      <div class="field">
        <label class="ui-label" for="{prefix}-resume">Arguments to resume a session</label>
        <input
          id="{prefix}-resume"
          class="ui-input mono"
          data-testid="profile-resume-args"
          spellcheck="false"
          bind:value={draft.resumeArgs}
          onchange={oncommit}
        />
        <p class="hint">Leave blank if this program cannot resume a session.</p>
      </div>
      <div class="field">
        <label class="ui-label" for="{prefix}-source">Session source</label>
        <select
          id="{prefix}-source"
          class="ui-select"
          data-testid="profile-source"
          bind:value={draft.source}
          onchange={() => onTargetChange(oncommit)}
        >
          <option value="">None</option>
          <option value="claude-code">Claude Code</option>
          <option value="antigravity">Antigravity (Neon / Gemini)</option>
          {#if draft.source && draft.source !== 'claude-code' && draft.source !== 'antigravity'}
            <option value={draft.source}>{draft.source}</option>
          {/if}
        </select>
        <p class="hint">Whose saved sessions and chat protocol this profile uses.</p>
      </div>
      <div class="field">
        <div class="badge-fields">
          <div class="field">
            <label class="ui-label" for="{prefix}-badge">Badge</label>
            <input
              id="{prefix}-badge"
              class="ui-input mono badge-text"
              data-testid="profile-badge-text"
              autocomplete="off"
              spellcheck="false"
              aria-describedby="{prefix}-badge-hint"
              bind:value={draft.badgeText}
              onchange={oncommit}
            />
          </div>
          <div class="field">
            <label class="ui-label" for="{prefix}-shape">Badge shape</label>
            <select
              id="{prefix}-shape"
              class="ui-select"
              data-testid="profile-badge-shape"
              disabled={!badgeText(draft.badgeText)}
              bind:value={draft.badgeShape}
              onchange={oncommit}
            >
              {#each BADGE_SHAPES as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
            </select>
          </div>
          <div class="field">
            <span class="ui-label">Shown as</span>
            <span class="preview" data-testid="profile-badge-preview">
              {#if drafted}<ProfileBadge badge={drafted} name={draft.label.trim()} />{:else}<span class="hint">No badge</span>{/if}
            </span>
          </div>
        </div>
        <p class="hint" id="{prefix}-badge-hint">
          Two characters that tell this profile’s sessions apart. Left blank, the default profile has none.
        </p>
        {#if twin}
          <p class="hint" data-testid="profile-badge-twin">“{twin}” looks the same.</p>
        {/if}
      </div>
      <div class="field">
        <label class="ui-label" for="{prefix}-vars">Environment variables</label>
        <textarea
          id="{prefix}-vars"
          class="ui-input mono vars"
          data-testid="profile-vars"
          rows="3"
          spellcheck="false"
          placeholder="NAME=value"
          bind:value={draft.vars}
          onchange={oncommit}
        ></textarea>
        <p class="hint">One <span class="mono">NAME=value</span> a line, given to the program. Not for keys.</p>
      </div>
    </div>
  </details>
  {#if problem}<p class="hint warn" role="alert" data-testid="profile-problem">{problem}</p>{/if}
{/snippet}

<section aria-labelledby="set-providers" bind:this={root}>
  <h2 id="set-providers" tabindex="-1">Providers</h2>
  <p class="desc">
    Connect foundation subscriptions (Claude Code, Google Antigravity), API keys, or local models. Each profile runs its
    official CLI and keeps credentials out of Vantage’s config.
  </p>

  <ul class="rows" data-testid="profiles">
    {#each config.profiles as p (p.id)}
      {@const isDefault = p.id === config.defaultProfileId}
      {@const badge = badgeFor(p, config.defaultProfileId)}
      <li data-testid="profile" data-profile-id={p.id}>
        <div class="row">
          <input
            type="radio"
            name="default-profile"
            aria-label="Start new sessions with {p.label}"
            title="Start new sessions with {p.label}"
            data-testid="profile-default"
            checked={isDefault}
            onchange={() => setDefault(p.id)}
          />
          <span class="mark">{#if badge}<ProfileBadge {badge} name={p.label} />{/if}</span>
          <span class="pname ui-truncate">{p.label}</span>
          {#if isDefault}<Badge data-testid="profile-default-badge">Default</Badge>{/if}
          <span class="pcmd ui-truncate" title="{p.program || 'default shell'} {joinArgs(p.newArgs)}">
            {summaryOf(p)}
          </span>
          <button
            type="button"
            class="ui-icon-btn"
            aria-label="Edit {p.label}"
            title="Edit {p.label}"
            aria-expanded={editingId === p.id}
            data-testid="profile-edit"
            onclick={() => edit(p.id)}
          >
            <Pencil size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <button
            type="button"
            class="ui-icon-btn"
            aria-label="Delete {p.label}"
            title={isDefault ? 'The default profile cannot be deleted. Choose another default first.' : `Delete ${p.label}`}
            disabled={isDefault}
            data-testid="profile-delete"
            onclick={() => askToDelete(p.id)}
          >
            <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        {#if confirmingDelete === p.id}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            class="confirm"
            role="group"
            aria-label="Delete the profile “{p.label}”?"
            data-testid="profile-delete-confirm"
            onkeydown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                keepProfile(p.id);
              }
            }}
          >
            <span>Delete the profile “{p.label}”? Sessions started with it keep running.</span>
            <span class="ui-spacer"></span>
            <Button data-testid="profile-delete-no" onclick={() => keepProfile(p.id)}>Keep it</Button>
            <Button variant="danger" data-testid="profile-delete-yes" onclick={() => deleteProfile(p.id)}>
              Delete profile
            </Button>
          </div>
        {/if}

        {#if editingId === p.id}
          <div class="form" role="group" aria-label="Edit {p.label}" data-testid="profile-form">
            {@render profileFields(`profile-${p.id}`, commitEdit)}
            <div class="form-actions">
              <Button data-testid="profile-done" onclick={() => finishEdit(p.id)}>Done</Button>
            </div>
          </div>
        {/if}
      </li>
    {/each}
  </ul>
  <p class="hint">The selected provider starts new sessions. To delete it, choose another default first.</p>

  {#if adding}
    <form
      class="form"
      aria-label="New profile"
      data-testid="profile-add-form"
      onsubmit={(e) => {
        e.preventDefault();
        finishAdd();
      }}
    >
      {@render profileFields('profile-new', undefined)}
      <div class="form-actions">
        <Button onclick={cancelAdd}>Cancel</Button>
        <Button type="submit" variant="primary" data-testid="profile-add-save" disabled={!draft.label.trim()}>Add profile</Button>
      </div>
    </form>
  {:else}
    <div class="quick-add" data-testid="provider-quick-add">
      <span class="ui-label">Add a provider</span>
      <div class="start-actions">
        {#if !hasAntigravity}
          <Button class="start"
            data-testid="profile-add-antigravity"
            onclick={() => addTemplate(antigravityProfileTemplate())}
          >
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
            Antigravity (Google)
            {#if isInstalled('antigravity')}<Badge>Installed</Badge>{/if}
          </Button>
        {/if}
        {#if !hasOllama}
          <Button class="start"
            data-testid="profile-add-ollama"
            onclick={() => addTemplate(ollamaProfileTemplate(), true)}
          >
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
            Ollama (Local)
          </Button>
        {/if}
        {#if !hasLmStudio}
          <Button class="start"
            data-testid="profile-add-lmstudio"
            onclick={() => addTemplate(lmStudioProfileTemplate(), true)}
          >
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
            LM Studio (Local)
          </Button>
        {/if}
        {#if isInstalled('codex') && !hasCodex}
          <Button class="start"
            data-testid="profile-add-codex"
            onclick={() => addTemplate(codexProfileTemplate())}
          >
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
            Codex
            <Badge>Installed</Badge>
          </Button>
        {/if}
        {#if isInstalled('gemini') && !hasGeminiCli}
          <Button class="start"
            data-testid="profile-add-gemini"
            onclick={() => addTemplate(geminiCliProfileTemplate())}
          >
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
            Gemini CLI
            <Badge>Installed</Badge>
          </Button>
        {/if}
        <Button class="start" data-testid="profile-add" onclick={startAdd}>
          <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
          Custom profile
        </Button>
      </div>
    </div>
  {/if}
</section>

<style>
  .hint {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .connection-note {
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-0);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .rows {
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .rows > li + li {
    border-top: 1px solid var(--border);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-height: var(--row-live-h);
    padding: 0 var(--sp-2) 0 var(--sp-3);
  }
  .mark {
    flex: none;
    display: flex;
    justify-content: center;
    width: 5ch;
  }
  .pname {
    flex: none;
    max-width: 40%;
    font-weight: 500;
    color: var(--fg);
  }
  .pcmd {
    flex: 1;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .quick-add {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .start-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  :global(.ui-btn.start) {
    align-self: flex-start;
  }

  .confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border-top: 1px solid var(--border);
    background: var(--surface-1);
    color: var(--fg);
  }
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-3);
    border-top: 1px solid var(--border);
    background: var(--surface-1);
  }
  form.form {
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .field {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .field > .hint {
    margin-top: var(--sp-1);
  }
  .check {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .advanced {
    border-top: 1px solid var(--border);
    padding-top: var(--sp-2);
  }
  .advanced > summary {
    cursor: pointer;
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--fg-muted);
    user-select: none;
  }
  .advanced > summary:hover {
    color: var(--fg);
  }
  .advanced-body {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    margin-top: var(--sp-3);
  }
  .badge-fields {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-3);
  }
  .badge-text {
    width: 8ch;
  }
  .preview {
    display: flex;
    align-items: center;
    min-height: var(--control-h);
  }
  .vars {
    min-height: calc(var(--control-h) * 2);
    resize: vertical;
  }
  .warn {
    color: var(--fg);
  }
  .form-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
  }
</style>
