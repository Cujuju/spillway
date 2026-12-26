import ArrowDown from 'lucide-solid/icons/arrow-down';
import ArrowUp from 'lucide-solid/icons/arrow-up';
import Plus from 'lucide-solid/icons/plus';
import Trash2 from 'lucide-solid/icons/trash';
import { createEffect, createMemo, For, Show } from 'solid-js';
import { DEFAULT_TRAY_LOOK, type TrayIconLook, type TrayIconScope, type TrayIconSpec } from '@shared/settings';
import { KNOWN_WINDOW_LABELS, providerLabel, readTray, shownPercent, thresholdInUnit, trayIconText, windowLabel } from '@shared/trayValues';
import { moveById } from '../lib/moveById';
import { isString, persistedSignal } from '../lib/persisted';
import { TRAY_ICONS_HELP } from '../lib/platform';
import { paintTrayIcon, paintFor, TRAY_PX_2X } from '../lib/trayRender';
import { activeTheme, settings, snapshot, taskbarDark, updateSettings, updateTrayIconOptions } from '../store';
import { poolRemaining } from './poolModel';
import { TrayIconLookEditor } from './TrayIconLookEditor';
import { fixedIcon, NumberField, Seg, Select, SettingRow, SettingsGroup, Toggle } from './ui';

const ICON_PX = 14;
const MoveUp = fixedIcon(ArrowUp, ICON_PX);
const MoveDown = fixedIcon(ArrowDown, ICON_PX);
const Remove = fixedIcon(Trash2, ICON_PX);
const Add = fixedIcon(Plus, ICON_PX);
/** Preview at 2x so the tile is legible in the settings list. */
const PREVIEW_CSS_PX = 24;
/** Offered before the proxy has reported any windows, so first-run setup still works. */
const FALLBACK_WINDOWS: Record<string, string[]> = { claude: Object.keys(KNOWN_WINDOW_LABELS) };

const SCOPES: { value: TrayIconScope; label: string; title: string }[] = [
  { value: 'active', label: 'Active account', title: 'The account the proxy picks next' },
  { value: 'pool', label: 'Pool average', title: 'Average across enabled accounts; 100% used means all are out' },
  { value: 'lowest', label: 'Least left', title: 'The most used enabled account' },
  { value: 'account', label: 'One account', title: 'A specific account' },
];

type Draft = Omit<TrayIconSpec, 'id' | 'look'>;
const specId = (s: Draft) => [s.provider, s.windowKey, s.scope, s.credentialId].filter(Boolean).join('-');

/** Settings → Tray icons: thresholds and the list of per-limit notification-area icons with their looks. */
export function TrayIconSettings() {
  const t = () => settings().trayIcons;
  const set = (fn: (d: ReturnType<typeof settings>['trayIcons']) => void) => void updateSettings((d) => fn(d.trayIcons));
  const canHideAppIcon = () => t().enabled && t().items.length > 0;
  // Thresholds follow "Number shown"; a level starts at the threshold (used: or more, remaining: or less).
  const thresholdWording = () => (t().value === 'remaining' ? 'or below this percent remaining' : 'or above this percent used');
  const setThreshold = (key: 'warnAtPercentUsed' | 'criticalAtPercentUsed', value: number) => {
    const percentUsed = thresholdInUnit(value, t().value);
    void updateTrayIconOptions((options) => void (options[key] = percentUsed));
  };

  const providers = createMemo(() => {
    const seen = new Set<string>(Object.keys(FALLBACK_WINDOWS));
    for (const c of snapshot()?.credentials ?? []) seen.add(c.provider);
    return [...seen];
  });
  const [provider, setProvider] = persistedSignal('trayIcons.provider', 'claude', isString);
  const windows = createMemo(() => {
    const seen = new Map<string, { label: string; durationMs: number | null }>();
    for (const c of snapshot()?.credentials ?? []) {
      if (c.provider !== provider()) continue;
      for (const w of c.windows) if (!seen.has(w.key)) seen.set(w.key, w);
    }
    for (const key of FALLBACK_WINDOWS[provider()] ?? []) if (!seen.has(key)) seen.set(key, { label: windowLabel(key), durationMs: null });
    return [...seen]
      .sort(([, a], [, b]) => (a.durationMs ?? Infinity) - (b.durationMs ?? Infinity))
      .map(([key, w]) => ({ key, label: w.label }));
  });
  const [windowKey, setWindowKey] = persistedSignal('trayIcons.window', '', isString);
  const [scope, setScope] = persistedSignal<TrayIconScope>('trayIcons.scope', 'active', SCOPES.map((s) => s.value));
  const [credentialId, setCredentialId] = persistedSignal('trayIcons.account', '', isString);
  const accounts = () => (snapshot()?.credentials ?? []).filter((c) => c.provider === provider());

  const effectiveWindow = () => (windows().some((w) => w.key === windowKey()) ? windowKey() : (windows()[0]?.key ?? ''));
  const effectiveCredential = () => (accounts().some((c) => c.id === credentialId()) ? credentialId() : (accounts()[0]?.id ?? ''));
  const draft = (): Draft => ({
    provider: provider(),
    windowKey: effectiveWindow(),
    scope: scope(),
    ...(scope() === 'account' ? { credentialId: effectiveCredential() } : {}),
  });
  const duplicate = () => t().items.some((i) => i.id === specId(draft()));
  const canAdd = () => !!effectiveWindow() && (scope() !== 'account' || !!effectiveCredential()) && !duplicate();
  const add = () => {
    const spec = draft();
    const id = specId(spec);
    set((d) => {
      if (!d.items.some((item) => item.id === id)) d.items.push({ id, ...spec, look: DEFAULT_TRAY_LOOK });
    });
  };
  // By id: an edit still being saved can shift the rows.
  const move = (id: string, delta: number) => set((d) => moveById(d.items, id, delta));
  const remove = (id: string) => set((d) => void (d.items = d.items.filter((item) => item.id !== id)));
  const setLook = (id: string, change: Partial<TrayIconLook>) =>
    set((d) => {
      const item = d.items.find((i) => i.id === id);
      if (item) item.look = { ...item.look, ...change };
    });

  const describe = (spec: TrayIconSpec) => {
    const scopeLabel = SCOPES.find((s) => s.value === spec.scope)?.label ?? spec.scope;
    const account = spec.scope === 'account' ? snapshot()?.credentials.find((c) => c.id === spec.credentialId)?.label ?? 'missing account' : null;
    return account ? `${scopeLabel} · ${account}` : scopeLabel;
  };

  return (
    <>
      <SettingsGroup title="Tray icons">
        <SettingRow label="Show app icon" help="Can be hidden only while limit icons are shown, so one icon always stays visible.">
          <Toggle label="Show app icon" value={!canHideAppIcon() || t().showAppIcon} disabled={!canHideAppIcon()} onChange={(v) => void updateTrayIconOptions((options) => void (options.showAppIcon = v))} />
        </SettingRow>
        <SettingRow label="Show limit icons" help={TRAY_ICONS_HELP}>
          <Toggle value={t().enabled} onChange={(v) => void updateTrayIconOptions((options) => void (options.enabled = v))} />
        </SettingRow>
        <SettingRow label="Number shown" help="What the digits on each icon mean.">
          <Seg value={t().value} options={[{ value: 'remaining', label: '% remaining' }, { value: 'used', label: '% used' }] as const} onChange={(v) => void updateTrayIconOptions((options) => void (options.value = v))} />
        </SettingRow>
        <SettingRow label="Warn at" help={`Icons turn amber at ${thresholdWording()}.`}>
          <span class="threshold-sample warn" aria-hidden="true" hidden={!t().warnColorEnabled} />
          <Toggle label="Warning color override" value={t().warnColorEnabled} onChange={() => void updateTrayIconOptions((options) => void (options.warnColorEnabled = !options.warnColorEnabled))} />
          <NumberField label="Warn at (%)" compact unit="%" disabled={!t().warnColorEnabled}
            value={thresholdInUnit(t().warnAtPercentUsed, t().value)}
            onCommit={(v) => setThreshold('warnAtPercentUsed', v)} />
        </SettingRow>
        <SettingRow label="Critical at" help={`Icons turn red at ${thresholdWording()}.`}>
          <span class="threshold-sample critical" aria-hidden="true" hidden={!t().criticalColorEnabled} />
          <Toggle label="Critical color override" value={t().criticalColorEnabled} onChange={() => void updateTrayIconOptions((options) => void (options.criticalColorEnabled = !options.criticalColorEnabled))} />
          <NumberField label="Critical at (%)" compact unit="%" disabled={!t().criticalColorEnabled}
            value={thresholdInUnit(t().criticalAtPercentUsed, t().value)}
            onCommit={(v) => setThreshold('criticalAtPercentUsed', v)} />
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup title="Limit icons">
        <div class="tray-list">
          <For each={t().items} fallback={<div class="muted">No limit icons. Add one below.</div>}>
            {(spec, i) => {
              const reading = createMemo(() => readTray(spec, snapshot(), poolRemaining));
              let canvas!: HTMLCanvasElement;
              createEffect(() => {
                const text = trayIconText(shownPercent(reading().usedPercent, t().value));
                const paint = paintFor(spec, taskbarDark(), reading().usedPercent, t(), activeTheme().palette);
                paintTrayIcon(canvas.getContext('2d')!, TRAY_PX_2X, text, paint);
              });
              return (
                <div class="tray-item">
                  <canvas ref={canvas} class={taskbarDark() ? 'taskbar-dark' : 'taskbar-light'} width={TRAY_PX_2X} height={TRAY_PX_2X}
                    style={{ width: `${PREVIEW_CSS_PX}px`, height: `${PREVIEW_CSS_PX}px` }} aria-hidden="true" />
                  <div class="spacer shrink">
                    <div>{reading().title}</div>
                    <div class="muted truncate">{describe(spec)} · {reading().source}</div>
                  </div>
                  <button class="btn ghost icon-btn" title="Move up" disabled={i() === 0} onClick={() => move(spec.id, -1)}><MoveUp /></button>
                  <button class="btn ghost icon-btn" title="Move down" disabled={i() === t().items.length - 1} onClick={() => move(spec.id, 1)}><MoveDown /></button>
                  <button class="btn ghost icon-btn" title="Remove" onClick={() => remove(spec.id)}><Remove /></button>
                  <TrayIconLookEditor
                    look={spec.look}
                    provider={spec.provider}
                    savedColors={t().savedColors}
                    onChange={(change) => setLook(spec.id, change)}
                    onSavedColorsChange={(colors) => set((d) => void (d.savedColors = colors))}
                  />
                </div>
              );
            }}
          </For>
        </div>

        <div class="tray-add">
          <Select label="Provider" value={provider()} options={providers().map((p) => ({ value: p, label: providerLabel(p) }))} onChange={setProvider} />
          <Select label="Limit" value={effectiveWindow()} placeholder="No limits reported yet" disabled={!windows().length}
            options={windows().map((w) => ({ value: w.key, label: w.label }))} onChange={setWindowKey} />
          <Select label="Measure" value={scope()} options={SCOPES} onChange={setScope} />
          <Show when={scope() === 'account'}>
            <Select label="Account" value={effectiveCredential()} placeholder="No accounts" disabled={!accounts().length}
              options={accounts().map((c) => ({ value: c.id, label: c.label }))} onChange={setCredentialId} />
          </Show>
          <button class="btn primary" disabled={!canAdd()} title={duplicate() ? 'Already added' : undefined} onClick={add}>
            <Add /> Add icon
          </button>
        </div>
      </SettingsGroup>
    </>
  );
}
