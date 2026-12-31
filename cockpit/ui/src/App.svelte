<script lang="ts">
  import { Button } from './lib/ui';
  // The shell: the top bar, the view in front, a status bar underneath.
  //
  // It owns which view is in front. The views own their own layout and state:
  //   Sessions  (views/Sessions.svelte)   the default; always mounted, because it hosts
  //                                        live terminals, and merely hidden when not in front
  //   Settings  (views/Settings.svelte)   mounted while in front
  import { onMount, untrack } from 'svelte';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import { appConfig } from './lib/config.svelte';
  import { externalWaiterOf, itemKey, linkWaiting, trayExtra, waitingRows } from './lib/external/logic';
  import { externalSources } from './lib/external/store.svelte';
  import { isLocalProfile } from './lib/model-catalog';
  import { sharedPreferences } from './lib/preferences.svelte';
  import { defaultRemoteApi } from './lib/remote/api';
  import { buildPublishedSessions } from './lib/remote/publisher';
  import { remoteDesk } from './lib/remote/state.svelte';
  import { waiterOf } from './lib/sessions/alerts';
  import { errorText } from './lib/sessions/format';
  import { defaultAlertPort } from './lib/shell/alert-port';
  import StatusBar from './lib/shell/StatusBarView.svelte';
  import { density } from './lib/shell/density.svelte';
  import { palette } from './lib/shell/palette.svelte';
  import { theme } from './lib/shell/theme.svelte';
  import TopBar from './lib/shell/TopBar.svelte';
  import { WaitingAlerts } from './lib/shell/waiting-alerts';
  import { workbench } from './lib/shell/workbench.svelte';
  import { tellOfCrossing } from './lib/usage/alert';
  import { planUsage } from './lib/usage/store.svelte';
  import DailyBrief from './views/DailyBrief.svelte';
  import IntelView from './views/IntelView.svelte';
  import LaunchRadar from './views/LaunchRadar.svelte';
  import Sessions from './views/Sessions.svelte';
  import Settings from './views/Settings.svelte';

  const prefs = sharedPreferences(appConfig);
  workbench.show('sessions');
  const view = $derived(workbench.view);
  const alertPort = defaultAlertPort();
  /** Tells the operator, outside the window, that a session has started waiting for them. */
  const alerts = new WaitingAlerts(alertPort, { goTo });

  /** Back from an alert: to the first of `ids` that still waits, or else maybe to the next. Not past a question. */
  function goTo(ids: readonly string[], orNext: boolean) {
    const store = workbench.store;
    if (!store || workbench.blocked) return;
    let sessionId: string | undefined;
    for (const id of ids) {
      if (store.sections.waiting.some((s) => s.id === id)) {
        sessionId = id;
        break;
      }
      if (!prefs.externalSources) continue;
      for (const f of externalSources.feeds) {
        if (!f.attention || !f.feed) continue;
        const item = f.feed.items.find((i) => i.status === 'waiting' && itemKey(f.key, i.id) === id);
        const found = item?.session ? store.byId.get(item.session.id) : undefined;
        if (item?.session && found?.source === item.session.source) {
          sessionId = found.id;
          break;
        }
      }
      if (sessionId) break;
    }
    if (!sessionId && !orNext) return;
    workbench.cover?.close();
    workbench.show('sessions');
    if (sessionId) store.openSession(sessionId);
    else workbench.run('next');
  }

  const remoteApi = defaultRemoteApi();
  onMount(() => {
    void appConfig.load();
    const unwatch = theme.watch();
    const unregister = workbench.register({
      settings: { run: ({ pointer }) => workbench.show('settings', { pointer }) },
      launchRadar: {
        run: ({ pointer }) =>
          workbench.show(workbench.view === 'radar' ? 'sessions' : 'radar', { pointer }),
      },
      intelView: {
        run: ({ pointer }) =>
          workbench.show(workbench.view === 'intel' ? 'sessions' : 'intel', { pointer }),
      },
      dailyBrief: {
        run: ({ pointer }) =>
          workbench.show(workbench.view === 'brief' ? 'sessions' : 'brief', { pointer }),
      },
    });
    const stopAlerts = alerts.start();
    const stopRemote = remoteDesk.start();
    // Spec (UI shell): publish the desk's sorted sidebar list to Remote Control at least every 30s.
    const heartbeat = setInterval(() => {
      const store = workbench.store;
      if (store?.ready && remoteDesk.listening) {
        void remoteApi.publishSessions(buildPublishedSessions(store)).catch(() => undefined);
      }
    }, 30_000);
    return () => {
      unwatch();
      unregister();
      stopAlerts();
      stopRemote();
      clearInterval(heartbeat);
    };
  });
  // Publish immediately whenever the desk's sidebar sections or Remote Control state changes.
  $effect(() => {
    const store = workbench.store;
    if (!store?.ready || !remoteDesk.listening) return;
    const items = buildPublishedSessions(store);
    void untrack(() => remoteApi.publishSessions(items).catch(() => undefined));
  });
  // Once the sessions are known: what waits now, and whether to say so.
  $effect(() => {
    const store = workbench.store;
    const settings = { enabled: prefs.notifications, onlyInBackground: prefs.notifyOnlyInBackground };
    let now = null;
    if (store?.ready && appConfig.loaded) {
      const sessionWaiters = store.sections.waiting.map((s) => waiterOf(s, store.nameOfFolder(store.folderOf(s.id))));
      const extWaiting = waitingRows(
        prefs.externalSources ? externalSources.feeds : [],
        linkWaiting(store.byId, store.sections.waiting),
        Date.now(),
      );
      now = {
        waiting: [...sessionWaiters, ...extWaiting.map(externalWaiterOf)],
        isShown: (id: string) => store.isShown(id),
        // The external sources' waiting items add at most 1 each to the tray's count.
        trayCount: store.sections.waiting.length + trayExtra(extWaiting),
      };
    }
    alerts.update(now, settings);
  });
  // External sources (O5) are read while their setting is on, and forgotten at once when it goes off.
  $effect(() => {
    const on = appConfig.loaded && prefs.externalSources;
    untrack(() => (on ? externalSources.start() : externalSources.stop()));
    return () => untrack(() => externalSources.stop());
  });
  // No plan reads for a local default, even if another saved profile is hosted.
  const localDefault = $derived.by(() => {
    const { profiles, defaultProfileId } = appConfig.value;
    return isLocalProfile(profiles.find((p) => p.id === defaultProfileId));
  });
  // Plan usage (C7b) is read only while its setting is on, which it is not unless the operator
  // turned it on; off, nothing is asked and what was read is forgotten at once. The backend goes by
  // the saved setting, so the first reading waits for the save. Waiting for it reads the whole
  // config, which this must not come to depend on: only the setting starts and stops the readings.
  $effect(() => {
    if (!appConfig.loaded || !prefs.planUsage || localDefault) return;
    let on = true;
    void untrack(() => appConfig.settled()).then(() => {
      if (!on) return;
      planUsage.start((rows) =>
        tellOfCrossing(
          rows,
          { notify: alertPort.notify, flash: () => alerts.flash() },
          { enabled: prefs.notifications, onlyInBackground: prefs.notifyOnlyInBackground },
          document.hasFocus(),
        ),
      );
    });
    return () => {
      on = false;
      untrack(() => planUsage.stop());
    };
  });
  // Until the settings are read, the theme is the one that was in effect last (see main.ts). So it
  // is while they cannot be read, unless one is chosen meanwhile. The colours and the density
  // likewise.
  const chosen = $derived((appConfig.value.ui.workbench ?? {}) as { theme?: unknown; palette?: unknown; density?: unknown });
  $effect(() => {
    if (!appConfig.loaded || (appConfig.readFailed && chosen.theme === undefined)) return;
    theme.apply(prefs.theme);
    if (!appConfig.readFailed) theme.remember(prefs.theme);
  });
  $effect(() => {
    if (!appConfig.loaded || (appConfig.readFailed && chosen.palette === undefined)) return;
    palette.apply(prefs.palette);
    if (!appConfig.readFailed) palette.remember(prefs.palette);
  });
  $effect(() => {
    if (!appConfig.loaded || (appConfig.readFailed && chosen.density === undefined)) return;
    density.apply(prefs.density);
    if (!appConfig.readFailed) density.remember(prefs.density);
  });

  let retrying = $state(false);
  async function retryConfig() {
    retrying = true;
    await appConfig.retry();
    retrying = false;
  }
</script>

<div class="workbench">
  <TopBar />
  {#if appConfig.error}
    <!-- Above every view: while it shows, what the operator changes is not being kept. -->
    <div class="config-error" role="alert" data-testid="config-error">
      <TriangleAlert size={14} aria-hidden="true" />
      <span class="text">
        {appConfig.error.replace(/[.\s]*$/, '.')}
        {#if appConfig.readFailed}Until they can be read, the built-in launch profiles are used.{/if}
      </span>
      <Button small data-testid="config-retry" disabled={retrying} onclick={retryConfig}>
        {retrying ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  {/if}

  <main class="views">
    <!-- Sessions is always mounted: it hosts live terminals. It is told when it is not in
         front so it can stop taking focus and doing layout work. -->
    <div class="view" hidden={view !== 'sessions'} data-testid="view-sessions">
      <Sessions active={view === 'sessions'} />
    </div>

    {#if view === 'radar'}
      <div class="view" data-testid="view-launch-radar">
        <svelte:boundary>
          <LaunchRadar />
          {#snippet failed(error, reset)}
            <div class="ui-empty" role="alert" data-testid="launch-radar-failed">
              <h2>Launch Radar could not be shown</h2>
              <p>{errorText(error)}</p>
              <p>Your sessions keep running.</p>
              <Button onclick={reset}>Try again</Button>
            </div>
          {/snippet}
        </svelte:boundary>
      </div>
    {/if}

    {#if view === 'intel'}
      <div class="view" data-testid="view-intel">
        <svelte:boundary>
          <IntelView />
          {#snippet failed(error, reset)}
            <div class="ui-empty" role="alert" data-testid="intel-view-failed">
              <h2>Strategy &amp; Intel could not be shown</h2>
              <p>{errorText(error)}</p>
              <p>Your sessions keep running.</p>
              <Button onclick={reset}>Try again</Button>
            </div>
          {/snippet}
        </svelte:boundary>
      </div>
    {/if}

    {#if view === 'brief'}
      <div class="view" data-testid="view-daily-brief">
        <svelte:boundary>
          <DailyBrief />
          {#snippet failed(error, reset)}
            <div class="ui-empty" role="alert" data-testid="daily-brief-failed">
              <h2>Daily Brief could not be shown</h2>
              <p>{errorText(error)}</p>
              <p>Your sessions keep running.</p>
              <Button onclick={reset}>Try again</Button>
            </div>
          {/snippet}
        </svelte:boundary>
      </div>
    {/if}

    {#if view === 'settings'}
      <div class="view" data-testid="view-settings">
        <!-- Only this one: a view that fails is taken down, and Sessions holds the terminals. -->
        <svelte:boundary>
          <Settings />
          {#snippet failed(error, reset)}
            <div class="ui-empty" role="alert" data-testid="settings-failed">
              <h2>Settings could not be shown</h2>
              <p>{errorText(error)}</p>
              <p>Your sessions keep running.</p>
              <Button onclick={reset}>Try again</Button>
            </div>
          {/snippet}
        </svelte:boundary>
      </div>
    {/if}
  </main>

  <StatusBar />
</div>

<style>
  /* Fills #app, which app.css makes a full-height flex column. */
  .workbench {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-1);
  }
  .config-error {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-1) var(--sp-2) var(--sp-1) var(--sp-3);
    border-bottom: 1px solid var(--border);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .config-error .text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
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
</style>
