import { createSignal } from 'solid-js';
import { instancesSupported } from './instances';
import { persistedSignal } from './persisted';
import { createRestartWatch, type PendingRestart, type RestartProbe, type RestartStep } from './restartWatch';
import { fetchAuthStatus } from './webApi';

/** Key for the instance that serves this page or runs this window; linked instances use their id. */
const OWN_INSTANCE = 'local';

type PendingRestarts = Record<string, PendingRestart>;
const isPending = (v: unknown): v is PendingRestart => {
  const p = v as PendingRestart | null;
  return typeof p === 'object' && p !== null && typeof p.from === 'string' && typeof p.to === 'string' && Number.isFinite(p.startedAt);
};
const isPendingRestarts = (v: unknown): v is PendingRestarts => typeof v === 'object' && v !== null && Object.values(v).every(isPending);
const [pendingRestarts, setPendingRestarts] = persistedSignal<PendingRestarts>('updateRestarts', {}, isPendingRestarts);

const [step, setStep] = createSignal<RestartStep | null>(null);
/** Where the shown instance's update restart stands; null when none is under way. */
export const restartStep = step;

/** Whether this browser was following an update of the instance serving it, for the sign-in page a restart leads to. */
export const ownRestartPending = () => pendingRestarts()[OWN_INSTANCE] !== undefined;

async function probe(): Promise<RestartProbe> {
  if (window.api.isWeb) {
    if (!(await fetchAuthStatus()).authenticated) return 'signed-out';
  }
  if (instancesSupported()) {
    // A linked instance is back once its event stream is, so the page never says so beside an "offline" sidebar.
    const { activeId, instances } = await window.api.remoteInstances();
    const linked = instances.find((i) => i.id === activeId);
    if (linked && linked.connection !== 'online') throw new Error(`${linked.label} is ${linked.connection}`);
  }
  return { version: (await window.api.appBuild()).version };
}

function createWatch(activeId: string | null) {
  const key = activeId ?? OWN_INSTANCE;
  return createRestartWatch({
    install: () => window.api.installUpdate(),
    probe,
    load: () => pendingRestarts()[key] ?? null,
    save: (pending) => setPendingRestarts(({ [key]: _ended, ...others }) => (pending ? { ...others, [key]: pending } : others)),
    reload: () => location.reload(),
    closesWindow: activeId === null && !window.api.isWeb,
    onStep: setStep,
  });
}

/** Main answers this itself. A web page learned it when it loaded, as asking over the network could fail. */
const shownId = async () => (window.api.isWeb ? window.api.webView?.shown ?? null : (await window.api.remoteInstances()).activeId);

let watch: Promise<ReturnType<typeof createWatch>> | undefined;
/** One watch per page load: switching instances reloads the page. */
const shownWatch = () => (watch ??= shownId().then(createWatch));

/** Resumes a pending restart, then follows installs the instance starts itself. Runs on every page, not only Updates. */
export async function watchUpdateRestart(): Promise<void> {
  const { resume, follow } = await shownWatch();
  resume();
  let received = false;
  window.api.onUpdateStatus((status) => { received = true; follow(status); });
  // An install can already be running when the page opens; an event that lands first is newer than this read.
  const status = await window.api.updateStatus();
  if (!received) follow(status);
}

export const installAndRestart = async (from: string, to: string): Promise<void> => (await shownWatch()).install(from, to);
export const dismissRestartStep = async (): Promise<void> => (await shownWatch()).dismiss();
