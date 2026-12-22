import type { WebInvite } from '@shared/webAccess';

/** One Spillway as the introducing one reaches it. */
export interface GroupMember {
  name: string;
  /** A fresh one-time invite to it; null when it doesn't serve its web API. */
  invite(): Promise<WebInvite | null>;
  /** Links it to the invite's Spillway; null when it can't hold links (headless), or already holds them all. */
  accept: ((invite: WebInvite) => Promise<unknown>) | null;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Links every member to every other, or only the pairs with `joining`. Returns one line per pair that failed. */
export async function introduce(members: readonly GroupMember[], joining?: GroupMember): Promise<string[]> {
  const pairs = members.flatMap((guest) => members
    .filter((host) => host !== guest && (!joining || host === joining || guest === joining))
    .map((host) => ({ guest, host })));
  const problems = await Promise.all(pairs.map(async ({ guest, host }) => {
    if (!guest.accept) return null;
    try {
      const invite = await host.invite();
      if (invite) await guest.accept(invite);
      return null;
    } catch (err) {
      return `${guest.name} couldn't link ${host.name}: ${errorText(err)}`;
    }
  }));
  return problems.filter((problem) => problem !== null);
}
