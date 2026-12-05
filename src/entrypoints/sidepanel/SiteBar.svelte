<script lang="ts">
import type { PageAccess } from '@/page/site-access';
import Icon from '@/ui/Icon.svelte';

let {
  access,
  onallow,
}: {
  access: PageAccess;
  /** Must call `requestSiteAccess` synchronously (Firefox needs the click). */
  onallow: () => void;
} = $props();
</script>

{#if access.state !== 'no-tab'}
  <div class="site" data-testid="site-bar" data-state={access.state}>
    <Icon name={access.state === 'restricted' ? 'lock' : 'globe'} size={14} />
    <span class="host" title={access.url}>{access.host}</span>
    {#if access.state === 'allowed'}
      <span class="muted">Tabnaut can read this site</span>
    {:else if access.state === 'needs-permission'}
      <button type="button" class="allow" onclick={onallow}>Allow on {access.host}</button>
    {:else}
      <span class="muted" title={access.reason}>Can’t read this page</span>
    {/if}
  </div>
{/if}

<style>
.site {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  min-width: 0;
  min-height: 28px;
  font-size: var(--t-small);
  color: var(--muted);
  padding: 0 var(--s-1) var(--s-2);
}

.host {
  font-weight: 500;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 45%;
}

.muted {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.allow {
  margin-left: auto;
  min-height: 28px;
  padding: 0 var(--s-3);
  font-size: var(--t-small);
}
</style>
