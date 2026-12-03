import { createSignal, For, Match, Show, Switch, untrack } from 'solid-js';
import type { InstalledPlugin, PluginList, PluginSetting, PluginSettingValue } from '@shared/plugins';
import { Dialog, Notice, Select, Toggle } from './ui';

/** Field text per setting; null means unset, so the plugin's default applies. An empty string is an explicit value. */
type Draft = Record<string, string | null>;

const toText = (value: PluginSettingValue | null) => value === null ? null : String(value);
const defaultText = (s: PluginSetting) => s.defaultValue === null || s.defaultValue === '' ? 'none' : String(s.defaultValue);

/** The enum picker's Default entry; real choices are indexes, so an empty-string choice stays distinct from Default. */
const DEFAULT_PICK = -1;
/** Enough for a short YAML list or map without scrolling. */
const STRUCTURED_ROWS = 3;

function parse(s: PluginSetting, text: string | null): PluginSettingValue | null {
  if (text === null) return null;
  if (s.type === 'string' || s.type === 'enum') return text;
  if (s.type === 'boolean') return text === 'true';
  if (text.trim() === '') return null;
  // Main parses the YAML and checks its shape.
  if (s.type === 'array' || s.type === 'object') return text;
  const n = Number(text);
  if (!Number.isFinite(n) || (s.type === 'integer' && !Number.isInteger(n))) {
    throw new Error(`${s.name} must be ${s.type === 'integer' ? 'a whole number' : 'a number'}.`);
  }
  return n;
}

/** Edits a plugin's declared config fields. Saves only the fields changed here, so other edits to config.user.yaml survive. */
export function PluginSettingsDialog(props: { plugin: InstalledPlugin; onClose: () => void; onSaved: (list: PluginList) => void }) {
  // What config.user.yaml holds: seeded from the row, then each written draft, so a retry after a rejection diffs against the file.
  let saved: Draft = untrack(() => Object.fromEntries(props.plugin.settings.map((s) => [s.name, toText(s.value)])));
  const [draft, setDraft] = createSignal<Draft>(saved);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // The plugin's answer to its saved settings: seeded from the row, then from each save's reload.
  const [rejected, setRejected] = createSignal(untrack(() => props.plugin.configError));
  // The last save's reload went unseen, so the plugin's answer is unknown.
  const [unconfirmed, setUnconfirmed] = createSignal(false);
  const set = (name: string, text: string | null) => setDraft({ ...draft(), [name]: text });
  const text = (name: string) => draft()[name] ?? null;
  // A save in flight owns the dialog; closing early would let its completion close the next one.
  const close = () => !saving() && props.onClose();

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const submitted = draft();
      const changed = props.plugin.settings.filter((s) => text(s.name) !== saved[s.name]);
      const values = Object.fromEntries(changed.map((s) => [s.name, parse(s, text(s.name))]));
      const { list, confirmed } = await window.api.setPluginSettings(props.plugin.id, values);
      saved = submitted;
      props.onSaved(list);
      const reason = list.plugins.find((p) => p.id === props.plugin.id)?.configError ?? null;
      setUnconfirmed(!confirmed);
      // An unseen reload leaves any error from before the save, which no longer describes these values.
      setRejected(confirmed ? reason : null);
      // Stays open on a rejection or an unseen reload, so the values are still there to check.
      if (confirmed && !reason) props.onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  // A saved value the plugin no longer offers matches no entry, so the picker shows it as its placeholder.
  const enumPick = (s: PluginSetting) => {
    const saved = text(s.name);
    if (saved === null) return DEFAULT_PICK;
    const index = s.options.indexOf(saved);
    return index < 0 ? undefined : index;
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
      <Show when={unconfirmed()}>
        <Notice tone="warn">Saved, but the proxy hasn't confirmed it reloaded them. Check the plugin's status in the Plugins list.</Notice>
      </Show>
      <Show when={rejected()}>
        {(reason) => <Notice tone="error">{props.plugin.name} rejected the saved settings and kept its previous ones: {reason()}</Notice>}
      </Show>
      <div class="form">
        <For each={props.plugin.settings}>
          {(s) => (
            <div class="form-field">
              <span>{s.name}</span>
              <Switch
                fallback={
                  <div class="form-list-row">
                    {/* Text, not type=number: a number box reports half-typed input such as "0.5e" as empty, which would read as a reset. */}
                    <input
                      class="input spacer"
                      inputMode={s.type === 'integer' ? 'numeric' : s.type === 'number' ? 'decimal' : 'text'}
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
                    value={enumPick(s)}
                    placeholder={`Saved: ${text(s.name)}`}
                    options={[{ value: DEFAULT_PICK, label: `Default (${defaultText(s)})` }, ...s.options.map((o, i) => ({ value: i, label: o === '' ? '(empty)' : o }))]}
                    onChange={(i) => set(s.name, i === DEFAULT_PICK ? null : s.options[i] ?? null)}
                  />
                </Match>
                <Match when={s.type === 'array' || s.type === 'object'}>
                  <div class="form-list-row">
                    <textarea
                      class="input spacer"
                      rows={STRUCTURED_ROWS}
                      spellcheck={false}
                      aria-label={s.name}
                      value={text(s.name) ?? ''}
                      placeholder={`Default: ${defaultText(s)}`}
                      onInput={(e) => set(s.name, e.currentTarget.value)}
                    />
                    {useDefault(s)}
                  </div>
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
