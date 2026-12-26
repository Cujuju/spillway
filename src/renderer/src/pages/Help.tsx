import MessagesSquare from 'lucide-solid/icons/messages-square';
import ArrowRightLeft from 'lucide-solid/icons/arrow-right-left';
import GitBranch from 'lucide-solid/icons/git-branch';
import Pause from 'lucide-solid/icons/pause';
import Wrench from 'lucide-solid/icons/wrench';
import '../styles/help.css';
import { createMemo, For, Index, Show } from 'solid-js';
import { SectionedPage, type NavGroup, type NavItem } from '../components/SectionedPage';
import { persistedSignal } from '../lib/persisted';
import { TRAY_NAME } from '../lib/platform';

interface Topic extends NavItem<string> {
  title: string;
  /** The situation the topic answers. */
  when: string;
  example: readonly [string, string, string];
  steps: string[];
  /** What happens to running conversations, limits and prompt caches. */
  notes: string[];
}

/** Operational how-tos. Routing claims follow the proxy fork's selector (docs/desktop-api.md there). */
const ROUTING: [Topic, ...Topic[]] = [
  {
    id: 'new-conversations',
    example: ['New conversation', 'Higher priority', 'Account B'],
    icon: MessagesSquare,
    label: 'New conversations',
    title: 'Send new conversations to another account',
    when: 'Spend an account, for example before its 5-hour window resets, without moving conversations already running.',
    steps: [
      "Providers → Logins: set that account's Priority above the others.",
      'Set it back when you are done.',
    ],
    notes: [
      'Running conversations stay on their account and keep their prompt cache.',
      'When the account is limited, new conversations fall back to the next priority.',
      'A conversation idle longer than the Affinity lifetime is routed again, like a new one.',
      'Needs Session affinity (Settings → Routing & server). Without it, every request follows priority.',
    ],
  },
  {
    id: 'all-traffic',
    example: ['Use account', 'Account B', 'Automatic'],
    icon: ArrowRightLeft,
    label: 'All traffic',
    title: 'Send everything to one account',
    when: 'Route all of a provider’s traffic to one account, including conversations already running.',
    steps: [
      `In the ${TRAY_NAME} icon's menu, choose Use account and pick the account.`,
      'Pick Automatic to restore normal routing.',
    ],
    notes: [
      'Overrides priority, the routing strategy and session affinity: running conversations move too, and their prompt cache starts over.',
      'While the account is limited or disabled, routing is automatic.',
      'Conversations started during the override stay on that account after you pick Automatic, until their Affinity lifetime runs out.',
      'The choice survives restarts.',
    ],
  },
  {
    id: 'one-conversation',
    example: ['Codex request', 'Move…', 'Other Codex account'],
    icon: GitBranch,
    label: 'One conversation',
    title: 'Move one conversation',
    when: 'Move a single conversation to another account of the same provider.',
    steps: ['Activity → Requests: on any request from the conversation, choose Move… and pick the account.'],
    notes: [
      'Moves the conversation and its subagents. Its prompt cache starts over on the new account.',
      'Needs Session affinity. Requests marked "moved" show where the conversation came from.',
    ],
  },
  {
    id: 'stop-account',
    example: ['Account A', 'Enabled off', 'Next request moves'],
    icon: Pause,
    label: 'Stop an account',
    title: 'Stop using an account',
    when: 'Take an account out of rotation without removing its login.',
    steps: ['Providers → Logins: turn off Enabled for the account.'],
    notes: ['Conversations on it move to another account at their next request, and their prompt cache starts over.'],
  },
];

const PROXY: Topic[] = [
  {
    id: 'unlock-tool',
    example: ['Management lockouts', 'Reset', 'Tool can retry'],
    icon: Wrench,
    label: 'Unlock a tool',
    title: 'Unlock an outside tool',
    when: 'A tool such as T3 Code’s usage hub can no longer reach the proxy’s management API.',
    steps: ['Proxy → Management lockouts: Reset.'],
    notes: [
      'Wrong management keys lock the tool out for 5 minutes after 5 failures, then 30 minutes after 3 more.',
      'Spillway itself is never locked out.',
    ],
  },
];

const GROUPS = [
  { group: 'Routing', topics: ROUTING },
  { group: 'Proxy', topics: PROXY },
];
const TOPICS = GROUPS.flatMap((g) => g.topics);
const FIRST_TOPIC = ROUTING[0];
const NAV: NavGroup<string>[] = GROUPS.map((g) => ({ group: g.group, items: g.topics }));

const [topicId, setTopicId] = persistedSignal('helpTopic', FIRST_TOPIC.id, TOPICS.map((t) => t.id));

export function Help() {
  const topic = createMemo(() => TOPICS.find((t) => t.id === topicId()) ?? FIRST_TOPIC);
  return (
    <SectionedPage nav={NAV} section={topic().id} onSelect={setTopicId}>
      <p class="card card-wash help-when">{topic().when}</p>
      <section class="card help-topic">
        <h2 class="card-title">Steps</h2>
        <ol class="help-steps">
          <Index each={topic().steps}>{(s) => <li>{s()}</li>}</Index>
        </ol>
        <div class="help-example">
          <span class="section-label">Example</span>
          <Index each={topic().example}>{(term, i) => <>
            <Show when={i > 0}><span aria-hidden="true">→</span></Show>
            <span classList={{ 'example-choice': i === 1 }}>{term()}</span>
          </>}</Index>
        </div>
        <Show when={topic().notes.length}>
          <aside class="help-impact">
            <h2 class="section-label">What changes</h2>
            <ul class="help-notes">
              <Index each={topic().notes}>{(n) => <li>{n()}</li>}</Index>
            </ul>
          </aside>
        </Show>
      </section>
      <div class="help-related">
        <For each={TOPICS.filter((_, i) => Math.abs(i - TOPICS.indexOf(topic())) === 1)}>
          {(other) => <button class="btn ghost" type="button" onClick={() => setTopicId(other.id)}>
            {TOPICS.indexOf(other) < TOPICS.indexOf(topic()) ? `← ${other.label}` : `${other.label} →`}
          </button>}
        </For>
      </div>
    </SectionedPage>
  );
}
