import { computeTileLayout, minimumSize, type TileLayoutOptions, type TileNode, type TileSize } from '@cujuju/solidjs-tiling-window-manager/model';

/**
 * Adds a bottom row; old rows keep their rendered pixels. `options` match the push-mode workspace.
 * `contentPx`: the board's unstretched height, which scales collapsed rows' come-back sizes.
 */
export function appendRow(
  tree: TileNode | undefined, id: string, size: TileSize, addPx: number, options: TileLayoutOptions, contentPx = size.height,
): TileNode {
  const tile: TileNode = { kind: 'tile', id };
  if (!tree) return tile;
  if (tree.kind === 'split' && tree.dir === 'column') {
    const geometry = computeTileLayout(tree, size, options);
    const space = geometry.splitSpaces.get(tree);
    const content = computeTileLayout(tree, { width: size.width, height: Math.max(contentPx, minimumSize(tree, options).height) }, options).splitSpaces.get(tree);
    if (!space || !content) throw new Error('appendRow: the board column has no layout');
    const rects = geometry.handles.find((entry) => entry.split === tree)?.childRects;
    const comeBackPxPerShare = content.shareSpacePx / content.totalShare;
    // Open rows keep their rendered pixels, collapsed rows their come-back size. Without a handle, one open row takes the space.
    const heights = tree.children.map((child, i) => (child.kind !== 'split' && child.collapsed
      ? (tree.sizes[i] ?? 0) * comeBackPxPerShare
      : rects?.[i]?.height ?? space.shareSpacePx));
    return { ...tree, sizes: [...heights, addPx], children: [...tree.children, tile] };
  }
  return { kind: 'split', dir: 'column', sizes: [size.height, addPx], children: [tree, tile] };
}
