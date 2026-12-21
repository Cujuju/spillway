import { afterEach, describe, expect, it, vi } from 'vitest';
import { management } from './managementClient';
import { oauthCallbackBody, parseOAuthCallbackInput } from './oauthCallbackInput';

const STATE = 'state-abc';

describe('parseOAuthCallbackInput', () => {
  it('sends a pasted redirect URL whole, with the active state', () => {
    const url = `http://localhost:54545/callback?code=c1&state=${STATE}`;
    expect(parseOAuthCallbackInput(STATE, `  ${url}\n`)).toEqual({ state: STATE, redirectUrl: url });
  });

  it('accepts a redirect URL without state or carrying an error', () => {
    expect(parseOAuthCallbackInput(STATE, 'https://example.com/cb?code=c1')).toEqual({ state: STATE, redirectUrl: 'https://example.com/cb?code=c1' });
    expect(parseOAuthCallbackInput(STATE, 'http://localhost:1/cb?error=access_denied').redirectUrl).toBe('http://localhost:1/cb?error=access_denied');
  });

  it('rejects a redirect URL from another sign-in or without a code', () => {
    expect(() => parseOAuthCallbackInput(STATE, 'http://localhost:1/cb?code=c1&state=other')).toThrow('different sign-in');
    expect(() => parseOAuthCallbackInput(STATE, `http://localhost:1/cb?state=${STATE}`)).toThrow('no sign-in code');
    expect(() => parseOAuthCallbackInput(STATE, 'http://[bad')).toThrow('not a valid URL');
  });

  it('rejects another sign-in state hidden in the code or fragment', () => {
    expect(() => parseOAuthCallbackInput(STATE, 'http://localhost:1/cb?code=c%23other')).toThrow('different sign-in');
    expect(() => parseOAuthCallbackInput(STATE, 'http://localhost:1/cb?code=c#state=other')).toThrow('different sign-in');
    expect(() => parseOAuthCallbackInput(STATE, `http://localhost:1/cb?code=c&state=${STATE}&state=other`)).toThrow('different sign-in');
    expect(() => parseOAuthCallbackInput(STATE, 'http://localhost:1/cb?code=c&code=d%23other')).toThrow('different sign-in');
    expect(parseOAuthCallbackInput(STATE, `http://localhost:1/cb?code=c%23${STATE}#state=${STATE}`).redirectUrl).toContain('code=c%23');
  });

  it('splits code#state and checks the state', () => {
    expect(parseOAuthCallbackInput(STATE, `c1#${STATE}`)).toEqual({ state: STATE, code: 'c1' });
    expect(parseOAuthCallbackInput(STATE, 'c1#')).toEqual({ state: STATE, code: 'c1' });
    expect(() => parseOAuthCallbackInput(STATE, 'c1#other')).toThrow('different sign-in');
    expect(() => parseOAuthCallbackInput(STATE, `#${STATE}`)).toThrow('no sign-in code');
  });

  it('sends a bare code with the active state', () => {
    expect(parseOAuthCallbackInput(STATE, ' c1 ')).toEqual({ state: STATE, code: 'c1' });
  });

  it('decodes a percent-encoded bare code once and keeps literal plus signs', () => {
    expect(parseOAuthCallbackInput(STATE, '4%2Fab+c')).toEqual({ state: STATE, code: '4/ab+c' });
    expect(parseOAuthCallbackInput(STATE, '4%252F')).toEqual({ state: STATE, code: '4%2F' });
    expect(parseOAuthCallbackInput(STATE, '50%off%zz')).toEqual({ state: STATE, code: '50%off%zz' });
    expect(() => parseOAuthCallbackInput(STATE, 'c1%23other')).toThrow('different sign-in');
  });

  it('rejects empty input', () => {
    expect(() => parseOAuthCallbackInput(STATE, '   ')).toThrow('Paste');
  });
});

describe('oauthCallbackBody', () => {
  it('maps to snake case and drops empty fields', () => {
    expect(oauthCallbackBody({ state: STATE, provider: '', redirectUrl: 'http://x/?code=1' })).toEqual({ state: STATE, redirect_url: 'http://x/?code=1' });
    expect(oauthCallbackBody({ state: STATE, provider: 'claude', code: 'c1' })).toEqual({ state: STATE, provider: 'claude', code: 'c1' });
  });
});

describe('management OAuth calls', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('marks device-code sign-ins, which have no callback to paste', async () => {
    management.configure('http://127.0.0.1:8317', 'test-management');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', url: 'https://x/device', state: STATE, flow: 'device' }))));
    expect(await management.startOAuth({ provider: 'xai' })).toEqual({ url: 'https://x/device', state: STATE, flow: 'device', userCode: null, expiresInSec: null });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', url: 'https://x/auth', state: STATE }))));
    expect((await management.startOAuth({ provider: 'claude' })).flow).toBe('redirect');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', state: STATE, flow: 'complete', completed: true }))));
    expect(await management.startOAuth({ provider: 'antigravity-cli' })).toEqual({ url: '', state: STATE, flow: 'complete' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', url: 'https://accounts.google.com/o/oauth2/auth', state: STATE, flow: 'code' }))));
    expect(await management.startOAuth({ provider: 'antigravity-cli' })).toEqual({ url: 'https://accounts.google.com/o/oauth2/auth', state: STATE, flow: 'code' });
  });

  it('posts the callback and surfaces the proxy error', async () => {
    management.configure('http://127.0.0.1:8317', 'test-management');
    const fetch = vi.fn(async () => new Response(JSON.stringify({ status: 'ok' })));
    vi.stubGlobal('fetch', fetch);
    await management.submitOAuthCallback({ state: STATE, code: 'c1' });
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:8317/v8/management/oauth/callback', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ state: STATE, code: 'c1' }),
    }));

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'error', error: 'unknown or expired state' }), { status: 404 })));
    await expect(management.submitOAuthCallback({ state: STATE, code: 'c1' })).rejects.toThrow('unknown or expired state');
  });
});
