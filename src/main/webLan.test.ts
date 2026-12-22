import { describe, expect, it } from 'vitest';
import { parseRemoteAddress, remoteAddressText } from '@shared/remoteInstances';
import { parseWebLoginUrl, webLanId, webLoginCode, webLoginUrl } from '@shared/webAccess';
import { parseFound } from './webLan';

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

it('keeps only well-formed discoveries, with names safe to show', () => {
  const good = { id: webLanId(PIN), name: 'PC', port: 47332, hosts: ['192.168.1.5'] };
  const bad = [null, { ...good, id: 'printer' }, { ...good, port: 0 }, { ...good, hosts: [] }, { ...good, hosts: ['evil.example'] }];
  expect(parseFound([good, ...bad])).toEqual([good]);
  expect(parseFound('x')).toEqual([]);
  expect(parseFound([{ ...good, name: ` a\u202e\n\u0000b${'x'.repeat(100)}` }])[0]!.name).toBe(`ab${'x'.repeat(62)}`);
  expect(parseFound([{ ...good, name: '\u200b' }])[0]!.name).toBe(good.id);
});
