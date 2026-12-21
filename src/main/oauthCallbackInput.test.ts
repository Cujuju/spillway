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

  it('splits code#state and checks the state', () => {
    expect(parseOAuthCallbackInput(STATE, `c1#${STATE}`)).toEqual({ state: STATE, code: 'c1' });
    expect(parseOAuthCallbackInput(STATE, 'c1#')).toEqual({ state: STATE, code: 'c1' });
    expect(() => parseOAuthCallbackInput(STATE, 'c1#other')).toThrow('different sign-in');
    expect(() => parseOAuthCallbackInput(STATE, `#${STATE}`)).toThrow('no sign-in code');
  });

  it('sends a bare code with the active state', () => {
    expect(parseOAuthCallbackInput(STATE, ' c1 ')).toEqual({ state: STATE, code: 'c1' });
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

describe('management.submitOAuthCallback', () => {
  afterEach(() => vi.unstubAllGlobals());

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
