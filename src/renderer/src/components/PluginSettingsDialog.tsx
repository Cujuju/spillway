import { createSignal, For, Match, Show, Switch, untrack } from 'solid-js';
import type { InstalledPlugin, PluginList, PluginSetting, PluginSettingValue } from '@shared/plugins';
import { Dialog, Notice, Select, Toggle } from './ui';

/** Field text per setting; null means unset, so the plugin's default applies. An empty string is an explicit value. */
type Draft = Record<string, string | null>;

const toText = (value: PluginSettingValue | null) => value === null ? null : String(value);
const defaultText = (s: PluginSetting) => s.defaultValue === null || s.defaultValue === '' ? 'none' : String(s.defaultValue);

function parse(s: PluginSetting, text: string | null): PluginSettingValue | null {
  if (text === null) return null;
  if (s.type === 'string' || s.type === 'enum') return text;
  if (s.type === 'boolean') return text === 'true';
  if (text.trim() === '') return null;
  const n = Number(text);
  if (!Number.isFinite(n) || (s.type === 'integer' && !Number.isInteger(n))) {
    throw new Error(`${s.name} must be ${s.type === 'integer' ? 'a whole number' : 'a number'}.`);
  }
  return n;
}

/** Edits a plugin's declared config fields. Saves only the fields changed here, so other edits to config.user.yaml survive. */
export function PluginSettingsDialog(props: { plugin: InstalledPlugin; onClose: () => void; onSaved: (list: PluginList) => void }) {
  // Seeded once from the saved values.
  const initial: Draft = untrack(() => Object.fromEntries(props.plugin.settings.map((s) => [s.name, toText(s.value)])));
  const [draft, setDraft] = createSignal<Draft>(initial);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const set = (name: string, text: string | null) => setDraft({ ...draft(), [name]: text });
  const text = (name: string) => draft()[name] ?? null;
  // A save in flight owns the dialog; closing early would let its completion close the next one.
  const close = () => !saving() && props.onClose();

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const changed = props.plugin.settings.filter((s) => text(s.name) !== initial[s.name]);
      const values = Object.fromEntries(changed.map((s) => [s.name, parse(s, text(s.name))]));
      props.onSaved(await window.api.setPluginSettings(props.plugin.id, values));
      props.onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const useDefault = (s: PluginSetting) => (
    <Show when={text(s.name) !== null}>
      <button class="btn ghost" onClick={() => set(s.name, null)}>Use default</button>
    </Show>
  );

  return (
    <Dialog
      title={`${props.plugin.name} settings`}
      onClose={close}
      actions={
        <>
          <button class="btn" disabled={saving()} onClick={close}>Cancel</button>
          <button class="btn primary" disabled={saving()} onClick={() => void save()}>Save</button>
        </>
      }
    >
      <Show when={error()}>
        <Notice tone="error">{error()}</Notice>
      </Show>
      <div class="form">
        <For each={props.plugin.settings}>
          {(s) => (
            <div class="form-field">
              <span>{s.name}</span>
              <Switch
                fallback={
                  <div class="form-list-row">
                    <input
                      class="input spacer"
                      type={s.type === 'string' ? 'text' : 'number'}
                      step={s.type === 'integer' ? 1 : 'any'}
                      aria-label={s.name}
                      value={text(s.name) ?? ''}
                      placeholder={`Default: ${defaultText(s)}`}
                      onInput={(e) => set(s.name, e.currentTarget.value)}
                    />
                    {useDefault(s)}
                  </div>
                }
              >
                <Match when={s.type === 'boolean'}>
                  <div class="form-list-row">
                    <Toggle
                      label={s.name}
                      value={(text(s.name) ?? toText(s.defaultValue)) === 'true'}
                      onChange={(on) => set(s.name, String(on))}
                    />
                    {useDefault(s)}
                  </div>
                </Match>
                <Match when={s.type === 'enum'}>
                  <Select
                    label={s.name}
                    value={text(s.name) ?? ''}
                    options={[{ value: '', label: `Default (${defaultText(s)})` }, ...s.options.map((o) => ({ value: o, label: o }))]}
                    onChange={(v) => set(s.name, v === '' ? null : v)}
                  />
                </Match>
              </Switch>
              <Show when={s.description}>
                <span class="form-help">{s.description}</span>
              </Show>
            </div>
          )}
        </For>
        <p class="form-help">Saved to config.user.yaml. The plugin checks the values when the proxy reloads.</p>
      </div>
    </Dialog>
  );
}
