import Monitor from 'lucide-solid/icons/monitor';
import Server from 'lucide-solid/icons/server';
import { Show } from 'solid-js';
import { activeInstance, CONNECTION_LABELS, CONNECTION_TONES, instances, instancesSupported, LOCAL_INSTANCE_LABEL, showInstance } from '../lib/instances';
import { openSettings } from '../store';
import { Select } from './ui';

const ICON_PX = 15;
/** Select needs a string value; real instance ids are UUIDs, so this never collides. */
const LOCAL_VALUE = 'local';

/** Which Spillway this window shows, with the shown remote's connection. Only appears once an instance is linked. */
export function InstanceSwitcher(props: { collapsed: boolean }) {
  const shown = () => activeInstance();
  const status = () => {
    const remote = shown();
    return remote ? `${remote.label}: ${CONNECTION_LABELS[remote.connection]}` : LOCAL_INSTANCE_LABEL;
  };
  const options = () => [
    { value: LOCAL_VALUE, label: LOCAL_INSTANCE_LABEL },
    ...instances().instances.map((i) => ({
      value: i.id,
      label: i.connection === 'online' ? i.label : `${i.label} · ${CONNECTION_LABELS[i.connection].toLowerCase()}`,
      title: i.url,
    })),
  ];
  const icon = () => {
    const remote = shown();
    return remote
      ? <Server size={ICON_PX} class={`status-icon ${CONNECTION_TONES[remote.connection]}`} role="img" aria-label={status()} />
      : <Monitor size={ICON_PX} class="status-icon" role="img" aria-label={status()} />;
  };
  const select = (value: string) => {
    const id = value === LOCAL_VALUE ? null : value;
    if (id !== instances().activeId) void showInstance(id);
  };
  return (
    <Show when={instancesSupported() && instances().instances.length > 0}>
      <Show when={!props.collapsed} fallback={
        <button type="button" class="nav-btn" title={`Showing ${status()}`} aria-label={`Showing ${status()}. Manage instances`} onClick={() => openSettings('instances')}>
          {icon()}
        </button>
      }>
        <div class="instance-switcher" title={shown()?.error ?? undefined}>
          {icon()}
          <Select class="instance-select" label="Shown Spillway instance" value={instances().activeId ?? LOCAL_VALUE} options={options()} onChange={select} />
        </div>
      </Show>
      <div class="sidebar-divider" role="separator" />
    </Show>
  );
}
