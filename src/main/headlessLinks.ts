import type { GroupMember } from './remoteGroup';
import { createRemoteHub, type Method, type RemoteHubOptions } from './remoteHub';
import { createRemoteView } from './remoteSession';
import type { WebView, WebViewClient } from './webServer';

const SIGNED_OUT_ERROR = 'This browser was signed out';
const NO_INVITE_ERROR = "Open that Spillway's own page for a sign-in link";

/**
 * What a browser gets from an instance shown to it. That instance's access token and sign-in codes stay out:
 * they would outlast this browser's session here.
 */
async function withoutCredentials(method: Method, reply: Promise<unknown>): Promise<unknown> {
  const result = await reply;
  return (method === 'webAccess' || method === 'rotateWebToken') && result ? { ...result, token: '' } : result;
}

interface HeadlessLinksOptions extends RemoteHubOptions {
  self: GroupMember;
  searchNearby(): void;
  /** Refuses the computer asking to link to this one. */
  dismissPairing(): void;
}

/** Headless's links to other Spillways, and the view each signed-in browser has of them. */
export function createHeadlessLinks(options: HeadlessLinksOptions) {
  const hub = createRemoteHub(options);
  const { self, searchNearby, dismissPairing } = options;

  function openView(client: WebViewClient): WebView {
    const view = createRemoteView(hub, { ...client, watching: false });
    // Linking takes a while and queues; what a session asked for stops when it ends.
    const ended = new AbortController();
    const { signal } = ended;
    const request = hub.nearbyRequest(self, signal);
    // Only a signed-in browser gets these: the handlers other callers use have no access to the links.
    const own: Partial<Record<Method, (...args: never[]) => unknown>> = {
      remoteInstances: () => view.state(),
      saveRemoteInstance: (draft: Parameters<typeof hub.save>[0]) => hub.save(draft, self, signal),
      removeRemoteInstance: async (id: string) => { await hub.remove(id); return view.state(); },
      testRemoteInstance: hub.test,
      selectRemoteInstance: view.select,
      linkInstance: (link: string) => hub.linkPasted(link, self, signal),
      introduceInstances: (id: string | null) => hub.introduce(id, self, signal),
      askNearby: request.ask,
      linkNearby: request.link,
      cancelNearby: request.cancel,
      searchNearby,
      dismissPairing,
    };
    return {
      page: view.generation,
      shown: view.activeId,
      watch: view.watch,
      dispose() {
        void request.cancel();
        ended.abort(new Error(SIGNED_OUT_ERROR));
        view.dispose();
      },
      passesLocalEvent: view.passesLocalEvent,
      route(method, args, page) {
        if (method === 'webInvite' && page === view.generation() && view.activeId() !== null) return Promise.reject(new Error(NO_INVITE_ERROR));
        const routed = view.route(method, args, page);
        if (routed) return withoutCredentials(method, routed);
        const answer = own[method] as ((...args: unknown[]) => unknown) | undefined;
        return answer && (async () => answer(...args))();
      },
    };
  }

  return {
    openView, accept: hub.accept, setNearby: hub.setNearby, setPairing: hub.setPairing,
    start: hub.start, dispose: hub.dispose, call: hub.call, broadcastRpc: hub.broadcastRpc, onOnline: hub.onOnline,
  };
}
