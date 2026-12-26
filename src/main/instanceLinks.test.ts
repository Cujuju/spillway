import { afterEach, expect, it, vi } from 'vitest';
import { MOBILE_INPUT_DEADLINE_MS } from '@shared/mobileCompanion';
import { linkInstanceForPhone } from './instanceLinks';

const session = vi.hoisted(() => ({ accept: vi.fn(), introduce: vi.fn() }));
// Fake timers replace only the global timers.
vi.mock('node:timers/promises', () => ({ setTimeout: (ms: number, value: unknown) => after(ms, value) }));
vi.mock('./remoteService', () => ({ remoteSession: { ...session, nearbyRequest: () => ({}) } }));
vi.mock('./webService', () => ({ webService: { handlers: { webInvite: vi.fn() } } }));
vi.mock('./mobilePairing', () => ({ desktopMachineName: () => 'desk' }));

const LINK = 'http://100.64.0.2:47331/#login=code';
const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => { setTimeout(() => resolve(value), ms); });

afterEach(() => { vi.useRealTimers(); });

/** Links with the given delays; resolves with the answer and how long the phone waited for it. */
async function answer(acceptMs: number, introduceMs: number) {
  vi.useFakeTimers();
  session.accept.mockImplementation(() => after(acceptMs, { id: 'b', label: 'B' }));
  session.introduce.mockImplementation(() => after(introduceMs, ['C could not link B']));
  const start = Date.now();
  const reply = linkInstanceForPhone(LINK).then((result) => ({ result, waited: Date.now() - start }));
  await vi.advanceTimersByTimeAsync(acceptMs + introduceMs + MOBILE_INPUT_DEADLINE_MS);
  return reply;
}

it('tells the phone how linking the others went when that is quick', async () => {
  await expect(answer(100, 100)).resolves.toEqual({ result: { label: 'B', problems: ['C could not link B'] }, waited: 200 });
});

it('counts the time taken to link against the deadline for linking the others', async () => {
  await expect(answer(MOBILE_INPUT_DEADLINE_MS - 1_000, 60_000)).resolves.toEqual({ result: { label: 'B', problems: null }, waited: MOBILE_INPUT_DEADLINE_MS });
});

it('answers as soon as the link is made when that took the whole deadline', async () => {
  await expect(answer(MOBILE_INPUT_DEADLINE_MS * 2, 60_000)).resolves.toEqual({ result: { label: 'B', problems: null }, waited: MOBILE_INPUT_DEADLINE_MS * 2 });
});
