import { randomBytes, randomUUID } from 'node:crypto';
import { isEncryptedUrl, normalizeRemoteUrl, REMOTE_LABEL_MAX, UNENCRYPTED_ERROR } from '@shared/remoteInstances';
import type { WebInvite } from '@shared/webAccess';
import { claimRemoteLink, linkWithCode, probeRemote, type RemoteAddress, type RemoteFetch, type RemoteProbe, type RemoteTarget } from './remoteClient';
import type { StoredRemoteInstance } from './settingsStore';

const CREDENTIAL_BYTES = 32;
const SELF_LINK_ERROR = 'That is this Spillway. Use the address or link of the one you want to add';
export const CHANGED_ERROR = 'it was changed or removed here meanwhile';
export const REMOVED_ERROR = 'That instance was removed';
const MOVED_ERROR = "It is already linked here at another address. If that changed, paste a sign-in link from it on this machine";
const UNCONFIRMED_ERROR = "Couldn't confirm the link. It finishes by itself when that Spillway answers again";

const sameAddress = (a: RemoteAddress, b: RemoteAddress) => a.url === b.url && a.pin === b.pin;
/** Certainly the same machine: at the same address, or proving the same certificate wherever it moved. */
const sameServer = (a: RemoteAddress, b: RemoteAddress) => sameAddress(a, b) || (a.pin !== undefined && a.pin === b.pin);
export const sameTarget = (a: RemoteTarget, b: RemoteTarget) => sameAddress(a, b) && a.token === b.token;
/** Where an entry's pending credential belongs. */
const pendingAddress = (r: StoredRemoteInstance): RemoteAddress => (r.pendingUrl ? { url: r.pendingUrl, pin: r.pendingPin } : { url: r.url, pin: r.pin });

export interface RemoteStore {
  list(): StoredRemoteInstance[];
  save(list: StoredRemoteInstance[]): Promise<void>;
}

export interface RemoteLinksOptions {
  store: RemoteStore;
  fetch: RemoteFetch;
  /** Names this app in the linked instance's list. */
  machineName(): string;
  /** This app's own id (webInstanceId), so it never links to itself; undefined until it first serves its web API. */
  instanceId(): string | undefined;
  /** An entry got its own credential. `replaced`: another Spillway may have answered there before. */
  onLinked(entry: StoredRemoteInstance, replaced: boolean): void;
  /** An entry can't get a credential, being this Spillway or one another entry holds. */
  onTaken(id: string, reason: string): void;
}

export interface AcceptOptions {
  /** Another machine sent the invite, so it can't move an existing link to a machine that only claims to be the same. */
  introduced?: boolean;
  /** Aborted once whoever asked is signed out. */
  signal?: AbortSignal;
}

/** The entries for other Spillways, and the lasting credential each one gets. */
export function createRemoteLinks(options: RemoteLinksOptions) {
  const claims = new Map<string, { target: RemoteTarget; result: Promise<boolean> }>();
  let writes: Promise<void> = Promise.resolve();
  let adding: Promise<unknown> = Promise.resolve();

  const find = (id: string) => options.store.list().find((r) => r.id === id);
  const newCredential = () => randomBytes(CREDENTIAL_BYTES).toString('base64url');

  /** Applies one change at a time, so a finished claim and an edit never overwrite each other. A change that throws saves nothing. */
  function update(change: (list: StoredRemoteInstance[]) => StoredRemoteInstance[]): Promise<void> {
    const write = writes.then(async () => {
      const list = options.store.list();
      const next = change(list);
      if (next !== list) await options.store.save(next);
    });
    writes = write.catch(() => undefined);
    return write;
  }

  /** One at a time, so a token and an invite for the same Spillway never add it twice. */
  function addOne<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = adding.then(() => { signal?.throwIfAborted(); return work(); });
    adding = result.catch(() => undefined);
    return result;
  }

  /** Why `instance` can't be entry `id`: it is this Spillway, or another entry's. Older versions send no instance id. */
  function takenBy(list: StoredRemoteInstance[], instance: string | undefined, id: string): string | null {
    if (instance === undefined) return null;
    if (instance === options.instanceId()) return SELF_LINK_ERROR;
    const other = list.find((r) => r.instance === instance && r.id !== id);
    return other ? `That Spillway is already linked as “${other.label}”` : null;
  }

  /** Records which Spillway answered at an entry, or returns why it can't be that one. */
  async function identify(target: StoredRemoteInstance, instance: string | undefined): Promise<string | null> {
    let taken: string | null = null;
    await update((list) => {
      taken = takenBy(list, instance, target.id);
      const current = list.find((r) => r.id === target.id);
      if (taken || instance === undefined || !current || !sameTarget(current, target) || current.instance === instance) return list;
      return list.map((r) => (r === current ? { ...r, instance } : r));
    });
    return taken;
  }

  /** Swaps the access token for this app's own credential, so rotating that token never unlinks it. */
  async function claimNow(target: StoredRemoteInstance): Promise<boolean> {
    const { id } = target;
    if (target.pendingUrl) return finishMove(target, pendingAddress(target));
    const { connection, instance } = await probeRemote(options.fetch, target);
    // Another Spillway may answer at this address by now; it gets no credential of the one saved here.
    if (connection === 'offline' || (connection === 'unauthorized' && target.instance !== undefined && instance?.id !== target.instance)) return false;
    const taken = await identify(target, instance?.id);
    if (taken) { options.onTaken(id, taken); return false; }
    const token = target.pending ?? newCredential();
    if (!target.pending) await update((list) => list.map((r) => r.id === id && sameTarget(r, target) ? { ...r, pending: token } : r));
    if (find(id)?.pending !== token) return false;
    if (!await claimRemoteLink(options.fetch, target, { id, name: options.machineName(), token })) return false;
    await update((list) => list.map((r) => {
      if (r.id !== id || r.pending !== token) return r;
      const linked: StoredRemoteInstance = { ...r, token, linked: true };
      delete linked.pending;
      return linked;
    }));
    const linked = find(id);
    if (linked?.token !== token) return false;
    options.onLinked(linked, false);
    return true;
  }

  /** Finds out whether the credential made for an instance's new address was registered, and moves the entry there if so. */
  async function finishMove(target: StoredRemoteInstance, to: RemoteAddress): Promise<boolean> {
    const { id, pending: token } = target;
    if (!token) return false;
    const isMoving = (r: StoredRemoteInstance) => r.id === id && sameTarget(r, target) && r.pending === token && sameAddress(pendingAddress(r), to);
    if ((await probeRemote(options.fetch, { ...to, token })).connection === 'online') {
      await update((list) => list.map((r) => (isMoving(r) ? { id, label: r.label, ...to, token, linked: true, instance: r.instance } : r)));
      const moved = find(id);
      if (moved?.token !== token) return false;
      options.onLinked(moved, !sameServer(target, to));
      return true;
    }
    if ((await probeRemote(options.fetch, target)).connection !== 'online') return false;
    // The saved credential still works, so the new one never replaced it.
    await update((list) => list.map((r) => (isMoving(r) ? { ...r, pending: undefined, pendingUrl: undefined, pendingPin: undefined } : r)));
    return target.linked === true;
  }

  function claim(target: StoredRemoteInstance): Promise<boolean> {
    const { id } = target;
    const current = find(id);
    if (!current || !sameTarget(current, target)) return Promise.resolve(false);
    if (current.linked && !current.pending) return Promise.resolve(true);
    const pending = claims.get(id);
    if (pending) return sameTarget(pending.target, target) ? pending.result : pending.result.then(() => claim(target));
    const result = claimNow(current)
      .catch((err: unknown) => { console.error('[remote] could not get a lasting credential:', err); return false; })
      .finally(() => claims.delete(id));
    claims.set(id, { target, result });
    return result;
  }

  /** Links the Spillway an invite came from. A link that still works is kept, and one that doesn't is replaced. */
  async function acceptNow({ urls, pinned, code, instance: expected }: WebInvite, listed: StoredRemoteInstance[], accepting: AcceptOptions): Promise<StoredRemoteInstance> {
    const addresses: RemoteAddress[] = [...urls.filter(isEncryptedUrl).map((url) => ({ url })), ...(pinned?.urls ?? []).map((url) => ({ url, pin: pinned!.pin }))];
    if (addresses.length === 0 && urls.length > 0) throw new Error(UNENCRYPTED_ERROR);
    const probes = await Promise.all(addresses.map((address) => probeRemote(options.fetch, { ...address, token: '' })));
    const reached = probes.findIndex(({ connection, instance }) => connection !== 'offline' && (expected === null || instance?.id === expected));
    if (reached < 0) throw new Error(`Couldn't reach that Spillway: ${probes.find(({ connection }) => connection === 'offline')?.message ?? 'another one answered at its address'}`);
    const instance = probes[reached]!.instance?.id;
    if (!instance) throw new Error('Update that Spillway, then try again');
    if (instance === options.instanceId()) throw new Error(SELF_LINK_ERROR);
    const address = { ...addresses[reached]!, url: normalizeRemoteUrl(addresses[reached]!.url) };
    // An entry known to be another Spillway stays that one's, even if its address moved here.
    const entryIn = (list: StoredRemoteInstance[]) => list.find((r) => r.instance === instance) ?? list.find((r) => r.url === address.url && r.instance === undefined);
    const entry = entryIn(listed) ?? entryIn(options.store.list());
    const id = entry?.id ?? randomUUID();
    while (claims.has(id)) await claims.get(id)!.result;
    const saved = entry && find(id);
    if (entry && (!saved || !sameAddress(saved, entry))) throw new Error(`Not linked: ${CHANGED_ERROR}`);

    const linking = linkEntry(id, saved, { address, code, instance }, accepting);
    // Both register a credential under this id, so a claim waits for the link.
    const settled = linking.then(() => true, () => false).finally(() => claims.delete(id));
    claims.set(id, { target: saved ?? { ...address, token: '' }, result: settled });
    await settled;
    return linking;
  }

  /** Only the new credential goes to the invite's address: a saved one stays with the address it was saved for. */
  async function linkEntry(id: string, saved: StoredRemoteInstance | undefined, to: { address: RemoteAddress; code: string; instance: string }, { introduced, signal }: AcceptOptions): Promise<StoredRemoteInstance> {
    const { address, code, instance } = to;
    if (saved?.linked && saved.instance === instance && (await probeRemote(options.fetch, saved)).connection === 'online') {
      // Spends the code, which would otherwise still sign anyone in. Registering the same credential again changes nothing.
      await linkWithCode(options.fetch, saved, { id, name: options.machineName(), token: saved.token, code });
      return saved;
    }
    if (introduced && saved && !sameServer(saved, address)) throw new Error(MOVED_ERROR);
    signal?.throwIfAborted();
    const token = saved?.pending && sameAddress(pendingAddress(saved), address) ? saved.pending : newCredential();
    const isPending = (r: StoredRemoteInstance) => r.id === id && !!saved && sameAddress(r, saved) && r.pending === token;
    // Kept until confirmed: if only the reply is lost, the saved credential no longer works there.
    if (saved) {
      const moving = sameAddress(address, saved) ? {} : { pendingUrl: address.url, pendingPin: address.pin };
      await update((list) => list.map((r) => (r.id === id && sameTarget(r, saved) ? { ...r, pendingUrl: undefined, pendingPin: undefined, ...moving, pending: token } : r)));
      if (find(id)?.pending !== token) throw new Error(`Not linked: ${CHANGED_ERROR}`);
    }
    const outcome = await linkWithCode(options.fetch, address, { id, name: options.machineName(), token, code });
    const answer = await probeRemote(options.fetch, { ...address, token });
    const confirmed = outcome.result === 'linked' || answer.connection === 'online';
    if (!confirmed && outcome.result === 'refused') {
      if (saved) await update((list) => list.map((r) => (isPending(r) ? { ...r, pending: saved.pending, pendingUrl: saved.pendingUrl, pendingPin: saved.pendingPin } : r)));
      throw new Error(outcome.reason);
    }
    await update((list) => {
      const taken = takenBy(list, instance, id);
      if (taken) throw new Error(taken);
      if (saved) return confirmed ? list.map((r) => (isPending(r) ? { id, label: r.label, ...address, token, linked: true, instance } : r)) : list;
      const label = Array.from(answer.instance?.name ?? '').slice(0, REMOTE_LABEL_MAX).join('') || new URL(address.url).hostname;
      return [...list, { id, label, ...address, token, instance, ...(confirmed ? { linked: true } : { pending: token }) }];
    });
    if (!confirmed) throw new Error(UNCONFIRMED_ERROR);
    const linked = find(id);
    if (linked?.token !== token) throw new Error(`Not linked: ${CHANGED_ERROR}`);
    options.onLinked(linked, saved?.instance !== instance || !sameServer(saved, address));
    return linked;
  }

  return {
    find,
    update,
    identify,
    claim,
    /** The claim or link in progress for this exact target. */
    claiming: (target: StoredRemoteInstance): Promise<boolean> | undefined => {
      const current = claims.get(target.id);
      return current && sameTarget(current.target, target) ? current.result : undefined;
    },
    accept(invite: WebInvite, accepting: AcceptOptions = {}): Promise<StoredRemoteInstance> {
      // An entry removed after this moment stays removed.
      const listed = options.store.list();
      return addOne(() => acceptNow(invite, listed, accepting), accepting.signal);
    },
    /** Saves a new entry, or an existing one's new address or token, and returns what answered there. */
    connect: (next: StoredRemoteInstance, isNew: boolean, signal?: AbortSignal): Promise<RemoteProbe> => addOne(async () => {
      const answer = await probeRemote(options.fetch, next);
      await update((list) => {
        const taken = takenBy(list, answer.instance?.id, next.id);
        if (taken) throw new Error(taken);
        const entry = answer.connection === 'online' && answer.instance?.id ? { ...next, instance: answer.instance.id } : next;
        if (isNew) return [...list, entry];
        if (!list.some((r) => r.id === next.id)) throw new Error(REMOVED_ERROR);
        return list.map((r) => (r.id === next.id ? entry : r));
      });
      return answer;
    }, signal),
  };
}
