import { For } from 'solid-js';
import { resolveTheme, SYSTEM_THEME, THEME_CHOICES, themeTokens, type Palette, type Theme } from '@shared/themes';
import { providerLabel, shownPercent } from '@shared/trayValues';
import { quotaPercent } from '../lib/format';
import { quotaColor } from '../lib/quotaColor';
import { ProviderGlyph } from './ui';

const SYSTEM_LIGHT = resolveTheme(SYSTEM_THEME, false);
// Preview palettes are bundled constants. Apply each set of tokens in a single style assignment.
const previewStyle = (theme: Theme) => Object.entries({ ...themeTokens(theme), 'color-scheme': theme.scheme })
  .map(([name, value]) => `${name}:${value}`).join(';');
const systemLightStyle = previewStyle(SYSTEM_LIGHT);
const previews = THEME_CHOICES.map(id => {
  const theme = resolveTheme(id, true);
  return { id, theme, style: previewStyle(theme) };
});

/** Fixed readings keep the same range of quota colours in every preview. */
const SAMPLE_QUOTAS = [
  { provider: 'claude', used: 9 },
  { provider: 'codex', used: 48 },
  { provider: 'kimi', used: 82 },
];
const SWATCHES = ['green', 'amber', 'red', 'redLight', 'accent', 'accentLight', 'muted', 'secondary', 'soft', 'text'] as const satisfies readonly (keyof Palette)[];

function Sample(props: { palette: Palette }) {
  return (
    <span class="theme-sample">
      <span class="theme-sample-head">
        Quota left
        <span class="badge compact">5-hour</span>
      </span>
      <svg viewBox="0 0 180 20" class="theme-chart" preserveAspectRatio="none" aria-hidden="true">
        <path d="M0 16 L14 12 26 14 44 6 58 11 70 7 84 10 100 3 117 8 128 6 140 13 157 7 167 9 180 3" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" />
      </svg>
      <span class="theme-quotas">
        <For each={SAMPLE_QUOTAS}>{({ provider, used }) => {
          const left = shownPercent(used, 'remaining');
          return (
            <>
              <span class="row tight"><ProviderGlyph provider={provider} size="sm" />{providerLabel(provider)}</span>
              <span class="pool-segments">
                <span class="spacer">
                  <span class="fill" style={{ width: `${left}%`, 'background-color': quotaColor(used, false) }} />
                </span>
              </span>
              <span class="tabular">{quotaPercent(left)}</span>
            </>
          );
        }}</For>
      </span>
      <span class="theme-palette">
        <For each={SWATCHES}>{key => <span style={{ background: props.palette[key] }} />}</For>
      </span>
    </span>
  );
}

export function ThemePicker(props: { value: string; onChange: (id: string) => void }) {
  return (
    <div class="theme-grid" role="radiogroup" aria-label="Theme">
      <For each={previews}>{({ id, theme, style }) => (
        <label class="theme-card">
          <span class="theme-scope theme-preview" data-theme={theme.id} style={style}>
            <span class="theme-split" aria-hidden="true">
              <Sample palette={theme.palette} />
              {id === SYSTEM_THEME && (
                <span class="theme-scope" data-theme={SYSTEM_LIGHT.id} style={systemLightStyle}>
                  <Sample palette={SYSTEM_LIGHT.palette} />
                </span>
              )}
            </span>
            <span class="theme-card-label">
              {id === SYSTEM_THEME ? 'System' : theme.label}
              <input
                type="radio"
                name="theme"
                value={id}
                checked={props.value === id}
                onClick={(event) => {
                  // Only a successful save changes the selection. A failed save leaves this choice available for retry.
                  event.preventDefault();
                  if (props.value !== id) props.onChange(id);
                }}
              />
            </span>
          </span>
        </label>
      )}</For>
    </div>
  );
}
