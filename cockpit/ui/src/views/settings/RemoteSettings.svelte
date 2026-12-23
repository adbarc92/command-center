<script lang="ts">
  // Remote Control: reach this desk's sessions from a paired phone over your private network.
  // Off by default. Everything here is kept by Rust in `<data>/remote/`, never in `config.json`;
  // turning it on, off, pairing and revoking each ask natively at the desk.
  import { onMount } from 'svelte';
  import { Button } from '../../lib/ui';
  import ShortcutSettings from './ShortcutSettings.svelte';
  import { displayText, relativeTime } from '../../lib/sessions/format';
  import { defaultRemoteApi, OFF_STATUS, type RemoteApi, type RemoteStatus } from '../../lib/remote/api';

  interface Props {
    api?: RemoteApi;
  }
  let { api = defaultRemoteApi() }: Props = $props();

  const uid = $props.id();
  let status = $state<RemoteStatus>(OFF_STATUS);
  let error = $state<string | null>(null);
  let busy = $state(false);
  let name = $state('');
  let address = $state('');
  let port = $state(8743);
  let now = $state(Date.now());
  let sidecar = $state<string>();

  async function refresh(): Promise<void> {
    try {
      apply(await api.status());
    } catch (e) {
      error = String(e);
    }
  }

  function apply(next: RemoteStatus): void {
    status = next;
    if (!name && next.name) name = next.name;
    if (!address) address = next.address && next.addresses.includes(next.address) ? next.address : (next.addresses[0] ?? '');
    if (next.port) port = next.port;
  }

  async function run(action: () => Promise<RemoteStatus>): Promise<void> {
    busy = true;
    error = null;
    try {
      apply(await action());
    } catch (e) {
      error = String(e);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void refresh();
    api.constellationStatus?.().then(
      (s) => { sidecar = s.online ? 'Online' : s.detail; },
      () => { sidecar = 'Unavailable'; },
    );
    const stop = api.onChanged(() => void refresh());
    const timer = setInterval(() => {
      now = Date.now();
      if (status.pairing) void refresh();
    }, 5_000);
    return () => {
      stop();
      clearInterval(timer);
    };
  });

  const origin = $derived(status.name && status.port ? `https://${status.name}${status.port === 443 ? '' : `:${status.port}`}` : '');
  const qr = $derived(status.pairing ? `data:image/svg+xml;utf8,${encodeURIComponent(status.pairing.qrSvg)}` : '');

  function logLine(line: string): string {
    const [secs, device, what] = line.split('\t');
    const when = Number(secs) ? relativeTime(Number(secs) * 1000, now) : '';
    return [when, device && device !== '-' ? device : '', what ?? ''].filter(Boolean).join(' · ');
  }
</script>

<section aria-labelledby="set-remote" data-testid="settings-remote">
  <h2 id="set-remote" tabindex="-1">Remote Control</h2>
  <p class="desc">
    See which sessions wait and answer them from a paired phone over your own private network (a tailnet or WireGuard),
    signed in with your phone's passkey. It needs a host name on that network and a certificate for it, such as one from
    <code>tailscale cert</code>. Vantage listens only on that private address while it runs, and closing the window hides
    it to the tray while Remote Control is on.
  </p>

  <p class="state" data-testid="remote-state">
    {#if status.listening}
      On: listening at <strong>{origin}</strong> on {status.address}.
    {:else if status.enabled}
      On, but not listening.
    {:else}
      Off.
    {/if}
  </p>
  {#if status.problem}
    <p class="error" role="alert" data-testid="remote-problem">{displayText(status.problem)}</p>
  {/if}
  {#if status.listening && status.certExpiresSoon && status.certExpires}
    <p class="error" data-testid="remote-cert-warning">
      The certificate expires {relativeTime(status.certExpires * 1000, now)}. Renew it, then turn Remote Control on again.
    </p>
  {/if}

  {#if !status.listening}
    <div class="form">
      <label for="{uid}-name">Host name</label>
      <input
        id="{uid}-name"
        class="ui-input"
        data-testid="remote-name"
        placeholder="desk.example.ts.net"
        autocomplete="off"
        bind:value={name}
      />
      <label for="{uid}-address">Address</label>
      <select id="{uid}-address" class="ui-input" data-testid="remote-address" bind:value={address}>
        {#each status.addresses as a (a)}
          <option value={a}>{a}</option>
        {:else}
          <option value="" disabled>No private network address found</option>
        {/each}
      </select>
      <label for="{uid}-port">Port</label>
      <input id="{uid}-port" class="ui-input port" type="number" min="1" max="65535" data-testid="remote-port" bind:value={port} />
    </div>
    <div>
      <Button
        data-testid="remote-on"
        disabled={busy || !name.trim() || !address || !port}
        onclick={() => run(() => api.turnOn(name.trim(), address, Number(port)))}
      >
        Turn on…
      </Button>
      <span class="note">You choose the certificate and key files next, then confirm.</span>
    </div>
  {:else}
    <div class="line">
      {#if status.pairing}
        <Button data-testid="remote-pair-cancel" disabled={busy} onclick={() => run(() => api.pairCancel())}>
          Stop pairing
        </Button>
      {:else}
        <Button data-testid="remote-pair" disabled={busy} onclick={() => run(() => api.pairStart())}>
          Pair a phone
        </Button>
      {/if}
      <Button data-testid="remote-off" disabled={busy} onclick={() => run(() => api.turnOff())}>
        Turn off…
      </Button>
    </div>
    {#if status.pairing}
      <div class="pairing" data-testid="remote-pairing">
        <img src={qr} alt="Pairing QR code" width="200" height="200" data-testid="remote-qr" />
        <div>
          <p>Scan this with the phone, on your private network. The code works once, for the next {Math.max(1, Math.ceil(status.pairing.expiresInSeconds / 60))} minutes.</p>
          <p>The desk then asks you to compare a 6-digit code with the phone's. Refuse if the phone shows none.</p>
          <p class="note ui-truncate" title={status.pairing.url}>{status.pairing.url}</p>
        </div>
      </div>
    {/if}
  {/if}

  {#if status.enabled || status.listening}
    <label class="line check">
      <input
        type="checkbox"
        data-testid="remote-push-projects"
        checked={status.pushProjectNames}
        disabled={busy}
        onchange={(e) => run(() => api.setPushProjectNames((e.currentTarget as HTMLInputElement).checked))}
      />
      <span>Include project folder names on lock-screen push notifications</span>
    </label>
    <p class="note">
      Off by default: push notifications say only how many sessions wait ("2 sessions wait for you"), never agent text.
    </p>
  {/if}

  {#if sidecar}<p class="note">Constellation · {sidecar}</p>{/if}
  {#if api.shortcut}
    <h3>iOS Shortcuts</h3>
    <ShortcutSettings api={api.shortcut} listening={status.listening} />
  {/if}

  <h3>Paired phones</h3>
  <ul class="devices" data-testid="remote-devices">
    {#each status.devices as d (d.id)}
      <li class="line" data-testid="remote-device">
        <span class="device-name">{displayText(d.name)}</span>
        {#if status.signedIn.includes(d.name)}<span class="note">signed in</span>{/if}
        <span class="note">
          last used {relativeTime(d.lastUsed * 1000, now)}{d.synced ? ' · synced: works on every device of that account' : ''}
        </span>
        <Button small data-testid="remote-revoke" disabled={busy} onclick={() => run(() => api.revoke(d.id))}>
          Revoke…
        </Button>
      </li>
    {:else}
      <li class="note">None.</li>
    {/each}
  </ul>
  <p class="note">
    A phone not used for 30 days is revoked by itself. 50 failed attempts in an hour turn Remote Control off. On a shared
    tailnet, restrict access to this port with tailnet ACLs.
  </p>

  {#if status.log.length}
    <details>
      <summary>Recent activity</summary>
      <ul class="log" data-testid="remote-log">
        {#each [...status.log].reverse() as line, i (i)}
          <li>{displayText(logLine(line))}</li>
        {/each}
      </ul>
    </details>
  {/if}

  {#if error}
    <p class="error" role="alert" data-testid="remote-error">{displayText(error)}</p>
  {/if}
</section>

<style>
  .line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .check {
    cursor: pointer;
    font-size: var(--fs-sm);
  }
  .form {
    display: grid;
    grid-template-columns: max-content minmax(0, 24rem);
    align-items: center;
    gap: var(--sp-2) var(--sp-3);
  }
  .port {
    width: 8rem;
  }
  .pairing {
    display: flex;
    gap: var(--sp-4);
    align-items: flex-start;
  }
  .pairing img {
    flex: none;
    background: #fff;
    border-radius: var(--radius-sheet);
  }
  .pairing p {
    margin: 0 0 var(--sp-2);
  }
  h3 {
    margin: 0;
    font-size: var(--fs-md, inherit);
    font-weight: 600;
  }
  .devices,
  .log {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .device-name {
    font-weight: 600;
  }
  .state {
    margin: 0;
  }
  .note {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .log {
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .error {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
</style>
