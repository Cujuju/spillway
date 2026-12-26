import '@cujuju/solidjs-tiling-window-manager/styles.css';
import '../styles/board.css';
import {
  normalize, tileIds, TilingWorkspace, type CollapseEdge, type Placing, type TileContext, type TileNode, type TileSize,
} from '@cujuju/solidjs-tiling-window-manager';
import ChevronDown from 'lucide-solid/icons/chevron-down';
import ChevronUp from 'lucide-solid/icons/chevron-up';
import X from 'lucide-solid/icons/x';
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show, untrack, type JSX } from 'solid-js';
import { appendRow } from '../lib/boardGrow';

/** CSS token for the gap between tiles (also the divider's grab area), shared with every other card gap. */
const TILE_GAP_TOKEN = '--card-gap';
/** Matches the header's title text, so the buttons don't set the header's height. */
const ICON_PX = 12;
/** Height asked for a tile added below the board: a header plus a readable chart. */
const NEW_ROW_PX = 320;
/** board.css draws a collapsed tile as its header row inside even padding and the card border. */
const COLLAPSED_PAD_TOKEN = '--spacing-3';
const COLLAPSED_HEAD_TOKEN = '--spacing-5';
const BORDER_TOKEN = '--border-width';
/** Tried in order; the toolkit allows only edges on the tile's split axis with an open neighbour on that side. */
const FOLD_EDGES: CollapseEdge[] = ['top', 'bottom', 'left', 'right'];
/** Header controls keep their own double-click. */
const HEAD_CONTROLS = 'button, input, select, a, [role="combobox"]';

/** A length token from tokens.css, in pixels. */
function tokenPx(token: string): number {
  const px = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(token));
  if (!Number.isFinite(px)) throw new Error(`${token} is not set in tokens.css`);
  return px;
}

/** The edge an open tile can fold toward, if any (none in a nested column or without an open neighbour). */
function foldEdge(tile: TileContext): CollapseEdge | undefined {
  return FOLD_EDGES.find((candidate) => tile.collapse.can(candidate).allowed);
}

/** Folds an open tile to its header, or reopens a folded one. */
function toggleCollapse(tile: TileContext) {
  if (tile.collapse.edge()) return tile.collapse.set(null);
  const edge = foldEdge(tile);
  if (edge) tile.collapse.set(edge);
}

/** The header's tooltip: only the gestures that work on this tile now. */
function headTitle(tile: TileContext, collapsible: boolean): string {
  if (collapsible && tile.collapse.edge()) return 'Drag to move, double-click to reopen';
  return collapsible && foldEdge(tile) ? 'Drag to move, double-click to collapse' : 'Drag to move';
}

/** A saved board: a tile tree in the tiling package's shape, each tile's panel, and the height once resized. */
export interface BoardState<S> { tiles: unknown; panels: Record<string, S>; heightPx: number | null }
/** A panel waiting to be placed. */
export type PendingTile<S> = Placing & { spec: S };

export interface TileDef<S> {
  minSize: TileSize;
  /** The body reaches the tile's edges, like a full-width table. */
  bleed?: boolean;
  removeLabel?: string;
  /** Header content before the buttons. */
  createHead: (spec: () => S, id: string) => JSX.Element;
  /** Built once per tile; it reads `spec` inside its own JSX and memos. */
  createBody: (spec: () => S, id: string) => JSX.Element;
}

export interface TileBoardState<S> {
  layout: () => TileNode | undefined;
  panels: () => Record<string, S>;
  heightPx: () => number | null;
  save: (tiles: TileNode | undefined, added?: { id: string; spec: S }, height?: number | null) => Promise<void>;
}

/** A saved board whose edits show until the saved settings return, so a resize never snaps back. `pin` rewrites kept panels in tile order before saving. */
export function createTileBoard<S>(board: () => BoardState<S>, write: (next: BoardState<S>) => Promise<unknown>,
  pin?: (order: string[], panels: Record<string, S>) => Record<string, S>): TileBoardState<S> {
  const [pending, setPending] = createSignal<{ tiles: TileNode | undefined; panels: Record<string, S>; heightPx: number | null } | null>(null);
  const panels = () => pending()?.panels ?? board().panels;
  const heightPx = () => { const local = pending(); return local ? local.heightPx : board().heightPx; };
  const layout = createMemo(() => {
    const local = pending();
    return local ? local.tiles : normalize(board().tiles, new Set(Object.keys(board().panels)));
  });
  let saveRevision = 0;
  let saveQueue = Promise.resolve();
  /** Saves the tree and height and drops panels no longer in it, in one write. An emptied board fills the page again. */
  const save = (tiles: TileNode | undefined, added?: { id: string; spec: S }, height = heightPx()) => {
    const h = tiles ? height : null;
    const kept = new Set(tileIds(tiles));
    const filtered = Object.fromEntries(Object.entries(panels()).filter(([id]) => kept.has(id)));
    if (added) filtered[added.id] = added.spec;
    const next = pin ? pin(tileIds(tiles), filtered) : filtered;
    const revision = ++saveRevision;
    setPending({ tiles, panels: next, heightPx: h });
    saveQueue = saveQueue.then(() => write({ tiles: tiles ?? null, panels: next, heightPx: h })).then(() => undefined);
    return saveQueue.finally(() => { if (revision === saveRevision) setPending(null); });
  };
  return { layout, panels, heightPx, save };
}

/** Tiles filling the page: drag a header to move one, drag a gap to resize, place `placing` where clicked or below all. */
export function TileBoard<S extends { kind: string }>(props: {
  class: string; state: TileBoardState<S>; def: (kind: S['kind']) => TileDef<S>;
  /** Saving rebuilds every spec object; equal specs must not redraw the tile. */
  same: (a: S | undefined, b: S | undefined) => boolean;
  placing: PendingTile<S> | null; onPlacingEnd: () => void; empty: string; placeBelowLabel: string;
  /** Double-clicking a header or pressing its chevron folds the tile to it, and again reopens it. */
  collapsible?: boolean;
}) {
  let area: HTMLDivElement | undefined;
  /** The board's floor: the page's height below what sits above it, less the gap the bottom edge sits in. */
  const [floorPx, setFloorPx] = createSignal(0);
  onMount(() => {
    const observer = new ResizeObserver(([e]) => {
      if (e) setFloorPx(Math.round(e.contentRect.height - tileGapPx));
    });
    observer.observe(area!);
    onCleanup(() => observer.disconnect());
  });
  const state = () => props.state;
  const specFor = (id: string) => state().panels()[id] ?? (props.placing?.id === id ? props.placing.spec : undefined);
  const minFor = (id: string): TileSize => { const spec = specFor(id); return spec ? props.def(spec.kind).minSize : { width: 0, height: 0 }; };
  const tileGapPx = tokenPx(TILE_GAP_TOKEN);
  const collapsedPx = 2 * (tokenPx(COLLAPSED_PAD_TOKEN) + tokenPx(BORDER_TOKEN)) + tokenPx(COLLAPSED_HEAD_TOKEN);
  const geometryOptions = () => ({
    gapPx: tileGapPx, minSizes: new Map(tileIds(state().layout()).map((id) => [id, minFor(id)])), barPx: collapsedPx, columnCollapseShrinks: true,
  });

  /** Appends a full-width row below the others, which keep their pixels; the board grows by the new row. */
  const placeBelow = () => {
    const tile = props.placing;
    if (!tile) return;
    props.onPlacingEnd();
    // The workspace itself: the wrapper around it adds the bottom margin.
    const board = area!.querySelector(`.${props.class}`)!;
    const size = { width: board.clientWidth, height: board.getBoundingClientRect().height };
    const addPx = Math.max(NEW_ROW_PX, props.def(tile.spec.kind).minSize.height);
    void state().save(appendRow(state().layout(), tile.id, size, addPx, geometryOptions()), { id: tile.id, spec: tile.spec }, size.height + tileGapPx + addPx);
  };

  return (
    <div ref={area} class="board-area">
      <div class="board-stack">
        <TilingWorkspace
          class={props.class}
          layout={state().layout()}
          onLayoutChange={(next, height) => void state().save(next, undefined, height ?? state().heightPx())}
          // A divider resizes the tile above it and moves the rest; the bottom edge resizes the bottom tiles.
          verticalResize="push"
          heightPx={state().heightPx() ?? undefined}
          // Never shorter than the page: shrinking at the floor trades height with the bottom row.
          minHeightPx={floorPx()}
          gapPx={tileGapPx}
          minSize={minFor}
          // Tiles share the page's height; when their minimums need more, the board grows and the page scrolls.
          placement="reflow"
          growHeight
          // A folded tile shows only its header, across a column or rotated down a row.
          collapse={props.collapsible ? { barPx: collapsedPx, stripPx: collapsedPx } : undefined}
          placing={props.placing}
          onPlace={(id, next, height) => {
            const spec = props.placing?.spec;
            props.onPlacingEnd();
            if (spec) void state().save(next, { id, spec }, height);
          }}
          onPlacingCancel={props.onPlacingEnd}
          empty={<div class="board-empty muted">{props.empty}</div>}
        >
          {(tile) => {
            const spec = createMemo(() => specFor(tile.id)!, undefined, { equals: props.same });
            // A tile id keeps its panel kind for life, so the body mounts once.
            const def = untrack(() => { const s = specFor(tile.id); return s ? props.def(s.kind) : null; });
            if (!def) return null;
            const head = def.createHead(spec, tile.id);
            const body = def.createBody(spec, tile.id);
            const folded = () => !!tile.collapse.edge();
            const foldLabel = () => (folded() ? 'Reopen chart' : 'Collapse chart');
            // A folded tile's title switch is disabled: still named for screen readers, out of the tab order. board.css lets clicks through to the header.
            const disableFoldedTitle = (header: HTMLElement) => createEffect(() => {
              for (const button of header.querySelectorAll<HTMLButtonElement>(':scope > button.section-label')) button.disabled = folded();
            });
            return (
              <Show when={specFor(tile.id)}>
                {/* A folded card is all header, so a double-click anywhere on it reopens; an open card folds from its header only. */}
                <section class="card board-tile" classList={{ bleed: def.bleed }} onDblClick={(e) => {
                  const target = e.target as Element;
                  if (props.collapsible && !target.closest(HEAD_CONTROLS) && (tile.collapse.edge() || target.closest('.board-tile-head'))) toggleCollapse(tile);
                }}>
                  <header ref={disableFoldedTitle} class="chart-head board-tile-head" onPointerDown={tile.startMove}
                    title={headTitle(tile, !!props.collapsible)}>
                    {head}
                    <span class="spacer" />
                    <Show when={props.collapsible && (folded() || foldEdge(tile))}>
                      <button type="button" class="btn ghost icon-btn" title={foldLabel()} aria-label={foldLabel()} aria-expanded={!folded()} onClick={() => toggleCollapse(tile)}>
                        <Show when={folded()} fallback={<ChevronUp size={ICON_PX} />}><ChevronDown size={ICON_PX} /></Show>
                      </button>
                    </Show>
                    <button type="button" class="btn ghost icon-btn" title={def.removeLabel ?? 'Remove chart'} aria-label={def.removeLabel ?? 'Remove chart'} onClick={tile.remove}>
                      <X size={ICON_PX} />
                    </button>
                  </header>
                  <div class="board-tile-body">{body}</div>
                </section>
              </Show>
            );
          }}
        </TilingWorkspace>
        <Show when={props.placing && state().layout()}>
          <button type="button" class="board-place-below" onClick={placeBelow}>{props.placeBelowLabel}</button>
        </Show>
      </div>
    </div>
  );
}
