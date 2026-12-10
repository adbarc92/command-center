<script lang="ts">
  // Phone spawn card: starting a spawned session is always desk only; the phone can only decline
  // ("Don't" -> spawned { ok: false }).
  interface Props {
    title: string;
    detail?: string;
    busy?: boolean;
    onDecline: () => Promise<void>;
  }
  let { title, detail, busy = false, onDecline }: Props = $props();
  let error = $state<string | null>(null);

  async function handleDecline() {
    error = null;
    try {
      await onDecline();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
</script>

<div class="rc-card" role="group" aria-label="Agent spawn request" data-testid="phone-spawn-card">
  <div class="rc-card-kicker">Agent asks to start a new session</div>
  <div class="rc-card-title">{title}</div>
  {#if detail}<p class="rc-card-sub">{detail}</p>{/if}
  <p class="rc-note">Starting a spawned session is desk only.</p>
  <div class="rc-actions">
    <button type="button" class="rc-btn danger" data-testid="phone-spawn-decline" disabled={busy} onclick={handleDecline}>
      Don't start
    </button>
  </div>
  {#if error}
    <p class="rc-error" role="alert">{error}</p>
  {/if}
</div>
