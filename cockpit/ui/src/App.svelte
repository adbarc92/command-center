<script lang="ts">
  // The shell: an activity bar on the left, the view in front beside it, a status bar
  // underneath, and the host approval overlay above everything.
  //
  // It owns which destination is in front, the sandboxed view-plugin bridge, the native
  // app-plugin webviews, and the overlay. The views own their own layout and state:
  //   Sessions  (views/Sessions.svelte)   the default; always mounted, because it hosts
  //                                        live terminals, and merely hidden when not in front
  //   Projects  (views/Dashboard.svelte)  mounted while in front (it polls its sources)
  //   Fleet     (views/Fleet.svelte)      mounted on first visit, then kept
  //   Settings  (views/Settings.svelte)   mounted while in front
  import { onMount, tick } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { listen } from '@tauri-apps/api/event';
  import AppWindow from '@lucide/svelte/icons/app-window';
  import Container from '@lucide/svelte/icons/container';
  import FolderKanban from '@lucide/svelte/icons/folder-kanban';
  import Puzzle from '@lucide/svelte/icons/puzzle';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import SquareTerminal from '@lucide/svelte/icons/square-terminal';
  import { fleet } from './lib/store.svelte';
  import { appConfig } from './lib/config.svelte';
  import { chipFor, type PluginState } from './lib/plugins';
  import ActivityBar, { type ActivityEntry } from './lib/shell/ActivityBar.svelte';
  import StatusBar from './lib/shell/StatusBarView.svelte';
  import { fleetControl } from './lib/shell/fleetControl.svelte';
  import { fleetCounts } from './lib/shell/fleetStatus';
  import type { StatusTone } from './lib/shell/statusbar.svelte';
  import Sessions from './views/Sessions.svelte';
  import Dashboard from './views/Dashboard.svelte';
  import Fleet from './views/Fleet.svelte';
  import Settings from './views/Settings.svelte';
  import ApprovalOverlay, { type ApprovalRequest } from './lib/ApprovalOverlay.svelte';
  import { tauriHalyardReader, tauriAnnounceReader, tauriFeedbackReader } from './lib/dashboard/api';
  import type { LocalReader, LocalProjectDoc } from './lib/dashboard/adapters/local';
  // PLUGIN RUNTIME: the sandboxed view-plugin bridge + app-plugin discovery. The activity
  // bar unifies the host views and both plugin kinds.
  import { PluginBridge, makeFleetHost } from './lib/bridge';
  import { discoverFrom } from './lib/loader';

  // The Projects board's local source, backed by the `scan_local_projects` Tauri command.
  // It scans the folders the operator added in Settings, read at call time so a change is
  // picked up by the next poll. With no folder configured it contributes nothing and does
  // not call the backend. Lazy like the other Tauri-backed readers: invoke() only runs when
  // scan() is called, and a rejection in a non-Tauri context is caught by localCards' own
  // try/catch (degrades to health:'unknown' rather than throwing at mount).
  const localReader: LocalReader = {
    scan: () => {
      const scanRoots = appConfig.value.scanRoots;
      if (scanRoots.length === 0) return Promise.resolve([]);
      return invoke<LocalProjectDoc[]>('scan_local_projects', {
        config: { scanRoots, maxDepth: 5, pins: [], excludes: [] },
      });
    },
  };

  // ── destinations ─────────────────────────────────────────────────
  // ONE activity bar spans three kinds of destination:
  //   • host views   — Sessions (default), Projects, Fleet, Settings: in-DOM components.
  //   • view-plugins — sandboxed `<iframe>` served over `ccplugin://`.
  //   • app-plugins  — trusted native child webviews composited over a reserved rect.
  // Exactly one destination is in front at a time. Sessions, Fleet and the fleet store are
  // never torn down on a switch, so terminals, units, sockets and selection all survive.
  type ViewId = 'sessions' | 'projects' | 'fleet' | 'settings';
  let view = $state<ViewId>('sessions');
  // Fleet.svelte mounts the first time the operator opens it and stays mounted after.
  let fleetOpened = $state(false);

  // View-plugins: discovered from a dev index of raw manifests, validated +
  // capability-negotiated by the loader. Forced to the `packaged` env so `src` is the
  // `ccplugin://localhost/<id>/<entry>` scheme — which our Rust handler serves in BOTH
  // `tauri dev` and packaged builds (matches the host CSP `frame-src`). NOTE: this static
  // index is the reference dogfood plugin; a Vite plugin that scans `plugins/*/manifest.json`
  // into this index is the remaining dev-seam follow-up.
  const VIEW_PLUGIN_INDEX: unknown[] = [
    {
      id: 'reference',
      name: 'Reference',
      version: '0.1.0',
      apiVersion: 1,
      capabilities: ['log-append'],
      entry: 'index.html',
    },
  ];
  const viewPlugins = discoverFrom('packaged', VIEW_PLUGIN_INDEX).plugins;
  let activeViewPlugin = $state<string | null>(null); // plugin id, or null when a host/app view is active

  // App-plugins: discovered from Rust (`plugins_list`); each is a native child webview
  // shown over a Svelte-reserved rect. `pluginState` mirrors the `plugin://state`
  // lifecycle enum; `activeApp` is the id of the app whose webview is currently on-screen.
  type AppTab = { id: string; name: string; icon: string; url: string };
  let appTabs = $state<AppTab[]>([]);
  let pluginState = $state<Record<string, string>>({}); // id -> "building"|"starting"|…|"healthy"|"error"
  let activeApp = $state<string | null>(null);
  let rectEl = $state<HTMLDivElement | null>(null); // the reserved content rect the webview tracks

  // View-plugin bridge: the `plugin-hello`→`init`→`PluginSession` handshake around the
  // active iframe. Rebuilt whenever the active view-plugin changes; destroyed on leave.
  let pluginFrame = $state<HTMLIFrameElement | null>(null);

  const activeId = $derived(
    activeApp ? `app:${activeApp}` : activeViewPlugin ? `view:${activeViewPlugin}` : view,
  );
  const sessionsActive = $derived(activeId === 'sessions');
  const fleetActive = $derived(activeId === 'fleet');

  // An app-plugin's lifecycle, as the dot on its entry and the words in its tooltip.
  const APP_TONE: Record<'ok' | 'bad' | 'busy', StatusTone> = { ok: 'ok', bad: 'error', busy: 'working' };
  function appChip(id: string) {
    const state = pluginState[id] as PluginState | undefined;
    return state ? chipFor(state) : null;
  }

  // Units parked on the operator, as the Fleet entry's badge. Zero until the fleet runs.
  const fleetNeedsYou = $derived(fleet.started ? fleetCounts(fleet.list).needYou : 0);

  const entries = $derived<ActivityEntry[]>([
    { id: 'sessions', label: 'Sessions', icon: SquareTerminal },
    { id: 'projects', label: 'Projects', icon: FolderKanban },
    {
      id: 'fleet',
      label: 'Fleet',
      icon: Container,
      badge: fleetNeedsYou,
      badgeLabel: fleetNeedsYou === 1 ? 'unit needs you' : 'units need you',
    },
    ...viewPlugins.map((p) => ({ id: `view:${p.manifest.id}`, label: `${p.manifest.name} (view plugin)`, icon: Puzzle })),
    ...appTabs.map((t) => {
      const chip = appChip(t.id);
      return {
        id: `app:${t.id}`,
        label: `${t.name} (app plugin)`,
        icon: AppWindow,
        tone: chip ? APP_TONE[chip.tone] : undefined,
        state: chip?.label,
      };
    }),
  ]);
  const pinned: ActivityEntry[] = [{ id: 'settings', label: 'Settings', icon: SettingsIcon }];

  function toRect(r: DOMRect) {
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }

  // Leave the active app webview (if any): park it off-screen (keep-warm), clear activeApp.
  async function leaveApp() {
    if (activeApp) {
      const id = activeApp;
      activeApp = null;
      await invoke('plugin_hide', { id });
    }
  }

  // Select a host view: park any app webview, drop any view-plugin.
  async function selectHostView(v: ViewId) {
    await leaveApp();
    activeViewPlugin = null;
    if (v === 'fleet') fleetOpened = true;
    view = v;
  }

  // Select a view-plugin: park any app webview, mount its sandboxed iframe (the bridge
  // `$effect` below wires the handshake once the frame is in the DOM).
  async function selectViewPlugin(id: string) {
    await leaveApp();
    activeViewPlugin = id;
  }

  // Select an app-plugin: drop any view-plugin, keep the in-DOM base mounted, and dispatch the
  // plugin's start sequence if it isn't up yet.
  //
  // `plugin_launch` returns as soon as the sequence is dispatched — it runs on a Rust background
  // thread, because doing it inline froze the whole UI for the length of `docker compose build`
  // (smoke checklist 1.5). So it is NOT a readiness signal and this must not mark the plugin
  // healthy. Lifecycle truth arrives as `plugin://state` events, and the compositing `$effect`
  // below shows the webview the moment the state reaches `healthy`.
  async function selectApp(id: string) {
    if (activeApp && activeApp !== id) await invoke('plugin_hide', { id: activeApp });
    activeViewPlugin = null;
    activeApp = id;
    await tick(); // let the reserved rect mount so the compositing effect can measure it
    if (pluginState[id] === 'healthy') return; // already up — the effect composites it
    try {
      await invoke('plugin_launch', { id });
    } catch {
      pluginState = { ...pluginState, [id]: 'error' };
    }
  }

  function onSelect(id: string) {
    if (id.startsWith('view:')) void selectViewPlugin(id.slice('view:'.length));
    else if (id.startsWith('app:')) void selectApp(id.slice('app:'.length));
    else void selectHostView(id as ViewId);
  }

  // The fleet engine is optional and off by default, so the fleet store is NOT started at
  // mount. It starts here only when the operator asked for that in Settings; otherwise the
  // Fleet view starts it (see shell/fleetControl.svelte.ts). Once started it is torn down
  // only on app unmount — never on a view switch, which keeps units/sockets/selection alive.
  onMount(() => {
    let mounted = true;
    void appConfig.load().then(() => {
      if (mounted && appConfig.value.fleetAutostart) void fleetControl.start('app');
    });
    return () => {
      mounted = false;
      fleet.dispose();
    };
  });

  // Discover app-plugins from Rust and subscribe to their lifecycle-state events. Guarded:
  // in a plain-browser dev context (no Tauri) these calls reject and we simply show no app
  // entries — the host views and view-plugins are unaffected.
  onMount(() => {
    let un: (() => void) | undefined;
    void (async () => {
      try {
        appTabs = await invoke<AppTab[]>('plugins_list');
      } catch {
        appTabs = [];
      }
      try {
        un = await listen<{ id: string; state: string }>('plugin://state', (e) => {
          pluginState = { ...pluginState, [e.payload.id]: e.payload.state };
        });
      } catch {
        /* no Tauri event bus (browser dev) — lifecycle dots stay at their defaults */
      }
    })();
    return () => un?.();
  });

  // ── host overlay — human-authority modal layer ───────────────────────────────
  // Driven purely by host-owned fleet state, independent of the view in front, and only
  // once the fleet store has been started (before that there is no fleet to answer for).
  // Oracle approval takes priority; otherwise a staged real launch shows its confirm.
  const awaitingApproval = $derived(fleet.awaitingApproval);
  const pendingLaunch = $derived(fleet.pendingLaunch);
  const approvalRequest = $derived<ApprovalRequest | null>(
    !fleet.started
      ? null
      : awaitingApproval
        ? { kind: 'oracle', unit: awaitingApproval }
        : pendingLaunch
          ? { kind: 'launch', req: pendingLaunch }
          : null,
  );
  // While a modal is open the rest of the app is `inert`: removed from focus and
  // hit-testing (honored by WebView2/Chromium), so a mounted plugin/webview subtree
  // cannot receive input. A backdrop + z-index alone does NOT do this.
  const overlayOpen = $derived(approvalRequest !== null);

  const activeViewPluginEntry = $derived(
    activeViewPlugin ? (viewPlugins.find((p) => p.manifest.id === activeViewPlugin) ?? null) : null,
  );
  const activeAppTab = $derived(activeApp ? (appTabs.find((t) => t.id === activeApp) ?? null) : null);
  const activeAppChip = $derived(activeApp ? appChip(activeApp) : null);

  // View-plugin bridge: while a view-plugin is active and its iframe is mounted, run the
  // `plugin-hello`→`init`→`PluginSession` handshake. `makeFleetHost` hands the plugin the
  // policed command sink.
  $effect(() => {
    if (!activeViewPlugin || !pluginFrame) return;
    const id = activeViewPlugin;
    const bridge = new PluginBridge(pluginFrame, makeFleetHost(fleet), {
      // D-2: the manifest's negotiated grant, not the host set. `discoverFrom` computed
      // this per plugin and nothing ever passed it, so `init` shipped every host
      // capability to every plugin. `?? []` keeps the fail-closed posture if the active
      // id somehow has no discovered entry.
      capabilities: viewPlugins.find((p) => p.manifest.id === id)?.grantedCapabilities ?? [],
      // A plugin the bridge killed (an inbound flood) is taken off screen: back to the
      // default trusted view. `destroy` is the bridge's own teardown when the operator
      // switched away, and must not override the destination they chose.
      onKill: (why) => {
        if (why === 'destroy' || activeViewPlugin !== id) return;
        activeViewPlugin = null;
        view = 'sessions';
      },
    });
    return () => bridge.destroy();
  });

  // App-plugin compositing: a native child webview cannot be covered by CSS z-index, so a
  // host overlay must trigger a Rust PARK of the active app webview (and a restore on
  // close). This is the overlay-open/close signal crossing the native boundary.
  $effect(() => {
    if (!activeApp || !rectEl) return;
    const id = activeApp;
    const el = rectEl;
    if (overlayOpen) {
      void invoke('plugin_hide', { id });
    } else if (pluginState[id] === 'healthy') {
      void invoke('plugin_show', { id, rect: toRect(el.getBoundingClientRect()) });
    }
  });

  // Keep the native app webview glued to the reserved rect on any resize/layout change.
  $effect(() => {
    if (!activeApp || !rectEl) return;
    const id = activeApp;
    const el = rectEl;
    const ro = new ResizeObserver(() => {
      void invoke('plugin_set_rect', { id, rect: toRect(el.getBoundingClientRect()) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  function onApprove() {
    if (!approvalRequest) return;
    if (approvalRequest.kind === 'oracle') {
      void fleet.cmd('approve_oracle', approvalRequest.unit.id);
    } else {
      // Create the staged real unit; a failure is shown on the Fleet view's form.
      void fleetControl.confirmLaunch();
    }
  }

  function onReject() {
    if (!approvalRequest) return;
    if (approvalRequest.kind === 'oracle') {
      void fleet.cmd('reject_oracle', approvalRequest.unit.id);
    } else {
      fleet.cancelLaunch();
    }
  }
</script>

<!-- The workbench. Marked `inert` while a host-overlay modal is open so nothing in it
     (including a mounted plugin iframe) can take focus or pointer input — the real input
     block, not the backdrop. -->
<div class="workbench" inert={overlayOpen} data-testid="workbench" aria-hidden={overlayOpen}>
  <div class="body">
    <ActivityBar {entries} {pinned} active={activeId} onselect={onSelect} />

    <div class="views">
      <!-- Sessions is always mounted: it hosts live terminals. It is told when it is not in
           front so it can stop taking focus and doing layout work. -->
      <div class="view" hidden={!sessionsActive} data-testid="view-sessions">
        <Sessions active={sessionsActive} />
      </div>

      {#if fleetOpened}
        <div class="view" hidden={!fleetActive} data-testid="view-fleet">
          <Fleet active={fleetActive} onopensettings={() => onSelect('settings')} />
        </div>
      {/if}

      {#if activeViewPlugin}
        <!-- View-plugin: untrusted, sandboxed iframe (opaque "null" origin — allow-scripts only,
             never allow-same-origin) served over ccplugin://. It lives INSIDE the inert
             workbench, so an open host overlay removes it from focus/hit-testing entirely. -->
        <iframe
          bind:this={pluginFrame}
          class="view plugin-frame"
          title="{activeViewPluginEntry?.manifest.name ?? activeViewPlugin} (view plugin)"
          sandbox="allow-scripts"
          src={activeViewPluginEntry?.src ?? 'about:blank'}
          data-testid="view-plugin-frame"
        ></iframe>
      {:else if activeApp}
        <!-- App-plugin: a trusted native child webview is composited OVER this reserved rect by
             Rust (z-index can't cross the native boundary). A ResizeObserver keeps the webview
             glued to it and a host overlay parks it off-screen. Until the app is up nothing
             covers the rect, so it says what the app is doing. -->
        <div class="view app-rect" bind:this={rectEl} data-testid="app-plugin-rect">
          {#if activeAppChip?.cls !== 'healthy'}
            <div class="ui-empty" data-testid="app-plugin-state">
              <h2>{activeAppTab?.name ?? activeApp}</h2>
              {#if activeAppChip?.cls === 'error'}
                <p>This app failed to start.</p>
                <button type="button" class="ui-btn" onclick={() => activeApp && void selectApp(activeApp)}>
                  Try starting it again
                </button>
              {:else}
                <p>
                  Starting this app{activeAppChip ? `: ${activeAppChip.label}` : ''}. It appears here when it is
                  ready; the first build can take a few minutes.
                </p>
              {/if}
            </div>
          {/if}
        </div>
      {:else if view === 'projects'}
        <!-- Projects: the read-only board. Mounts with the real Tauri-backed readers, seeds
             its fleet lane from the shared store, and advances live off the store's
             `phase_changed` stream (no second socket). It waits for the saved config so the
             first scan uses the operator's folders. -->
        <div class="view" data-testid="view-projects">
          {#if appConfig.loaded}
            <Dashboard
              halyardReader={tauriHalyardReader}
              announceReader={tauriAnnounceReader}
              feedbackReader={tauriFeedbackReader}
              {localReader}
              fleetSnapshots={fleet.snapshots()}
              onFleetPhase={(cb) => fleet.onPhase(cb)}
              scanRootsConfigured={appConfig.value.scanRoots.length > 0}
              onopensettings={() => onSelect('settings')}
            />
          {/if}
        </div>
      {:else if view === 'settings'}
        <div class="view" data-testid="view-settings">
          <Settings />
        </div>
      {/if}
    </div>
  </div>

  <StatusBar
    onopenfleet={() => onSelect('fleet')}
    onactivate={(owner) => {
      // A click on a session count opens that session; put its view in front too.
      if (owner === 'sessions') onSelect('sessions');
    }}
  />
</div>

<!-- The host overlay lives OUTSIDE the inert subtree so it remains interactive and
     focusable while the rest of the app is frozen. -->
<ApprovalOverlay request={approvalRequest} onapprove={onApprove} onreject={onReject} />

<style>
  /* Fills #app, which app.css makes a full-height flex column. */
  .workbench {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-0);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  /* One cell. Every mounted view sits in it; the ones not in front are `hidden`. A view's
     root fills the cell without having to size itself. */
  .views,
  .view {
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
  }
  .views {
    flex: 1;
  }
  .view {
    grid-area: 1 / 1;
  }
  .view[hidden] {
    display: none;
  }
  /* View-plugin sandboxed iframe. */
  .plugin-frame {
    width: 100%;
    height: 100%;
    border: 0;
    background: var(--surface-0);
  }
</style>
