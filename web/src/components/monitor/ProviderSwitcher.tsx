import type { MonitorGroupStatus } from '@/stores/monitor';

export function ProviderSwitcher({ group }: { group: MonitorGroupStatus }) {
  const name = group.selectedProviderName || group.selectedProviderId;
  if (!group.active || !name)
    return <span className="text-muted-foreground">-</span>;

  return (
    <span className="block max-w-40 truncate text-foreground" title={name}>
      {name}
    </span>
  );
}
