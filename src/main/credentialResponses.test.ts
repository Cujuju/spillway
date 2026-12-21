import { describe, expect, it } from 'vitest';
import { remoteOAuthFlow } from '@shared/types';
import { oauthStartQuery, parseCredentialModels, parseRenewAll } from './managementClient';
import { parseOAuthStart } from './managementResponses';

describe('parseCredentialModels', () => {
  it('maps the proxy rows and drops rows without an id', () => {
    const data = { models: [{ id: 'claude-opus-5-5', display_name: 'Opus 5.5', owned_by: 'anthropic', type: 'claude' }, { id: '' }, { display_name: 'x' }, { id: 'gpt-5.6' }] };
    expect(parseCredentialModels(data)).toEqual([
      { id: 'claude-opus-5-5', displayName: 'Opus 5.5', ownedBy: 'anthropic' },
      { id: 'gpt-5.6', displayName: null, ownedBy: null },
    ]);
  });

  it('returns no models for a malformed body', () => {
    expect(parseCredentialModels(null)).toEqual([]);
    expect(parseCredentialModels({ models: 'nope' })).toEqual([]);
  });
});

describe('parseRenewAll', () => {
  it('counts successes and lists each failure with its reason', () => {
    const data = { ok: true, results: [{ id: 'a.json', success: true }, { id: 'b.json', success: false, error: 'invalid_grant' }, { id: 'c.json', success: false }] };
    expect(parseRenewAll(data)).toEqual({
      renewed: 1,
      failed: [{ name: 'b.json', error: 'invalid_grant' }, { name: 'c.json', error: 'Refresh failed' }],
    });
  });

  it('treats a missing result list as nothing renewed', () => {
    expect(parseRenewAll({ ok: true })).toEqual({ renewed: 0, failed: [] });
  });
});

describe('oauthStartQuery', () => {
  it('starts a new account by provider', () => {
    expect(oauthStartQuery({ provider: 'claude' }).toString()).toBe('provider=claude&is_webui=true');
  });

  it('binds a re-sign-in to the auth file and lets the proxy resolve its provider', () => {
    const q = oauthStartQuery({ name: 'claude-1a2b3c4d-a@b.c.json' });
    expect(q.get('name')).toBe('claude-1a2b3c4d-a@b.c.json');
    expect(q.has('provider')).toBe(false);
  });

  it('asks for a mode only when given one', () => {
    expect(oauthStartQuery({ provider: 'codex' }, 'device').get('mode')).toBe('device');
    expect(oauthStartQuery({ name: 'claude-a.json' }, 'code').get('mode')).toBe('code');
    expect(oauthStartQuery({ provider: 'codex' }).has('mode')).toBe(false);
  });
});

describe('remoteOAuthFlow', () => {
  it('maps providers with a no-localhost flow and nothing else', () => {
    expect(remoteOAuthFlow('codex')).toBe('device');
    expect(remoteOAuthFlow('claude')).toBe('code');
    expect(remoteOAuthFlow('antigravity')).toBeUndefined();
    expect(remoteOAuthFlow('constructor')).toBeUndefined();
  });
});

describe('parseOAuthStart', () => {
  it('reads a device sign-in', () => {
    const data = { status: 'ok', url: 'https://auth.openai.com/codex/device', state: 's1', flow: 'device', user_code: 'ABCD-EFGH', verification_uri: 'https://auth.openai.com/codex/device', interval: 5, expires_in: 899 };
    expect(parseOAuthStart(data)).toEqual({ url: 'https://auth.openai.com/codex/device', state: 's1', flow: 'device', userCode: 'ABCD-EFGH', expiresInSec: 899 });
  });

  it('reads a hosted-code sign-in', () => {
    expect(parseOAuthStart({ url: 'https://claude.ai/oauth/authorize', state: 's2', flow: 'code' })).toEqual({ url: 'https://claude.ai/oauth/authorize', state: 's2', flow: 'code' });
  });

  it('falls back to a redirect sign-in for a proxy without modes', () => {
    expect(parseOAuthStart({ url: 'https://x', state: 's3' })?.flow).toBe('redirect');
  });

  it('keeps a device sign-in whose code is prefilled in the URL', () => {
    expect(parseOAuthStart({ url: 'https://x/device?code=AB', state: 's4', flow: 'device' })).toEqual({ url: 'https://x/device?code=AB', state: 's4', flow: 'device', userCode: null, expiresInSec: null });
  });

  it('rejects an answer without a URL or state', () => {
    expect(parseOAuthStart({ state: 's' })).toBeNull();
    expect(parseOAuthStart(null)).toBeNull();
  });
});
