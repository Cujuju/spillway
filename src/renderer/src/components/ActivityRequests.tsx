import ChevronDown from 'lucide-solid/icons/chevron-down';
import ChevronRight from 'lucide-solid/icons/chevron-right';
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { localDay } from '@shared/activityCounts';
import { inScope, type ActivityScope } from '@shared/activityScope';
import { ACTIVITY_PAGE_SIZE, type StoredActivityEvent } from '@shared/types';
import type { DaySummaries } from '../lib/daySummaries';
import { conversationLabel } from '../lib/conversationNames';
import { dayLabel, exactCount } from '../lib/format';
import { currentLayout, DEFAULT_LAYOUT, isColumnLayout, LOCKED_COLUMN, shownColumns, type ColumnLayout } from '../lib/requestColumns';
import { createHealthReport } from '../lib/healthReport';
import { persistedSignal } from '../lib/persisted';
import { mergeRefreshedRows, reconcileRows, refreshedShownCount, viewportRows } from '../lib/requestRows';
import { createRequestOrder, DEFAULT_SORT, isRecordedOrder, isRequestSort, sortRequests, type RequestSort, type SortKey } from '../lib/requestSort';
import { now } from '../store';
import { costText } from './activityFormat';
import { RateLimitHealthPanel } from './RateLimitHealthPanel';
import { ActivityRequestTableHeader } from './ActivityRequestTableControls';
import { RequestColumnCustomizer } from './RequestColumnCustomizer';
import { RequestRow } from './RequestRow';
import { fixedIcon } from './ui';

export type RequestFilter = 'all' | 'failed';
const CHEVRON_PX = 13;
const ClosedDay = fixedIcon(ChevronRight, CHEVRON_PX);
const OpenDay = fixedIcon(ChevronDown, CHEVRON_PX);
/** Keep one more screen buffered for the first scroll. Subsequent reads use full pages. */
const BUFFERED_SCREENS = 2;
const initialPageSize = () => Math.min(ACTIVITY_PAGE_SIZE, viewportRows(window.innerHeight) * BUFFERED_SCREENS);

/** One day's rows loaded so far. */
interface Section {
  rows: StoredActivityEvent[];
  more: boolean;
  loaded: boolean;
  loading: boolean;
  /** Rows shown under an order sorted here; revealed a page at a time. */
  shown: number;
  error: string | null;
}
const NEW_SECTION: Section = { rows: [], more: false, loaded: false, loading: false, shown: 0, error: null };

const isOpenMap = (v: unknown): v is Record<string, boolean> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'boolean');

/** Stored requests, one collapsible section per day, newest day first; open days load more as they scroll. */
export function ActivityRequests(props: { active: boolean; onSettled: (settled: boolean) => void; account: (authIndex: string | null) => string; scope: ActivityScope; filter: RequestFilter; days: DaySummaries; customizing: boolean; onCustomized: () => void }) {
  /** Days the user opened or closed; the rest follow the default, where only today is open. */
  const [toggled, setToggled] = persistedSignal<Record<string, boolean>>('activity.openDays', {}, isOpenMap);
  const [savedLayout, setLayout] = persistedSignal<ColumnLayout>('activity.requestColumns', DEFAULT_LAYOUT, isColumnLayout);
  const layout = createMemo(() => currentLayout(savedLayout()));
  const columns = createMemo(() => [LOCKED_COLUMN, ...shownColumns(layout())]);
  /** The column its configurator pill points at. */
  const [spotlight, setSpotlight] = createSignal<SortKey | null>(null);
  const [savedSort, setSort] = persistedSignal<RequestSort>('activity.requestSort', DEFAULT_SORT, isRequestSort);
  /** A hidden column can't show that it orders the rows, so its sort waits until it is back. */
  const sort = createMemo(() => (columns().includes(savedSort().key) ? savedSort() : DEFAULT_SORT));
  const [sections, setSections] = createSignal<Record<string, Section>>({});
  /** Bumped when the filters or order change, so loads started under the old ones are dropped. */
  let generation = 0;

  const today = () => localDay(now());
  const yesterday = () => {
    const d = new Date(now());
    return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime());
  };
  const dayName = (day: string) => (day === today() ? 'Today' : day === yesterday() ? 'Yesterday' : dayLabel(day));
  const isOpen = (day: string) => toggled()[day] ?? day === today();
  const toggle = (day: string) => setToggled((t) => ({ ...t, [day]: !isOpen(day) }));
  const failedOnly = () => props.filter === 'failed';
  const section = (day: string) => sections()[day] ?? NEW_SECTION;
  const setSection = (day: string, next: (s: Section) => Section) => setSections((all) => ({ ...all, [day]: next(all[day] ?? NEW_SECTION) }));
  // Day strings keep each section's rows mounted while its summary updates.
  const shownDays = createMemo(() => props.days.list().filter((s) => !failedOnly() || s.failed > 0).map((s) => s.day));

  /** Live events arriving while a day refresh is in flight; merged when the refresh resolves. */
  const refreshBuffers = new Map<string, StoredActivityEvent[]>();
  const queryIdentity = (filter: RequestFilter, scope: ActivityScope, order: RequestSort) => JSON.stringify({ filter, scope, sort: order });
  let previousIdentity: string | undefined;
  createEffect(on([() => props.filter, () => props.scope, sort, () => props.days.resetCount()], ([filter, scope, order]) => {
    const identity = queryIdentity(filter, scope, order);
    if (previousIdentity === undefined) {
      previousIdentity = identity;
      return;
    }
    generation += 1;
    if (identity !== previousIdentity) {
      previousIdentity = identity;
      refreshBuffers.clear();
      setSections({});
      return;
    }
    // Routine activity reset: keep open days rendered and refresh them in place; drop closed days.
    const openDays = Object.keys(sections()).filter((day) => isOpen(day));
    setSections((all) => Object.fromEntries(Object.entries(all).filter(([day]) => isOpen(day))));
    for (const day of openDays) refreshDay(day);
  }));
  // Forget open/closed choices for days in neither store. Only the unfiltered list holds every stored day.
  createEffect(on(() => props.days.loaded(), (loaded) => {
    if (!loaded || props.scope.accounts !== null || props.scope.clients !== null || props.scope.efforts != null || props.scope.source === 'proxy') return;
    const days = props.days.byDay();
    setToggled((t) => Object.fromEntries(Object.entries(t).filter(([d]) => days.has(d))));
  }));

  const fetchInto = (day: string, load: () => Promise<{ events: StoredActivityEvent[]; more: boolean }>, replace = false) => {
    const gen = generation;
    const buffer = replace ? [] as StoredActivityEvent[] : null;
    if (buffer) refreshBuffers.set(day, buffer);
    setSection(day, (cur) => ({ ...cur, loading: true, error: null }));
    void load()
      .then((page) => {
        if (buffer && refreshBuffers.get(day) === buffer) refreshBuffers.delete(day);
        if (gen !== generation) return;
        // Live requests that arrived during the load may be in it too.
        setSection(day, (cur) => {
          const seen = replace ? null : new Set(cur.rows.map((e) => e.id));
          const merged = replace ? mergeRefreshedRows(page.events, buffer ?? []) : [...cur.rows, ...page.events.filter((e) => !seen!.has(e.id))];
          const rows = replace ? reconcileRows(cur.rows, merged) : merged;
          const labels = { account: (id: string | null) => props.account(id), conversation: conversationLabel };
          const orderedFor = (list: readonly StoredActivityEvent[]) => (isRecordedOrder(sort()) ? list : sortRequests(list, sort(), labels));
          const batch = viewportRows(window.innerHeight);
          const shown = replace
            ? refreshedShownCount(orderedFor(cur.rows), cur.shown, orderedFor(rows), batch)
            : cur.loaded ? cur.shown + batch : batch;
          return { ...cur, rows, more: page.more, loaded: true, loading: false, shown };
        });
      })
      .catch((err: unknown) => {
        if (buffer && refreshBuffers.get(day) === buffer) refreshBuffers.delete(day);
        console.error('[activity] requests failed to load:', err);
        if (gen === generation) setSection(day, (cur) => ({ ...cur, loading: false, error: 'Could not load requests.' }));
      });
  };
  const refreshDay = (day: string) => {
    const failed = failedOnly();
    const scope = props.scope;
    const existing = section(day).rows;
    const target = Math.max(existing.length, initialPageSize());
    const oldest = existing.at(-1);
    const gen = generation;
    if (isRecordedOrder(sort())) {
      fetchInto(day, async () => {
        const events: StoredActivityEvent[] = [];
        let more = true;
        let before: number | null = null;
        const needsMore = () => {
          const last = events.at(-1);
          if (events.length < target) return true;
          if (!oldest || !last) return false;
          if (last.id > 0 && oldest.id > 0) return last.id > oldest.id;
          return Date.parse(last.at) > Date.parse(oldest.at) || (last.at === oldest.at && last.id > oldest.id);
        };
        while (more && needsMore() && gen === generation) {
          const page = await window.api.activityPage({ day, failedOnly: failed, scope, before, limit: before === null ? Math.min(target, ACTIVITY_PAGE_SIZE) : ACTIVITY_PAGE_SIZE });
          events.push(...page.events);
          more = page.more;
          before = page.events.at(-1)?.id ?? null;
          if (!page.events.length || before === null) break;
        }
        return { events, more };
      }, true);
    } else {
      fetchInto(day, () => window.api.activityDay(day, failed, scope).then((events) => ({ events, more: false })), true);
    }
  };
  /** Reveals buffered rows in viewport-sized batches before paging further from SQLite or ClickHouse. */
  const loadMore = (day: string) => {
    const s = section(day);
    if (s.loading) return;
    if (s.loaded && s.shown < s.rows.length) {
      setSection(day, (cur) => ({ ...cur, shown: cur.shown + viewportRows(window.innerHeight) }));
      return;
    }
    // Read now, so the load matches the filters it started under.
    const failed = failedOnly();
    const scope = props.scope;
    if (isRecordedOrder(sort())) {
      const query = { day, failedOnly: failed, scope, before: s.rows.at(-1)?.id ?? null, limit: s.loaded ? ACTIVITY_PAGE_SIZE : initialPageSize() };
      if (!s.loaded || s.more) fetchInto(day, () => window.api.activityPage(query));
    } else if (!s.loaded) {
      fetchInto(day, () => window.api.activityDay(day, failed, scope).then((events) => ({ events, more: false })));
    }
  };
  // A view built in the background never intersects the viewport, so the first open day doesn't wait to be seen.
  const firstOpen = createMemo(() => shownDays().find(isOpen));
  createEffect(() => {
    const day = firstOpen();
    const { loaded, loading, error } = day === undefined ? { loaded: true, loading: false, error: null } : section(day);
    if (!loaded && !loading && !error) untrack(() => loadMore(day!));
    props.onSettled(loaded || error !== null);
  });
  /** Loads more of a day when the end of its rows scrolls into view. */
  const watchEnd = (el: HTMLElement, day: string) => {
    const observer = new IntersectionObserver((entries) => entries.some((en) => en.isIntersecting) && loadMore(day));
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  };

  onMount(() => {
    // Today's default page can load alongside the day counts. Other orders need the entire day.
    const day = today();
    if (props.active && !document.hidden && !props.days.loaded() && isOpen(day) && !sections()[day] && isRecordedOrder(sort())) {
      loadMore(day);
    }
    // An IPC event handler: it reads current state on each event, untracked by design.
    // oxlint-disable-next-line solid/reactivity
    onCleanup(window.api.onActivity((e) => {
      const day = localDay(Date.parse(e.at));
      // The page refreshes open days when an inactive view is next active.
      if (!props.active) return;
      // A day that hasn't started loading picks the request up with its first load.
      if (!sections()[day] || (failedOnly() && !e.failed) || !inScope(props.scope, e)) return;
      refreshBuffers.get(day)?.push(e);
      setSection(day, (s) => (s.rows.some((r) => r.id === e.id) ? s : { ...s, rows: [e, ...s.rows], shown: s.shown + 1 }));
    }));
  });

  const health = createHealthReport(() => props.active, () => props.scope);

  return (
    <>
    <RateLimitHealthPanel report={health()} account={props.account} compact />
    <div class="card table-card requests-card">
      <Show when={props.customizing}>
        <RequestColumnCustomizer layout={layout()} onLayout={setLayout} onSpotlight={setSpotlight} onClose={() => props.onCustomized()} />
      </Show>
      <div class="requests-scroll">
      <table class="table dense">
        <colgroup><For each={columns()}>{(key) => <col classList={{ spotlit: spotlight() === key }} />}</For></colgroup>
        <ActivityRequestTableHeader columns={columns()} spotlight={spotlight()} sort={sort()} onSort={setSort} />
        <For each={shownDays()} fallback={<tbody><tr><td colSpan={columns().length} class="muted">No requests.</td></tr></tbody>}>
          {(day) => {
            const summary = createMemo(() => props.days.byDay().get(day));
            // Same object until this day's section changes, so other days' updates don't re-sort it.
            const own = createMemo(() => section(day));
            const ordered = createRequestOrder(() => own().rows, sort, { account: (id) => props.account(id), conversation: conversationLabel });
            const rows = createMemo(() => ordered().slice(0, own().shown));
            const hasMore = () => !own().loaded || own().shown < own().rows.length || (isRecordedOrder(sort()) && own().more);
            return (
              <tbody>
                <tr class="group-row day-row">
                  <td colSpan={columns().length}>
                    <button type="button" class="day-toggle" aria-expanded={isOpen(day)} onClick={() => toggle(day)}>
                      <Show when={isOpen(day)} fallback={<ClosedDay />}>
                        <OpenDay />
                      </Show>
                      <span>{dayName(day)}</span>
                      <span class="muted">
                        {exactCount(summary()?.requests ?? 0)} requests · {exactCount(summary()?.failed ?? 0)} failed
                         · {summary() ? costText(summary()!) : '—'}
                      </span>
                    </button>
                  </td>
                </tr>
                <Show when={isOpen(day)}>
                  <For each={rows()}>{(e) => <RequestRow e={e} account={props.account} columns={columns()} />}</For>
                  <Show when={own().error}>
                    {(message) => <tr><td colSpan={columns().length} class="older-note">{message()}</td></tr>}
                  </Show>
                  <Show when={hasMore()}>
                    <tr>
                      <td class="more-cell" colSpan={columns().length} ref={(el) => watchEnd(el, day)}>
                        <button type="button" class="btn ghost" disabled={own().loading} onClick={() => loadMore(day)}>
                          {own().loading ? 'Loading…' : 'Show more'}
                        </button>
                      </td>
                    </tr>
                  </Show>
                  <Show when={own().loaded && own().rows.length === 0}>
                    <tr><td colSpan={columns().length} class="muted">No requests.</td></tr>
                  </Show>
                </Show>
              </tbody>
            );
          }}
        </For>
      </table>
      </div>
    </div>
    </>
  );
}
