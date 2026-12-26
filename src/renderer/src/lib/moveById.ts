/** Moves the item with this id by `delta` places; does nothing when it is gone or would leave the list. */
export function moveById<T extends { id: string }>(items: T[], id: string, delta: number): void {
  const from = items.findIndex((item) => item.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= items.length) return;
  items.splice(to, 0, ...items.splice(from, 1));
}
