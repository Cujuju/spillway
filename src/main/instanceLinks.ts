import { setTimeout as delay } from 'node:timers/promises';
import { MOBILE_INPUT_DEADLINE_MS, type MobileLinkResult } from '@shared/mobileCompanion';
import type { RemoteLinkResult } from '@shared/remoteInstances';
import { parseWebLoginUrl } from '@shared/webAccess';
import { desktopMachineName } from './mobilePairing';
import type { GroupMember } from './remoteGroup';
import { remoteSession } from './remoteService';
import { webService } from './webService';

/** This app when introducing. It already holds a link to each of the others. */
export const thisDesktop = (): GroupMember => ({
  name: desktopMachineName(),
  invite: () => webService.handlers.webInvite(),
  accept: null,
});

/** Links the linked Spillways and this one to each other: all of them, or only `id` with the rest. */
export const introduceInstances = (id: string | null): Promise<string[]> => remoteSession.introduce(id, thisDesktop());

async function accept(link: string) {
  const invite = parseWebLoginUrl(link);
  if (!invite) throw new Error('Use a sign-in link from Settings → Instances on the other Spillway');
  return remoteSession.accept(invite);
}

export async function linkInstance(link: string): Promise<RemoteLinkResult> {
  const { id, label } = await accept(link);
  return { label, problems: await introduceInstances(id) };
}

/** The phone gives up on a slow reply, so linking the others carries on here past the deadline, which the link itself counts towards. */
export async function linkInstanceForPhone(link: string): Promise<MobileLinkResult> {
  const deadline = delay(MOBILE_INPUT_DEADLINE_MS, null, { ref: false });
  const { id, label } = await accept(link);
  const others = introduceInstances(id);
  others.catch((error: unknown) => console.error('[remote] could not link the others:', error));
  return { label, problems: await Promise.race([others, deadline]) };
}
