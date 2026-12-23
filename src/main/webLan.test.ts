import { afterEach, describe, expect, it, vi } from 'vitest';
import { isEncryptedUrl, parseRemoteAddress, remoteAddressText, UNENCRYPTED_ERROR } from '@shared/remoteInstances';
import { parseWebLoginUrl, webLanId, webLoginCode, webLoginUrl } from '@shared/webAccess';
import { DISCOVERY_RETRY_MS, parseFound, runWebDiscovery, type FoundSpillway } from './webLan';

const PIN = 'ab'.repeat(32);
const ADDRESS = { url: 'https://192.168.1.5:47332', pin: PIN };

describe('pinned addresses', () => {
  it('carry their pin in a sign-in link, which a browser only takes the code from', () => {
    const link = webLoginUrl(ADDRESS, 'code');
    expect(parseWebLoginUrl(link)).toEqual({ code: 'code', instance: null, urls: [], pinned: { urls: [ADDRESS.url], pin: PIN } });
    expect(webLoginCode(new URL(link).hash)).toBe('code');
  });

  it('never lose a damaged pin silently', () => {
    const link = webLoginUrl(ADDRESS, 'code');
    for (const damaged of [link.slice(0, -1), link.replace('https:', 'http:'), `${webLoginUrl({ url: ADDRESS.url }, 'code')}&pin=`]) expect(parseWebLoginUrl(damaged)).toBeNull();
    expect(() => parseRemoteAddress(`${ADDRESS.url}/#pin=${PIN.slice(1)}`)).toThrow('Copy the whole address');
    expect(() => parseRemoteAddress(`http://192.168.1.5/#pin=${PIN}`)).toThrow('Copy the whole address');
  });

  it('are copied and pasted whole', () => {
    expect(parseRemoteAddress(remoteAddressText(ADDRESS))).toEqual(ADDRESS);
    expect(parseRemoteAddress('https://host.ts.net/')).toEqual({ url: 'https://host.ts.net' });
  });
});

it('counts HTTPS, Tailscale and this machine as encrypted, and nothing else', () => {
  const encrypted = ['https://192.168.1.5', 'http://100.64.0.2:47331', 'http://[fd7a:115c:a1e0::1]:1', 'http://pc.tail1.ts.net:1', 'http://127.0.0.1:1', 'http://[::1]:1', 'http://localhost:1'];
  const plain = ['http://192.168.1.5:47331', 'http://100.128.0.1', 'http://[fd00::1]:1', 'http://server:47331', 'http://ts.net.example', 'http://100.64.0.2.example', 'http://127.0.0.1.example', 'ftp://100.64.0.2', ''];
  expect(encrypted.filter((url) => !isEncryptedUrl(url))).toEqual([]);
  expect(plain.filter(isEncryptedUrl)).toEqual([]);
  expect(() => parseRemoteAddress('http://192.168.1.5:47331')).toThrow(UNENCRYPTED_ERROR);
});

describe('running discovery', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** Stands in for the Go host: each start waits for the test to stop it. */
  function hosts() {
    const started: { find(found: FoundSpillway[]): void; stop(): void; searchAgain: () => void; close: () => Promise<void> }[] = [];
    const start = async (_options: unknown, find: (found: FoundSpillway[]) => void) => {
      let stop!: () => void;
      const closed = new Promise<void>((resolve) => { stop = resolve; });
      const host = { closed, active: true, discoverable: true, searchAgain: vi.fn(), close: vi.fn(async () => stop()) };
      started.push({ ...host, find, stop });
      return host;
    };
    return { started, start };
  }

  it('reports that it stopped, then starts again', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { started, start } = hosts();
    const report = vi.fn();
    const found = [{ id: webLanId(PIN), name: 'PC', port: 47332, hosts: ['192.168.1.5'] }];
    const discovery = runWebDiscovery({ browse: true }, report, start);
    await vi.advanceTimersByTimeAsync(0);
    started[0]!.find(found);
    expect(report).toHaveBeenLastCalledWith(found, null);

    started[0]!.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenLastCalledWith([], expect.stringContaining('stopped'));
    expect(log).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(DISCOVERY_RETRY_MS);
    expect(started).toHaveLength(2);
    expect(report).toHaveBeenLastCalledWith([], null);

    discovery.searchAgain();
    expect(started[1]!.searchAgain).toHaveBeenCalledOnce();
    report.mockClear();
    await discovery.close();
    expect(started[1]!.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2 * DISCOVERY_RETRY_MS);
    expect([started.length, report.mock.calls.length]).toEqual([2, 0]);
  });

  it('retries a host that cannot start, logging the reason once', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const start = vi.fn(async () => { throw new Error('missing'); });
    const report = vi.fn();
    const discovery = runWebDiscovery({ browse: false }, report, start);
    await vi.advanceTimersByTimeAsync(2 * DISCOVERY_RETRY_MS);
    expect([start.mock.calls.length, log.mock.calls.length]).toEqual([3, 1]);
    expect(report).toHaveBeenLastCalledWith([], expect.stringContaining('missing'));
    await discovery.close();
    await vi.advanceTimersByTimeAsync(DISCOVERY_RETRY_MS);
    expect(start).toHaveBeenCalledTimes(3);
  });
});

it('keeps only well-formed discoveries, with names safe to show', () => {
  const good = { id: webLanId(PIN), name: 'PC', port: 47332, hosts: ['192.168.1.5'] };
  const bad = [null, { ...good, id: 'printer' }, { ...good, port: 0 }, { ...good, hosts: [] }, { ...good, hosts: ['evil.example'] }];
  expect(parseFound([good, ...bad])).toEqual([good]);
  expect(parseFound('x')).toEqual([]);
  expect(parseFound([{ ...good, name: ` a\u202e\n\u0000b${'x'.repeat(100)}` }])[0]!.name).toBe(`ab${'x'.repeat(62)}`);
  expect(parseFound([{ ...good, name: '\u200b' }])[0]!.name).toBe(good.id);
});
