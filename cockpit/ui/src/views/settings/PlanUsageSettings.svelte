<script lang="ts">
  // Plan usage (C7b): whether Vantage shows how much of the Claude plan's usage windows is used.
  // Off unless turned on, because reading it makes the claude CLI contact claude.ai.
  import type { Preferences } from '../../lib/preferences.svelte';
  import { WARN_AT_PERCENT } from '../../lib/usage/logic';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const uid = $props.id();
</script>

<section aria-labelledby="set-plan-usage" data-testid="settings-plan-usage">
  <h2 id="set-plan-usage" tabindex="-1">Plan usage</h2>
  <p class="desc">
    Vantage can show how much of your Claude plan's 5-hour and weekly limits is used and when each resets, in the
    status bar, and tell you when one reaches {WARN_AT_PERCENT}%.
  </p>
  <div class="option">
    <input
      type="checkbox"
      id="{uid}-on"
      data-testid="plan-usage-on"
      checked={prefs.planUsage}
      aria-describedby="{uid}-on-note"
      onchange={(e) => prefs.setPlanUsage(e.currentTarget.checked)}
    />
    <div>
      <label for="{uid}-on">Show plan usage</label>
      <p id="{uid}-on-note" class="note">
        While this is on, Vantage asks the claude program for your usage every few minutes, and claude asks claude.ai on
        your account. Vantage reads no sign-in token and keeps none of the figures. While it is off, nothing is started
        and nothing is asked.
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
</style>
