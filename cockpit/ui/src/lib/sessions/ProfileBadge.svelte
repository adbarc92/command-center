<script lang="ts">
  // The operator's mark for the launch profile a session runs with.
  import type { Badge } from './badges';

  interface Props {
    badge: Badge;
    /** The profile's name. */
    name: string;
  }
  let { badge, name }: Props = $props();
</script>

<span class="ui-profile" data-shape={badge.shape} data-testid="profile-badge" title={name}>
  <span aria-hidden="true">{badge.text}</span>
  <span class="ui-sr">{name}.</span>
</span>
