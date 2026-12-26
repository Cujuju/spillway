import { createMemo, createSelector, For, Show, type Component, type JSX } from 'solid-js';
import { PageHeader } from './PageHeader';
import { fixedIcon } from './ui';

/** A nav entry. `title` heads the body when the short nav `label` is not enough. */
export interface NavItem<T extends string> {
  id: T;
  label: string;
  icon: Component<{ size: number }>;
  title?: string;
  /** Leaves a gap above the item, setting it apart from the rest of its group. */
  gapBefore?: boolean;
}

export interface NavGroup<T extends string> {
  group: string;
  items: readonly NavItem<T>[];
}

const SECTION_ICON_PX = 15;
const icons = new WeakMap<NavItem<string>['icon'], ReturnType<typeof fixedIcon>>();
function sectionIcon(icon: NavItem<string>['icon']) {
  let render = icons.get(icon);
  if (!render) {
    render = fixedIcon(icon, SECTION_ICON_PX);
    icons.set(icon, render);
  }
  return render();
}

/** Grouped section list on the left; the selected section's title and body on the right. */
export function SectionedPage<T extends string>(props: { nav: readonly NavGroup<T>[]; section: T; onSelect: (id: T) => void; children: JSX.Element }) {
  const selected = createSelector(() => props.section);
  const items = createMemo(() => new Map(props.nav.flatMap((g) => g.items.map((item) => [item.id, item] as const))));
  const current = () => items().get(props.section);
  return (
    <div class="sectioned">
      <nav class="sectioned-nav">
        <For each={props.nav}>
          {(g) => (
            <>
              <div class="sidebar-group">{g.group}</div>
              <For each={g.items}>
                {(i) => (
                  <>
                    <Show when={i.gapBefore}>
                      <div class="sectioned-nav-gap" />
                    </Show>
                    <button class="nav-btn" classList={{ active: selected(i.id) }} aria-current={selected(i.id) ? 'page' : undefined}
                      onClick={() => props.onSelect(i.id)}>
                      {sectionIcon(i.icon)}
                      {i.label}
                    </button>
                  </>
                )}
              </For>
            </>
          )}
        </For>
      </nav>
      <section class="sectioned-body">
        <PageHeader>
          <h1 class="dash-title">{current()?.title ?? current()?.label ?? ''}</h1>
        </PageHeader>
        {props.children}
      </section>
    </div>
  );
}
