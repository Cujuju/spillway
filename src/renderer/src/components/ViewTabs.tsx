import '../styles/viewTabs.css';
import { For, Show } from 'solid-js';
import type { ShownFigure } from '../lib/viewPanes';

/** `tone` picks the group's colour in viewTabs.css. */
export interface ViewTabGroup<V extends string> {
  label: string;
  tone: 'plain' | 'spend' | 'traffic' | 'models';
  views: readonly { value: V; label: string }[];
}

/** Header view tabs in named groups, each tab with its headline figure. `note` ends the hover title: the dates a figure covers. */
export function ViewTabs<V extends string>(props: {
  label: string; value: V; groups: readonly ViewTabGroup<V>[]; onChange: (v: V) => void;
  preload?: (v: V) => void;
  figure: (v: V) => ShownFigure | undefined; note: (v: V) => string | undefined;
}) {
  const title = (v: V) => {
    const shown = props.figure(v);
    if (!shown) return undefined;
    if (!shown.figure) return 'Couldn’t load this figure';
    return [shown.figure.title, props.note(v)].filter(Boolean).join(' · ');
  };
  return (
    <div class="header-tabs">
      <div class="view-tabs" role="tablist" aria-label={props.label}>
        <For each={props.groups}>
          {(group) => (
            <fieldset role="presentation" class={`view-tab-group ${group.tone}`} style={{ '--tab-count': group.views.length }}>
              <legend aria-hidden="true">{group.label}</legend>
              <For each={group.views}>
                {(v) => (
                  <button type="button" role="tab" class="view-tab" aria-selected={props.value === v.value} title={title(v.value)}
                    classList={{ active: props.value === v.value, warn: props.figure(v.value)?.figure?.warn, stale: props.figure(v.value)?.stale }}
                    onPointerEnter={() => props.preload?.(v.value)}
                    onFocus={() => props.preload?.(v.value)}
                    onClick={() => props.onChange(v.value)}>
                    <span class="view-tab-label">{v.label}</span>
                    <span class="view-tab-figure">{props.figure(v.value) ? props.figure(v.value)?.figure?.text ?? '—' : '\u00a0'}</span>
                    <Show when={props.figure(v.value)?.figure?.line}>
                      {(line) => (
                        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                          <path d={line()} vector-effect="non-scaling-stroke" />
                        </svg>
                      )}
                    </Show>
                  </button>
                )}
              </For>
            </fieldset>
          )}
        </For>
      </div>
    </div>
  );
}
