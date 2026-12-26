import type { WebInvite } from '@shared/webAccess';

/** One Spillway as the introducing one reaches it. */
export interface GroupMember {
  name: string;
  /** A fresh one-time invite to it; null while its web access is off. */
  invite(): Promise<WebInvite | null>;
  /** Links it to the invite's Spillway; null when it can't hold links (an older headless), or already holds them all. */
  accept: ((invite: WebInvite) => Promise<unknown>) | null;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Links every member to every other, or only the pairs with `joining`. Returns a line per failed pair, and one per member that allows no links. */
export async function introduce(members: readonly GroupMember[], joining?: GroupMember): Promise<string[]> {
  const pairs = members.flatMap((guest) => members
    .filter((host) => host !== guest && (!joining || host === joining || guest === joining))
    .map((host) => ({ guest, host })));
  const problems = await Promise.all(pairs.map(async ({ guest, host }) => {
    if (!guest.accept) return null;
    try {
      const invite = await host.invite();
      if (!invite) return `Other computers can't control ${host.name}: turn on “Link this computer with others” in its Settings → Instances, then select Link all here, under Advanced`;
      await guest.accept(invite);
      return null;
    } catch (err) {
      return `${guest.name} couldn't link ${host.name}: ${errorText(err)}`;
    }
  }));
  return [...new Set(problems.filter((problem) => problem !== null))];
}
