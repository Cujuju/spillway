import { computeTileLayout, type TileLayoutOptions, type TileNode, type TileSize } from '@cujuju/solidjs-tiling-window-manager/model';

/**
 * Adds a bottom row; open rows keep their rendered pixels. `options` match the push-mode workspace.
 * Folded rows keep their entries: their come-back size lives on the fold (`collapsed.comeBackPx`).
 */
export function appendRow(tree: TileNode | undefined, id: string, size: TileSize, addPx: number, options: TileLayoutOptions): TileNode {
  const tile: TileNode = { kind: 'tile', id };
  if (!tree) return tile;
  if (tree.kind === 'split' && tree.dir === 'column') {
    const geometry = computeTileLayout(tree, size, options);
    const space = geometry.splitSpaces.get(tree);
    if (!space) throw new Error('appendRow: the board column has no layout');
    const rects = geometry.handles.find((entry) => entry.split === tree)?.childRects;
    // Without a handle, one open row takes the space.
    const heights = tree.children.map((child, i) => (child.kind !== 'split' && child.collapsed
      ? tree.sizes[i] ?? 0
      : rects?.[i]?.height ?? space.shareSpacePx));
    return { ...tree, sizes: [...heights, addPx], children: [...tree.children, tile] };
  }
  return { kind: 'split', dir: 'column', sizes: [size.height, addPx], children: [tree, tile] };
}
