<script lang="ts">
  // Notifications: whether a session that starts waiting for the operator is told of outside the
  // window, and whether only while the window is in the background.
  import type { Preferences } from '../../lib/preferences.svelte';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const uid = $props.id();
</script>

<section aria-labelledby="set-notifications" data-testid="settings-notifications">
  <h2 id="set-notifications" tabindex="-1">Notifications</h2>
  <p class="desc">
    When a session starts waiting for you, Vantage can pop up a notification and flash its taskbar button, so you can
    get on with something else in the meantime. A session that is already in front of you while you are working in
    Vantage never sets one off.
  </p>
  <div class="option">
    <input
      type="checkbox"
      id="{uid}-on"
      data-testid="notifications-on"
      checked={prefs.notifications}
      aria-describedby="{uid}-on-note"
      onchange={(e) => prefs.setNotifications(e.currentTarget.checked)}
    />
    <div>
      <label for="{uid}-on">Notifications</label>
      <p id="{uid}-on-note" class="note">Tell you when a session is waiting for you.</p>
    </div>
  </div>
  <div class="option">
    <input
      type="checkbox"
      id="{uid}-background"
      data-testid="notifications-background"
      checked={prefs.notifyOnlyInBackground}
      disabled={!prefs.notifications}
      aria-describedby="{uid}-background-note"
      onchange={(e) => prefs.setNotifyOnlyInBackground(e.currentTarget.checked)}
    />
    <div>
      <label for="{uid}-background">Only when Vantage is in the background</label>
      <p id="{uid}-background-note" class="note">
        Turn this off to hear about sessions you can't see, even while you are working in Vantage.
      </p>
    </div>
  </div>
</section>

<style>
  .option {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
  }
  /* Centred on the first line. */
  input {
    margin-top: calc((1.4em - 13px) / 2);
  }
  .note {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  input:disabled + div {
    opacity: 0.6;
  }
</style>
