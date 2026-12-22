import { createEffect, createSignal, For, onCleanup, Show, type JSX } from 'solid-js';
import type { MobileTransport } from '@shared/mobileCompanion';
import ChevronDown from 'lucide-solid/icons/chevron-down';
import ChevronRight from 'lucide-solid/icons/chevron-right';
import ChevronUp from 'lucide-solid/icons/chevron-up';
import Plus from 'lucide-solid/icons/plus';
import X from 'lucide-solid/icons/x';
import { dateTime, timeAgo } from '@/lib/format';
import type { MobileDesktop, MobileDesktopDetails, MobileDesktopFailure, MobileDesktopState, MobileDesktops, MobileFailureKind, MobilePendingPairing } from './desktop';

const ICON_SIZE = 20;
const ADD_ICON_SIZE = 16;
/** Matches QuotaGraphCard's disclosure chevron. */
const DISCLOSURE_ICON_SIZE = 16;
const FAILURE_LABEL: Record<Exclude<MobileFailureKind, 'status'>, string> = {
  timeout: 'Timed out', offline: 'iPhone offline', unreachable: 'Couldn’t connect', invalid: 'Unexpected reply', revoked: 'Access revoked',
};
const TRANSPORT_LABEL: Record<MobileTransport, string> = { tailcat: 'Tailcat', tailscale: 'Tailscale', simulator: 'Simulator' };
const LOCAL_LABEL = 'Local network';
const STATE_LABEL: Record<MobileDesktopState, string> = { connected: 'In use', standby: 'Standby', unreachable: 'Unreachable', revoked: 'Access revoked' };

const failureLabel = (failure: MobileDesktopFailure) =>
  failure.kind === 'status' ? `Desktop error ${failure.status ?? ''}`.trim() : FAILURE_LABEL[failure.kind] ?? 'Failed';

/** Identifies the Spillway instance behind a pairing and why it last failed; shown while unreachable, from the iPhone's record. */
function DesktopDetails(props: { id: string; name: string; transport: MobileDesktop['transport']; local?: boolean; details: MobileDesktopDetails; now: number; children: JSX.Element }) {
  const about = () => props.details.about;
  return (
    <div id={props.id} class="desktop-details-panel">
      <dl class="desktop-details">
        <Show when={about()}>{(info) => <>
          <div><dt>App</dt><dd>{info().app}</dd></div>
          <div><dt>Version</dt><dd>{info().version}{info().build ? ` (${info().build}${info().modified ? ', modified' : ''})` : ''}</dd></div>
          <Show when={info().machine && info().machine !== props.name}><div><dt>Computer</dt><dd>{info().machine}</dd></div></Show>
        </>}</Show>
        <div><dt>Connection</dt><dd>{props.local ? `${LOCAL_LABEL}, then ` : ''}{TRANSPORT_LABEL[props.transport]}{props.details.address ? ` · ${props.details.address}` : ''}</dd></div>
        <div><dt>Last reached</dt><dd>{props.details.reachedAt ? timeAgo(props.now - props.details.reachedAt) : 'Not yet'}</dd></div>
        <Show when={props.details.failure}>{(failure) => (
          <div><dt>Last error</dt><dd>{failureLabel(failure())} · {timeAgo(props.now - failure().at)}</dd></div>
        )}</Show>
        <Show when={about()?.pairedAt}>{(at) => <div><dt>Paired</dt><dd>{dateTime(at())}</dd></div>}</Show>
      </dl>
      <Show when={!about()}><p class="secondary">App and version appear once Spillway reaches this desktop.</p></Show>
      {props.children}
    </div>
  );
}

/** Adds another computer to this desktop's group, from the sign-in link that computer shows. */
function LinkForm(props: { id: string; busy: boolean; canScan: boolean; onEditing: (editing: boolean) => void; onForm: (open: boolean) => void; onLink: (link: string | null) => Promise<boolean> }) {
  const [open, setOpen] = createSignal(false);
  createEffect(() => props.onForm(open()));
  onCleanup(() => props.onForm(false));
  const [link, setLink] = createSignal('');
  async function submit(value: string | null): Promise<void> {
    if (!await props.onLink(value)) return;
    setLink('');
    setOpen(false);
  }
  return (
    <Show when={open()} fallback={<button type="button" class="button" disabled={props.busy} onClick={() => setOpen(true)}>Link another Spillway</button>}>
      <form class="link-form" onSubmit={(event) => { event.preventDefault(); document.activeElement instanceof HTMLElement && document.activeElement.blur(); void submit(link().trim()); }}>
        <p class="secondary">On the other computer, open Settings → Instances and select the QR button beside its address. Linked computers can control each other.</p>
        <Show when={props.canScan}>
          <button type="button" class="button primary" disabled={props.busy} onClick={() => void submit(null)}>Scan QR code</button>
        </Show>
        <label for={`link-${props.id}`}>Sign-in link</label>
        <input id={`link-${props.id}`} type="password" autocomplete="off" enterkeyhint="go" spellcheck={false} autocapitalize="off"
          onFocus={() => props.onEditing(true)} onBlur={() => props.onEditing(false)} value={link()} onInput={(event) => setLink(event.currentTarget.value)} />
        <div class="pair-actions split">
          <button type="button" class="button" disabled={props.busy} onClick={() => setOpen(false)}>Cancel</button>
          <button class="button" classList={{ primary: !props.canScan }} disabled={!link().trim() || props.busy}>{props.busy ? 'Linking…' : 'Link'}</button>
        </div>
      </form>
    </Show>
  );
}

export function Connection(props: {
  list: MobileDesktops | undefined;
  /** When `list` was read, for its relative times. */
  now: number;
  pendingLink: MobilePendingPairing | null;
  busy: boolean;
  canScan: boolean;
  error: string;
  notice: string;
  onEditing: (editing: boolean) => void;
  /** A link form opened or closed. */
  onForm: (open: boolean) => void;
  /** A null code scans a QR code. Resolves true once paired. */
  onPair: (code: string | null) => Promise<boolean>;
  onConfirmLink: (id: string) => void;
  onDismissLink: (id: string) => void;
  onForget: (desktop: MobileDesktop) => void;
  onReorder: (ids: string[]) => void;
  /** Links another Spillway to `desktop`; a null link scans its QR code. Resolves true once linked. */
  onLink: (desktop: MobileDesktop, link: string | null) => Promise<boolean>;
  onAdd: () => void;
}) {
  const [code, setCode] = createSignal('');
  const [confirming, setConfirming] = createSignal<string | null>(null);
  const [adding, setAdding] = createSignal(false);
  const [expanded, setExpanded] = createSignal<string | null>(null);
  const desktops = () => props.list?.desktops ?? [];
  const ranked = () => !props.list?.legacy && desktops().length > 1;
  const showingAddForm = () => !props.list?.legacy && !!props.list?.canPair && adding();

  createEffect(() => {
    if (props.list?.startPairing) setAdding(true);
  });

  async function pair(value: string | null): Promise<void> {
    if (await props.onPair(value)) {
      setCode('');
      setAdding(false);
    }
  }

  function handleAdd(): void {
    if (props.list?.canPair) {
      setAdding((open) => !open);
      return;
    }
    props.onAdd();
  }

  function move(index: number, offset: number): void {
    const ids = desktops().map((desktop) => desktop.id);
    const [id] = ids.splice(index, 1);
    ids.splice(index + offset, 0, id!);
    props.onReorder(ids);
  }

  const pairForm = (title: string, onCancel?: () => void) => (
    <form onSubmit={(event) => { event.preventDefault(); document.activeElement instanceof HTMLElement && document.activeElement.blur(); void pair(code().trim()); }}>
      <h3>{title}</h3>
      <p class="secondary">On your desktop, open Settings → Mobile and enable access.</p>
      <Show when={props.canScan}>
        <button type="button" class="button primary" disabled={props.busy} onClick={() => void pair(null)}>Scan QR code</button>
      </Show>
      <label for="pair-code">Pairing code</label>
      <input id="pair-code" type="password" autocomplete="off" enterkeyhint="go" spellcheck={false} autocapitalize="off"
        onFocus={() => props.onEditing(true)} onBlur={() => props.onEditing(false)} value={code()} onInput={(event) => setCode(event.currentTarget.value)} />
      <div class="pair-actions" classList={{ split: !!onCancel }}>
        <Show when={onCancel}>
          <button type="button" class="button" disabled={props.busy} onClick={() => onCancel?.()}>Cancel</button>
        </Show>
        <button class="button" classList={{ primary: !props.canScan }} disabled={!code().trim() || props.busy}>{props.busy ? 'Connecting…' : 'Connect'}</button>
      </div>
    </form>
  );

  return (
    <>
      <Show when={props.pendingLink} keyed>{(link) => (
        <section class="settings-group" aria-labelledby="settings-pairing-link">
          <h2 id="settings-pairing-link" class="section-label">Pairing request</h2>
          <div class="card connection">
            <h3>Pair with {link.name}?</h3>
            <p class="secondary">
              {TRANSPORT_LABEL[link.transport]}
              {link.destination ? ` · ${link.destination}` : ''}
            </p>
            <button type="button" class="button primary" disabled={props.busy} onClick={() => props.onConfirmLink(link.id)}>
              {props.busy ? 'Connecting…' : 'Connect'}
            </button>
            <button type="button" class="button" disabled={props.busy} onClick={() => props.onDismissLink(link.id)}>
              Cancel
            </button>
          </div>
        </section>
      )}</Show>
      <Show when={desktops().length} fallback={
        <section class="settings-group" aria-labelledby="settings-desktops">
          <h2 id="settings-desktops" class="section-label">Desktops</h2>
          <div class="card connection">{pairForm('Pair Spillway desktop')}</div>
        </section>
      }>
        <section class="settings-group" aria-labelledby="settings-desktops">
          <div class="section-head">
            <h2 id="settings-desktops" class="section-label">Desktops</h2>
            <Show when={!props.list?.legacy}>
              <button
                type="button"
                class="section-add"
                aria-label={showingAddForm() ? 'Cancel adding desktop' : 'Add desktop'}
                aria-expanded={props.list?.canPair ? showingAddForm() : undefined}
                disabled={props.busy}
                onClick={handleAdd}
              >
                <span class="section-add-badge" aria-hidden="true">
                  <Show when={showingAddForm()} fallback={<Plus size={ADD_ICON_SIZE} strokeWidth={2.4} />}>
                    <X size={ADD_ICON_SIZE} strokeWidth={2.4} />
                  </Show>
                </span>
              </button>
            </Show>
          </div>
          <div class="card settings-rows">
            <ol class="desktops">
              <For each={desktops()}>{(desktop, index) => (
                <li class="desktop">
                  <div class="desktop-info">
                    <Show when={ranked()}><span class="desktop-rank" aria-hidden="true">{index() + 1}</span></Show>
                    <Show when={desktop.details} fallback={
                      <div class="desktop-text">
                        <strong>{desktop.name}</strong>
                        <span class="secondary"><span class="state-dot" data-state={desktop.state} aria-hidden="true" />{desktop.local ? LOCAL_LABEL : TRANSPORT_LABEL[desktop.transport]} · {STATE_LABEL[desktop.state]}</span>
                      </div>
                    }>
                      <button type="button" class="desktop-text desktop-toggle" aria-expanded={expanded() === desktop.id} aria-controls={`desktop-details-${desktop.id}`}
                        onClick={() => setExpanded((open) => open === desktop.id ? null : desktop.id)}>
                        <span class="desktop-name">
                          <strong>{desktop.name}</strong>
                          <Show when={desktop.details?.about?.dev}><span class="desktop-badge">Dev</span></Show>
                          <span class="desktop-chevron" aria-hidden="true">
                            <Show when={expanded() === desktop.id} fallback={<ChevronRight size={DISCLOSURE_ICON_SIZE} />}><ChevronDown size={DISCLOSURE_ICON_SIZE} /></Show>
                          </span>
                        </span>
                        <span class="secondary"><span class="state-dot" data-state={desktop.state} aria-hidden="true" />{desktop.local ? LOCAL_LABEL : TRANSPORT_LABEL[desktop.transport]} · {STATE_LABEL[desktop.state]}</span>
                      </button>
                    </Show>
                  </div>
                  <Show when={confirming() !== desktop.id} fallback={
                    <div class="desktop-confirm">
                      <span>Remove this desktop? Pairing again needs a new code.</span>
                      <button class="button" disabled={props.busy} onClick={() => setConfirming(null)}>Cancel</button>
                      <button class="button danger" disabled={props.busy} onClick={() => { setConfirming(null); props.onForget(desktop); }}>Remove</button>
                    </div>
                  }>
                    <div class="desktop-actions">
                      <Show when={ranked()}>
                        <button class="icon-button" aria-label={`Move ${desktop.name} up`} disabled={props.busy || index() === 0} onClick={() => move(index(), -1)}><ChevronUp size={ICON_SIZE} /></button>
                        <button class="icon-button" aria-label={`Move ${desktop.name} down`} disabled={props.busy || index() === desktops().length - 1} onClick={() => move(index(), 1)}><ChevronDown size={ICON_SIZE} /></button>
                      </Show>
                      <button class="icon-button" aria-label={`Remove ${desktop.name}`} disabled={props.busy} onClick={() => setConfirming(desktop.id)}><X size={ICON_SIZE} /></button>
                    </div>
                  </Show>
                  <Show when={expanded() === desktop.id && desktop.details}>{(details) => (
                    <DesktopDetails id={`desktop-details-${desktop.id}`} name={desktop.name} transport={desktop.transport} local={desktop.local} details={details()} now={props.now}>
                      <LinkForm id={desktop.id} busy={props.busy} canScan={props.canScan} onEditing={props.onEditing} onForm={props.onForm} onLink={(link) => props.onLink(desktop, link)} />
                    </DesktopDetails>
                  )}</Show>
                </li>
              )}</For>
            </ol>
            <Show when={showingAddForm()}>
              <div class="desktop-add-panel">
                {pairForm('Add a desktop', () => setAdding(false))}
              </div>
            </Show>
          </div>
          <Show when={ranked()}><p class="secondary settings-footnote">Spillway connects to the first desktop that responds, in this order.</p></Show>
        </section>
      </Show>
      <Show when={props.notice}><p class="notice" role="status">{props.notice}</p></Show>
      <Show when={props.error}><p class="notice" role="alert">{props.error}</p></Show>
    </>
  );
}
